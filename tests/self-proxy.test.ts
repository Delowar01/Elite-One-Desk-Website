/**
 * Batch 28 · the English rewrite's hop back into this server keeps no pooled
 * connection (REL-OD1).
 *
 * Every English address is rewritten onto `/en/…` (src/middleware.ts), and with
 * `HOSTNAME=127.0.0.1` — production's unit and this harness alike — Next 16
 * serves that rewrite by proxying it back into the same server. Its proxy pools
 * those connections with no idle timeout; Node closes an idle connection after
 * its keep-alive timeout, and a request that took a pooled connection in that
 * moment failed with "Failed to proxy … read ECONNRESET" and a 500. Measured in
 * Batch 28: 4 of 72 requests spaced on the server's 6 s close, straight to the
 * server and through nginx with a keep-alive upstream.
 *
 * The race itself needs millisecond timing and minutes of attempts to show. Its
 * precondition does not: a pooled connection is a connection from the server
 * process to its own port that stays open after the answer. That is what these
 * tests look for, in the server's own file descriptors (`/proc/<pid>/fd`) and
 * the kernel's socket table (`/proc/net/tcp`, `/proc/net/tcp6`) — Linux, which
 * is where the server and CI run; anywhere else the tests say so and skip.
 * Every look first proves it can see the server's sockets at all (its listening
 * socket, and a connection held open to it), so a table it cannot read fails
 * the test instead of reading as "none".
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { after, before, test } from "node:test";

import { giveFresh } from "./helpers/fixtures";
import { dropDatabase } from "./helpers/pg";
import { BUILD_HINT, isBuilt, startServer, type Server } from "./helpers/server";

const PORT = 3481;
const LINUX = existsSync("/proc/self/fd") && existsSync("/proc/net/tcp");
const skip = !isBuilt() ? BUILD_HINT : !LINUX ? "needs Linux /proc to see the server's own sockets" : false;

let database = "";
let server: Server;

before(async () => {
  if (skip) return;
  database = giveFresh("selfproxy");
  server = await startServer(database, PORT);
});

after(async () => {
  await server?.stop();
  if (database) dropDatabase(database);
});

type Socket = { state: string; localPort: number; remotePort: number };

/** The server process's TCP sockets, from its file descriptors and the kernel's tables. */
function socketsOf(pid: number): Socket[] {
  const inodes = new Set<string>();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) inodes.add(match[1]!);
    } catch {
      // the descriptor closed while we looked
    }
  }
  const sockets: Socket[] = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(table)) continue;
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10 || !inodes.has(fields[9]!)) continue;
      const port = (address: string) => Number.parseInt(address.split(":").at(-1)!, 16);
      sockets.push({ state: fields[3]!, localPort: port(fields[1]!), remotePort: port(fields[2]!) });
    }
  }
  return sockets;
}

const LISTEN = "0A";
const ESTABLISHED = "01";

/**
 * The server process's open TCP connections to its own port: the client end of
 * the hop. (The hop's server end, and every visitor's connection, have the port
 * on the local side, not the remote one.)
 */
function connectionsToItself(pid: number, port: number): number {
  return socketsOf(pid).filter((s) => s.state === ESTABLISHED && s.remotePort === port).length;
}

/**
 * The look's positive control: it must find the server's listening socket, and
 * the server's end of a connection this test holds open to it. Without this, a
 * socket table that reads empty (a container that filters it, a pid that is not
 * the server) would make every "no connection to itself" pass.
 */
async function assertTheLookSeesTheServer(): Promise<void> {
  const pid = server.pid!;
  assert.equal(
    socketsOf(pid).filter((s) => s.state === LISTEN && s.localPort === PORT).length,
    1,
    "the look does not see the server's listening socket: it cannot tell a pooled hop from none",
  );
  const held = net.connect(PORT, "127.0.0.1");
  await new Promise<void>((resolve, reject) => held.once("connect", () => resolve()).once("error", reject));
  try {
    let seen = 0;
    for (let i = 0; i < 20 && seen === 0; i++) {
      seen = socketsOf(pid).filter((s) => s.state === ESTABLISHED && s.localPort === PORT).length;
      if (seen === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(seen >= 1, "the look does not see a connection held open to the server: it cannot tell a pooled hop from none");
  } finally {
    held.destroy();
  }
}

/**
 * One GET on a connection of its own, sent as an HTTP/1.1 request that says
 * `keep-alive` (as a client straight to the port does) or `close`. The client
 * closes its connection once the answer is in.
 */
function get(path: string, connection: "keep-alive" | "close") {
  return new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path, agent: false, headers: { connection, host: `127.0.0.1:${PORT}` } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          req.socket?.destroy();
          resolve({ status: res.statusCode ?? 0, body, connection: res.headers.connection });
        });
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error("no answer in 30 s")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * One GET with no `Connection` header at all — HTTP/1.1's default, keep-alive —
 * which is what nginx sends with `proxy_http_version 1.1` and
 * `proxy_set_header Connection ""` (deploy/nginx.conf). Written on a raw socket,
 * because Node's own client always names one. Read until the chunked body ends
 * or the server closes, then closed.
 */
function getWithoutConnectionHeader(path: string) {
  return new Promise<{ status: number; head: string }>((resolve, reject) => {
    const socket = net.connect(PORT, "127.0.0.1");
    let data = "";
    const done = () => {
      socket.destroy();
      const head = data.split("\r\n\r\n")[0] ?? "";
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), head });
    };
    socket.setTimeout(30_000, () => {
      socket.destroy();
      reject(new Error("no answer in 30 s"));
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n0\r\n\r\n")) done();
    });
    socket.on("end", done);
    socket.on("error", reject);
    socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`);
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/**
 * The contract the fix rests on, decided without a server: the middleware's
 * rewrite hands Next a request header override that sets `connection: close`
 * (the proxy copies request headers onto the hop), and the answers that are
 * not a rewrite — the Arabic edition, the `/en` redirect, the skipped prefixes
 * — pass the visitor's own header through untouched.
 */
test("only the English rewrite asks the hop to close its connection", async () => {
  const { middleware } = await import("@/middleware");
  const { NextRequest } = await import("next/server");
  const ask = (url: string) => middleware(new NextRequest(url, { headers: { connection: "keep-alive" } }));

  const rewrite = ask("http://localhost:3000/about");
  assert.match(rewrite.headers.get("x-middleware-rewrite") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/en\/about$/);
  assert.ok((rewrite.headers.get("x-middleware-override-headers") ?? "").split(",").includes("connection"));
  assert.equal(rewrite.headers.get("x-middleware-request-connection"), "close");
  assert.equal(rewrite.headers.get("x-middleware-request-x-eod-rewritten"), "1");

  const home = ask("http://localhost:3000/");
  assert.match(home.headers.get("x-middleware-rewrite") ?? "", /\/en$/);
  assert.equal(home.headers.get("x-middleware-request-connection"), "close");

  for (const url of ["http://localhost:3000/ar/about", "http://localhost:3000/media/x.webp", "http://localhost:3000/admin"]) {
    const passed = ask(url);
    assert.equal(passed.headers.get("x-middleware-rewrite"), null, `${url} is not rewritten`);
    assert.equal(passed.headers.get("x-middleware-request-connection"), "keep-alive", `${url} keeps the visitor's header`);
  }

  const redirect = ask("http://localhost:3000/en/about");
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get("x-middleware-request-connection"), null);
});

test("an English page served through the rewrite leaves no connection from the server to itself", { skip }, async () => {
  await assertTheLookSeesTheServer();
  for (const path of ["/about", "/", "/services", "/contact"]) {
    const page = await get(path, "keep-alive");
    assert.equal(page.status, 200, `${path} answered ${page.status}`);
    assert.match(page.body, /<html[^>]*\blang="en"/, `${path} is not the English page`);
    // The answer carries the hop's own Connection back (record §4). If this is
    // ever keep-alive again, first find out whether the rewrite is still proxied.
    assert.equal(page.connection, "close", `${path} answered Connection: ${page.connection}`);
    await settle();
    assert.equal(
      connectionsToItself(server.pid!, PORT),
      0,
      `after ${path}, the server still holds a connection to its own port: the rewrite's hop was pooled`,
    );
  }
});

test("two English pages in a row leave no connection from the server to itself either", { skip }, async () => {
  await assertTheLookSeesTheServer();
  const first = await get("/about", "keep-alive");
  const second = await get("/services", "keep-alive");
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  await settle();
  assert.equal(connectionsToItself(server.pid!, PORT), 0);
});

test("an English page asked for with no Connection header, as nginx's keep-alive upstream sends it, leaves none", { skip }, async () => {
  await assertTheLookSeesTheServer();
  const page = await getWithoutConnectionHeader("/about");
  assert.equal(page.status, 200, `/about answered ${page.status}`);
  await settle();
  assert.equal(connectionsToItself(server.pid!, PORT), 0);
});

test("a client that asks to close is unchanged, and pages that are not rewritten are untouched", { skip }, async () => {
  await assertTheLookSeesTheServer();
  const closing = await get("/about", "close");
  assert.equal(closing.status, 200);
  assert.equal(closing.connection, "close");
  const arabic = await get("/ar/about", "keep-alive");
  assert.equal(arabic.status, 200);
  assert.match(arabic.body, /<html[^>]*\blang="ar"/);
  assert.equal(arabic.connection, "keep-alive", "the Arabic edition is not rewritten, so its answer keeps the visitor's connection");
  await settle();
  assert.equal(connectionsToItself(server.pid!, PORT), 0);
});

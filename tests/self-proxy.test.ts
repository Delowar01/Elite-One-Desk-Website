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
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import http from "node:http";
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

/**
 * The server process's open TCP connections to its own port: the client end of
 * the hop. (The hop's server end, and every visitor's connection, have the port
 * on the local side, not the remote one.)
 */
function connectionsToItself(pid: number, port: number): number {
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
  let count = 0;
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(table)) continue;
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10) continue;
      const remotePort = Number.parseInt(fields[2]!.split(":")[1]!, 16);
      const established = fields[3] === "01";
      if (established && remotePort === port && inodes.has(fields[9]!)) count += 1;
    }
  }
  return count;
}

/**
 * One GET on a connection of its own, sent as an HTTP/1.1 keep-alive request —
 * the form a direct client, or nginx with a keep-alive upstream, sends. The
 * client closes its connection once the answer is in.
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
  for (const path of ["/about", "/", "/services", "/contact"]) {
    const page = await get(path, "keep-alive");
    assert.equal(page.status, 200, `${path} answered ${page.status}`);
    assert.match(page.body, /<html[^>]*\blang="en"/, `${path} is not the English page`);
    await settle();
    assert.equal(
      connectionsToItself(server.pid!, PORT),
      0,
      `after ${path}, the server still holds a connection to its own port: the rewrite's hop was pooled`,
    );
  }
});

test("two English pages in a row each reach the server on a connection of their own", { skip }, async () => {
  const first = await get("/about", "keep-alive");
  const second = await get("/services", "keep-alive");
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  await settle();
  assert.equal(connectionsToItself(server.pid!, PORT), 0);
});

test("a client that asks to close is unchanged, and pages that are not rewritten are untouched", { skip }, async () => {
  const closing = await get("/about", "close");
  assert.equal(closing.status, 200);
  const arabic = await get("/ar/about", "keep-alive");
  assert.equal(arabic.status, 200);
  assert.match(arabic.body, /<html[^>]*\blang="ar"/);
  await settle();
  assert.equal(connectionsToItself(server.pid!, PORT), 0);
});

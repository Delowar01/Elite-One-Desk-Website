/**
 * Batch 29 · the picture route answers HEAD itself (GHSA-88fg-wmqf-r2vf).
 *
 * The December 2026 Next.js security release names HEAD requests to streaming
 * GET route handlers as a denial-of-service path, and gives an explicit HEAD
 * export as the workaround. `/media/[...path]` streams its file, so it now
 * exports HEAD: GET's headers, no body, and the file is never opened.
 *
 * Against a production build, with this file's own upload directory and a
 * large file in it: HEAD carries GET's headers and no body, many HEADs at once
 * all answer and leave the server serving, GET still sends every byte, and a
 * name that is not there is a bodiless 404.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { REPO_ROOT } from "./helpers/env";
import { giveFresh } from "./helpers/fixtures";
import { dropDatabase } from "./helpers/pg";
import { BUILD_HINT, isBuilt, startServer, type Server } from "./helpers/server";

const PORT = 3529;
const RUN = randomBytes(3).toString("hex");
const UPLOADS = path.join(REPO_ROOT, ".data", "test", `uploads-media-head-${RUN}`);
const NAME = `head-probe-${RUN}.webp`;
const SIZE = 24 * 1024 * 1024;
// Next sends a route handler's body chunked and drops its content-length, on
// GET and HEAD alike (as it did before Batch 29), so the length is not compared.
const SAME = ["content-type", "cache-control", "x-content-type-options"];

let database = "";
let server: Server;

before(async () => {
  assert.ok(isBuilt(), BUILD_HINT);
  database = giveFresh("media_head");
  mkdirSync(UPLOADS, { recursive: true });
  // The route serves by name and extension only, so random bytes will do.
  writeFileSync(path.join(UPLOADS, NAME), randomBytes(SIZE));
  server = await startServer(database, PORT, { env: { UPLOAD_DIR: UPLOADS } });
});

after(async () => {
  await server?.stop();
  if (database) dropDatabase(database);
  rmSync(UPLOADS, { recursive: true, force: true });
});

describe("29 · /media/ answers HEAD without a body", () => {
  test("HEAD carries GET's headers and no body", async () => {
    const head = await fetch(`${server.origin}/media/${NAME}`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal(head.headers.get("content-type"), "image/webp");

    const get = await fetch(`${server.origin}/media/${NAME}`);
    assert.equal(get.status, 200);
    for (const name of SAME) assert.equal(head.headers.get(name), get.headers.get(name), name);
    assert.equal((await get.arrayBuffer()).byteLength, SIZE);
  });

  test("many HEADs at once all answer, and the server still serves the file whole", async () => {
    const answers = await Promise.all(
      Array.from({ length: 64 }, async () => {
        const response = await fetch(`${server.origin}/media/${NAME}`, { method: "HEAD" });
        await response.arrayBuffer();
        return response.status;
      }),
    );
    assert.deepEqual([...new Set(answers)], [200]);

    const get = await fetch(`${server.origin}/media/${NAME}`);
    assert.equal(get.status, 200);
    assert.equal((await get.arrayBuffer()).byteLength, SIZE);
    assert.equal(server.exit(), null, "the server exited");
  });

  test("a name that is not there is a bodiless 404", async () => {
    const head = await fetch(`${server.origin}/media/not-here-${RUN}.webp`, { method: "HEAD" });
    assert.equal(head.status, 404);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  });
});

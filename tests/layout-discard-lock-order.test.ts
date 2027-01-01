/**
 * Batch 29 · discarding a layout draft takes the page before any section.
 *
 * `lockPageForWrite` defines the one lock order for page-wide writers: the page
 * row, then its sections by ascending id. `discardLayoutDraft` deleted the
 * page's pending rows first and reached the page row last, so a publication of
 * the same page (page, then sections) and a discard (sections, then page)
 * could each hold what the other needed, and PostgreSQL aborted one of them
 * (release-hardening-batch-26.md, §11).
 *
 * Forced, not hoped for: the test holds the page row itself, sends the discard
 * through the Pages screen's real action against a production build, and waits
 * until the discard is seen waiting on a lock. Then it asks for the pending
 * section with NOWAIT. A discard that locks the page first holds no section
 * yet, so the request is granted; the old order had already deleted (and so
 * locked) that row, and the request would fail with lock_not_available. Let go,
 * the discard completes and removes the pending section.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { callAction } from "./helpers/action";
import { giveFresh } from "./helpers/fixtures";
import { connect, dropDatabase, type Sql } from "./helpers/pg";
import { BUILD_HINT, isBuilt, startServer, type Server } from "./helpers/server";
import { signIn, type TestSession } from "./helpers/session";

import { getBlock } from "@/lib/cms/blocks";
import { emptyValues } from "@/lib/cms/values";

const PORT = 3531;
const PAGES = "app/(backoffice)/admin/(shell)/pages/actions.ts";
const RUN = randomBytes(3).toString("hex");

let database = "";
let sql: Sql;
let server: Server;
let owner: TestSession;

type Answer = { ok: boolean; message?: string; [key: string]: unknown };

before(async () => {
  assert.ok(isBuilt(), BUILD_HINT);
  database = giveFresh("discard_order");
  sql = connect(database);
  owner = await signIn(sql);
  server = await startServer(database, PORT);
});

after(async () => {
  await server?.stop();
  await sql?.end({ timeout: 5 });
  if (database) dropDatabase(database);
});

function formOf(fields: Record<string, string | number>): FormData {
  const data = new FormData();
  data.set("_csrf", owner.csrfToken);
  for (const [key, value] of Object.entries(fields)) data.set(key, String(value));
  return data;
}

async function pagesScreen(action: string, fields: Record<string, string | number>): Promise<Answer> {
  const response = await callAction<Answer>({
    origin: server.origin,
    route: "/admin/pages",
    file: PAGES,
    action,
    args: [{ ok: false }, formOf(fields)],
    cookie: owner.cookie,
  });
  assert.ok(response.value, `${action} answered nothing (HTTP ${response.status}): ${response.text.slice(0, 300)}`);
  return response.value;
}

const pageRevision = async (id: number) => (await sql<{ revision: number }[]>`select revision from pages where id = ${id}`)[0]!.revision;

/** Sessions of this database, other than the test's own, waiting on a lock that is not an advisory one. */
async function waitingOnRows(except: number): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    select count(*)::int as n from pg_stat_activity
     where datname = current_database() and wait_event_type = 'Lock' and wait_event <> 'advisory'
       and pid <> pg_backend_pid() and pid <> ${except}`;
  return rows[0]!.n;
}

describe("29 · a layout discard locks the page before any of its sections", () => {
  test("held page row: the discard waits on it holding no section; let go, it removes the pending section", async () => {
    const slug = `discard-order-${RUN}`;
    const [page] = await sql<{ id: number }[]>`
      insert into pages (slug, kind, title_en, is_published) values (${slug}, 'custom', ${slug}, true) returning id`;
    const pageId = page!.id;
    const block = getBlock("rich-text")!;
    await sql`
      insert into page_sections (page_id, block_type, position, is_published, published)
      values (${pageId}, 'rich-text', 0, true, ${sql.json({ ...emptyValues(block), title: { en: "Live", ar: "" } } as never)})`;

    // A pending section, added the way the Pages screen adds one.
    const added = await pagesScreen("addSection", { pageId, expectedRevision: await pageRevision(pageId), blockType: "rich-text" });
    assert.equal(added.ok, true, added.message);
    const pending = await sql<{ id: number }[]>`select id from page_sections where page_id = ${pageId} and is_draft_only`;
    assert.equal(pending.length, 1, "the add left no pending section");
    const pendingId = pending[0]!.id;

    const holder = await sql.reserve();
    const [{ pid }] = (await holder`select pg_backend_pid() as pid`) as unknown as [{ pid: number }];
    let discarding: Promise<Answer> | null = null;
    try {
      await holder`begin`;
      await holder`select id from pages where id = ${pageId} for update`;
      discarding = pagesScreen("discardLayout", { pageId, expectedRevision: await pageRevision(pageId) });

      let seen = false;
      for (let tries = 0; tries < 600 && !seen; tries += 1) {
        seen = (await waitingOnRows(pid)) > 0;
        if (!seen) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(seen, "the discard was never seen waiting on the held page row");

      // The old order would already hold this row (it deleted it), and NOWAIT would fail.
      const free = await holder`select id from page_sections where id = ${pendingId} for update nowait`;
      assert.equal(free.length, 1, "the pending section was not there to lock");
      await holder`commit`;
    } catch (error) {
      await holder`rollback`.catch(() => undefined);
      void discarding?.catch(() => undefined);
      throw error;
    } finally {
      holder.release();
    }

    const answer = await discarding!;
    assert.equal(answer.ok, true, answer.message);
    assert.equal((await sql`select 1 from page_sections where id = ${pendingId}`).length, 0, "the pending section is still there");
    const [stored] = await sql<{ draft_structure: unknown }[]>`select draft_structure from pages where id = ${pageId}`;
    assert.equal(stored!.draft_structure, null);
  });
});

/**
 * Batch 29 · rich text survives every save path unchanged.
 *
 * The defect (release-hardening-batch-26.md, §11) was measured through the real
 * actions: the Pages screen's section form stored `We're open & ready` as
 * `We&#39;re open &amp; ready`, saving the form again unchanged stored
 * `We&amp;#39;re open &amp;amp; ready`, and every Visual Editor autosave and
 * page restore added one more escape. The same paths, here, against a
 * production build, end with the text exactly as the first save stored it:
 *
 *   · the Pages screen's form, saved again and again with what it shows;
 *   · the Visual Editor's autosave of the stored values;
 *   · publishing, and restoring a version that holds the published text into
 *     saved changes;
 *   · text an earlier release already stored escaped twice is carried as it
 *     is: not escaped further (repairing it is a data decision).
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

const PORT = 3530;
const VE = "app/(backoffice)/admin/visual-editor/actions.ts";
const PAGES = "app/(backoffice)/admin/(shell)/pages/actions.ts";
const RUN = randomBytes(3).toString("hex");

const TYPED = "<p>We're open & ready — \"quoted\" <a href=\"/contact?a=1&b=2\">contact</a></p>";
const STORED = '<p>We&#39;re open &amp; ready — &quot;quoted&quot; <a href="/contact?a=1&amp;b=2">contact</a></p>';
const TWICE = "<p>We&amp;#39;re open &amp;amp; ready</p>";

let database = "";
let sql: Sql;
let server: Server;
let owner: TestSession;

type Answer = { ok: boolean; message?: string; [key: string]: unknown };
type Values = Record<string, unknown>;

before(async () => {
  assert.ok(isBuilt(), BUILD_HINT);
  database = giveFresh("rich_text");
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

async function call(file: string, route: string, action: string, args: unknown[]): Promise<Answer> {
  const response = await callAction<Answer>({ origin: server.origin, route, file, action, args, cookie: owner.cookie });
  assert.ok(response.value, `${action} answered nothing (HTTP ${response.status}): ${response.text.slice(0, 300)}`);
  return response.value;
}

const editor = (action: string, fields: Record<string, string | number>) => call(VE, "/admin/visual-editor", action, [formOf(fields)]);
const pagesScreen = (action: string, fields: Record<string, string | number>) =>
  call(PAGES, "/admin/pages", action, [{ ok: false }, formOf(fields)]);

const RICH_TEXT = getBlock("rich-text")!;
const richText = (en: string, ar = ""): Values => ({ ...emptyValues(RICH_TEXT), title: { en: "Rich text", ar: "" }, body: { en, ar } });
const bodyOf = (values: Values | null | undefined) => (values?.body as { en: string; ar: string } | undefined) ?? null;

let pages = 0;
/** A published custom page of its own with one rich-text section holding `body`, nothing pending. */
async function freshPage(body = ""): Promise<{ pageId: number; sectionId: number }> {
  pages += 1;
  const slug = `rich-text-${RUN}-${pages}`;
  const [page] = await sql<{ id: number }[]>`
    insert into pages (slug, kind, title_en, is_published) values (${slug}, 'custom', ${slug}, true) returning id`;
  const [row] = await sql<{ id: number }[]>`
    insert into page_sections (page_id, block_type, position, is_published, published)
    values (${page!.id}, 'rich-text', 0, true, ${sql.json(richText(body) as never)}) returning id`;
  return { pageId: page!.id, sectionId: row!.id };
}

const section = async (id: number) =>
  (
    await sql<{ revision: number; published: Values; draft: Values | null; page_id: number }[]>`
      select revision, published, draft, page_id from page_sections where id = ${id}`
  )[0]!;

const saveForm = async (sectionId: number, values: Values) =>
  pagesScreen("saveSectionDraft", { id: sectionId, expectedRevision: (await section(sectionId)).revision, values: JSON.stringify(values) });

const autosave = async (sectionId: number, values: Values) => {
  const row = await section(sectionId);
  return editor("saveVisualSectionDraft", { sectionId, pageId: row.page_id, expectedRevision: row.revision, values: JSON.stringify(values) });
};

describe("29 · rich text is stored once, whatever saves it again", () => {
  test("the Pages screen's form: the first save escapes, every later save of what it shows stores the same", async () => {
    const { sectionId } = await freshPage();
    const first = await saveForm(sectionId, richText(TYPED, "<p>تأشيرة & إقامة</p>"));
    assert.equal(first.ok, true, first.message);
    assert.deepEqual(bodyOf((await section(sectionId)).draft), { en: STORED, ar: "<p>تأشيرة &amp; إقامة</p>" });
    for (let save = 0; save < 3; save += 1) {
      const shown = (await section(sectionId)).draft!;
      const again = await saveForm(sectionId, shown);
      assert.equal(again.ok, true, again.message);
      assert.deepEqual(bodyOf((await section(sectionId)).draft), { en: STORED, ar: "<p>تأشيرة &amp; إقامة</p>" }, `save ${save + 2}`);
    }
  });

  test("the Visual Editor's autosave of the stored values stores them unchanged", async () => {
    const { sectionId } = await freshPage(STORED);
    for (let save = 0; save < 3; save += 1) {
      const row = await section(sectionId);
      const answer = await autosave(sectionId, row.draft ?? row.published);
      assert.equal(answer.ok, true, answer.message);
      assert.equal(bodyOf((await section(sectionId)).draft)?.en, STORED, `autosave ${save + 1}`);
    }
  });

  test("publishing, then restoring a version that holds the published text: the text comes back as it went", async () => {
    const { pageId, sectionId } = await freshPage();
    const publish = async () => pagesScreen("publishSection", { id: sectionId, expectedRevision: (await section(sectionId)).revision });
    assert.equal((await saveForm(sectionId, richText(TYPED))).ok, true);
    const first = await publish();
    assert.equal(first.ok, true, first.message);
    assert.equal(bodyOf((await section(sectionId)).published)?.en, STORED);

    // A restore point holds the page as it was before the publication that
    // recorded it (publishSection records it, then publishes). So the second
    // publication is the one whose restore point holds STORED.
    const CHANGED = "<p>Changed</p>";
    assert.equal((await saveForm(sectionId, richText(CHANGED))).ok, true);
    const second = await publish();
    assert.equal(second.ok, true, second.message);
    assert.equal(bodyOf((await section(sectionId)).published)?.en, CHANGED);

    const [version] = await sql<{ id: number }[]>`select id from page_versions where page_id = ${pageId} order by id desc limit 1`;
    assert.ok(version, "publishing left no restore point");
    const restored = await pagesScreen("restorePageVersion", { pageId, versionId: version.id });
    assert.equal(restored.ok, true, restored.message);
    const rows = await sql<{ published: Values; draft: Values | null }[]>`select published, draft from page_sections where page_id = ${pageId}`;
    assert.equal(rows.length, 1);
    assert.equal(bodyOf(rows[0]!.published)?.en, CHANGED, "the restore changed the live text");
    assert.ok(rows[0]!.draft, "the restore left no saved changes");
    assert.equal(bodyOf(rows[0]!.draft)?.en, STORED, "the restore escaped the text again");
  });

  test("text an earlier release stored escaped twice is carried as it is, by the form and by the autosave", async () => {
    const { sectionId } = await freshPage(TWICE);
    assert.equal((await saveForm(sectionId, (await section(sectionId)).published)).ok, true);
    assert.equal(bodyOf((await section(sectionId)).draft)?.en, TWICE);
    assert.equal((await autosave(sectionId, (await section(sectionId)).draft!)).ok, true);
    assert.equal(bodyOf((await section(sectionId)).draft)?.en, TWICE);
  });
});

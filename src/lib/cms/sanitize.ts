/**
 * Rich-text whitelist.
 *
 * Nothing from the panel is ever echoed into a page as-is. The input is
 * tokenised, every run of text is escaped, and only the tags on the list below
 * are re-emitted — rebuilt from the parsed name and a validated attribute set,
 * never copied through. A tag that is not on the list loses its markup and
 * keeps its text, which is what an editor pasting from Word actually wants.
 *
 * Batch 29: idempotent. The box an editor types in holds the stored markup, and
 * the Visual Editor, the restores and the route specs run stored values through
 * here again, so `sanitizeRichText(sanitizeRichText(x)) === sanitizeRichText(x)`
 * must hold. Each run of text, and each link address, is decoded once (one
 * left-to-right pass over its character references) and then escaped whole, so
 * a reference this function wrote comes back as the same reference instead of
 * gaining an `&amp;` at every save (release-hardening-batch-26.md, §11). A
 * reference it does not know stays as written and is escaped like any other
 * text, so what the browser decodes is always exactly the string that was
 * checked. Every value an earlier release stored comes out unchanged.
 */

const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "a",
  "blockquote",
]);

/** Tags that never have a closing partner. */
const VOID_TAGS = new Set(["br"]);

/** Normalised so `<b>` and `<i>` come out as the semantic element. */
const TAG_ALIASES: Record<string, string> = { b: "strong", i: "em" };

const SAFE_HREF = /^(https?:\/\/|\/(?![/\\])|mailto:|tel:|#)/i;

/**
 * A browser removes tabs and line breaks from inside an address before it reads
 * it and treats `\` as `/`, so `/<tab>/host` and `/\host` are both `//host`, an
 * address on another site. Any control character refuses the address, and so
 * does `/` followed by `/` or `\` (above). Batch 29.
 */
const CONTROL = /[\u0000-\u001f\u007f]/;

function isSafeHref(href: string): boolean {
  return href !== "" && !CONTROL.test(href) && SAFE_HREF.test(href);
}

/** The character references `decodeReferences` knows by name; any other stays as written. */
const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  sol: "/",
  bsol: "\\",
  colon: ":",
  Tab: "\t",
  NewLine: "\n",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  middot: "\u00b7",
  bull: "\u2022",
  times: "\u00d7",
  deg: "\u00b0",
};

/** What a browser shows for `&#128;`–`&#159;`: the Windows-1252 character, as HTML specifies. */
const WINDOWS_1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function fromCodePoint(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
  return String.fromCodePoint(WINDOWS_1252[code] ?? code);
}

/**
 * One pass, left to right: `&amp;#39;` becomes `&#39;`, never `'`. Decoding
 * twice would turn text an editor wrote to show a reference into the character
 * itself, and would make the output depend on how many times a value was saved.
 */
export function decodeReferences(value: string): string {
  return value.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g, (whole, body: string) => {
    // Own keys only: `&constructor;` is not a reference, whatever an object inherits.
    if (body[0] !== "#") return Object.hasOwn(NAMED, body) ? NAMED[body]! : whole;
    const hex = body[1] === "x" || body[1] === "X";
    return fromCodePoint(Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10));
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** `/services` stays internal; anything off-site opens safely in a new tab. */
function anchorAttributes(raw: string): string | null {
  const match = /href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(raw);
  // Decoded before it is checked: `/&sol;host` is `//host` to a browser.
  const href = decodeReferences(match?.[2] ?? match?.[3] ?? match?.[4] ?? "").trim();
  if (!isSafeHref(href)) return null;
  const external = /^https?:\/\//i.test(href);
  const attrs = ` href="${escapeHtml(href)}"`;
  return external ? `${attrs} target="_blank" rel="noopener noreferrer"` : attrs;
}

export function sanitizeRichText(input: string): string {
  if (!input) return "";
  const stack: string[] = [];
  let out = "";
  let cursor = 0;

  const tagPattern = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(input)) !== null) {
    out += escapeHtml(decodeReferences(input.slice(cursor, match.index)));
    cursor = tagPattern.lastIndex;

    const closing = match[0].startsWith("</");
    const rawName = match[1]!.toLowerCase();
    const name = TAG_ALIASES[rawName] ?? rawName;
    if (!ALLOWED_TAGS.has(rawName)) continue;

    if (VOID_TAGS.has(name)) {
      if (!closing) out += `<${name}>`;
      continue;
    }

    if (closing) {
      const at = stack.lastIndexOf(name);
      if (at === -1) continue;
      // Close anything opened inside it, so the output is always well formed.
      while (stack.length > at) out += `</${stack.pop()}>`;
      continue;
    }

    if (name === "a") {
      const attrs = anchorAttributes(match[2] ?? "");
      if (!attrs) continue;
      out += `<a${attrs}>`;
    } else {
      out += `<${name}>`;
    }
    stack.push(name);
  }

  out += escapeHtml(decodeReferences(input.slice(cursor)));
  while (stack.length) out += `</${stack.pop()}>`;
  return out.trim();
}

/** The references `escapeHtml` writes, and `&nbsp;`, as `toPlainText` reads them. */
const PLAIN: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

/** Strips every tag — used for meta descriptions and search indexing. */
export function toPlainText(html: string, limit = 0): string {
  const text = html
    .replace(/<[^>]*>/g, " ")
    // One pass, so `&amp;lt;` (text that shows "&lt;") reads "&lt;", not "<" (Batch 29).
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_whole, name: string) => PLAIN[name]!)
    .replace(/\s+/g, " ")
    .trim();
  if (!limit || text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/\s+\S*$/, "")}…`;
}

/**
 * Links stored in fields (a CTA href, a nav item). Only site-relative paths and
 * https/mailto/tel survive — `javascript:` and protocol-relative `//host` do not,
 * nor `/\host` or an address with a tab or line break in it (Batch 29). Stored
 * as typed and escaped by React when rendered, so it is not decoded here.
 */
export function sanitizeHref(input: string): string {
  const href = (input ?? "").trim();
  return isSafeHref(href) ? href : "";
}

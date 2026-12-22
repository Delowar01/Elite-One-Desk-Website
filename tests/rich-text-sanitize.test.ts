/**
 * Batch 29 · rich text is escaped once, however many times it is saved.
 *
 * `sanitizeRichText` escaped the `&` of a reference it had written itself, so
 * every save of a form, every Visual Editor load and every restore added one
 * more `&amp;` (release-hardening-batch-26.md, §11: `We're` saved as
 * `We&#39;re`, then `We&amp;#39;re`, and the public page read "We&#39;re").
 * Now each run of text and each link address is decoded once and escaped whole.
 *
 * Checked here, without a database:
 *   · idempotence, on the measured case, a corpus and a seeded random sample;
 *   · every value the previous sanitizer stored comes out unchanged (a frozen
 *     copy of it, as it was at 31da547, makes the values);
 *   · content already stored escaped twice stays as it is: neither repaired
 *     nor escaped further (repair is a data decision, not a sanitizer's);
 *   · a link address is checked as the browser will read it: decoded, without
 *     tabs or line breaks, with `\` counted as `/`;
 *   · the output only ever holds the allowed tags, `href`/`target`/`rel`, and
 *     the five references `escapeHtml` writes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decodeReferences, sanitizeHref, sanitizeRichText, toPlainText } from "@/lib/cms/sanitize";

/* -------------------------------------------------------------------------- */
/* The sanitizer as it was at 31da547 (production since Batch 20), frozen.     */
/* -------------------------------------------------------------------------- */

const LEGACY_ALLOWED = new Set(["p", "br", "strong", "b", "em", "i", "u", "h3", "h4", "ul", "ol", "li", "a", "blockquote"]);
const LEGACY_SAFE_HREF = /^(https?:\/\/|\/(?!\/)|mailto:|tel:|#)/i;
const legacyEscape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function legacySanitize(input: string): string {
  if (!input) return "";
  const stack: string[] = [];
  let out = "";
  let cursor = 0;
  const tagPattern = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(input)) !== null) {
    out += legacyEscape(input.slice(cursor, match.index));
    cursor = tagPattern.lastIndex;
    const closing = match[0].startsWith("</");
    const rawName = match[1]!.toLowerCase();
    const name = ({ b: "strong", i: "em" } as Record<string, string>)[rawName] ?? rawName;
    if (!LEGACY_ALLOWED.has(rawName)) continue;
    if (name === "br") {
      if (!closing) out += "<br>";
      continue;
    }
    if (closing) {
      const at = stack.lastIndexOf(name);
      if (at === -1) continue;
      while (stack.length > at) out += `</${stack.pop()}>`;
      continue;
    }
    if (name === "a") {
      const found = /href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[2] ?? "");
      const href = (found?.[2] ?? found?.[3] ?? found?.[4] ?? "").trim();
      if (!href || !LEGACY_SAFE_HREF.test(href)) continue;
      const attrs = ` href="${legacyEscape(href)}"`;
      out += /^https?:\/\//i.test(href) ? `<a${attrs} target="_blank" rel="noopener noreferrer">` : `<a${attrs}>`;
    } else {
      out += `<${name}>`;
    }
    stack.push(name);
  }
  out += legacyEscape(input.slice(cursor));
  while (stack.length) out += `</${stack.pop()}>`;
  return out.trim();
}

/* -------------------------------------------------------------------------- */

const CORPUS = [
  "<p>We're open & ready</p>",
  `<p>"Quoted" <b>bold</b> and <i>italic</i> &mdash; done</p>`,
  "<p>Fish &amp; chips, 5 &lt; 6 &gt; 4, &quot;q&quot; &#39;s&#39;</p>",
  "<h3>Title</h3><ul><li>One</li><li>Two & three</li></ul>",
  `<p>See <a href="/services?a=1&amp;b=2">services</a> or <a href="https://example.com/?x=1&y=2">this</a>.</p>`,
  `<p><a href='mailto:team'>mail</a> <a href=tel:+966500000000>call</a> <a href="#top">top</a></p>`,
  "<p>Unclosed <strong>bold <em>both</p>",
  "<blockquote>Line one<br>Line two<br/>three</blockquote>",
  "<script>alert(1)</script><p>after</p>",
  "<p>تأشيرة سياحية &amp; إقامة</p>",
  "Plain text with a stray & and a < and a > and an &unknown; and &#x27;hex&#x27;",
  "<p>&nbsp;Non-breaking&nbsp;space&nbsp;</p>",
  "<p>Already twice: We&amp;#39;re open &amp;amp; ready</p>",
  `<p><a href="/a" onclick="steal()">a</a> <img src=x onerror=alert(1)> <p onmouseover="x">p</p></p>`,
  "&lt;b&gt;shown as a tag&lt;/b&gt;",
  "",
  "   ",
];

describe("29 · sanitizeRichText is idempotent", () => {
  test("the case Batch 26 measured: a second save stores what the first stored", () => {
    const once = sanitizeRichText("<p>We're open & ready</p>");
    assert.equal(once, "<p>We&#39;re open &amp; ready</p>");
    assert.equal(sanitizeRichText(once), once);
    assert.equal(sanitizeRichText(sanitizeRichText(once)), once);
  });

  test("every corpus value: sanitize(sanitize(x)) === sanitize(x)", () => {
    for (const input of CORPUS) {
      const once = sanitizeRichText(input);
      assert.equal(sanitizeRichText(once), once, JSON.stringify(input));
    }
  });

  test("every value the previous sanitizer stored comes out unchanged", () => {
    for (const input of CORPUS) {
      const stored = legacySanitize(input);
      assert.equal(sanitizeRichText(stored), stored, JSON.stringify(input));
    }
  });

  test("text already escaped twice is neither repaired nor escaped again", () => {
    const twice = "<p>We&amp;#39;re open &amp;amp; ready</p>";
    assert.equal(sanitizeRichText(twice), twice);
    // What the previous release made of it at each further save, for contrast.
    assert.equal(legacySanitize(twice), "<p>We&amp;amp;#39;re open &amp;amp;amp; ready</p>");
  });

  test("a reference is decoded once: text written to show a reference keeps showing it", () => {
    assert.equal(decodeReferences("&amp;#39;"), "&#39;");
    assert.equal(decodeReferences("&amp;lt;"), "&lt;");
    assert.equal(sanitizeRichText("<p>Type &amp;lt; to get &lt;</p>"), "<p>Type &amp;lt; to get &lt;</p>");
  });
});

describe("29 · what a reference becomes", () => {
  test("named, decimal and hex references decode to their characters, then the five are escaped", () => {
    assert.equal(sanitizeRichText("&mdash;&hellip;&rsquo;&copy;"), "\u2014\u2026\u2019\u00a9");
    assert.equal(sanitizeRichText("&#60;b&#62; &#x3C;i&#x3e;"), "&lt;b&gt; &lt;i&gt;");
    assert.equal(sanitizeRichText("&apos;&#x27;&#39;"), "&#39;&#39;&#39;");
    assert.equal(sanitizeRichText("a&nbsp;b"), "a\u00a0b");
  });

  test("a reference it does not know stays as written, escaped like any text", () => {
    assert.equal(sanitizeRichText("&unknown; &constructor; &toString; &__proto__;"), "&amp;unknown; &amp;constructor; &amp;toString; &amp;__proto__;");
    assert.equal(sanitizeRichText("AT&T and R&D;"), "AT&amp;T and R&amp;D;");
  });

  test("numbers a browser would not show as themselves", () => {
    assert.equal(decodeReferences("&#0;&#xD800;&#x110000;"), "\ufffd\ufffd\ufffd");
    assert.equal(decodeReferences("&#146;&#150;&#128;"), "\u2019\u2013\u20ac");
  });

  test("a decoded angle bracket is text, never a tag", () => {
    assert.equal(sanitizeRichText("&lt;script&gt;alert(1)&lt;/script&gt;"), "&lt;script&gt;alert(1)&lt;/script&gt;");
    assert.equal(sanitizeRichText("&#60;img src=x onerror=alert(1)&#62;"), "&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("29 · a link inside rich text is checked as the browser reads it", () => {
  const link = (href: string) => sanitizeRichText(`<a href="${href}">x</a>`);

  test("site paths, https, mailto, tel and fragments keep their link", () => {
    assert.equal(link("/contact"), '<a href="/contact">x</a>');
    assert.equal(link(" /contact "), '<a href="/contact">x</a>');
    assert.equal(link("/a?x=1&amp;y=2"), '<a href="/a?x=1&amp;y=2">x</a>');
    assert.equal(link("/a?x=1&y=2"), '<a href="/a?x=1&amp;y=2">x</a>');
    assert.equal(link("https://example.com/"), '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">x</a>');
    assert.equal(link("mailto:a"), '<a href="mailto:a">x</a>');
    assert.equal(link("tel:+1"), '<a href="tel:+1">x</a>');
    assert.equal(link("#faq"), '<a href="#faq">x</a>');
  });

  test("every address that would leave the site or run script loses its link and keeps its text", () => {
    for (const href of [
      "javascript:alert(1)",
      "java&#115;cript:alert(1)",
      "&#106;avascript:alert(1)",
      "javascript&colon;alert(1)",
      "//evil.example",
      "/&sol;evil.example",
      "&sol;/evil.example",
      "/\\evil.example",
      "/&bsol;evil.example",
      "/&#92;evil.example",
      "/&Tab;/evil.example",
      "/&#9;/evil.example",
      "/&NewLine;/evil.example",
      "/&#13;/evil.example",
      "data:text/html,x",
      "",
    ]) {
      assert.equal(link(href), "x", href);
    }
  });

  test("an address cannot break out of its attribute", () => {
    assert.equal(sanitizeRichText(`<a href='/x"onmouseover=alert(1)'>x</a>`), '<a href="/x&quot;onmouseover=alert(1)">x</a>');
    assert.equal(sanitizeRichText(`<a href="/x" onclick="alert(1)">x</a>`), '<a href="/x">x</a>');
  });
});

describe("29 · sanitizeHref and toPlainText", () => {
  test("a link field refuses /\\host and an address with a tab or line break, as well as //host", () => {
    for (const href of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "javascript:alert(1)", "/a\u0000b"]) {
      assert.equal(sanitizeHref(href), "", JSON.stringify(href));
    }
    for (const href of ["/contact", "/a?x=1&y=2", "https://example.com", "mailto:a", "tel:+1", "#top"]) {
      assert.equal(sanitizeHref(href), href);
    }
    assert.equal(sanitizeHref("  /contact  "), "/contact");
  });

  test("toPlainText reads each reference once", () => {
    assert.equal(toPlainText("<p>We&#39;re open &amp; ready</p>"), "We're open & ready");
    assert.equal(toPlainText("<p>Type &amp;lt; for &lt;</p>"), "Type &lt; for <");
    assert.equal(toPlainText("a&nbsp;b"), "a b");
  });
});

describe("29 · the output's shape, on a seeded random sample", () => {
  // A small deterministic generator, so a failure names an input that can be replayed.
  function random(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }
  const PIECES = [
    "<p>", "</p>", "<b>", "</b>", "<i>", "</em>", "<br>", "<br/>", "<ul>", "<li>", "</li>", "</ul>", "<h3>", "</h4>",
    '<a href="', '">', "</a>", "<a href='", "'>", "<a href=", ">", "<script>", "</script>", "<img src=x onerror=y>",
    "&", "&amp;", "&amp;amp;", "&#39;", "&#x27;", "&lt;", "&gt;", "&quot;", "&sol;", "&bsol;", "&Tab;", "&nbsp;",
    "&constructor;", "&#0;", "&#9;", "&#146;", "&foo;", ";", "#", "/", "\\", "//", "javascript:", "https://e.x/",
    "mailto:", "tel:", " ", "\t", "\n", "'", '"', "=", "x", "text", "تأشيرة",
  ];
  const TAG = /^<\/?(p|br|strong|em|u|h3|h4|ul|ol|li|a|blockquote)( href="[^"<>]*"( target="_blank" rel="noopener noreferrer")?)?>$/;

  test("5 000 random inputs: idempotent, allowed tags only, and every & starts one of the five references", () => {
    const next = random(29);
    for (let run = 0; run < 5000; run += 1) {
      const length = 1 + Math.floor(next() * 24);
      let input = "";
      for (let index = 0; index < length; index += 1) input += PIECES[Math.floor(next() * PIECES.length)];
      const once = sanitizeRichText(input);
      assert.equal(sanitizeRichText(once), once, `not idempotent: ${JSON.stringify(input)}`);
      for (const tag of once.match(/<[^>]*>/g) ?? []) assert.match(tag, TAG, `tag ${tag} from ${JSON.stringify(input)}`);
      const text = once.replace(/<[^>]*>/g, "");
      assert.ok(!/[<>]/.test(text), `a bare angle bracket from ${JSON.stringify(input)}`);
      assert.ok(!/&(?!(amp|lt|gt|quot|#39);)/.test(once), `a bare & from ${JSON.stringify(input)}`);
      for (const [, href] of once.matchAll(/ href="([^"]*)"/g)) {
        const browser = decodeReferences(href!);
        assert.ok(!/^(\/[/\\]|[a-z]+:)/i.test(browser) || /^(https?:\/\/|mailto:|tel:)/i.test(browser), `href ${browser}`);
      }
    }
  });
});

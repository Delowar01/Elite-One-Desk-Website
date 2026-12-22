/**
 * Batch 19B · the evidence behind each dependency-advisory decision, kept true.
 *
 * `npm audit` on the release candidate still lists three HIGH advisories after
 * the sharp upgrade (see `media-pipeline.test.ts` for that one). None is fixed
 * by a version bump in this release, and each decision rests on a fact about
 * this codebase rather than on the label — so the facts are checked here, and a
 * change that would make an advisory reachable fails `npm test` instead of
 * slipping past a reviewer:
 *
 * - drizzle-orm < 0.45.2 (GHSA-gpj5-g38j-94v9): identifiers are escaped wrongly,
 *   which matters only when a request can choose one — `sql.identifier()`,
 *   `.as()`, a CTE name, a dynamic column or alias. Every identifier here comes
 *   from the schema in code. NOT EXPLOITABLE IN THIS DEPLOYMENT.
 * - postcss <= 8.5.22, Next's own copy (GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849):
 *   reads files named by a stylesheet's sourceMappingURL — a stylesheet an
 *   attacker would have to supply. PostCSS only ever runs in `next build`, on
 *   the repository's own CSS; the application stores no CSS at all (styles are
 *   tokens). BUILD/DEV ONLY. Fixing it needs Next 16, a framework migration —
 *   which Batch 27 made: Next 16.3.8 carries postcss 8.5.23, past both.
 * - brace-expansion (GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p): a CPU/stack DoS
 *   on a crafted brace pattern, reached through minimatch in ESLint and the
 *   TypeScript tooling, on the repository's own globs. BUILD/DEV ONLY.
 *
 * docs/release/visual-editor-v1-rc.md records each decision in full.
 *
 * Batch 23 upgraded drizzle-orm to 0.45.2, the release that fixes
 * GHSA-gpj5-g38j-94v9, and moved both copies of brace-expansion to their
 * patched releases (1.1.21, 5.0.12) inside the ranges their parents already
 * declare. The rules above still hold — they are how the code stays safe on
 * the next advisory too — and the versions are now held as well, so a lockfile
 * that drifts back fails here. Two advisories have no safe fix: braces
 * (GHSA-vfj7-8cjw-p6xm, no patched release at all) and the esbuild under
 * drizzle-kit (GHSA-67mh-4wv8-2f99); what keeps each out of the running
 * application is checked too. docs/release/dependency-advisories-batch-23.md
 * classifies every advisory `npm audit` reports today.
 */
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { REPO_ROOT } from "./helpers/env";

/** Every source file under `dir`, as [repo-relative path, text]. */
function sources(dir: string, extensions = [".ts", ".tsx", ".mts"]): [string, string][] {
  const out: [string, string][] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (extensions.some((extension) => entry.endsWith(extension)))
        out.push([path.relative(REPO_ROOT, full), readFileSync(full, "utf8")]);
    }
  };
  walk(path.join(REPO_ROOT, dir));
  return out;
}

/** The lockfile's copies of a package, and a plain x.y.z comparison (Batch 23; module scope since Batch 29). */
const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8")) as {
  packages: Record<string, { version?: string }>;
};
const versionsOf = (name: string) =>
  Object.entries(lock.packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([key, entry]) => [key, entry.version ?? ""] as const);
const atLeast = (version: string, floor: string) => {
  const [a, b] = [version, floor].map((value) => value.split(".").map((part) => Number.parseInt(part, 10)));
  for (let index = 0; index < 3; index += 1) {
    if (a![index]! !== b![index]!) return a![index]! > b![index]!;
  }
  return true;
};

describe("19B · dependency advisories the release candidate keeps unreachable", () => {
  test("drizzle-orm: no identifier, alias or CTE is ever built at runtime — every name comes from the schema in code", () => {
    const offenders = sources("src").flatMap(([file, text]) =>
      [/\bsql\.identifier\(/, /\bsql\.raw\(/, /\.\$with\(/, /\bsql`[^`]*`\s*\.as\(/, /\)\s*\.as\(\s*[a-zA-Z_$]/]
        .filter((pattern) => pattern.test(text))
        .map((pattern) => `${file} ${pattern}`),
    );
    assert.deepEqual(offenders, [], "an identifier API in application code — check it can never take request input");
  });

  test("drizzle-orm: the one raw identifier outside the application is a fixed column name in a maintenance script", () => {
    const raw = sources("scripts").flatMap(([file, text]) =>
      [...text.matchAll(/sql\.raw\(([^)]*)\)/g)].map((match) => `${file}: ${match[1]}`),
    );
    for (const use of raw) assert.match(use, /^scripts\/restructure\.ts: column$/, use);
    const restructure = readFileSync(path.join(REPO_ROOT, "scripts", "restructure.ts"), "utf8");
    const loops = [...restructure.matchAll(/for \(const column of (\[[^\]]*\]) as const\)/g)].map((match) => match[1]);
    assert.ok(loops.length > 0 && loops.every((list) => list === '["published", "draft"]'), JSON.stringify(loops));
  });

  test("postcss and brace-expansion run only in the build: nothing in the application imports them", () => {
    const imports = sources("src").filter(([, text]) =>
      /from ["'](postcss|brace-expansion|minimatch)["']|require\(["'](postcss|brace-expansion|minimatch)["']\)/.test(text),
    );
    assert.deepEqual(imports.map(([file]) => file), []);
  });

  test("postcss and brace-expansion are not in the production server: the standalone runtime ships neither", () => {
    const standalone = path.join(REPO_ROOT, ".next", "standalone", "node_modules");
    assert.ok(existsSync(standalone), "no production build — run `npm run build` first");
    assert.ok(!existsSync(path.join(standalone, "brace-expansion")), "brace-expansion is in the server runtime");
    // Next carries its own postcss into the standalone tree, but only its build
    // pipeline requires it: the webpack CSS blocks, loaders and minimiser.
    const nextDist = path.join(standalone, "next", "dist");
    const requirers = sources(path.relative(REPO_ROOT, nextDist), [".js", ".cjs"])
      .filter(([, text]) => /require\(["']postcss["']\)/.test(text))
      .map(([file]) => path.relative(nextDist, path.join(REPO_ROOT, file)));
    for (const file of requirers) assert.match(file, /^(build\/webpack\/|compiled\/(postcss-|cssnano))/, file);
  });
});

describe("23 · the advisories Batch 23 fixed stay fixed", () => {
  test("drizzle-orm is at a release that escapes identifiers (GHSA-gpj5-g38j-94v9 fixed in 0.45.2)", () => {
    const found = versionsOf("drizzle-orm");
    assert.deepEqual(found.map(([key]) => key), ["node_modules/drizzle-orm"], "one drizzle-orm, at the top");
    assert.ok(atLeast(found[0]![1], "0.45.2"), `drizzle-orm ${found[0]![1]}`);
  });

  test("every brace-expansion copy is at its patched release (1.1.21 on the 1.x line, 5.0.12 on the 5.x line)", () => {
    const found = versionsOf("brace-expansion");
    assert.ok(found.length > 0);
    for (const [key, version] of found) {
      const floor = version.startsWith("1.") ? "1.1.21" : version.startsWith("5.") ? "5.0.12" : "999.0.0";
      assert.ok(atLeast(version, floor), `${key}: ${version}`);
    }
  });
});

describe("23 · the advisories with no safe fix stay out of the running application", () => {
  test("braces (GHSA-vfj7-8cjw-p6xm, no patched release) is lint tooling: nothing imports it and the server does not ship it", () => {
    // eslint-config-next > @next/eslint-plugin-next > fast-glob (pinned 3.3.1)
    // > micromatch > braces. It parses the repository's own lint globs.
    const chain = ["braces", "micromatch", "fast-glob"];
    const imports = sources("src").filter(([, text]) =>
      chain.some((name) => text.includes(`from "${name}"`) || text.includes(`require("${name}")`)),
    );
    assert.deepEqual(imports.map(([file]) => file), []);
    const standalone = path.join(REPO_ROOT, ".next", "standalone", "node_modules");
    assert.ok(existsSync(standalone), "no production build — run `npm run build` first");
    for (const name of chain) assert.ok(!existsSync(path.join(standalone, name)), `${name} is in the server runtime`);
  });

  test("the old esbuild under drizzle-kit (GHSA-67mh-4wv8-2f99) never runs on a server: migrations run through tsx", () => {
    const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    assert.match(manifest.scripts["db:migrate"] ?? "", /^tsx scripts\/migrate\.ts$/);
    // drizzle-kit is reached only by `db:generate`, a developer command.
    const users = Object.entries(manifest.scripts).filter(([, command]) => command.includes("drizzle-kit"));
    assert.deepEqual(users.map(([name]) => name), ["db:generate"]);
    const deploy = readFileSync(path.join(REPO_ROOT, "deploy", "deploy.sh"), "utf8");
    assert.ok(!deploy.includes("drizzle-kit") && !deploy.includes("db:generate"), "deploy.sh runs drizzle-kit");
    const standalone = path.join(REPO_ROOT, ".next", "standalone", "node_modules");
    assert.ok(!existsSync(path.join(standalone, "esbuild")), "esbuild is in the server runtime");
  });
});

describe("25 · the advisory published since Batch 24 stays out of the running application", () => {
  test("source-map-js (GHSA-68fv-2mgg-jv7q) is build tooling only: nothing imports it, and the server neither ships it nor names it", () => {
    // A crafted indexed source map stalls the event loop while it is parsed.
    // Nothing here parses a source map anybody else wrote: the application does
    // not import the package. Up to Next 15 the production server shipped it
    // all the same, because Next's own postcss — which only the build's CSS
    // pipeline runs (checked above) — required it
    // (docs/release/dependency-advisories-batch-25.md). The Next 16 server
    // carries neither (docs/release/next16-qualification-batch-27.md); the
    // advisory stays in `npm audit` for the build's postcss copies.
    const imports = sources("src").filter(([, text]) => /from ["']source-map-js["']|require\(["']source-map-js["']\)/.test(text));
    assert.deepEqual(imports.map(([file]) => file), []);
    const standalone = path.join(REPO_ROOT, ".next", "standalone");
    assert.ok(existsSync(path.join(standalone, "node_modules")), "no production build — run `npm run build` first");
    assert.ok(!existsSync(path.join(standalone, "node_modules", "source-map-js")), "source-map-js is in the server runtime");
    // Turbopack bundles packages into the server's own chunks, and a bundled
    // module keeps its package path as its name — so every file is read, the
    // chunks as well as node_modules, and the name is looked for, not a require.
    const naming: string[] = [];
    let read = 0;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const stat = lstatSync(full);
        if (stat.isDirectory()) walk(full);
        else if (stat.isFile() && /\.(c?js|mjs)$/.test(entry)) {
          read += 1;
          if (readFileSync(full, "utf8").includes("source-map-js")) naming.push(path.relative(standalone, full));
        }
      }
    };
    walk(standalone);
    // The guard on the guard: a walk that read nothing would find nothing.
    assert.ok(read > 500, `only ${read} server files read — the walk looks wrong`);
    assert.deepEqual(naming, [], "something in the server names source-map-js");
  });
});

describe("29 · the advisories Batch 29 fixed stay fixed", () => {
  // The December 2026 Next.js security release (fixed in 16.5.2 and nowhere on
  // the 16.4 line; `npm audit` did not list it when Batch 29 was made), and the
  // three advisories `npm audit --omit=dev` listed on Batch 28's lockfile.
  // docs/release/dependency-advisories-batch-29.md classifies each one.
  const one = (name: string) => {
    const found = versionsOf(name);
    assert.deepEqual(found.map(([key]) => key), [`node_modules/${name}`], `one ${name}, at the top`);
    return found[0]![1];
  };

  test("next is at a release with the December 2026 security fixes (16.5.2 or later)", () => {
    const version = one("next");
    assert.ok(atLeast(version, "16.5.2"), `next ${version}`);
    for (const [key, found] of versionsOf("eslint-config-next")) assert.equal(found, version, key);
  });

  test("zod is past GHSA-mrhx-c7xc-m3w5 (fixed in 4.6.6)", () => {
    const version = one("zod");
    assert.ok(atLeast(version, "4.6.6"), `zod ${version}`);
  });

  test("source-map-js is past GHSA-68fv-2mgg-jv7q (fixed in 1.2.2)", () => {
    for (const [key, version] of versionsOf("source-map-js")) assert.ok(atLeast(version, "1.2.2"), `${key}: ${version}`);
  });

  test("semver on the 7.x line, which sharp ships to the server, is past GHSA-rfgr-cjwv-66j6 (fixed in 7.8.6)", () => {
    const seven = versionsOf("semver").filter(([, version]) => version.startsWith("7."));
    assert.ok(seven.length > 0);
    for (const [key, version] of seven) assert.ok(atLeast(version, "7.8.6"), `${key}: ${version}`);
    // The 6.x copies (fixed only in 6.3.2) are lint and build tooling: each is a dev entry.
    const older = versionsOf("semver").filter(([, version]) => !version.startsWith("7."));
    const shipped = older.filter(([key]) => !(lock.packages[key] as { dev?: boolean }).dev);
    assert.deepEqual(shipped, [], "a semver copy before 7.x is not dev-only");
  });

  test("cross-spawn is past GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f (all fixed in 7.1.1)", () => {
    // Windows-only and dev-only (through ESLint), accepted on 5 Dec as not reachable; Batch 29 takes the fix anyway,
    // because the development machines are Windows.
    const copies = versionsOf("cross-spawn");
    assert.ok(copies.length > 0);
    for (const [key, version] of copies) assert.ok(atLeast(version, "7.1.1"), `${key}: ${version}`);
  });
});

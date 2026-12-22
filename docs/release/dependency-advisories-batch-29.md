# Dependency advisories: Batch 29 security update

**Status: development record, not a release approval.** This document does not authorize a production deployment. Each deploy needs its own Owner lines.

Batch 29 starts from `31da547`. The application code is that of release `83e76b9` (Batch 28, Next.js 16.4.5).

It carries out the Owner's Batch 28 decision SEC-OD3: a follow-up Next.js upgrade after the 15 December 2026 Next.js security release. It also clears the three advisories `npm audit --omit=dev` listed on Batch 28's lockfile.

## Changes

| Package | Before | After | Why |
|---|---|---|---|
| `next` | 16.4.5 | **16.5.3** | the 15 Dec release: 8 advisories, all ≥ 16.0.0 ≤ 16.5.1, fixed only in 16.5.2 (no 16.4.x backport); 16.5.3 is bug fixes on top |
| `eslint-config-next` | 16.4.5 | 16.5.3 | kept in step with `next` |
| `sharp` | 0.35.5 | 0.35.6 | Next 16.5 asks for it; brings `semver` 7.8.6 |
| `zod` | 4.6.2 (range `^4.0.0`) | 4.6.7 (range `^4.6.7`) | GHSA-mrhx-c7xc-m3w5, fixed in 4.6.6 (Batch 28 SEC-OD1) |
| `semver` (top level, shipped by sharp) | 7.8.5 | 7.8.6 | GHSA-rfgr-cjwv-66j6, fixed in 7.8.6 |
| `source-map-js` (build only) | 1.2.1 | 1.3.0 | GHSA-68fv-2mgg-jv7q, fixed in 1.2.2 |

### Lockfile changes

- **44 entries change version.** That includes the platform builds of `@next/swc-*`, `@img/sharp-*` and `@img/sharp-libvips-*`, plus `@swc/helpers` 0.5.24 and `fastq` 1.20.5.
- **12 are added:** `@next/safe-image-optimization` 0.0.5 and its platform builds, now a dependency of `next`.
  - The standalone server does not ship it.
  - The site serves pictures unoptimized (`images.unoptimized: true`), so it never loads.
- **None is removed.**

### Media route

The media route now exports HEAD (see below).

## Counts (`npm audit`, 2026-12-22)

| Tree | Before (Batch 28 lockfile) | After |
|---|---|---|
| Production (`--omit=dev`) | 3: zod high, source-map-js high, semver moderate | **0** |
| Full | 15: 1 critical, 2 high, 12 moderate | after the first commit: 13 (1 critical, 0 high, 12 moderate); after the qualification fixes: **12 (0 critical, 0 high, 12 moderate)** |

`npm audit` counts each package once, at its worst advisory. So "0 high" beside "1 critical" hid two High advisories inside the one critical package, `cross-spawn`.

**`cross-spawn` 7.0.6 → 7.1.2** (the qualification fixes, lockfile only):
- The three advisories it clears are GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh (high) and GHSA-w3gc-668g-rf8f (high). All three are Windows-only, and they reach this project only through ESLint, a dev dependency.
- On 5 Dec the Owner accepted all three, by name, as not reachable (Website record of 5 Dec, R5). Today's audit matched that classification point by point: same version, same path, dev-only.
- The fix is taken anyway, because the development machines run Windows.
- 7.1.2 is inside ESLint's own range, and its dependencies are unchanged, so exactly one lockfile entry changes. `tests/dependency-advisories.test.ts` holds the floor (7.1.1).

Next.js bundles an older copy of `cross-spawn` of its own (`next/dist/compiled/cross-spawn`). `npm audit` cannot see it. Only Next's package-install and TypeScript-CLI helpers use it, never the request path, and the advisories need Windows. It is not reachable on the Linux server. Only a Next release can change it.

What remains is development tooling only:

- **`minimatch` 10.2.6, through typescript-eslint:** GHSA-c859 (accepted on 5 Dec) and GHSA-g3hv (moderate; no recorded acceptance names it). Both apply to lint-time globbing over the repository's own files, with no outside input, so the same not-reachable classification applies. Refreshing typescript-eslint to 8.73 or later would clear both, but it moves about ten lint packages and adds one; that is left for a later batch.
- **`esbuild` through `drizzle-kit`:** accepted since Batch 23. No non-breaking fix exists.
- **Dev copies of `semver` 6.3.1:** Babel and ESLint plugins. They are marked dev in the lockfile, and the test checks that they stay that way.

Evidence:
- `docs/release/evidence/batch-29-npm-audit-2026-12-22.json` (after the first commit, before the `cross-spawn` fix)
- `docs/release/evidence/batch-29-npm-audit-after-cross-spawn-2026-12-22.json` (the full tree after it)
- `docs/release/evidence/batch-29-npm-audit-omit-dev-2026-12-22.json`

The versions are held by the `29 ·` block of `tests/dependency-advisories.test.ts`.

## The 15 December 2026 Next.js advisories on this site

`npm audit` did not list any of these on 2026-12-22. The source is the Next.js security release and its GitHub advisories.

| Advisory (short id) | Severity | Reachable here? |
|---|---|---|
| GHSA-4f2j: Server Action redirect chain | high | No. It affects Vercel-hosted sites only, and this site is self-hosted |
| GHSA-rq6j: unsafe `distDir` | high | No. `distDir` is not set |
| GHSA-88fg-wmqf-r2vf: HEAD on a streaming GET route handler | high | **Yes, in part.** `/media/[...path]` streams a file and is reached in production. The stream is a finite file that waits for its reader, so the unbounded case looks unlikely. Fixed in 16.5.2, and HEAD now has its own export. See below |
| GHSA-8887, GHSA-7v27: image optimizer | high | No. `images.unoptimized: true`, so `/_next/image` answers 404 |
| GHSA-v7pf: Link prefetch XSS | medium | Low. Public link targets come only from admin-written content, and pages carry a nonce CSP |
| GHSA-v3w4: middleware query-parameter authorization bypass | medium | No. The middleware only sets cache headers; admin access is checked in the admin layout |
| GHSA-ccxq: Turbopack font fetching | medium | No. `next/font/google` is not used, and it is build time only |

### The media route and HEAD

- **Before:** `src/app/media/[...path]/route.ts` exported only GET, so Next answered a HEAD by running GET and discarding a stream it had opened on the file.
- **After:** HEAD is now its own export. It finds the file exactly as GET does, answers with the same headers and no body, and never opens the file.
- **Production:** the route is reached in production. `deploy/nginx.conf` serves `/media/` straight off disk, but the production vhost has no `/media/` location. It sends a path it cannot find under the site's own web root to the application, as Batch 28's record of the production nginx states. Before this change, a HEAD to any picture there ran GET.

Next sends a route handler's body chunked and drops its `content-length`. It does so on GET as it did before Batch 29, and on HEAD alike. The header set in the handler is therefore not sent. That is unchanged behaviour and not part of this change.

`tests/media-head.test.ts` (new) checks the following against a production build:
- HEAD carries GET's headers and no body;
- 64 HEADs at once all answer, and the server still sends the whole 24 MiB file;
- a missing name is a bodiless 404.

## What has been run, and what has not

### Run on the Windows workstation, 2026-12-22 (Node 22.22.2, npm 10.9.7)

- **`npm run typecheck`:** passes.
- **`npm run lint`:** 0 errors and 40 warnings, the count recorded after Batch 28 (the warnings were not compared one by one).
- **`npm run build`, with CI's unreachable `DATABASE_URL`:** passes on Next.js 16.5.3 (Turbopack).
- **A manual check against that build's standalone server, with a 24 MiB file** (the same checks as the new test, by hand):
  - HEAD gave 200 with an empty body and GET's headers;
  - 64 parallel HEADs all gave 200;
  - GET then sent all 25 165 824 bytes;
  - a missing name gave 404, and an encoded traversal gave 404.
- **`tests/dependency-advisories.test.ts`:** 11 of 13 pass, including all 4 new `29 ·` checks.
  - Two older checks fail on Windows only. They match paths written with `/`, and Windows gives `\`.
  - These are the drizzle `sql.raw` check and the postcss requirers check. Neither is touched by this change.

### Not yet run

The full gate needs PostgreSQL 16 and the Linux harness, so it has to run on GitHub CI or the shared Linux lab VM (Owner approval needed). It covers:
- the tracked suite, including `media-head.test.ts`;
- the browser and stress suites, with the editor "Ready" checks and the `optimisticRouting: false` prefetch probe;
- the self-proxy race;
- the standalone artifact checks.

None of these is claimed as passed here.

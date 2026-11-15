# Next.js 16 self-proxy race — Batch 28 correction

**Status: qualification record, not a release approval.** This document does
not authorize a production deployment. This correction:

- did not access the VPS or the production database;
- ran no production migration;
- did not change `deploy/previous-release` (still `902a0e6`);
- created no tag.

Nothing was pushed or merged. The branch exists only in the review sandbox's
local clone.

| | |
|---|---|
| Start | `7268e8e`, which is `origin/main`. Read with `git ls-remote`, read-only: on 13 November 2026 at 06:19:59 UTC (output not saved), and again on 15 November at 12:19:57 UTC (`results/origin/ls-remote-2026-11-15.txt`). Neither Batch 28 branch exists on `origin` |
| Branch | `batch-28c-self-proxy-fix` (local only) |
| Commits on `7268e8e` | `23e3ea8` Next.js 16.4.5, the Batch 28 dependency commit, rebuilt (§0) → `fa3a0c8` the correction (§3) → `b84d632` its review follow-up: a comment and the test (§3) → this record |
| Changed files, `7268e8e` → this record | `package.json`, `package-lock.json` (Batch 28's dependency change); `src/middleware.ts` (+27); `tests/self-proxy.test.ts` (new, 255 lines); `tests/README.md` (+2/−1); this record (new). Nothing under `public/`, `scripts/`, `deploy/` (`deploy.sh` blob `a8590ac4`, sha256 `38d62c8a…`, Batch 28's), `drizzle/` (no migration) or `.github/` (CI) changed |
| Production baseline | `902a0e6` (`deploy/previous-release`, unchanged), Next.js 15.5.25 |
| Dependencies | none changed by the correction. `package.json` and `package-lock.json` are byte-identical to `23e3ea8`. The lock's sha256 is `780096b0d0bddc8d33d785ba5ba0687f7e608c6d6fbad10b74cc829d17c6ecbc` |
| Outcome | REL-OD1's race is found, fixed and measured. The fix is one header on the English rewrite: `connection: close` on its hop. Node 22.22.0, six timed forms: **7 failures in 432 requests before, 0 after**. Every failure was on a reused pooled hop connection (error code `ECONNRESET`: five logged `read ECONNRESET`, two `socket hang up`), and no hop connection was pooled after. Node 22.23.4: 5 of 144 before, 0 of 144 after. The regression test fails before and passes after. The Batch 28 qualification was rerun (§5); the exceptions are listed there |

Batch 28 found REL-OD1 but did not fix it (its report, "the one finding").
The fix needed an application change and its own qualification. This record
is that qualification. It changes one thing: how the English rewrite's hop to
the server's own port is connected.

§0 provenance, §1 the cause, §2 reproduction and the regression test, §3 the
correction, its review and the alternatives, §4 what changes on the wire, §5
the requalification, §6 security and the lockfile, §7 environment, §8 the
rollback baseline, §9 what is not settled.

## 0. Provenance: the candidate was rebuilt

The sandbox that produced Batch 28's candidate `04582a7` was reclaimed before
this correction started. `04582a7` and its parent `9c8eb5a` were never pushed.
They exist only in the owner's `B28-candidate.bundle` (sha256 `fdc6dfc9…`).
This correction rebuilt the dependency commit on `7268e8e` with one
`npm install` of `next@16.4.5` and `eslint-config-next@16.4.5`, from an empty
cache, on Node 22.22.0 and npm 10.9.4.

- **Tree.** `23e3ea8`'s tree is `bad4b024e67dcb6e665fd97039c47d9ded9e504b`.
  It matches the tree prefix Batch 28's report gives for `9c8eb5a`
  (`bad4b024e67d`), and the owner can confirm the full id from the bundle with
  `git rev-parse 9c8eb5a^{tree}`. The commit ids differ, because the author
  date and the message differ.
- **Lockfile.** Its sha256 starts with `780096b0`, the prefix Batch 28's report
  gives. One shortcut tried first, `npm install --package-lock-only`, gave a
  different lock (`f9bb7141…`, with six extra
  `@tailwindcss/oxide-wasm32-wasi` entries) and was discarded. That lock was not
  kept; its hash and entry count are as read.
- **Not on this branch: Batch 28's record,**
  `docs/release/next16-security-batch-28.md` (sha256 `1e0e5c06…`, in
  `04582a7`). It could not be recovered here.
  - Every figure below comes from this correction, not from Batch 28's
    record. Most were measured. The rest were read, not measured:
    - from Next's, Node's and http-proxy's code, wherever a source file and
      line are cited;
    - from `deploy/nginx.conf`;
    - from the npm registry and the advisory pages (§6).

    §9 lists the read-only conclusions. A figure attributed to Batch 28 is
    from Batch 28's report.
  - Under carrier (a), the repository lacks Batch 28's own record, which
    holds:
    - the assessment of the seven 3 November advisories;
    - the nginx B-1 reconciliation;
    - the `/media/` `Content-Length` change;
    - the SVG CSP observation.

    These stay in the owner's bundle and report.
- **`04582a7` as it stands carries the race**, and it is superseded by either
  carrier.
- **There are two ways to carry the correction.** The owner chooses (the
  Revision 3 addendum lists the decision):
  - **(a)** this branch as it stands: four commits on `7268e8e`.
  - **(b)** `fa3a0c8`, `b84d632` and this record replayed onto `04582a7` from
    the bundle: five commits on `7268e8e`, on a new branch whose bundle has
    the same prerequisite, `7268e8e`. This record's header, §0, §8 and §9
    must then be amended to describe that branch: every place that calls
    `23e3ea8`, `fa3a0c8` or `b84d632` a commit of this branch. §2–§6 keep
    those ids, because they are the commits measured. That makes a new SHA,
    and it needs the full gate rerun on that exact SHA.

## 1. The cause

Every English address is served by a rewrite. The middleware rewrites
`/about` onto the internal `/en/about` (`src/middleware.ts`). It writes the
destination as an absolute URL on the server's own port,
`http://127.0.0.1:${PORT}/en/about`, because the public request may have
arrived as HTTPS while the port serves plain HTTP. On Next.js 16.4.5, step by
step:

1. **The destination is renamed.** `server/web/adapter.js` L354–367 re-parses
   the rewrite as a `NextURL`. Its parser (`server/web/next-url.js` L15–18,
   `REGEX_LOCALHOST_HOSTNAME`) renames any `127.x.x.x`, `[::1]` or
   `localhost` host to `localhost`. The header leaves the middleware as
   `http://localhost:PORT/en/about`.
2. **The destination no longer matches the server's own origin.** The router
   compares the rewrite with `initUrl` (`server/lib/router-utils/resolve-routes.js`
   L116–118). `initUrl`'s host is the server's `hostname` option, which is
   `HOSTNAME`, and its protocol comes from `X-Forwarded-Proto`. `HOSTNAME` is
   `127.0.0.1` in the repository's unit file (`deploy/elite-one-desk.service`
   L22), in the PM2 file and in the test harness. `getRelativeURL` (L468–477)
   keeps a destination with a different origin absolute, and an absolute
   destination is *proxied* (`server/lib/router-server.js` L468–470,
   `proxyRequest`). So every English page is fetched back from the same server
   over HTTP.
3. **The proxy pools the hop's connection, with no idle timeout.**
   `server/lib/router-utils/proxy-request.js` L30 creates an httpxy
   `ProxyServer` with no `agent`. httpxy (`compiled/httpxy`) then uses its own
   module-level agent,
   `new Agent({keepAlive:true,maxSockets:256,maxFreeSockets:64})`, which has
   no `timeout`. The only exceptions are HTTP/2 and a `Connection` header that
   says `upgrade`: those get `agent: false`. httpxy copies the incoming
   request's headers onto the hop, `Connection` included.
4. **The server closes idle connections on its own clock.** Node 22's HTTP
   server closes an idle keep-alive connection after `keepAliveTimeout`
   (5,000 ms) plus `keepAliveTimeoutBuffer` (1,000 ms). Measured: 6 s, on Node
   22.22.0 and on 22.23.4. The standalone `server.js` takes
   `KEEP_ALIVE_TIMEOUT` from the environment if it is set.
5. **The race.** The server closes a pooled hop connection after it has been
   idle for about 6 s. A proxied request that takes that connection from the
   pool in the same moment is sent on a socket the server is closing. It fails
   with `Failed to proxy http://localhost:PORT/en/… Error: read ECONNRESET`
   (or `… Error: socket hang up`), and the visitor gets a 500. A reload
   succeeds.

Whether a hop is pooled depends on the `Connection` header that reaches Next:

- `keep-alive` (HTTP/1.1's default) pools.
- `close` leaves nothing in the pool. nginx's default upstream (HTTP/1.0)
  sends this.
- `upgrade` does not pool.

**Releases compared:**

- **16.4.1.** Batch 28 measured the same race on 16.4.1 and 16.4.5:
  `proxy-request.js` and httpxy are byte-identical in the two.
- **16.4.6.** Read here from its npm tarball:
  - `proxy-request.js`, httpxy, `resolve-routes.js`, `adapter.js` and
    `next-url.js` are byte-identical to 16.4.5's;
  - `router-server.js` differs only in its version string (§6).
- **15.5.25 (production).** It proxies the same rewrite through http-proxy
  with no agent, which sets `Connection: close` on every hop that is not an
  upgrade. The code is
  `if(!e.agent){if(typeof e.headers.connection!=="string"||!i.test(e.headers.connection)){e.headers.connection="close"}}`,
  where `i` matches `upgrade`, in its `compiled/http-proxy`; this was read
  from code. So production has no pool and no race.

The race came with Next 16. It is in `7268e8e` as much as in the candidate.

## 2. Reproduction, and the regression test

**The probe** is scratch code, outside the repository. It starts the tree's own
production build with the repository's harness (`tests/helpers/server.ts`:
standalone, `NODE_ENV=production`, `HOSTNAME=127.0.0.1`, a fresh fixture
database). It also loads a network-diagnostic preload that records every
server connection and every hop. It then sends `/about` requests spaced
across the server's 6 s close, in these forms:

- **Plain forms:** 72 requests; gap *i* = 5,960 + 2·(*i* mod 36) ms.
- **Mixed forms:** 36 pairs. A direct request goes straight to Next, then one
  gap, then a public request through nginx, then a 1.5 s pause. So only the
  public half of each pair is timed on the close.
- **Through nginx:** nginx 1.24.0 in the operator's form
  (`location @reverse_proxy { proxy_pass http://127.0.0.1:PORT; }`), with the
  upstream lines named in the table. No form has an `upstream { keepalive … }`
  block, so nginx opened a new connection to Next for every request. What
  reaches Next, and so whether the hop pools, is decided by the headers alone.
- **Storm:** 8 clients × 40 requests straight to Next, with random
  5,900–6,100 ms gaps.

| Form (what reaches Next) | `23e3ea8` failed | pooled hops | correction failed | pooled hops |
|---|---|---|---|---|
| direct (HTTP/1.1 keep-alive) | **3/72** | 34 | 0/72 | 0 |
| nginx `proxy_pass` only (HTTP/1.0 close) | 0/72 | 1 | 0/72 | 0 |
| nginx with `Connection "upgrade"` | 0/72 | 0 | 0/72 | 0 |
| nginx with HTTP/1.1, `Connection ""` (the headers `deploy/nginx.conf` sends; no upstream `keepalive`) | **3/72** | 34 | 0/72 | 0 |
| nginx `proxy_pass` only, each one gap after a direct request | **1/36** public, 0/36 direct | 17 | 0/36, 0/36 | 0 |
| nginx `upgrade`, the same | 0/36 public, 0/36 direct | 0 | 0/36, 0/36 | 0 |
| **six timed forms** | **7 in 432 requests** (360 timed on the close) | | **0 in 432** | **0** |
| storm, 8 clients | 0/320 | 320 | 0/320 | 0 |
| Node **22.23.4**: direct | **2/72** | 33 | 0/72 | 0 |
| Node **22.23.4**: `Connection ""` | **3/72** | 31 | 0/72 | 0 |

- **Failures before.** Every one was on a reused pooled hop socket, with error
  code `ECONNRESET` and one `Failed to proxy` line.
  - On 22.22.0, five logged `read ECONNRESET` and two `socket hang up` (the
    third failure in each of the direct and `Connection ""` forms).
  - On 22.23.4, all five logged `read ECONNRESET`.
- **After.** Every hop left with `Connection: close` (the hop's own request
  header, read by the preload on the server side), and no hop socket was ever
  reused.
- **Builds.** The "correction" columns are `fa3a0c8`'s build. Its compiled
  middleware is byte-identical to `b84d632`'s (§3).
- **Runs.**

  | Node | Before | After |
  |---|---|---|
  | 22.22.0 | 01:38–02:21 UTC on `23e3ea8` | 02:27–03:06 on `fa3a0c8`; storm rerun 03:19–03:24 |
  | 22.23.4 (same builds) | 05:45–06:00 | 06:00–06:15 |

  A container restart at about 03:07 had cut the first after-storm at 87 rows,
  0 failed; that run is kept aside, not counted. Every run had a dirty count
  of 0. Concurrent activity is disclosed in §9. During the before set's direct
  form and the first 41 s of its operator form, this session read the
  advisory sources and created a worktree. No failure coincided with either.
- **The storm.** It fails 0 times on both builds. With eight clients the pool
  is reused within 6 s, so a connection rarely sits idle long enough to be
  closed. The race needs a quiet connection, so the probe suggests that a site
  with little traffic, or one quiet page, meets it more often than a busy one.
  That was not measured with real traffic.

**The regression test.** `tests/self-proxy.test.ts` is new and runs in
`npm test`. It skips when there is no build or no Linux `/proc`. It tests the
property itself, not the timing: after an English page has been answered, the
server holds **no** connection to its own port. The server's sockets are read
from `/proc/<pid>/fd` and matched against `/proc/net/tcp` (and `tcp6` where it
exists).

Since `b84d632`, each look first proves it can see the server's sockets: the
listening socket, and a connection the test holds open to it. So a socket
table that reads empty fails the test instead of reading as "none". The test
has five cases:

1. **The middleware's contract, without a server.** English rewrites carry
   `connection: close` in `x-middleware-override-headers`. Arabic, `/media/`,
   `/admin` and the `/en/…` 301 do not.
2. **Four English pages.** After each, zero self-connections, and each answers
   `Connection: close`.
3. **Two pages in a row**, then zero.
4. **No `Connection` header at all**, as nginx sends with
   `proxy_http_version 1.1` and `Connection ""`, then zero.
5. **A client that asks to close, and an Arabic page.** The Arabic page answers
   `keep-alive`, then zero.

| Test version | on `23e3ea8`'s build | on the correction's build |
|---|---|---|
| `fa3a0c8` (4 cases) | **3 failed**, 1 passed: 1 self-connection where 0 was expected; `keep-alive` where `close` was expected | 4 of 4 passed |
| `b84d632` (5 cases) | **4 failed**, 1 passed: the same readings; the positive control passed, so the readings are real | 5 of 5 passed |

The case for a client that asks to close passes on both builds: such a client
never left a pooled hop.

## 3. The correction, its review, and the alternatives

**Chosen (A): the hop gets a connection of its own.** `src/middleware.ts`
adds one line to the English rewrite only, beside the existing rewrite
marker:

```ts
requestHeaders.set("connection", "close");
```

- Next applies the middleware's request-header override to the incoming
  request (`resolve-routes.js` L415–440), and httpxy copies those headers onto
  the hop.
- So the hop says `Connection: close`, and this server answers it with
  `close` and closes it.
- Node's client then destroys the socket instead of returning it to httpxy's
  pool. The hop still goes through httpxy's agent; it stays out of the pool
  because of the answer's `close`.
- Nothing is pooled, so nothing can go stale. This is what Next 15's
  http-proxy did for every rewrite that was not an upgrade.

`fa3a0c8` adds the statement and its comment to `src/middleware.ts` (+20
lines), `tests/self-proxy.test.ts`, and one row in `tests/README.md`. There
is no other code change and no dependency change.

**Review, round 1** (the fix and the test). An independent read-only review
covered four lenses (proxy mechanics, behaviour preservation, the test,
security), with two skeptics per finding. It returned 22 findings and refuted
none; the findings and verdicts are in
`results/reviews/review-1-findings.json`.

- **Confirmed, no defect:**
  - no remaining path to a pooled hop;
  - the internal-rewrite case is inert;
  - redirects, Arabic, skipped prefixes, assets, `/media/`, SEO and CSP
    headers, the editor canvas and dev mode are unchanged;
  - no smuggling, header-injection, client-influence, marker, CSP or log-leak
    path.
- **Applied in `b84d632`, which changes no code:**
  - **The comment.** It now states the mechanism. It says the guarantee holds
    while this rewrite is the only request proxied to the server's own port.
    The old wording, "as behind nginx's default upstream", implied that
    nothing changes for this repository's own `deploy/nginx.conf`, which uses
    a keep-alive upstream; the comment now says what it costs there (§4).
  - **The test.** It gained the positive control, the `Connection` assertions
    and the no-header case. `tests/README.md` lists port 3481.
  - **The compiled output is unchanged.** `b84d632`'s compiled middleware
    chunk is byte-identical to `fa3a0c8`'s (same name, same sha256). Only its
    source map differs, plus the build-specific values in
    `middleware-manifest.json`. That file is equal outside its `env` block,
    and the `env` block has the same names with 5 per-build values
    (`results/extra/manifest-compare.txt`; the values are not printed). So
    the measurements of §2 and §5 on `fa3a0c8`'s build stand for `b84d632`.
- **Recorded, not changed:**
  - **Upgrade requests** (§4).
  - **httpxy's 256-socket cap** is unchanged from the base.
  - **A future Next version** could filter `connection` out of the override
    headers. The integration cases would then fail; the unit case alone would
    not.
  - **The harness** leaves a server running if it never becomes ready. This
    is pre-existing and shared by every server test.
  - **nginx to Node.** Behind a keep-alive upstream, the same kind of
    idle-close race exists on the nginx-to-Node connection, for requests that
    keep their pooled upstream connection (Arabic pages, `/api/enquiries`).
    This is pre-existing, and outside this change, which only reduces how many
    such connections exist. The operator's site file uses no upstream
    keep-alive.

**Review, round 2** (this record and the Revision 3 addendum). It used four
lenses (numbers, technical claims, consistency, compliance), two skeptics per
finding, and a completeness critic. It returned 57 findings. 4 were refuted
by both skeptics and 1 by one of the two, and the critic added 17. The confirmed ones are applied in this text,
as are three checks that had not been rerun: the A/B, the build comparison
and the static file names (§5). The findings and verdicts are in
`results/reviews/review-2-findings.json`.

**Review, round 3.** Three checkers verified that round 2's findings were
fixed, re-checked the new figures, and checked compliance, with two skeptics
per finding. It returned 29 findings, all about wording, labelling or
evidence and none about the fix: 27 are applied here, and 2 were refuted by
both skeptics. They are in
`results/reviews/review-3-findings.json`. Each `results/reviews/` file holds
only the findings and verdicts.

**Considered and not chosen:**

| | What it is | Measured | Why not |
|---|---|---|---|
| **B** | `skipProxyUrlNormalize: true` in `next.config.ts` (scratch copy) | 0 hops: the rewrite stays internal | The middleware then runs once, not twice. `request.url` and `nextUrl` change meaning in it, and the REWRITE_MARKER logic exists for the second pass. Next also sends rewritten-path headers to the client router. It is a broader behaviour change, needing its own qualification of routing, CSP nonces and the client router |
| C | `HOSTNAME=localhost` | §4: for a plain-HTTP request the origins match, and nothing is proxied | A production setting, outside this change, and it changes the address the server listens on. Read from code, not measured: behind an nginx that sends `X-Forwarded-Proto: https`, as `deploy/nginx.conf` does, `initUrl` is `https://localhost:PORT` while the rewrite is `http://…`, so the request is still proxied |
| D | a larger `KEEP_ALIVE_TIMEOUT` | not run | A production setting. It moves the window and does not close it: the pool has no timeout at all |
| E | an idle timeout or a retry on httpxy's agent | — | Not configurable in 16.4.5: no option reaches the module-level agent. Patching `node_modules` is not acceptable |
| F | rewriting with a relative destination (`request.nextUrl` with a new path) | — | The middleware's own URL is built from `fetchHostname` (`next-server.js` L1164: `127.0.0.1`), but `NextRequest` re-parses it (`spec-extension/request.js` L43–50, `next-url.js` L15–19) into `localhost:PORT`. That is still not `initUrl`'s `127.0.0.1:PORT`, so the rewrite is still proxied. The absolute form also exists for the HTTPS-behind-nginx case |

## 4. What changes on the wire

**The client's connection after an English page.** httpxy copies the hop's
answer headers onto the outer answer, `Connection` included. So an English
page now answers `Connection: close` even to a keep-alive client. Measured on
each build (`results/regression/outer-connection.txt`, and the A/B in §5):

| Request | `23e3ea8` | correction |
|---|---|---|
| `/about`, `/`, a service page, an unknown English page (404) — client keep-alive | `keep-alive` (`timeout=5`) | **`close`** |
| `/about`, `/` — client close | `close` | `close` |
| `/ar/about`, `/robots.txt`, a `/media/` rendition, `/admin` (307), `/admin/login` — keep-alive | `keep-alive` | `keep-alive` (unchanged) |
| `/en/about` (301) — keep-alive | `keep-alive` | `keep-alive` (unchanged) |

What this means for each form in front of the server:

- **The operator's site file** (`proxy_pass` only; nginx's default HTTP/1.0
  upstream). nginx already opens a new upstream connection per request, so
  nothing changes. The visitor's connection is to nginx, not to Next. In the
  A/B through nginx, every answer was the same on both builds apart from the
  sitemap's `<lastmod>` times.
- **The repository's `deploy/nginx.conf`** (`keepalive 32`,
  `proxy_http_version 1.1`, `Connection ""`). This is read from the
  configuration, not measured, because the probe's nginx forms have no
  `upstream` block. nginx cannot keep the upstream connection after an
  English page, so it opens a new one for the next request. Each English page
  then costs two loopback connections (nginx to Next, and the hop) and leaves
  TIME_WAIT entries on the server's side of both. That is a small cost on
  loopback, and it does not tie up client ephemeral ports.
- **Straight to the port**, an English page costs a new TCP connection per
  request.

This is the same as on Next 15.5.25, read from its code, not measured.
http-proxy forces `close` on the hop, and its `setConnection` passes that
back:

- for an HTTP/1.1 client it keeps the answer's own header (`close`);
- for an HTTP/1.0 client, such as nginx's default upstream, it writes the
  client's own `Connection`, or `close`.

**Shutdown.** With a pooled hop, SIGTERM on the built server waited for that
connection's 6 s close. These figures come from the harness probe, which
signals the node server itself (`results/sigterm/runs.jsonl`):

| Build | Exit after the in-flight answer (SIGTERM sent 15 ms after the request) |
|---|---|
| `23e3ea8` | 6,011, 6,013 and 6,016 ms |
| `fa3a0c8` | 12, 16 and 11 ms |
| `b84d632` (gate build) | 14, 15 and 15 ms |

The probe starts its clock when the in-flight answer arrives, so time from the
signal itself is somewhat longer; it was not recorded. Every run served the
in-flight `/services` with 200 and exited with code 143,
as Batch 28 recorded, so the `SuccessExitStatus=143` drop-in applies
unchanged. The artifact check runs the staged copy through `runuser` as
`nobody` and signals node inside it. It records the wrapper's own exit
(`code: null, signal: SIGTERM`), not node's, so its SIGTERM line is not the
exit-code evidence.

**HOSTNAME variants.** The standalone build was started once per `HOSTNAME`
form (E6 reads whether production's `.env` overrides the unit's). Six
addresses were requested, with plain HTTP and a keep-alive client
(`results/post-chain/variants/`):

| `HOSTNAME` | `23e3ea8` | correction |
|---|---|---|
| `127.0.0.1` (the unit file) | hops `keep-alive`; 1 self-connection left | hops `close`; 0 left; English answers `close` |
| `0.0.0.0`, and unset (`server.js` reads unset as `0.0.0.0`) | 3 hops, `keep-alive`; 1 left | 3 hops, `close`; 0 left |
| `localhost` | **0 hops**: for plain HTTP the origins match, and the rewrite stays internal | 0 hops, and English answers `keep-alive`: the override has no effect on the wire |

In every form and on both builds:

- the English pages answered 200 `lang="en"`;
- the Arabic page answered 200 `lang="ar"` with `keep-alive`;
- `/en/about` answered 301, with the same `Location` on both builds.

That `Location` comes from the probe's runtime `NEXT_PUBLIC_SITE_URL`
(`http://127.0.0.1:PORT`), which Next relativizes where the request's host
matches. Production's form is the site-URL control in §5.

**An upgrade request to an English address.** A WebSocket-style
`Connection: Upgrade` request was sent straight to the port, not through
nginx. The site serves no WebSocket. The operator's site file as excerpted and
`deploy/nginx.conf` set no `Upgrade` header. A form with
`proxy_set_header Upgrade $http_upgrade`, like §2's `upgrade` form, would
forward a client's; E5 shows which form production uses.

- **Before:** the hop went out as an upgrade, the inner server ended it, the
  log carried `Failed to proxy http://localhost:PORT/en/about Error: socket
  hang up`, and the client read `Internal Server Error`.
- **After:** the override's `close` replaces `Upgrade`. The hop is an ordinary
  GET, and the client reads the page (`HTTP/1.1 200 OK`), written as is onto
  the socket.

The same request to `/ar/about` is closed unanswered on both builds. Neither
build gives a working upgrade, but the "after" side no longer writes a
`Failed to proxy` line that would read as the race.

## 5. Requalification on the correction

**Where each part ran:**

- **The chain** (rows marked *c*) ran on `fa3a0c8`'s build. Its compiled
  middleware is byte-identical to `b84d632`'s (§3).
- **The gate and the later checks** (rows marked *g*) ran on `b84d632`, in a
  fresh worktree.
- **This record** changes only this file. The full gate will run again on its
  own commit, and its results, with any concurrent activity, will be in the
  batch report.
- **Conditions.** Every run used Node 22.22.0, except the race's Node 22.23.4
  cross-check. Every run used the repository's harness and Chromium 153, one
  run at a time. §9 lists what else ran at the same time
  (the two read-only reviews, two package downloads, and this session's
  reads).

**What was not run as Batch 28 ran it:**

- **Re-implemented, because Batch 28's scripts were lost with its sandbox:**
  - the race probe;
  - the SIGTERM probe;
  - the navigation walk;
  - the stream-abort pair;
  - the artifact check. Batch 28's had 51 checks, and its list is lost. This
    one has 27: the English and Arabic pages, the two `/en` 301s, a
    stylesheet, a script chunk, the favicon, a font, robots and sitemap, a
    `/media/` rendition and its share image, the admin wall and login, the
    anonymous export refusal, a 404, no self-connection after the pages, the
    release marker, the banner, and a clean server log.
- **Not rerun:**
  - E4's eight GETs, which are owner-side, from the owner's workstation; and
    the "E4 fingerprints" in the form Batch 28 defined them, whose definition
    is in the lost package. The A/B below covers the same addresses' headers
    and bytes, before and after.
  - nginx's plain-HTTP 301 to HTTPS: a server-level `if` in nginx that never
    reaches the application.

| | Suite | Result on the correction | Batch 28 (report) |
|---|---|---|---|
| *c* | The race, seven forms, plus Node 22.23.4 (§2) | 0 failures in 432 timed-form requests, 0 of 320 storm, 0 of 144 on 22.23.4; 0 pooled hops | the race: 4/72 straight to Next |
| *c*, *g* | `tests/self-proxy.test.ts` (§2) | 4/4 (`fa3a0c8`), 5/5 (`b84d632`); fails on the base | — (new) |
| *g* | **The full gate on `b84d632`** (06:23–07:26 UTC; tree clean before and after; lock sha256 unchanged) | `npm ci` + sharp rebuild, fixtures, cold build (database unreachable), lint (0 errors, the same 40 warnings), typecheck: all pass. `npm test` **2,156 of 2,156** (Batch 28's 2,151 plus the 5 new cases). Browser probes **41/41** clean, **1,568 PASS**. Stress scripts **21/21** clean, **192 PASS**. Security and compatibility set (CI's nine files): **191 of 191**, no destructive DDL; schema-compat COMPATIBLE for `902a0e6` (fresh install and its own database upgraded) and `b807663`. `npm audit`: 0 critical, 2 high (zod, source-map-js), 12 moderate | 2,151; 41/41, 1,568; 21/21, 192; 210 of 210 (this set counts 191 on `23e3ea8` too, which is Batch 28's code, so the difference is in the counting, not the code); the same audit |
| *g* | Cold build output | `23e3ea8`'s and `b84d632`'s, 81 lines each, identical apart from timings | identical to 7268e8e's |
| *g* | A/B of `23e3ea8` and `b84d632` (fresh databases, each restored from its own tree's build of the same fixture; one port; straight to the port and through nginx 1.24 in the operator's form with a document root; 37 address pairs) | Equal on status, type, cache, framing, CSP (nonce masked), robots, `Location`, the body bytes of every non-HTML answer, and for HTML pages the `<html lang>`, canonical, `hreflang` alternates and `og:image` (HTML bodies themselves differ per request, by nonce, and were not compared), except: `Connection: close` on four English answers straight to the port, as §4; and `sitemap.xml`, straight and through nginx, whose 186 differing fields are all `<lastmod>` times (180 row timestamps of the two fixture builds, 6 request times). The same stylesheet, script and font names and bytes, the `/media/` rendition (`chunked`, as Batch 28 found for 16.4.5), the share image's 404, `/admin` 307, `/admin/login` with its password field. The document-root file is served by nginx. No server error line on either side | media framing and E4 A/B identical |
| *g* | Static files | 60 under `.next/static` and 52 under `public/`: none named with "well-known", none with a dot segment | 60, none |
| *g* | `deploy.sh` | blob `a8590ac4`, sha256 `38d62c8a…`, the same at `7268e8e` | the same |
| *c* | Visual Editor Ready matrix | **600 of 600** waits Ready across normal (200), CPU load (100), public traffic (100, with 2,793 public visits), a second editor saving (100, 78 saves) and EN↔AR flips (100). **200 of 200** with the readiness timeline off. No Ready timeout. Slowest wait 1,567 ms (load) | 600/600 and 200/200 |
| *c* | React #418 matrix (34 runs, classes A–F) | **0** recovered errors in **2,165** editor canvases. 11,922 public visits and 525 saves, none lost. 0 visit failures, 0 server errors, 0 `Failed to proxy` lines. B1 (heavy load) clean | 0 of 2,173; one non-#418 500 in B1 (REL-OD1) |
| *c*, *g* | #418 positive control (a scratch page whose text differs between server and browser) | "Minified React error #418" on **10 of 10** visits, with React's stack (`p ← li ← ul ← section`); `/about` 0 of 10. Run on `fa3a0c8`, and again on `b84d632` to record the message | 10/10; 0/10 |
| *c* | Server Actions and transitions (Correction 1 §6's tests) | admin-form-settle 3/3 (648 of 648 redirects landed; 216 of 216 answers reached the screen); create-navigation 1/1 (90 of 90 creates, 30 of 30 deletes); navigation-scroll 3/3; route-services 2/2 (222 PASS); publish, discard, autosave, layers-editing, route-categories, route-packages 6/6 (298 PASS); the four concurrency scripts 4/4 (46 PASS; slowest racing write 388 ms against 15 s) | the same counts; 684 ms |
| *c* | The suspended-transition control (the nudge off, in a scratch copy) | 2/2 runs clean, 20 PASS. The workaround stays | 2/2, 0 of 576 answers left off the screen |
| *c* | Production form of the `/en` redirect (scratch build with `NEXT_PUBLIC_SITE_URL=https://www.example.test`) | `/en/about` → 301 `https://www.example.test/about`; `/en` → 301 `…/`; the query is kept; `/about` 200. Straight to the port and through nginx 1.24 in the operator's form | unchanged from 16.4.1 |
| *c* | Client-side navigation walk (signed out, 3 rounds, run twice) | **30/30** steps in each walk, every one client-side. The second round runs in the Arabic edition, and the language switch is clicked both ways. 176 RSC answers in each walk (352 in all), all 200. No console error, page error, server error line or failed request (135 and 136 requests aborted by navigation, `ERR_ABORTED`, not counted) | 30/30 |
| *c* | Stream-abort pair (21 pages, slow profile) | 0 failure lines and 0 5xx, whether the page is left at 400 ms or read to the end | 0 |
| *c*, *g* | Artifact check (27 checks, staged as `deploy.sh` stages it, run as `nobody`) | 27 of 27 on `fa3a0c8` and on `b84d632` | 51 of 51, a different list |
| *c*, *g* | SIGTERM (harness probe, §4) | served 200, exit 143, 11–16 ms after the in-flight answer (was ~6 s) | served 200, exit 143 |

## 6. Security reassessment (13 November) and the lockfile

The sources were read on 13 November 2026, 01:26–01:46 UTC: the npm registry,
the vercel/next.js advisories page and each advisory's page, and the npm bulk
advisory feed. The reads are copied verbatim from this session's tool outputs
in `results/sec-2026-11-13/reads.md`, with the bulk query and its answer
beside it. The pages themselves were not saved.

**The GitHub Advisory Database could not be read.** Its global pages answered
403 to a scripted check (four advisories) and 404 to the fetch tool (one).
Separately, the repository advisories API (`api.github.com`) answered 403. The
ranges below are the fetch tool's summary of each repository advisory page.

- **Next.js 16.4.6.** Published on 9 November (20:33:38 UTC), it is now
  `latest`. It is not a security release: its release notes list a Tailwind
  pin, route-handler compression and Turbopack GC. Its self-proxy path is
  byte-identical to 16.4.5's (§1), so it has the same race and does not fix
  it. The candidate stays on 16.4.5, because a version change would need its
  own qualification.
- **No new advisory.** The newest entries on the advisories page are the seven
  of 3 November; nothing was published after them.
- **The ranges, as the repository's advisory pages give them.** On 6 November,
  four of the seven ranges literally included 16.4.5 (SEC-OD4). As read on 13
  November, every one of the seven ends at `<= 16.4.4`, and each names 16.4.5
  (and, where it has one, 15.5.29) as patched:

  | Advisory | Affected (16.x) |
  |---|---|
  | GHSA-pc58-hwjq-p385 | `>= 16.0.0, <= 16.4.4` |
  | GHSA-7qx7-33qx-rqx2 | `>= 16.0.0, <= 16.4.4` |
  | GHSA-f3mh-rxg3-f5g2 | `>= 16.0.0, <= 16.4.4` |
  | GHSA-rhh4-g77r-r9qj | `>= 16.0.0, <= 16.4.4` |
  | GHSA-mfr8-8qww-v76h | `>= 16.3.0, <= 16.4.4` |
  | GHSA-vc7v-qv4w-wrv8 | `>= 16.2.0, <= 16.4.4` |
  | GHSA-vvgp-ww4w-46vf | `>= 16.4.0, <= 16.4.4` |

  R5's rule (SEC-OD4) also covers the GitHub Advisory Database, the npm feed
  and `npm audit`, and the Advisory Database could not be read here. So the
  amended rule is still recommended; this is not a reason to treat SEC-OD4 as
  moot. Reachability is unchanged from Batch 28: none of the seven is
  reachable as the site is built. The correction adds no fetch, cookie, cache
  or image path.
- **npm's bulk advisory feed**, for the candidate's whole lock, read at
  01:45:33 UTC: esbuild, minimatch, source-map-js and zod only. Nothing for
  `next`. The `npm audit` result is in §5.
- **Re-read on 15 November**, 12:19–12:21 UTC (`results/sec-2026-11-15/`):
  - `next`'s `latest` is still 16.4.6, and there is no stable release after
    it (canary 16.5.0-canary.51);
  - the advisories page still has nothing newer than 3 November;
  - npm's bulk feed answers exactly as on 13 November;
  - nothing in the newer canaries' notes touches httpxy or the self-proxy.
- **The lockfile.** The correction changes no dependency:
  `git diff 23e3ea8 b84d632 -- package.json package-lock.json` is empty. The
  gate's `npm ci` left it byte-identical.

## 7. Environment, against Batch 28

| | This correction |
|---|---|
| Node | 22.22.0 (sha256 checked against nodejs.org's SHASUMS256); 22.23.4 for the race cross-check |
| npm | 10.9.4 |
| PostgreSQL | 16.15, loopback trust auth (no credential exists) |
| nginx | 1.24.0 |
| Chromium | **153.0.8010.12** (Playwright build 1243), the same as CI's. Batch 28 ran its local browser gates on 141 (its report) |
| IPv6 | Absent from a container restart at about 03:07 UTC on 13 November (`/proc/net/tcp6` missing; seen in this session, not saved to a file). That covers the artifact check and SIGTERM runs on `fa3a0c8` and `23e3ea8` (03:09–03:12), the storm rerun and everything after, and is the same after a second restart before 15 November. Not recorded for the runs before the restart (the race's before set and its timed after forms, 01:38–03:06). The test reads `tcp6` only where it exists. CI and production may resolve `localhost` to `::1` |
| CPUs | 4 |

## 8. The rollback baseline

- **The baseline is unchanged.** It is `902a0e6` (`deploy/previous-release`),
  on Next.js 15.5.25.
- **Nothing a rollback depends on changed.** No migration was added
  (`drizzle/` is unchanged), and `deploy.sh` is byte-identical.
- **The gate on `b84d632` verifies the rollback.** schema-compat read and
  wrote all 27 tables at `902a0e6`, both on a fresh install and on its own
  database upgraded. It read and wrote 24 tables at `b807663`, the historical
  rollback. The gate on this record's commit is to repeat this.
- **Independent references.** Batch 28's code is `9c8eb5a`; `23e3ea8`'s tree
  matches its reported tree prefix. `04582a7` is in the owner's bundle. Both
  carry the race, so they are references, not release candidates.

## 9. What is not settled

- **The race in production** was not measured. With the operator's site file
  (`proxy_pass` only), Batch 28 found that a public request could meet it only
  on a connection that a request sent straight to the port had left behind.
  After the correction, none of the forms measured left one (§2). E5 still
  records nginx's upstream lines, now for information.
- **Read from code, not measured:**
  - that 15.5.25 has no pool, and answers English pages with
    `Connection: close`;
  - `deploy/nginx.conf`'s cost (§4);
  - the `X-Forwarded-Proto` case of alternative C;
  - the storm's suggestion about quiet sites (§2).
- **What the guarantee rests on:**
  - Next applying the `connection` override and httpxy copying it. Both are
    unchanged through 16.4.6. A Next upgrade that changes either makes
    `tests/self-proxy.test.ts` fail, because the hop pools again.
  - This rewrite remaining the only request proxied to the server's own port.
- **Per English request:** two loopback connections behind a keep-alive
  upstream, one straight to the port (§4). The cost is that of Next 15.
- **Upgrade requests** to an English address straight to the port now read the
  page instead of `Internal Server Error` (§4). There is still no WebSocket.
- **Pre-existing, unchanged.** Behind a keep-alive upstream, nginx can reuse a
  connection Node is closing for any request that keeps its upstream
  connection.
- **Unchanged from Batch 28 and carried as known:**
  - `/media/` answers go out `chunked`, without a `Content-Length` (the A/B
    shows the same before and after);
  - the SVG CSP observation.
- **The Batch 28 record** is not on this branch (§0). The carrier, (a) or (b),
  is the owner's decision.
- **CI and Stress on the exact final SHA** were not run, because nothing was
  pushed (B-0).
- **Concurrent activity during the measurements**
  (`results/qual/disclosures.txt`):
  - **The race's before set** (started 01:38:15). This session read the
    advisory sources from 01:26 to 01:46:
    - Three reads (01:26:36–01:26:56) came before the set started.
    - The npm bulk query (01:45:33) and a worktree creation (01:39:00) fell in
      the direct form (01:38:17–01:45:39). None of that form's three failures
      (01:40:01, 01:43:38, 01:43:50) coincided with them.
    - The remaining reads (01:45:43–01:46:21, page fetches and a scripted
      check of four pages) fell in the first 41 s of the operator form, which
      had 0 failures.
  - **Review round 1** (read-only) ran from 03:28:49 to 04:29:57 UTC. Its
    agents read files and ran `git`, `grep` and `sed`; they were told to start
    no server, build or broad search. It overlapped:
    - the Server Action tests from 198 s in, that is all of them except the
      first three minutes of admin-form-settle;
    - the controls;
    - the Ready matrix;
    - hydration runs A1 and A2, and the start of A3.
  - **The 15.5.25 and 16.4.6 tarballs** were downloaded (`npm pack`) at
    04:31:56–04:32:01, during hydration run A4.
  - **Review round 2** (read-only) ran from about 06:23 to 08:21:59. It
    overlapped:
    - the whole gate on `b84d632`;
    - the base run of the security set;
    - the artifact check and the SIGTERM runs on `b84d632`.
  - **Nothing else running:** the A/B and the build comparison (08:22–08:27,
    after review round 2 ended),
    the race's after set, the storm rerun, the Node 22.23.4 races, both walks
    and stream-abort.
  - **This session** read and wrote files throughout.
  - **Effect.** Extra load can add a failure but cannot hide a #418, a
    not-Ready or a pooled hop. No run failed.
- **Key display.** One review agent printed the head of the sandbox build's
  `middleware-manifest.json` into its own tool output. That includes its `env`
  block of per-build keys, which Next generated at random for this sandbox
  build; no `.env` exists in the sandbox. The values are in no file of this
  branch, its evidence or any report.

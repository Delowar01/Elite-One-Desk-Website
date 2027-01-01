# Deploying Elite One Desk to a Hostinger VPS

Ubuntu 22.04 or 24.04, Node.js LTS, PostgreSQL, nginx, Let's Encrypt, and either
systemd or PM2.

Everything below assumes this layout, which is what the shipped configuration
files expect:

```
/var/www/elite-one-desk/
├── app/          the repository — replaced on every release
└── uploads/      the media library — NEVER inside app/
/var/backups/elite-one-desk/
```

**The uploads directory sits outside `app/` on purpose.** A release replaces the
application directory; anything inside it goes with the old release. An uploaded
photograph exists nowhere else.

---

## 1. Prepare the server

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git nginx postgresql postgresql-contrib ufw

# Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v

# Firewall
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw --force enable
```

Create the account the application runs as. It owns nothing it does not need:

```bash
sudo adduser --system --group --home /var/www/elite-one-desk eliteonedesk
sudo mkdir -p /var/www/elite-one-desk/{app,uploads} /var/log/elite-one-desk
sudo chown -R eliteonedesk:eliteonedesk /var/www/elite-one-desk /var/log/elite-one-desk
```

## 2. PostgreSQL

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE elite_one_desk LOGIN PASSWORD 'put-a-long-random-password-here';
CREATE DATABASE elite_one_desk OWNER elite_one_desk;
SQL
```

The database listens on localhost only by default. Leave it that way — nothing
outside this machine needs to reach it.

## 3. First release

```bash
sudo -u eliteonedesk -H bash
cd /var/www/elite-one-desk
git clone https://github.com/Delowar01/Elite-One-Desk-Website.git app
cd app

npm ci --omit=dev --ignore-scripts
npm rebuild sharp            # --ignore-scripts skips its platform binary
```

The repository root is the Next.js project root, which is what the shipped
nginx and systemd files assume.

### Environment

```bash
cp .env.example .env
chmod 600 .env
nano .env
```

| Variable | |
|---|---|
| `DATABASE_URL` | `postgres://elite_one_desk:…@127.0.0.1:5432/elite_one_desk` |
| `NEXT_PUBLIC_SITE_URL` | `https://eliteonedesk.com` — no trailing slash |
| `AUTH_SECRET` | `openssl rand -base64 48` |
| `UPLOAD_DIR` | `/var/www/elite-one-desk/uploads` |
| `SEED_OWNER_EMAIL` / `SEED_OWNER_PASSWORD` / `SEED_OWNER_NAME` | The first owner account |

`.env` is git-ignored and must stay that way. The owner seed values are only read
when no user exists at all; clear them once the account is created.

### Build, migrate, seed

```bash
npm run build
npm run db:migrate
npm run db:seed

# `output: standalone` does not copy these; without them there are no
# stylesheets and no fonts.
cp -r .next/static .next/standalone/.next/static
cp -r public       .next/standalone/public
```

Check it before putting nginx in front of it:

```bash
PORT=3000 node .next/standalone/server.js &
curl -I http://127.0.0.1:3000/
kill %1
```

## 4. Process manager

Pick **one**.

### systemd (recommended)

```bash
exit   # back to your sudo user
sudo cp /var/www/elite-one-desk/app/deploy/elite-one-desk.service /etc/systemd/system/
sudo nano /etc/systemd/system/elite-one-desk.service   # check WorkingDirectory
sudo systemctl daemon-reload
sudo systemctl enable --now elite-one-desk
sudo systemctl status elite-one-desk
sudo journalctl -u elite-one-desk -f
```

### PM2

```bash
sudo npm install -g pm2
sudo -u eliteonedesk -H pm2 start /var/www/elite-one-desk/app/deploy/ecosystem.config.js
sudo -u eliteonedesk -H pm2 save
sudo pm2 startup systemd -u eliteonedesk --hp /var/www/elite-one-desk
```

## 5. nginx

```bash
sudo cp /var/www/elite-one-desk/app/deploy/nginx.conf /etc/nginx/sites-available/elite-one-desk
sudo nano /etc/nginx/sites-available/elite-one-desk     # set server_name and paths
sudo ln -s /etc/nginx/sites-available/elite-one-desk /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

The configuration serves `/media/`, `/_next/static/`, `/fonts/` and `/brand/`
straight off disk and proxies everything else. It deliberately does **not** add a
`Content-Security-Policy` header: the application sets its own with a per-request
nonce, and an nginx header would override it with something weaker.

### Order tracking links (`/track/`) and the `www` redirect

`deploy/nginx.conf` has neither of the following. The production server has
both, and a server rebuilt from this file alone has to add them back.

**`/track/<token>`.** Customers' order-tracking links are served by a separate
internal system, not by this application.

- The token in the address is the only credential, so the location must never
  be logged.
- It must take no cookies, and it must not let the address leak through a
  referrer.

The production block, with the internal system's address left out:

```nginx
# http {} level, once: limit_req_zone $binary_remote_addr zone=limit:10m rate=1r/s;
location ^~ /track/ {
    access_log off;
    limit_req zone=limit burst=20 nodelay;
    limit_req_status 429;
    limit_except GET HEAD { deny all; }
    proxy_pass http://<tracking-upstream>/api/public/track/;
    proxy_http_version 1.1;
    proxy_set_header Host <tracking-host>;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Cookie "";
    proxy_hide_header Strict-Transport-Security;
    proxy_hide_header Set-Cookie;
    proxy_read_timeout 30;
    proxy_hide_header X-Robots-Tag;
    add_header X-Robots-Tag "noindex, nofollow, noarchive" always;
    proxy_hide_header Referrer-Policy;
    add_header Referrer-Policy no-referrer always;
}
```

**The `www` server** only redirects to the bare domain:
`return 301 https://eliteonedesk.com$request_uri;`. A tracking link opened on
`www` carries its token in that request line, so the `www` server must not log
requests either.

- In production it writes no access log of its own, which leaves the
  `http`-level `access_log off` in force.
- If it is ever given one, add `access_log off;` to it.

The nginx error log can still name a `/track/` address when a request is
rate-limited or the internal system fails. Keep that log's access as narrow as
the access log's.

## 6. HTTPS

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d eliteonedesk.com -d www.eliteonedesk.com
sudo systemctl status certbot.timer     # renewal is automatic
```

## 7. File permissions

```bash
sudo chown -R eliteonedesk:eliteonedesk /var/www/elite-one-desk
sudo chmod 750 /var/www/elite-one-desk/uploads
sudo chmod 600 /var/www/elite-one-desk/app/.env

# nginx reads the upload directory directly, so it needs to traverse the path.
sudo usermod -aG eliteonedesk www-data
sudo systemctl restart nginx
```

## 8. Backups

```bash
sudo mkdir -p /var/backups/elite-one-desk
sudo install -m 0755 /var/www/elite-one-desk/app/deploy/backup.sh /usr/local/bin/elite-one-desk-backup
sudo crontab -e
```

```cron
15 2 * * *  /usr/local/bin/elite-one-desk-backup >> /var/log/elite-one-desk/backup.log 2>&1
```

The script dumps PostgreSQL, archives the uploads, verifies the dump is readable
and prunes anything older than 30 days.

**Copy the results off the machine.** A backup that lives on the server it is
protecting is not a backup. Hostinger's snapshots plus an `rclone`/`rsync` job to
object storage covers both failure modes.

### Restoring the database

The dump is plain SQL made with `--clean --if-exists`: replaying it drops and
recreates every table it holds. So never feed it straight to the live database.
Check the file, try it on a scratch database, keep a way back, then restore in
one transaction, so a failure part-way changes nothing.

```bash
B=/var/backups/elite-one-desk/db-YYYYMMDD-HHMMSS.sql.gz
URL="postgres://elite_one_desk:…@127.0.0.1:5432"

# 1. Integrity: the archive is whole and the dump ran to its end.
sudo gzip -t "$B"                                              # expect no output
sudo gunzip -c "$B" | tail -n 8 | grep -c 'PostgreSQL database dump complete'   # expect 1

# 2. Staging: replay it into an empty scratch database first.
sudo -u postgres createdb -O elite_one_desk elite_one_desk_restore_check
sudo gunzip -c "$B" | psql -X -q -v ON_ERROR_STOP=1 --single-transaction \
  "$URL/elite_one_desk_restore_check"
```

Then look at what came back: the row count of every table, next to the live
database's. The live one will have moved on since the backup, but nothing
should be empty that is not empty live, and the migration count should match
the release the backup was taken under:

```bash
ROWS="select table_name, (xpath('/row/c/text()', query_to_xml(format(
  'select count(*) as c from public.%I', table_name), false, true, '')))[1]::text
  from information_schema.tables where table_schema = 'public'
  and table_type = 'BASE TABLE' order by 1"
diff <(psql -XAt "$URL/elite_one_desk" -c "$ROWS") \
     <(psql -XAt "$URL/elite_one_desk_restore_check" -c "$ROWS")
psql -XAt "$URL/elite_one_desk_restore_check" -c "select count(*) from drizzle.__drizzle_migrations"
```

Only when the scratch copy looks right, restore the live database:

```bash
# 3. A way back: stop the site and dump the live database as it is now,
#    into a directory of its own.
sudo systemctl stop elite-one-desk
sudo env BACKUP_DIR=/var/backups/elite-one-desk/before-restore /usr/local/bin/elite-one-desk-backup

# 4. Restore in one transaction: if any statement fails, nothing changes.
sudo gunzip -c "$B" | psql -X -q -v ON_ERROR_STOP=1 --single-transaction "$URL/elite_one_desk"

# 5. If the backup predates the running release, bring the schema forward
#    (only the newer migrations run), then start and check the site.
sudo -u eliteonedesk npm run db:migrate     # from the release directory
sudo systemctl start elite-one-desk
```

**Rolling back.** If the restored site is wrong, stop it and replay the
`before-restore` dump with step 4, then start it again.

Drop `elite_one_desk_restore_check` once you are done
(`sudo -u postgres dropdb elite_one_desk_restore_check`). Keep the
`before-restore` dump until the restored site has been checked, and remove it
only under whoever authorizes changes on the server.

### Restoring uploads

The uploads archive is made from files the application wrote out of what
editors uploaded, so the owners and permission bits stored in it are not to be
trusted. `tar` run as root restores them as recorded. So never extract it as
root with its own owners and modes, and never straight over the live directory.

Instead, extract it as the application account into an empty directory, check
it, and only then swap it in:

```bash
# 1. An empty directory beside the live one, owned by the application account.
sudo -u eliteonedesk mkdir /var/www/elite-one-desk/uploads-restore

# 2. Extract as that account, without the archive's owners or modes.
#    The archive is root-only, so root reads it and the account unpacks it.
sudo cat /var/backups/elite-one-desk/uploads-YYYYMMDD-HHMMSS.tar.gz \
  | sudo -u eliteonedesk tar -xzf - --no-same-owner --no-same-permissions \
      -C /var/www/elite-one-desk/uploads-restore

# 3. Check what came out. The archive holds one directory, `uploads/`, with
#    only regular files: no links, devices or other entries, and no file
#    marked to run as its owner (setuid or setgid). Any output: stop.
sudo find /var/www/elite-one-desk/uploads-restore/uploads ! -type f ! -type d   # expect no output
sudo find /var/www/elite-one-desk/uploads-restore/uploads -perm /6000          # expect no output
sudo find /var/www/elite-one-desk/uploads-restore/uploads -type f | wc -l       # the same number as:
sudo tar -tzvf /var/backups/elite-one-desk/uploads-YYYYMMDD-HHMMSS.tar.gz | grep -c '^-'

# 4. Swap it in. Keep the old directory until the site is checked.
sudo mv /var/www/elite-one-desk/uploads /var/www/elite-one-desk/uploads-before-restore
sudo mv /var/www/elite-one-desk/uploads-restore/uploads /var/www/elite-one-desk/uploads
sudo chmod 750 /var/www/elite-one-desk/uploads
```

`--no-same-owner` and `--no-same-permissions` matter only when root extracts.
They are given anyway, so the line stays safe if someone runs it differently.

**Rolling back.** If the restored pictures are wrong, put the old directory back:

```bash
sudo mv /var/www/elite-one-desk/uploads /var/www/elite-one-desk/uploads-restore/uploads-rejected
sudo mv /var/www/elite-one-desk/uploads-before-restore /var/www/elite-one-desk/uploads
```

The kept `uploads-before-restore` directory is a recovery copy: remove it only
once the restored site has been checked, and only under whoever authorizes
changes on the server.

## 9. Updating

```bash
sudo RELEASE_SHA=<the approved 40-character commit sha> /var/www/elite-one-desk/app/deploy/deploy.sh
```

A production release names the exact commit that was approved — see *Which
commit is released* below. Without `RELEASE_SHA` the script releases whatever
`origin/main` holds when it fetches, which is the last push, approved or not.

Run it only after the read-only preflight in *Before a release: confirm what
production runs* has passed. The script compares the checkout and the live
runtime with the target only — never with the release that should be serving —
and never reads the migration journal, so a production that is not what the
record says would simply be released over. A mismatch is a stop.

Run it as root, or through `sudo`. Every git, npm and build command is dropped
to `eliteonedesk`, so nothing under the application becomes root-owned; only
`systemctl`, the backup, and the moves inside `app/` use privilege. Running it
as `eliteonedesk` also works, provided that account may run `sudo systemctl`.

**The release is never built inside the running application.** It is built in a
throwaway git worktree beside it, and production is only touched once a
complete, verified runtime exists on disk.

1. **The production working tree must be completely clean.** Modified, staged,
   deleted *or untracked* — any of them cancels the release, the status is
   printed, and nothing is fetched, built or changed. The forced checkout in
   step 14 can delete an untracked file that stands where the target commit
   needs to write, so "clean" here means spotless. The script never stashes,
   never runs `git clean`, and never deletes anything to get out of the way.
2. `git fetch origin main`, then the target is decided **once**: `RELEASE_SHA`
   when it is set (checked as below), otherwise the tip of `origin/main`. It is
   read-only from then on. Then **both** the checkout and the live runtime are
   compared against it — see *The release marker* below. Only when both are
   already at the target does it report "already deployed" and exit 0.
3. `git worktree add --detach` at the target commit, into
   `/var/www/elite-one-desk/build-<short-sha>-<timestamp>` (mode 0700).
4. The production `.env` is installed into that worktree, mode 0600, owned by
   `eliteonedesk`. It is never read, printed or logged.
5. `npm ci --include=dev --ignore-scripts` — **`--include=dev` is required**:
   `typescript`, `tailwindcss`, `@tailwindcss/postcss`, `eslint` and `tsx` are
   devDependencies, and `next build`, `npm run lint`, `npm run typecheck` and
   both `db:` scripts do not exist without them.
6. `npm rebuild sharp` — `--ignore-scripts` skips the one install hook that is
   actually needed. `npm audit fix` is never run.
7. `npm run lint`, `npm run typecheck`, `npm run build` — all in the worktree.
8. Standalone assets: `.next/static` and `public` are copied next to the
   standalone server, and `.next/standalone/.next/cache` is created (the unit
   lists it in `ReadWritePaths`, and with `ProtectSystem=strict` a missing path
   there stops the service from starting). The runtime is then stamped with
   the commit it was built from, in `.next/standalone/.eod-release-sha`.
9. **A full backup runs before anything can change** —
   `/usr/local/bin/elite-one-desk-backup`. If it fails the release stops, with
   no migration run and production untouched. The dumps it produced are named
   in the output so a rollback has a specific file to point at.
10. `npm run db:migrate`, then `npm run db:seed`, from the verified worktree
    against the production `.env` — then `npm run db:check-permissions`,
    read-only: if the permission upgrade the seed made does not verify, the
    release stops here, with the previous release still serving
    (`docs/release/permission-upgrade.md`).
11. The new runtime is staged at `app/.next/standalone.incoming`.
12. `systemctl stop elite-one-desk.service` — that service only.
13. The switch is two renames, not a copy into a live directory:
    `mv -T .next/standalone → /var/www/elite-one-desk/standalone.rollback-<old-sha>-<timestamp>`
    (mode 0700), then `mv -T .next/standalone.incoming → .next/standalone`.
14. `git checkout --force -B main <target>` in `app/` — one step, from the
    sha itself, so the tree never passes through the branch tip on its way —
    and the checkout is read back: anything but the target rolls back. `.env`,
    `.next/` and `node_modules/` are gitignored, so tracked files move and
    nothing else does. Uploads live outside `app/` and are never touched.
15. `chown -R eliteonedesk:eliteonedesk` the new runtime, then
    `systemctl start elite-one-desk.service`.
16. The marker on the runtime now in place is re-read — straight after the
    renames in step 13, before the checkout and the start — and must equal the
    target commit; anything else rolls straight back.
17. Health checks, with a short retry loop: `systemctl is-active`, then
    `http://127.0.0.1:3000/` with `Host: eliteonedesk.com` and
    `X-Forwarded-Proto: https`, then `https://eliteonedesk.com/` and
    `https://eliteonedesk.com/admin/login`.
18. It prints the previous SHA and its runtime marker, the branch tip it
    fetched, the requested `RELEASE_SHA`, the deployed SHA, the checkout and
    the runtime marker, the service state, all three health results, the
    backup filenames, the rollback runtime and the build worktree.

### Which commit is released — `RELEASE_SHA`

A release is approved as one exact commit, and `deploy.sh` deploys that commit
or nothing:

- **The format is checked first**, before git, sudo or anything else sees the
  value: a full 40-character lowercase sha. A branch (`main`), a tag, an
  abbreviation (`3d98b81`), an upper-case sha or a revision expression
  (`<sha>^`, `HEAD~1`, `:/message`) is refused, and nothing is fetched, built or
  changed.
- **After the fetch** the commit must exist in the checkout, must be a commit
  (not a tree or a tag object), and must be on `origin/main` — an ancestor of
  its tip. A commit pushed only to another branch, or made on the server, is
  refused the same way.
- **The target is then fixed.** `TARGET_SHA` is read-only from the line after
  it is decided; the build worktree, the runtime marker, the checkout, the
  rollback bookkeeping and the report all use it, and nothing afterwards reads
  `origin/main` again — a push that lands while a release is running does not
  change what it deploys. When `origin/main` is ahead of the release, the log
  says so: those commits are not part of it.
- The output names all four: the branch tip it fetched, the checkout and the
  runtime it found, the requested release and the target.

`tests/deploy-target.test.ts` runs this very script against throwaway git
fixtures to hold each of those rules. `RELEASE_SHA` empty keeps the old
behaviour (the tip of `origin/main`) for development servers; a production
release should never rely on it.

#### Before a release: confirm what production runs — and stop on any mismatch

The command above runs the `deploy.sh` **in the production checkout**, which is
the copy of the release that is serving. Production is expected to run
`902a0e6dc07963ec3a9df5855d685bcf03063d84` (Visual Editor V1, tag
`visual-editor-v1-rc`), deployed in Batch 20 with migrations `0000`–`0005` and
recorded in `deploy/previous-release`. Its `deploy/deploy.sh` is byte-identical
to the one in this tree — git blob `a8590ac4073355848c167033f5892198f6cd93b0`
at both — so it already accepts `RELEASE_SHA` only as a full 40-character
commit, requires that commit to be on `origin/main`, builds and checks out
exactly that commit, writes and re-reads the runtime marker and keeps the
runtime it displaces for a rollback. The command at the top of this section is
the one to run.

That expectation is the owner-approved release record, not a reading of the
server: no batch since Batch 20 has looked. So before anything changes, an
authorised operator confirms it, read-only:

```bash
sudo -u eliteonedesk git -C /var/www/elite-one-desk/app rev-parse HEAD              # 902a0e6dc07963ec3a9df5855d685bcf03063d84
sudo cat /var/www/elite-one-desk/app/.next/standalone/.eod-release-sha               # 902a0e6dc07963ec3a9df5855d685bcf03063d84
sudo -u eliteonedesk git -C /var/www/elite-one-desk/app rev-parse HEAD:deploy/deploy.sh  # a8590ac4073355848c167033f5892198f6cd93b0
sudo -u eliteonedesk git -C /var/www/elite-one-desk/app status --porcelain           # nothing
sudo -u postgres psql -d elite_one_desk -At \
  -c "select created_at, hash from drizzle.__drizzle_migrations order by created_at"
# 1789100863576|7426f1dd039e2e512783f59988fc2a8dd62d91fd7b5fc6d883104fb3977abec8   0000
# 1789244994556|1b2f1107ecb5a83b4df03a3100eede33c22a5466c88ac2ac07ccd0523cf7affd   0001
# 1789384159943|d66d8dd51ddc11c2592978ede6b8f01c1b97d8dea97e82a170f04a1bcf2adc79   0002
# 1789398536174|45245ab90f48b5d79af1cbdc50bad2f261aae0f38e8fe682a25b761dc12bb9f1   0003
# 1790341373279|3c392f03c98758a5ddedda7f2264665a904dc1ca5164340767156a9aff65f10e   0004
# 1790548938474|18575d13a7be254373168ce81f6047c52fa89c1f55cd5e591a18ef3d0f78d674   0005
```

The journal must be exactly those six rows — migrations `0000`–`0005`, each
`created_at` that migration's `when` in `drizzle/meta/_journal.json` and each
`hash` the SHA-256 of its file, which is how `db:migrate` records them. The
release adds `0006` (`1790955896689`) and `0007` (`1791477950531`) and nothing
else. **If any answer differs — another commit, a missing or empty marker, the
checkout and the marker disagreeing, a script with another blob, a dirty tree,
a row more or a row fewer, `0006` or `0007` already there, another hash — stop
before the script runs and investigate.** Neither check is one the script makes
for you: it compares the checkout and the marker with the target only, so a
checkout at any other commit is an ordinary deployment (*The release marker*),
and `db:migrate` reads only the newest `created_at` and applies every later
migration, so a database in any other state would be migrated without a word.
Do not adapt: do not run a different copy of the script, do not release over a
runtime nobody expected, do not migrate a database whose journal is not the one
above. A mismatch is a question for the owner, not a step to work around.

(Before Batch 20 the production checkout was `b807663`, whose script predates
`RELEASE_SHA`, the `db:check-permissions` gate and the checkout read-back.
Batch 20 released `902a0e6` over it; that case is closed, and `b807663`'s
runtime is only a historical fallback now. A checkout found at `b807663` today
is a mismatch like any other: stop.)

### Admin pages and editor tabs left open across a release

Tell every editor, before the switch, to **reload any admin page and any
Visual Editor tab they have open once the release is live**. Since Batch 23
(Services), Batch 24 (Packages, Destinations) and Batch 25 (SEO) an edit form
posts the base its page was drawn with, and the editor posts the values a
region was loaded with (`baseValues`). Pages and tabs drawn by the previous
release send neither.

As `deploy.sh` builds a release, an old page's save does not reach the new
release's code at all. Next salts each Server Action's id with a key that is
random per build directory unless `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` is set,
and `deploy.sh` builds every release in a fresh directory and sets no key. So
a page or tab drawn by the previous build posts ids the new build does not
know: every save, load and publish from it is answered as an unknown action
before any of this release's code runs, and writes nothing — an admin form
fails to save, and a Visual Editor tab says "The save could not be sent. Try
again." One reload fixes it. (The release production runs since Batch 20,
`902a0e6`, recorded in `deploy/previous-release`, has the Visual Editor, so for
the next deploy this covers its Visual Editor tabs as well as its admin forms
and SEO screen.)

The guards below are what an old page meets where its post *does* reach an
action — with a pinned `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, ids survive a
build:

- **A Services, Packages or Destinations edit page, or the SEO screen**, drawn
  before the switch is refused when saved — "This form is out of date, so
  nothing was saved. Reload the page…" — with nothing written. The refusal is
  deliberate: accepting a save without a base would be the whole-row write
  these releases removed. On the SEO screen the same goes for **Remove
  override**: the previous release's screen names its page by type and
  address and posts no base, and both actions refuse a post with no base
  before they read anything else.
- **A Visual Editor tab** opened before Batch 23 keeps saving, and every
  publication still checks each draft against the live record, but until it
  is reloaded the tab cannot tell a field it never touched from one it edited,
  so it can draft a value nobody changed. The server cannot ask an old tab to
  reload itself (the editor protocol did not change), so this is the editors'
  step. Batch 25 does not change the editor's saves either; such a tab simply
  lacks the header's new **SEO** link until it is reloaded.

The reasoning, and what each kind of client does, is in
`docs/admin/services-form-concurrency.md` §11 (and, for the SEO screen,
`docs/admin/seo-and-share-images.md` B.16).

### 9.1 The service restructure (one-off)

The 2026 restructure — six service categories becoming five, Egypt becoming a
package destination — is **not** part of a deployment. `deploy.sh` never runs
it. The release that carries the code and the migration is an ordinary
deployment and changes nothing a visitor sees; the catalogue moves only when
somebody decides it should, by running one command.

That separation is the safety: the code can be live and observed for as long as
you like before the data moves, and if the cutover is wrong it can be rolled
back to a backup taken minutes earlier without also rolling back a release.

**Before you start.** The release containing `scripts/restructure.ts` must
already be deployed, which means the migration adding `package_destinations`
has already run (step 10). Check the runtime marker if you are unsure.

```bash
# 1. A fresh backup. This is the only way back once the transaction commits.
sudo /usr/local/bin/elite-one-desk-backup

# 2. A full rehearsal. It does every statement, checks every invariant, prints
#    the before and after, and then rolls the whole thing back.
cd /var/www/elite-one-desk/app
sudo -u eliteonedesk npm run restructure -- --dry-run

# 3. Read the output. The "after" block is what the site will hold:
#    5 categories · 74 services · 1 destination · 4 packages inside it
#    and the region values must be identical before and after.

# 4. The real thing.
sudo -u eliteonedesk npm run restructure
```

It is one PostgreSQL transaction. A transaction-scoped advisory lock stops two
of them running at once, and `SHARE ROW EXCLUSIVE` on the seven tables it
touches stops an editor saving into the middle of it — while leaving plain
`SELECT` alone, so the website keeps serving and enquiries keep being written
throughout. If any assertion fails, nothing is written at all and the message
says which one. Running it a second time detects the finished state and does
nothing.

**5. Refresh the caches. This step is not optional.**

Sign in to the panel and open:

```
https://eliteonedesk.com/admin/settings?tab=maintenance
```

Press **Refresh caches**. It needs the `settings.manage` permission, and it is
recorded in the activity log like any other change.

Until you do, the site keeps serving the old catalogue. The public pages read
through cached loaders with a one-hour lifetime, and the cutover changed the
database from outside the running application, so nothing told it to look
again. Three things worth knowing about that cache:

- **Restarting the service is not a refresh, and is worse than not restarting.**
  Part of the cache is written to `.next/standalone/.next/cache`, on disk, and
  read back on start; part of it lives only in the process. So a `systemctl
  restart` after the cutover leaves a *mixed* site: the catalogue routes pick up
  the new data while the navigation and the index pages are still serving the
  old, and a visitor can be shown a menu linking to a category the same site has
  already retired. Press the button instead. (A *deployment* is different — step
  13 swaps in a new runtime directory with an empty cache — but the cutover
  happens after the deployment, against a warm one.)
- **It is one process.** `instances: 1` in `deploy/ecosystem.config.js`, one
  `ExecStart` in the systemd unit. The refresh empties the only cache there is.
  If the site is ever run behind more than one instance, this step has to be
  asked of each of them.
- **Nothing is lost.** The refresh stores nothing and deletes nothing; the next
  visit to each page reads the database again.

```bash
# 6. Verify, in this order.
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://eliteonedesk.com/services/general-services
#   expect: 308 https://eliteonedesk.com/services/iqama-services
curl -s -o /dev/null -w '%{http_code}\n' https://eliteonedesk.com/services/iqama-services   # 200
curl -s -o /dev/null -w '%{http_code}\n' https://eliteonedesk.com/packages/egypt            # 200
curl -s -o /dev/null -w '%{http_code}\n' https://eliteonedesk.com/ar/packages/egypt         # 200
```

Then open the site: the menu should offer **Tour Packages**, `/services` should
list five categories, and `/packages` should group by destination.

**If it goes wrong.** Before the transaction commits there is nothing to undo —
the database is byte-identical and you can simply not run it again. After it
commits, the way back is the backup from step 1 (`§8`), followed by another
cache refresh. There is no reverse script, deliberately: a second transaction
that tried to reconstruct the old catalogue would be a second thing to get
right, and a restore is a thing that already works.

**Adding a destination afterwards.** Nepal, Turkey, Malaysia — none of them
need any of this. Travel packages → Destinations → New, then file packages
under it, then refresh the caches. No migration, no release.

### 9.2 Why the build cannot reach the database

**The invariant.** A release is fully compiled and verified while PostgreSQL is
intentionally unavailable to the build. Only after that succeeds may production
be backed up and migrated.

`deploy.sh` hands `npm run build` an unreachable `DATABASE_URL`
(`postgresql://invalid:invalid@127.0.0.1:1/invalid` — port 1 refuses instantly
rather than hanging on a timeout). The assignment reaches that one command.

**`BUILD_DATABASE_URL` is not a configuration option.** It sits outside the
configurable block, it does not read the environment, and it is `readonly`, so
`BUILD_DATABASE_URL="$DATABASE_URL" ./deploy.sh` cannot quietly give the build a
real database back. There is nothing secret in the value; the point is that it
cannot be changed from outside the script. Changing it means editing the script,
in a commit, under review.

The production `.env` in the build worktree is not edited, not read for this
purpose and never printed. `next build` copies that file — the one on disk, not
the environment the build ran under — beside the standalone server, so the
runtime gets the real value and never the unreachable one.
`tests/build-isolation.test.ts` compares the two by hash and asserts the
build-only URL is absent.

**Why.** The release adding `travel_packages.destination_id` could not be built.
The new code queried the column while collecting page data; the column did not
exist, because the migration that adds it runs *after* a successful build. The
build could not pass until production had migrated, and production could not
migrate until the build had passed. Recovering meant applying the migration by
hand — exactly the manual database edit a deployment must never depend on.

Building against production was never intentional, and it bought nothing:

- **Public pages are request-rendered.** `src/app/(public)/[lang]/layout.tsx`
  reads the CSP nonce with `headers()`, which makes the whole subtree dynamic.
  Before this change the build emitted one HTML file, `_not-found.html`. Nothing
  public was ever prerendered.
- **So database-backed `generateStaticParams` are intentionally absent.** Four of
  them enumerated ~160 catalogue paths that nothing was built from. They are
  gone. The locale-only one in the layout stays: it returns `LOCALES` and queries
  nothing.
- **`/sitemap.xml` is generated per request.** It was the one database-backed
  route Next really did prerender. It now carries `export const dynamic =
  "force-dynamic"` — that one metadata route and nowhere else — over the same
  tagged loaders the pages use. It costs a cache read per crawl and is correct
  the moment an editor publishes and the caches are refreshed, instead of at the
  next hourly revalidation.
- In the layout, `headers()` is awaited *before* `getSettings()` rather than
  concurrently with it. Under `Promise.all` the settings query had already been
  sent by the time the dynamic-usage signal aborted the render, so the build
  still opened a connection. Sequentially, it does not.

**Migrations still run after the build, deliberately.** The alternative —
migrating first — means every release mutates production schema before anyone
knows the release can build at all. The order stays: build, stamp, back up,
migrate, seed, check permissions, stage, stop, switch, start, health-check. There is no flag to
reverse it.

**If a future feature genuinely needs the database at build time: stop.** The
deploy will fail at the build, before the backup, the migration, the seed or the
runtime switch, with production untouched — which is the protection working, not
a problem to route around. Do not point the build at production to make it pass.
Bring it to review: either the feature does not need build-time data (it usually
does not, because nothing is prerendered), or the release needs a deliberate
two-step plan of its own, like the service restructure had.

#### Migrations must be backward-compatible

A migration runs at step 10 and the runtime is stopped and switched only at
steps 12–13. For the minutes in between, **the previous release is serving
against the new schema** — and after a runtime rollback it serves against it
for good. So a routine migration may only expand:

| Allowed in a routine release | Not allowed in the same release |
|---|---|
| add a table | drop a table the old runtime reads |
| add a nullable column | drop a column the old runtime reads |
| add a column with a safe default | rename a column the old runtime reads |
| add an index | make an optional field required without a compatibility step |
| add a constraint current data already satisfies | destructive type changes |
| additive enum or data changes the old code tolerates | anything needing the new runtime live immediately |

A contraction — dropping the column nobody reads any more — is legitimate, but it
ships in a release *after* the one that stopped reading it. Two deploys, never
one.

**Which release is "the previous release" is recorded, not guessed.**
`deploy/previous-release` holds the commit currently serving production, and is
updated as part of each release once that release is live. Git cannot infer it:
`HEAD~1` is the previous commit, and a release is usually several. It is not the
same thing as `LEGACY_REF` in `tests/helpers/env.ts`, which is the fixed
pre-restructure catalogue fixture (`ea20a22`) the restructure tests are written
against — pinning the compatibility check there would miss anything added since,
so a migration dropping `destination_id` would pass a probe built from a schema
that never had it.

Two automated guards, in `tests/schema-compat.test.ts`:

1. The previous release's own table definitions — checked out from
   `deploy/previous-release` — are run against the schema and data this release
   produces: every table they define is read, and that release's own writes
   are made (its sections, page structure and history, reusable components,
   categories and SEO saves). It runs on this release's fresh install and on a
   database the previous release built with its own migrate and seed and this
   release then upgraded, as a deploy upgrades production — and then that
   release's own scripts run again, as a rollback deploy runs them. A dropped,
   renamed or retyped column, or a new required column an old insert does not
   fill, fails here. `b807663`, the runtime before Batch 20, is proved the same
   way as a historical rollback — in addition, never instead.
2. New migration SQL is refused if it contains `DROP COLUMN`, `DROP TABLE`,
   `RENAME`, `SET NOT NULL`, a type change or a dropped constraint or default,
   unless the file carries `-- contract: approved <reason>`.

Neither proves *semantic* compatibility: a column that still exists but now
means something different, a default that changes behaviour, a backfill the old
code mishandles. That stays engineering judgement and review.

**The database is never rolled back automatically.** A failed release restores
the previous *runtime*; the schema stays where the migration left it. That is
why the backup at step 9 is mandatory and why the release stops if it fails.

#### The seed is not a migration

`npm run db:seed` also runs before the switch, so the same compatibility rule
applies — and the seed is held to a stricter one, because it writes data rather
than shape.

- Inserts are safe when the old runtime can ignore them. Everything the seed adds
  today is of that kind.
- It is idempotent and does not overwrite: `onConflictDoNothing` for settings,
  packages and destinations; explicit "already present — skipped" guards for
  navigation, pages and FAQs; catalogue rows looked up by slug before insert.
  Shipped pictures, and a shipped package's destination, are filled only where
  the slot is empty **and** nobody but the seed has written the record: a
  built-in section still at revision 0, a category or package whose
  `updated_at` still equals its `created_at`. A picture an owner cleared is
  stored as empty too, and until Batch 29 the seed filled it again at every
  deploy. Pictures refilled that way by earlier deploys are not reverted. The
  taxonomy-state check makes it decline the catalogue entirely on a
  pre-restructure database.
- **One deliberate exception.** `seedRolesAndPermissions` uses
  `onConflictDoUpdate` on `permissions.key`, rewriting `label` and `group_name`.
  That is how a permission's wording is corrected — it is admin-facing text, not
  content, no editor edits it, and both runtimes read permissions by `key`, so
  neither is affected. Audited and left as it is. Any *new*
  `onConflictDoUpdate` over existing production rows needs the same question
  asked and answered in review.
- Destructive deletes and renames are not appropriate in the seed at all.
- One-off structural or content transformations belong in a deliberate script
  with its own command and its own dry run — the pattern `scripts/restructure.ts`
  sets.

### The release marker

Every runtime the script builds carries the commit it came from, in
`.next/standalone/.eod-release-sha` — a bare commit sha, no secret. It is
written before the runtime is staged, so it travels with the directory through
both renames: the runtime that gets displaced keeps the marker of the release
it actually is, and the kept rollback copy describes itself.

This exists because **git HEAD is not evidence of what is running**. A release
that failed after the checkout moved, a hand-run `next build`, a half-finished
manual recovery — each leaves `app/` on one commit and the live
`.next/standalone` on another, and git cannot tell you so.

At startup the script reads both and takes one of three paths:

| checkout | runtime marker | what happens |
|---|---|---|
| = target | = target | "already deployed" — exits 0, nothing is touched |
| = target | older, or missing | **release drift** — reported, then the release runs in full so the two agree |
| ≠ target | anything | ordinary deployment |

A runtime from before this marker existed reads as unmarked. That counts as
drift on the way in (one redeployment stamps it), and during a rollback it is
reported as `legacy/unmarked` rather than treated as a failure.

None of these paths compares anything with the release that *should* be
running. For a production release that is the preflight's job (*Before a
release*): drift, an unmarked runtime or a checkout at any commit but the one
in `deploy/previous-release` is a stop there, not something for this table to
repair.

**A failure before step 10 leaves production byte-identical** — everything up to
that point happens in the worktree, and the old release keeps serving. A
failure in step 10 or 11 — a migration, the seed, the permission check, the
staging copy — stops the release with the old runtime still serving and
whatever the database step applied left in place: every migration is additive and readable by the release
before it (below), and nothing has been switched.

**A failure after the service is stopped (step 12) rolls the runtime back automatically:** the
service is stopped, the failed runtime is moved aside to
`standalone.failed-<sha>-<timestamp>` (kept, not deleted, so it can be
examined), the previous runtime is renamed back into place, `app/` is reset to
the previous SHA, the service is started, and the restored release is
health-checked. The script always exits non-zero.

Nothing is moved until systemd confirms the unit is down. `systemctl stop`
returning 0 is not the same fact as the process being gone, so the rollback
asks `systemctl is-active` afterwards; if the service is still active, **no
runtime directory is touched at all** — the failed release stays installed and
serving, which is recoverable, rather than being half-swapped underneath a live
process, which is not. The checkout is still reset in that case, deliberately:
it leaves the checkout and the runtime disagreeing, which is the drift the
release marker exists to catch, so the next run repairs it instead of reporting
"already deployed" over a broken release.

Each of those steps is reported by what it actually did, not by what it was
asked to do:

```
service stop      : DONE
runtime rollback  : DONE
git rollback      : DONE
service start     : DONE
restored health   : 200
runtime marker    : OK (11bd502…)
DATABASE rollback : NOT DONE — see below
```

The banner above that line reads **FULL RUNTIME ROLLBACK COMPLETED** only when
every one of them succeeded. If any did not, it reads **ROLLBACK INCOMPLETE —
MANUAL RECOVERY REQUIRED**, and the exact paths and the exact commands to
finish the recovery by hand are printed underneath, along with the
`systemctl status` and `journalctl` lines to read first.

Neither the rollback runtime nor the build worktree is removed automatically.
Once a release has proved itself:

```bash
sudo rm -rf /var/www/elite-one-desk/standalone.rollback-<sha>-<timestamp>
sudo -u eliteonedesk git -C /var/www/elite-one-desk/app worktree remove \
  /var/www/elite-one-desk/build-<sha>-<timestamp>
```

For the next release that rollback runtime is
`standalone.rollback-902a0e6-<timestamp>`; keep it, with the pre-migration
dumps the release names, until the release has proved itself — and copy those
dumps off the machine, because the nightly backup deletes every `*.gz` in
`/var/backups/elite-one-desk` older than 30 days (`deploy/backup.sh`). Batch
20's `standalone.rollback-b807663-<timestamp>`, if it is still there, is a
historical fallback; removing it is the owner's decision, not part of a
release.

### Database migrations are **not** rolled back

The automatic rollback restores the runtime and the git tree. It does **not**
reverse a migration, and it does not load the backup — restoring a database
over live data is a decision for a person, not for a deploy script. After a
rollback the schema is still the new one while the code is the old one.

**Every migration must therefore be backward-compatible with the release before
it.** Add columns rather than renaming or dropping them in the same release;
make a new column nullable or give it a default; remove a column only in a
later release, once nothing reads it.

A change that cannot be written that way — a destructive migration, a rename, a
type change that breaks the old code — is not a deploy. It is a maintenance
window: announce it, stop the service, take a backup, migrate, deploy, verify,
and be ready to restore from `/var/backups/elite-one-desk` rather than from the
rollback runtime.

### Reusable components and rollback (migration `0005`)

`0005` only adds: the `reusable_components` and
`reusable_component_versions` tables, and a partial index on `page_sections`
that holds only rows carrying a reusable-component reference. No existing
column changes meaning, so the release before it reads and writes the schema
unchanged.

A section linked to a reusable component carries the link inside its own
content, under the reserved `_reuse` key, beside a copy of the component's
content in its ordinary fields. After a rollback the older release ignores the
key and draws those ordinary fields — the content as it was when the section
was linked, with this page's overrides — so a linked call to action never
disappears. Saving such a section in the older release drops the key, as its
validator drops every key it does not declare: the section then becomes a
detached copy of what it showed. Nothing else depends on the new tables, and a
later forward deploy finds them as they were left.

(Written for the release over `b807663`. The next release's rollback target,
`902a0e6`, introduced `0005` itself and reads `_reuse` and both tables; all of
this applies again only to a rollback as far back as `b807663`, which is a
historical fallback, not the runtime the next release displaces.)

### SEO records and rollback (migration `0007`, Batch 25)

`0007` only adds: `seo_metadata.entity_id` (nullable), `og_title_ar` and
`og_description_ar` (`DEFAULT ''`), and a partial unique index on
`(entity_type, entity_id) WHERE entity_id > 0`. No column changes meaning for
the release before it: it still finds every SEO record by `entity_type` and
`entity_key`, and this release keeps `entity_key` the record's present address
on every write, rename and deploy — the one exception being rows a deploy has
to leave at their record's own key until the next (below).

After the migrations, `npm run db:migrate` also **reconciles** the rows
(`reconcileSeoRows`, `src/lib/seo-model.ts`): a row is bound to the record
whose address it carries, moved to its record's present address if the
previous release renamed that record, and set aside (`entity_id = 0`, keyed
`~<row id>`, kept, never used) if it is dead — it names no record, or its
record was deleted, or a newer row replaced it. (Rows a hand-made request left
holding each other's `~<row id>` take `~<row id>~<nonce>` instead, and stay
there.) Each row ends as this release
already shows it, so the deploy changes nothing on this release's pages. It
deletes nothing, runs in one transaction, and never touches a share image: a
row that shows one is updated at most once, straight to where it belongs,
because a second update of a row in one transaction makes PostgreSQL check its
picture again — locking the picture after the SEO table, the opposite order to
a media delete, and the two would wait on each other. Rows the previous release
left holding each other's addresses need a key on the way, so a row with no
picture steps aside through its record's own key (`#<id>`) and the rest move
into the address that frees; where every row of such a ring shows a picture,
each waits at its record's own key — bound, found by id and shown exactly as
before — and moves to its address at the next deploy, or its record's next save
or move. A second run therefore writes nothing, except to finish those; it runs
on every deploy, so a rollback's edits are settled by the next one. It first
locks `seo_metadata` against writes (`EXCLUSIVE`): every SEO save, on
whichever release is serving, waits the few milliseconds the run takes, and a
save already under way makes the run wait for it — so a slow or stuck SEO
save shows up here as `db:migrate` waiting, not failing. Page reads are never
blocked. The run reads the records at one snapshot (`REPEATABLE READ`), so a
record the serving release moves meanwhile is settled by the next run rather
than half by this one. The log line says what it did:
`SEO records: N bound, N moved to their record's address, N set aside.` —
followed, when it left such a ring waiting, by `N left at their record's own
key for the next deploy: they held each other's addresses, and each shows a
share image.` — or `SEO records: nothing to reconcile.`

After a rollback the older release reads the same rows by address, so every
override still applies — including the destination and overview records only
this release can create — except for rows a deploy left waiting at their
record's own key (below). What it does not have: the Arabic share title and
description (it shows the English ones on `/ar`, as before), an Arabic page's
own Arabic title in place of an English-only override (it shows the English
override, as before), and the canonical restrictions. SEO edits it makes go to
the same rows; the next deploy binds any row it created. Rows this release has
set aside are keyed `~<row id>`, so the older release finds none of them at
any address: a record it creates where one used to be starts with nothing, and
its first SEO save there writes a new row. Rows waiting at their record's own
key are not at an address either, so during a rollback those records show
their own content until the next deploy puts the rows back. The corners, each
needing a rollback plus a specific edit during it
(`docs/admin/seo-and-share-images.md` B.16):

- an Arabic share text written before the rollback stays as it was while the
  English one is edited (the older release does not know the Arabic column);
- if the older release moves a record *and* saves its SEO, the new row it
  writes is the one shown — by this release too, once it serves — and the
  next save or deploy sets the older one aside; but where another record's own
  row still held that address, the save edits that row, which stays with its
  own record;
- if the older release renames a record and then creates another at the old
  address, the new record shows the old one's row during the rollback, and the
  next deploy gives the row back to its own record;
- if the older release deletes a record and then creates or moves another
  onto its address, the newcomer shows the deleted record's row during the
  rollback (and an SEO save there edits that row). What the next deploy does
  depends on the row: one this release had bound to the deleted record is set
  aside, and the newcomer shows its own content until its SEO is saved again;
  one the older release wrote itself, by address, cannot be told from a row
  written for the newcomer, so it is bound to the newcomer — the deleted
  record's title, description and noindex included, as both releases already
  show them — setting aside the newcomer's own row if it was moved there.

### Temporary passwords

An account an admin creates, and a password an admin sets for somebody else,
is a **temporary password**: whoever set it knows it. From Visual Editor V1 on
it is enforced — such an account can sign in, and is then held on
`/admin/change-password` until it has chosen its own: no other admin page,
Server Action, export or draft preview answers it, whatever address it asks
for. Choosing a password there needs the temporary one again, follows the usual
policy, signs every session of the account out and sends the person to sign in
with the new one. A password you change for yourself from your own row on
Users & roles is not temporary.

Earlier releases stored the flag and never read it, so production may already
hold accounts that carry it. They are honoured as they are — nothing clears the
flag silently. Before the first release that enforces it, an authorised
operator finds out how many accounts that is, and tells those people what will
happen at their next sign-in. (That first release was Batch 20's `902a0e6`,
which production has run since; for the release over it the check below is a
read-only report, not a gate.) The check is part of the release, not of the one
running now, so it runs from the release's own checkout — against the restored
copy of the pre-deploy backup, the same scratch database the CTA audit reads
(`docs/release/cta-audit.md`):

```bash
npm run db:check-password-flags              # counts only — fit for a release record
npm run db:check-password-flags -- --list    # and id, email and role, for the operator
```

It opens one `READ ONLY` transaction and reads the account id, email, role,
active and flag columns — no password hash, no session — and it changes
nothing. Nobody is locked out by the flag: the change page is always open to a
flagged account, the owner's included.

### Rotating a secret

`AUTH_SECRET` and the database password live in the application's `.env`. A
hardened server keeps a second, root-only copy of the same file: it is the file
the systemd unit's `EnvironmentFile=` names, because the service manager should
not read a file inside the application's tree. The app copy stays where it is,
because the build and `deploy/backup.sh` read it.

A rotation changes both copies, identically, before the restart:

1. **Make the new value.**
   - For `AUTH_SECRET`: `openssl rand -base64 48`.
   - For the database password: a long random string.
   - Never paste either into a terminal log, a ticket or chat.
2. **The database password only, first:** set it on the role, with
   `ALTER ROLE elite_one_desk PASSWORD '…'` in `psql` as the database
   superuser. Connections already open stay open; new ones need the new value,
   so go straight on to steps 3 to 5.
3. **Edit the app copy** (`/var/www/elite-one-desk/app/.env`, as the application
   account, mode 600).
4. **Edit the root-only copy**, if the server has one, as root, mode 600 and
   owned by root. Then compare the two copies without printing either:
   `sudo cmp -s <app .env> <root copy> && echo SAME`. Anything but `SAME` is
   a stop. On the production server, the release precheck (outside this
   repository) also stops a deploy while they differ.
5. **Restart the service** (`sudo systemctl restart elite-one-desk`), then check:
   - `systemctl show -p MainPID,NRestarts elite-one-desk` shows a new MainPID;
   - the home page answers 200;
   - `journalctl -u elite-one-desk` since the restart is clean.

Neither value is built into the application, so no rebuild is needed. A
`NEXT_PUBLIC_*` value is different: it is fixed into the build, and changing one
needs a release.

What rotating `AUTH_SECRET` changes:

- **Sign-in is unaffected.** A session is found by the plain hash of its own
  token, so nobody is signed out.
- **Stored IP hashes** (beside sessions, login attempts and the enquiry form's
  rate limits) no longer match new ones. Login and enquiry rate counting starts
  again.
- **Admin edit forms opened before the restart** carry a signature made with the
  old secret. They are not accepted as they are, so reload them.

Kept rollback runtimes and build copies hold the old values in their own
`.env` (mode 600, see `seal_env` in `deploy/deploy.sh`).

- A rolled-back release still runs with the new values, because the service
  sets them and Next does not override a variable that is already set.
- The old copies are recovery artifacts. They are not removed as part of a
  rotation.

## 10. After the first deployment

1. Sign in at `https://eliteonedesk.com/admin` with the owner account.
2. **Change the owner password** and clear `SEED_OWNER_*` from `.env`.
3. **Site settings → Contact** — address, phone, email, hours, map. Every field
   left empty renders as nothing; nothing is invented to fill a gap.
4. **Site settings → WhatsApp** — the number, then switch it on. The floating
   button and every WhatsApp link stay hidden until both are set.
5. **Site settings → Social links** — https addresses only.
6. **Site settings → Disclaimers** — read them with your legal adviser. They are
   what keep the site from reading as an official government channel.
7. **Pages → Privacy, Terms, Disclaimer** — the shipped text is a starting draft.
8. **Analytics** — add the GA4 or Tag Manager id if you have one. Nothing loads
   until you do, so this is also the decision about whether to load anything.
9. **Media library** — replace the generated artwork with photography when you
   have it. Nothing in code refers to those files by name.
10. **Users & roles** — create accounts for the team. Give the smallest role that
    does the job; it can always be raised. Each new account starts on a
    temporary password: the person chooses their own at their first sign-in
    (see *Temporary passwords* above).

## Troubleshooting

**502 from nginx** — the app is not running. `sudo journalctl -u elite-one-desk -n 50`.

**Images 404** — the `alias` in nginx must match `UPLOAD_DIR` exactly, trailing
slash included. Confirm `www-data` can traverse the path.

**Styles missing after a release** — `.next/static` and `public` were not copied
next to the standalone server. `deploy/deploy.sh` does this; if you built by
hand, do it by hand.

**`AUTH_SECRET must be at least 32 characters`** — it is unset or too short.
`openssl rand -base64 48`. Changing it signs everyone out, which is harmless.

**Migrations fail** — check `DATABASE_URL` and that the role owns the database.
`npm run db:migrate` is safe to re-run; it applies every migration newer than
the newest one recorded in `drizzle.__drizzle_migrations` — it does not compare
the recorded set with the files, which is why a release checks the journal
first (*Before a release*).

**An editor cannot see a screen** — that is the permission model working. Users &
roles → the permission matrix.

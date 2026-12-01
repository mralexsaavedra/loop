# loop-ingest

> **Host mode (development / legacy).** Installing LOOP? [README → Setup → Server](../../README.md#server--the-page-the-food-log-and-the-iphone-sync-docker-no-clone): the
> `loop-server` / `loop-web` images carry this service.

The data service of the self-hosted stack: it receives your health data, keeps your
food log, journal and settings, and pulls Strava, so the page stays fresh with no manual work.

Two sources feed it:

- **Apple Health**, pushed from the iPhone by the iOS Shortcut
  ([`docs/ios-shortcut.md`](../../docs/ios-shortcut.md)) to `POST /ingest/health-auto-export`. The path
  keeps the name of [Health Auto Export][hae], an app that can post the same way.
- **Strava**, pulled from its API on a timer (and on demand, see `POST /sync`).

## Why raw first

The service stores every payload verbatim in `raw_payload` together with the headers
the client sends; the host-side sync (`data/apple-health/sync-shortcut.mjs`, part of `npm run sync`)
parses it into the extract CSVs. A parsing fix later is a re-sync, not a re-import.

## Endpoints

| Method | Path                          | Auth   | Response |
| ------ | ----------------------------- | ------ | -------- |
| GET    | `/healthz`                    | none   | `200` `{ok, strava, garmin?, degraded}` when the database answers (`strava`: `enabled` or `disabled`; `garmin: enabled` only when Garmin is configured); `degraded: true, reason: "strava_stale"` when Strava is configured and its last PERSISTED success is older than 6 h (or it never succeeded); Garmin never degrades it |
| POST   | `/sync`                       | none   | `202` `{ok, seq, coalesced, deferred?, strava?, garmin?}` (`garmin` only when Garmin is configured); never refuses (repeated clicks coalesce or defer) |
| GET    | `/sync/status`                | none   | `200` `{lastShortcutAt, lastStravaOkAt, lastStravaError, lastTriggerAt, lastTriggerError, lastTriggerErrorSeq, triggerSeq, stravaConfigured, garminConfigured, lastGarminOkAt, lastGarminError, garminKeyExpires}` (coarse codes only, cached 5 s) |
| GET    | `/site`                       | session | loop-web's page decision, internal: with `X-HC-Site: 1` and the matched path in `X-HC-Site-Path` it answers `200` with only an `X-Accel-Redirect` (`/_open/<file>` in open mode, `/_user/<file>` or `/_user/users/<id>/<file>` for a session, `/_user/signin.html` for a visitor without one), `401` for `status.json` / a manual without a session, `202` + a data-free "being prepared" page (and one build request for that user) while a user's page is not built, `404` for a path outside the allowlist, `503` when the database cannot say; never a page of anybody's (see "Who is served which file" below) |
| POST   | `/ingest/health-auto-export`  | bearer | `202` with the stored row id; `400` on an empty body, invalid JSON or a `\u0000` anywhere in it (`code: "nul_character"`: Postgres cannot store it, so it is refused rather than a `500` the client retries forever); `413` over `MAX_BODY_BYTES` |
| POST   | `/sync/strava`                | bearer | `200` with the activity count; `409` when unconfigured |
| POST   | `/sync/garmin`                | bearer | `200` `{ok, activities}`; `409` when Garmin is not configured; `503 garmin_unavailable` while its migration group is unavailable |
| GET    | `/export/raw`                 | bearer | `200` with `[{id, received_at, payload}]` (at most `limit` rows and about 32 MB of payloads per page; `X-Has-More: true` when the byte budget cut it); `400` on a bad query |
| GET    | `/export/strava`              | bearer | `200` with `[{id, start_local, sport_type, moving_time, elapsed_time, distance, average_heartrate, max_heartrate, suffer_score, kilojoules, total_elevation_gain, start_utc, device_watts, trainer, hr_hist}]`; `400` on a bad query |
| GET    | `/export/garmin`              | bearer | `200` with `[{id, start_local, start_utc, type, duration_s, avg_power, norm_power, avg_hr, max_hr, plan_status, plan}]` (`plan_status`: `ok` / `none` / `pending`; `plan` = `{steps: [{i, intensity, dur_type, dur, target, low, high, value}]}` only when `ok`; never names, notes or the payload); `200 []` when Garmin is not configured; `503 garmin_unavailable` while its migration group is unavailable; `400` on a bad query |
| POST   | `/strava/activities/:id/annotate` | bearer | `200` `{ok, id, updated, name_changed, description_changed, current_name, current_description, name_is_default, had_description, dry_run, overwrite}`: writes `{name?, description?}` to the Strava activity, the description only when it has none and the name only over Strava's automatic title (`overwrite: true`: an edit the owner asked for replaces both) (see "Naming and describing an activity" below); `400` (`bad_body`, `unknown_field`, `bad_field` + `field`, `nothing_to_write`), `404 activity_not_found`, `409 strava_write_scope_missing` / `strava not configured`, `415`, `429 strava_rate_limited`, `502 strava_auth` / `strava_network` / `strava_error` |
| GET    | `/food/products`              | header | `200` `{products}`: active products (per-100 macros, store, serving size, `servingDefault`) |
| POST / PUT / DELETE | `/food/products[/:id]` | header | create `201` / edit `200` (PUT = the whole product) / archive `200`; `409 barcode_exists`, `400 atwater` unless `force`; `servingDefault: true` (log by serving by default) only with a `servingSize`, else `400 invalid` |
| GET    | `/food/recipes`               | header | `200` `{recipes}` with macros COMPUTED from the products + basic snapshots (`perServing` or `per100` cooked) |
| POST / PUT / DELETE | `/food/recipes[/:id]`  | header | create / edit / archive, same rules; `400 atwater` (a basic snapshot) unless `force` |
| GET    | `/food/log?date=YYYY-MM-DD`   | header | `200` `{date, entries, totals}` |
| POST / DELETE | `/food/log[/:id]`      | header | add `201` `{entry, totals}` (macros snapshotted; a retry with the same `requestId` answers `200` with the stored row) / delete `200` |
| GET    | `/food/off?barcode=` / `?q=`  | header | `200` `{product}` / `{results}` from Open Food Facts, normalized; nothing saved |
| GET    | `/food/log/summary?from=&to=` | header | `200` `{from, to, days: [{date, k, p, c, f, n, missing, groups}]}`: per-day sums of the stored snapshots (≤ 120 days; a macro no entry states is `null`) |
| GET / PUT | `/food/settings`           | header | `200` `{settings: {goal, targetWeightKg, locale, updatedAt}}`; PUT = partial update `{goal?, targetWeightKg?, locale?}` (`null` clears the target or the language; `locale` = the page language, `es` or `en`); `503 settings_unavailable` when its migration failed |
| GET / PUT | `/food/profile`            | header | the in-page onboarding document: `200` `{profile: {name?, sex, birthdate, heightCm, weightKg, activity, goals, targets, updatedAt} \| null}`; PUT saves it: its own fields replace the stored ones, the identity fields are merged (a save without `name` keeps the stored name) (adult birthdate, height 120–230, weight 30–250, `activity` sedentary / light / active, `goals` = the goals the safety screen allowed, all twelve `targets` cells `{kcal, p, f}` as integers); name / sex / birthdate / height are stored in the profile document (`/documents/profile`, merged at its next revision) and the rest in `app_profile` (`src/profile-db.js`); GET composes them; needs both `sql/011_profile.sql` and `sql/012_documents.sql`: either failing, or the start-time move of an older onboarding's identity failing, only answers `503 profile_unavailable` here |
| GET    | `/export/athlete`             | bearer | `200` with the latest athlete snapshot: `{fetchedAt, firstname, lastname, city, state, country, profile, profileMedium, measurementPreference, athleteType, bikes, shoes, gearScopeMissing, devices}` (nulls / empty lists when nothing is stored) |
| GET / PUT | `/documents/:kind`         | bearer | the token user's documents, `kind` = `plan` / `training` / `profile` (see "Documents" below): GET `200` `{kind, document, revision, updatedAt}` (`document: null, revision: 0` before the first save); PUT `{revision, document}` `200` `{kind, revision, updatedAt}`, `409 revision_conflict` with the current `revision`, `400 invalid` + `field`, `413` over 256 KB; `503 documents_unavailable` when its migration failed |
| GET    | `/export/files`               | bearer | container mode only (else the plain `404`): `200` `{files: [{path, size, sha256, mtimeMs}], site: {processedSeq, error, errorSeq}}`, the allowlisted part of the data root a coach clone mirrors (see "Files export" below) |
| GET    | `/export/file?path=`          | bearer | container mode only: `200` the bytes of one manifest path (`application/octet-stream`, `content-length`); `400 invalid_path` (`..`, `.`, an empty segment, a backslash, NUL, absolute, over 1024 characters), `404 not_found` for anything not in the manifest at request time |
| GET    | `/journal/day?date=YYYY-MM-DD` | journal | `200` `{day: {date, answers, notes, updatedAt}}` (empty when never journaled) |
| PUT    | `/journal/day`                | journal | full replace of one day `{date, answers, notes?}`; no answer and no note removes the day |
| GET    | `/journal/summary?from=&to=`  | journal | `200` `{from, to, days: [{date, answers, notes}]}` (≤ 366 days) |
| GET / PUT | `/journal/settings`        | journal | `200` `{behaviors: {key: on}}`; PUT takes a partial `{behaviors: {key: bool}}` |

`bearer` = `Authorization: Bearer <token>`, and the token decides **whose data the request acts for** (see "Users, login and
machine tokens" below): the env `INGEST_TOKEN` is user 1's, a per-user machine token (`hct_…`) belongs to the user it was
issued to, and the server's own refresh child holds a run credential (`hcr_…`, read-only, one run, one user). The env token is
compared in constant time; Health Auto Export can only send a static header, so the token is the whole security boundary
of the machine routes.
`header` = no token, but the request must carry `X-HC-Food: 1` (see "Food log" below); `journal` = the
same with `X-HC-Journal: 1` (the behaviour journal, [`docs/journal.md`](../../docs/journal.md); same Host,
Origin, JSON and size checks as the food routes, `src/journal.js`).

Every failed bearer check is logged as `{"event":"unauthorized","path","reason","remote","count"}`
(`reason`: `missing`, `malformed` or `invalid`; `count`: failures since the service started), never with
the presented token: a rising count in `docker compose logs loop-ingest` is a misconfigured client or
someone guessing.

## Users, login and machine tokens

One install serves several people; every stored row has an owner (`user_id`, `sql/016`..`022`) and every store function takes
that user's id ([`docs/lan-services.md` → Data ownership](../../docs/lan-services.md#tenancy)). Who a request acts for:

- **A person at the page** (`/food/*`, `/journal/*`, `POST /sync`, `GET /sync/status`): the user of the session cookie
  `hc_session` (`HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS), made by `POST /auth/login` `{username, password}`
  (needs the header `X-HC-Auth: 1`; `GET /auth/session` says who is signed in, `POST /auth/logout` ends it; passwords are
  scrypt-hashed, sessions are server-side rows). While **no user has a password** the install stays in **open single-user
  mode**: these routes act for user 1 without a login, exactly as before login existed (the start-up log says
  `"mode":"open"`). As soon as one user has a password a session is required and these routes answer `401` without one. Login is
  rate-limited (30 attempts per client address and 8 per username per 15 minutes, `429`); the details and residual risks are in
  [`docs/lan-services.md` → Login](../../docs/lan-services.md#login-loops-own-accounts). Users are created, and passwords set,
  with the user script (no self sign-up).
- **Who is served which file** (`GET /site`, `src/site-routes.js`): loop-web's nginx proxies `/`, `/index.html`, `/status.json` and
  `/manuales/<file>.pdf` here, with the browser's cookie, and obeys the `X-Accel-Redirect` in the answer (the owner's file in open
  mode, a session's own tree, the data-free sign-in page `signin.html` without a session; `users/…` and every other path is a
  `404`). In container mode the service also keeps the **open-mode marker** `<HC_SITE_DIR>/.hc-open-mode` (it exists exactly while no
  user has a password; rewritten at start-up and every 2 s) that lets nginx fall back to the owner's static files while this service
  is down, and only then. It asks the session's identity only (a refresh child's run credential is no way to a page). The
  full table, the caching and the fail-closed rule: [`docs/lan-services.md` → How a page is
  served](../../docs/lan-services.md#how-a-page-is-served).
- **A machine** (`bearer` routes): the user of its token. The env `INGEST_TOKEN` is user 1's token: it is not stored, never needs
  the database and works across the upgrade unchanged. A **machine token** is `hct_` plus 43 characters (32 random bytes),
  issued per user with the user script, stored only as its SHA-256 (`machine_token`, `sql/024`), shown once, revocable at
  once (one indexed lookup per request, no cache; `last_used_at` is written at most every 5 minutes). An unknown, malformed or
  revoked token is the same `401 {"error":"unauthorized"}` as a wrong env token; a database that cannot answer the lookup is a
  `500` with the route's generic body (never a pass), while the env token still works. There is deliberately **no
  failure budget for unknown tokens** (it cannot be keyed per client behind nginx without letting one client lock the others
  out; see [`docs/lan-services.md` → Machine tokens](../../docs/lan-services.md#machine-tokens)).
- **The server's own refresh child**: a **run credential** (`hcr_` plus 43 characters) minted per child run and put in its
  environment as `INGEST_TOKEN`, for every user including user 1. It lives in memory (only its SHA-256), is read-only (a `GET`
  or `HEAD` is accepted, anything else is `401`), is the identity of its user on the person routes the syncs read (`/food/*`,
  `/journal/*`) and is revoked when the child exits (6 h backstop). This is why the owner's food, journal, settings and
  onboarding syncs keep working once a password exists, while the env token is no identity on those routes.
- **A person's machine token on the person routes**: `/food/*`, `/journal/*` and `/sync` also take a user's machine token
  (`Authorization: Bearer hct_…`) as that user's identity, for reads and writes: it is how a coach clone logs food for the
  person it is connected as (`node scripts/person-api.mjs`, the `/food-log` skill). A token shaped like one that does not
  resolve is `401`, also in open mode; the page (`GET /site`) never takes a token.

What a token reaches: ingest, `/export/raw|strava|garmin|athlete`, `/documents/:kind`, `/export/files` and `/export/file` act
for the token's user only, and so do `POST /sync/strava`, `POST /sync/garmin` and `POST /strava/activities/:id/annotate`: they
run the token user's own Strava / Garmin (their own credentials, [below](#providers-per-user)) and answer the existing
`409 {"error":"strava not configured"}` / `"garmin not configured"` to a user who has none.

**The user script** (`scripts/user.js`; in the loop-server image, which carries the database settings:
`docker compose exec loop-server node services/loop-ingest/scripts/user.js …`):

| Command | What it does |
| --- | --- |
| `add <username>` | creates a user (lowercase `[a-z0-9._-]`, 1 to 64 characters) with no password: it cannot sign in yet |
| `set-password <username>` | sets the password (12 to 256 characters; asked twice without echo on a terminal, or the whole piped stdin minus one trailing newline); ends every session of that user |
| `list` | usernames, whether a password is set, created date, admin, shares (never a hash) |
| `admin <username> on\|off` | makes a user an admin, or stops it. The install's first user is the admin after `sql/026`; the only admin is never turned off (exit 1, nothing changed) |
| `share <username> on\|off` | that user's consent to be viewed, read-only, by the admins; off for every new user |
| `rename <old> <new>` | renames a user (both names folded like every username): only `app_user.username` changes, so their sessions, tokens, provider credentials and data keep working; a taken name is refused (exit 1), an invalid one is a usage error (exit 2) |
| `delete <username> [--confirm <username>] [--dry-run]` | deletes a user and **every** row and folder of theirs; **it cannot be undone: dump the database first**. One transaction over every table of `IMPORT_TABLES` (children first) and then the user, rolled back entirely on any failure; only after it commits, their `users/<id>/` folders under the data root, the site folder and the files folder (read-only in the default install: its path is printed to remove by hand, exit 0). The owner (user 1) and an unknown user are refused (exit 1); the confirmation is the username typed again on a terminal, or `--confirm <username>` (the exact name) when scripted, and a missing or wrong one is exit 2 with nothing changed; `--dry-run` prints the rows per table and the folders and deletes nothing |
| `token add <username> [label]` | issues a machine token and prints it once, alone, on stdout (the confirmation goes to stderr) |
| `token list <username>` | id, label, created, last used, revoked (never a token or a hash) |
| `token revoke <id>` | revokes a token at once; the id is a positive safe integer (anything else is a usage error, exit 2) |

The same user management is available to a signed-in admin from the page through `/admin/*` (`src/admin-routes.js`;
routes and refusals in [`docs/lan-services.md`](../../docs/lan-services.md) → Security → Admin routes); both use the rules in
`src/user-admin.js`. `delete` also refuses the only admin (exit 1): make another user an admin first.

An admin can also view, read-only, a user who shares (`POST /auth/view`, `POST /auth/unview`, `POST /auth/sharing`;
[`docs/lan-services.md`](../../docs/lan-services.md) → Security → Coach view): while a session views somebody, every
request that is not a `GET` or `HEAD` is `403 read_only`.

**The import script** (`scripts/import-install.js`, `src/import-install.js`; guide: [Moving another install in as a person](../../docs/guides/several-people.md#moving-another-install-in-as-a-person)).
It moves another LOOP install into this one as an existing, empty user (`--as <username>`):
`SOURCE_DATABASE_URL=<url> node services/loop-ingest/scripts/import-install.js --as andrea [--source-data <dir>] [--with-providers] [--dry-run]`.
The source is the other install's dump restored into a scratch database (opened **read-only**; the URL is an environment
variable, never an argument of any command: in the container it is built inside `sh -c '...'` from the container's own variables, never passed as `docker compose exec -e`). Rules: both `schema_migrations` ledgers must be identical (files and hashes) and the listed tables
must have the same columns; only the source's user 1 is imported (rows of any other user refuse it); the target user must have no
row in any copied table (the first one that has is named); everything is ONE transaction (a failure writes nothing; the files are
staged and renamed into place after the commit); the schema and the ledger are never touched; other users' rows and folders are
never written. `IMPORT_TABLES` (in `src/import-install.js`) lists EVERY table with a `user_id` column, in copy order, as `natural`
(key kept under the new user id), `remap` (generated id replaced from the target's own sequence: `raw_payload`, `food_product`,
`food_recipe`, `food_log`; the references are rewritten with the same map: `food_recipe.ingredients[].productId`, `food_log.ref_id`
by `ref_type`; one that points at a row the source lacks refuses), `providers` (`strava_token`, `provider_credential`: only with
`--with-providers`) or `skip` (`sync_status`, `app_session`, `machine_token`: never). A test fails when a table with `user_id` is
not in the list. `--source-data` copies the other install's data folder into the user's data root and its `files/` folder into
the user's files folder (`lib/user-paths.mjs`): it never overwrites a non-empty folder, never follows a symlink, lists what it
skips (links, `server.json`, a `users/` folder) and counts what it copies; the folder must be OUTSIDE this install's data and files folders (anywhere inside them is refused) and readable by the server's user (an unreadable path is named, dry run included); rows are inserted in batches bounded by rows (500) and by about 32 MiB of text; `--dry-run` reads and checks everything and writes
nothing. Exit 0 = done, 1 = refused or failed (nothing written), 2 = bad usage. It cannot be undone except by restoring this
install's backup.

## On-demand refresh: `POST /sync` and `GET /sync/status`

The plan page's **Sync** button (through loop-web's nginx, `/api/sync`) and the
last step of the iOS Shortcut call `POST /sync`. It uses a **sequence
protocol**: no clock is compared anywhere.

1. A new click gets the next **trigger sequence** (`trigger_seq`, persisted in
   `sync_status`; at startup it resumes from the max of the DB value and the
   trigger file, so it never goes backwards). The answer is `202 {seq, coalesced: false}`.
2. It kicks the Strava pull, unless the last successful pull is less than
   5 min old. The timer loop, `POST /sync` and `POST /sync/strava` share ONE
   in-flight run, so they never overlap.
3. Once the pull settles (at most 90 s), it writes `seq` to
   `$TRIGGER_DIR/refresh` (`/trigger/refresh`, bind-mounted from
   `./trigger/refresh`) **atomically**: a temp file in the same directory,
   opened `O_CREAT|O_EXCL|O_NOFOLLOW`, then renamed over the target. A symlink
   at the target is refused. A failed pull still writes it, so the page
   rebuilds from what is stored.

The host watches that file with a systemd path unit and runs
`services/loop-web/refresh.sh`, which publishes `processedSeq` in its
`status.json`; the page reloads once `processedSeq >= seq` (details and install
steps: `services/loop-web/README.md`).

**Coalescing instead of rate limiting, and nothing dropped.**

- A click while the previous trigger is still pending (pull + write not done)
  gets `202 {seq: <current>, coalesced: true}` and causes no work: the rebuild
  has not started, so it will include whatever just arrived.
- A click within 60 s of the last completed write may carry
  newer data (the Shortcut POSTs its payload, then calls `/sync`, seconds after
  a Sync click). It gets a NEW seq, `202 {seq, coalesced: true, deferred: true}`,
  and ONE trigger write is scheduled for the end of the 60 s window. Later
  clicks in the window reuse that seq. The deferred run pulls Strava only if
  its own 5 min cooldown allows.

There is no `429`, so nobody can lock the user out, and cost stays bounded: at
most one trigger write (= one rebuild) per minute and one Strava pull per 5 min.
The 60 s window runs from the write's completion, not from the click, so a slow
Strava pull cannot produce two writes seconds apart. Nothing new is persisted
(the deferred seq is an ordinary `trigger_seq`). On `SIGTERM`/`SIGINT` a pending
deferred write is flushed at once (no Strava pull) and an in-flight run is
awaited for up to 2 s; past that the persisted seq is written directly, so the
trigger file and the DB agree (all bounded to 3 s). If the process dies without
that, the DB seq is ahead of the trigger file: at boot the service writes it
once (after 5 s, and no earlier than 60 s after the last recorded write), so
the host rebuild processes it and a waiting page completes.

`GET /sync/status` feeds the page's freshness line and the Sync button:
the newest payload's `received_at`, the last Strava success, the last Strava
failure as a **coarse code** (`strava_auth`, `strava_network`, `strava_other`,
or `strava_token_save` when a rotated refresh token could not be stored),
the last trigger time, `lastTriggerError` (`trigger_write`, or `build` in
[container mode](#container-mode)) with the seq it failed for, the current `triggerSeq`, and whether Strava is configured. Raw
error messages only go to the logs. The snapshot is cached for 5 s. State is
kept in memory and in the single-row `sync_status` table (`sql/003_sync.sql`),
so a restart keeps it; a failed DB read at startup is retried on the next
status request.

**Why these two routes have no token.** The page is a static file and cannot
hold a secret (the session cookie of the login, once a password exists, tells them whose build and status it is). `POST /sync` only schedules work the service already does on a
timer, reads no body and returns only a sequence number. `GET /sync/status`
returns timestamps, sequence numbers and codes, never health data, raw errors
or the payload itself (tests pin the exact key set and that no error text
leaks). The data endpoints (`/ingest`, `/export`, `/sync/strava`) keep the
bearer token.

**Exposure model.** This service is never exposed on its own: loop-web's nginx
is the only entry, on the LAN or behind a public tunnel, and proxies only
`POST /ingest/health-auto-export`, `/api/sync`, `/api/sync/status`,
`/api/food/*` and `/api/journal/*`, reaching this service as `loop-ingest:8088` over the `loop-net` Docker
network. Its port is published on the host only for the host's sync scripts (`"${INGEST_PORT}:8088"`, or only on
`INGEST_BIND` when set: `127.0.0.1` is the recommended hardening, [`docs/lan-services.md` → Network and bind address](../../docs/lan-services.md#network-and-bind-address)): keep it off the internet and never
forward it, `/export/*` or `/sync/strava` through a public proxy or tunnel (see
[`../loop-web/README.md` → Exposing behind an SSO tunnel](../loop-web/README.md)).

**Deploy order.** Create the trigger directory and hand it to the container's
`node` user (uid 1000) BEFORE `docker compose up`, or Docker creates it
root-owned: `mkdir -p trigger && sudo chown 1000:1000 trigger`. Then
`docker compose up -d --build` (runs the idempotent `003_sync.sql`). The full
host sequence is in `services/loop-web/README.md`. A failed write is logged
(`trigger_write_failed`), exposed as `trigger_write`, and never fails the request.

**Strava token persistence.** A rotated refresh token is saved with up to 3
attempts and growing backoff; if all fail it is kept in memory, status reports
`strava_token_save`, and the save is retried on the next refresh. A failed read
of the stored token is retried on the next refresh too (the env token is used
meanwhile).

### Container mode

`HC_BUILD=container` (the `loop-server` image, [`docker/`](../../docker/)) builds the page **inside the container**
instead of on the host: no trigger file, no systemd path unit, no cron, no `refresh.sh`. Unset (the default, this
folder's image and compose file) keeps the trigger file above, unchanged.

- The writer of step 3 becomes "run the builder for `seq`": a child process
  `node scripts/refresh.mjs --seq <seq> --wait-lock` from the repo root the image ships
  ([`docs/development.md` → Commands](../../docs/development.md#commands)). It syncs from this service
  (`INGEST_URL`, default `http://127.0.0.1:<PORT>`, and `INGEST_TOKEN` from the environment), validates the plan,
  builds the page, checks it and publishes it atomically into `HC_SITE_DIR` (default `/site`) with `status.json`
  (`commit` = the image version, error codes `build` / `sanity` / `lock`), then the device manuals.
- The child gets an **allowlisted environment** (`src/builder.js` `childEnvOf`): `PATH`, `HOME`, `USER`, `TZ`,
  `LANG`, `LANGUAGE`, `TMPDIR`, `INGEST_URL`, `INGEST_TOKEN`, `ASTRO_TELEMETRY_DISABLED`, `LOCALE`, `DATA_MODE`,
  `SHORTCUT_AUTOMATION` and every `HC_*`, `NODE_*` and `LC_*` variable: what `refresh.mjs`, the syncs and the page
  build read. This service's own secrets (`POSTGRES_PASSWORD`, the `STRAVA_*` credentials, `DB_*`) never reach it, and
  neither does the env `INGEST_TOKEN`: its `INGEST_TOKEN` is the **run credential** of the user it builds for (see "Users,
  login and machine tokens"), read-only and dead when the child exits.
- **Per user.** Every user has their own build: a data root, files folder, site dir and build dir (user 1's are the
  configured `HC_DATA_DIR`, `HC_FILES_DIR` and `HC_SITE_DIR`, unchanged; every other user's are under `users/<id>/` in each of
  them, `lib/user-paths.mjs`), their own sequence (`trigger_seq` row), coalescing, `status.json` and child. Builds are
  serialised across users, first come first served, so one child runs at a time whoever it is for. The timer builds the owner
  and every user in use (a live session or a token used within 30 days). In the host's trigger-file mode there is one rebuild
  for the whole install and another user's `POST /sync` answers `409 per_user_build_unsupported`
  ([`docs/lan-services.md` → Per-user data roots](../../docs/lan-services.md#per-user-data)).
- One child at a time: a request during a build is queued, and every request meanwhile coalesces onto ONE follow-up
  run for the highest seq. The writer counts as "written" once the run is started or queued, so the
  coalescing, deferral and 60 s window above apply unchanged, and `POST /sync` / `GET /sync/status` answer
  exactly as before.
- A child that exits non-zero or cannot start is logged (`build_failed`, `build_spawn_failed`) and exposed as
  `lastTriggerError: build` with its seq; the page shows the precise reason from `status.json`.
- An in-process timer replaces the host's hourly cron line: one build 5 s after the service listens (an empty site
  volume gets its page, and a seq handed out before a crash is published, so there is no boot recovery), then one
  every `HC_REFRESH_MINUTES` (default 60), each for the current seq. The owner's build is requested first on every tick and never waits on the lookup of the other users (bounded to 30 s, logged as `build_users_timeout`); a click and a tick during a running owner build coalesce into one follow-up. At startup the sequence resumes from the
  max of the DB value and the last publish's `processedSeq`. `SIGTERM` stops the timer and the running child
  (the publish is atomic: the last good page stays).

## Food log: `/food/*`

The LAN plan page's Nutrición tab logs what the user eats (Registrar), keeps their
supermarket products (Mis productos: Mercadona / Dia / Eroski / other) and their
own recipes (Mis recetas), through loop-web's `/api/food/` proxy. Tables in
`sql/006_food.sql` (an optional migration group): `food_product`,
`food_recipe`, `food_log`.

- **Settings** (`sql/007_settings.sql`, table `app_settings`, ONE row): the
  user's goal (`maintain` / `cut` / `bulk`) and target weight (35–250 kg,
  1 decimal), so every device that opens the page agrees, plus the page
  language (`locale`, `es` / `en`, `sql/013_settings_locale.sql`; the page
  build uses it, before `HC_LOCALE` and the plan's locale). Its own optional
  migration group: a failure only answers `503 settings_unavailable` on
  `/food/settings` (the food log keeps working, and the other way round). Same
  layers as every `/food/*` route (Host, Origin, `X-HC-Food`, JSON, body cap,
  write rate limit); unknown keys and out-of-range values are `400 invalid`.
  Same LAN trust model as the food log: any device on the LAN that talks to the
  service directly can read and change them (no secret on a static page), so
  never forward `/food/*` from a public proxy.
- **Summary** (`GET /food/log/summary`): per-day sums (`daySummaries`, the
  shared formula) and entries per Registrar group (breakfast / lunch / dinner /
  addon) for the page's adherence view; read-only, at most 120 days, at most
  20,000 rows read, and 30 reads / min per client address (`429 rate_limited`).

- **Products** hold per-100 g / ml kcal, protein, carbs and fat from the label or
  Open Food Facts, confirmed by the user (`source`: `off` / `label` / `manual`),
  plus an optional serving size (one yogurt) and barcode (unique among active
  products). Delete = archive, so recipes and old entries keep their reference.
- **Recipes** list their ingredients in the `ingredients` JSONB column, each either a
  product `{productId, amount}` (amount in the product's unit) or a BASIC of the public
  food DB (`data/nutrition/ingredients.json`, the page's FOOD_BASICS) as a SNAPSHOT
  `{basic, name, unit, amount, per100: {kcal, protein, carbs, fat}}`: `basic` = the
  DB key (`^[a-z0-9][a-z0-9_-]{0,63}$`), `unit` = `g` / `ml` / `ud`, `per100` = per
  100 g / ml, or per ONE unit for a `ud` food (whose `amount` is a count of units).
  The page sends the snapshot; the service validates it strictly (unknown keys
  refused, name ≤ 120, macros finite, ≥ 0, ≤ 900 kcal / 100 g, kept to 2 decimals,
  amount ≤ 10000) and refuses one whose kcal disagree with its macros with
  `400 atwater` unless the body says `force: true` (alcohol, polyols; `force` is not
  stored). The snapshot never changes when ingredients.json does. No migration:
  product-only rows are read and written exactly as before. A recipe may be made of
  basics only; archiving a product keeps the recipes that use it computed (re-saving
  one with that product is still `400 unknown_product`). Kind
  `serving` (tortitas, crepes, a shake: N servings) or `batch` (lentejas: total
  cooked weight, macros per 100 g cooked). Macros are always COMPUTED
  (`src/food-calc.js`, GENERATED from `lib/nutrition/foodlog.mjs` by the repo's
  `scripts/gen-food-calc.mjs` — never edit it here: change the lib, run
  `npm run gen:food-calc` at the repo root and rebuild this image; a root test
  fails while the committed file is stale), never typed.
- **Log entries** carry the user's LOCAL date (sent by the page), a meal slot
  (`breakfast`, `lunch`, `preworkout`, `postworkout`, `dinner`, `snack`) and a
  SNAPSHOT of their macros taken at log time, so editing a product later never
  rewrites history. A quick entry (`refType: quick`) is a label + kcal with
  optional macros; unknown macros stay `null`, never 0, and the day totals flag
  them (`missing`).
- **Validation**: strict JSON (unknown keys refused), body ≤ 16 KB (`413`),
  strings trimmed and capped (a `\u0000` or another control character but tab / line feed / carriage return is
  `400 invalid` with its `field`: Postgres cannot store U+0000, which was a `500`), per-100 kcal ≤ 900 and macros ≤ 100 g, dates must
  round trip, and a label whose kcal disagree with 4 p + 4 c + 9 f by more than
  25 % (or 10 kcal) answers `400 atwater` unless the body says `force: true`
  (fibre / polyols make real labels deviate; the page offers "save anyway").
  Errors are coarse codes `{error, field?}`, never raw DB text.
- **Open Food Facts** (`GET /food/off`, `src/off.js`): server side only, with a
  descriptive User-Agent, an 8 s timeout, no redirects, a 1 MB response cap, an
  in-memory 24 h LRU cache and token buckets (≤ 10 searches / min, ≤ 100 product
  reads / min; over → `429 off_rate_limited` without calling OFF). Only
  normalized fields are returned; a nutriment OFF lacks is `null` with
  `complete: false`, and the page asks the user to fill it from the label.
  Nothing from OFF is stored until the user saves the product.

**Why no token, and what keeps other websites out.** Like `/sync`, a static
page cannot hold a secret, so `/food/*` is unauthenticated and meant for the LAN
ONLY. Layers, in order:

1. **Host** (DNS rebinding): the `Host` must be an IP literal (v4 or bracketed
   v6), `localhost`, `loop-ingest` (the loop-web proxy hop over `loop-net`; `host.docker.internal`, its former
   name, still passes) or a name in
   `FOOD_ALLOWED_HOSTS`, else `421 misdirected`. loop-web's nginx refuses other
   names first (see its README).
2. **Origin** on writes (POST / PUT / DELETE), else `403 forbidden_origin`:
   `Sec-Fetch-Site`, when the browser sends it, must be `same-origin`; an `Origin`
   must name a host that passes the same check and, behind loop-web (whose nginx
   sends the Host the browser asked for as `X-Forwarded-Host`), be exactly that
   host and port. So another LAN address, another port of the same address or a
   rebinding name cannot write even when the allowlist would accept it. A request
   with neither header (curl, the food-log skill) is not a browser and passes. The
   SSO tunnel works as long as its public host is in `FOOD_ALLOWED_HOSTS` (nginx
   sees that host and the page's `Origin` names it).
3. `X-HC-Food: 1` on every request (`403`) and `Content-Type: application/json`
   on writes (`415`): from another site both need a CORS preflight, which this
   service never approves (no CORS headers at all).

Together they stop a website opened in a LAN browser from reading or writing
the log; they do not stop a device ON the LAN that calls the service directly
(the LAN-only trust model). Writes share one rate limit of 60 / min per client
address; behind loop-web every request comes from nginx, so it is one shared
budget. **A public reverse proxy must NEVER forward `/food/*`** (same list as
`/export/*`).

The Host / Origin checks, the 16 KB JSON body reader, the coarse error object
and the JSON response writers live in `src/http.js`, shared by the food and
journal routes (and, for the plain JSON writer, by `/ingest`, `/export/*` and
`/sync`).

**Isolated migration.** `006_food.sql` runs as an optional group: if it fails,
the service logs `food_migration_failed` and keeps ingesting, syncing and
pulling Strava; only `/food/*` answers `503 food_unavailable` until a restart
runs it successfully.

**Adding a migration.** See [Database migrations](#database-migrations).

**Idempotent adds.** The page sends a `requestId` (a UUID) with each add and
reuses it when it retries after a timeout or a lost answer; a unique index on
`food_log.request_id` makes the retry return the stored row instead of a
duplicate.

**Rollout.** `docker compose up -d --build loop-ingest` (runs `006_food.sql`),
then restart loop-web so its nginx picks up the `/api/food/` proxy
(`services/loop-web/README.md`).

## Documents: `/documents/:kind`

The nutrition plan (`plan`, the file `loop-data/cache/plan.json` in a clone), training program (`training`,
`loop-data/cache/training.json`) and profile (`profile`, `loop-data/cache/profile.json`) live in
the table `app_document` (`sql/012_documents.sql`, its own optional group `documents`), one row per user and kind
(each user's `revision` counts that user's saves; a token only ever reaches its own user's documents).

- **Clients.** The coach and the server's own page build, never the browser: the routes take the bearer token
  (the env `INGEST_TOKEN` or a machine token, checked first, so a client without it learns nothing, not even whether a kind exists; its 401
  closes the connection, so an unauthenticated upload is never read), and
  loop-web's nginx never proxies them (`scripts/loop-web-config.test.mjs` pins that).
- **Revisions.** Each save increments `revision`. A PUT names the revision it read (`0` before the first
  save); when another save happened in between it gets `409 revision_conflict` with the current revision and
  nothing changes, so two writers never overwrite each other silently. Concurrent saves at the same revision:
  exactly one wins.
- **Validation.** Structural here: the document is a JSON object, a plan has the objects `data`, `targets` and
  `dayPlan`, a program has `days`, and no string or key holds `\u0000`; unknown body keys are refused. The full
  rules (`lib/nutrition/macros.mjs` `validateNutrition`, which needs `ingredients.json`; `lib/training/program.mjs`
  `validateProgram`; `lib/profile/profile.mjs` `validateManual`) cannot run in this image: the coach runs them
  before a PUT and the page build runs them again.
- **Storage.** `data` is a Postgres `json` column, not `jsonb` (which sorts keys): the key order the page lists
  meals and options in survives a round trip. Values come back as parsed JSON, the way the build reads a file:
  `1.0` is `1`, `1e2` is `100`, and integer-like keys come first.
- **Size.** Up to 256 KB per request (a personal plan is about 36 KB), above the 16 KB of the page routes.
- **Logs.** A save logs `{"event":"document_saved","kind","revision","bytes"}`, never the content.

## Files export: `/export/files` and `/export/file` (container mode)

In container mode (`HC_BUILD=container`, the `loop-server` image) the server owns the processed data in its data root
(`HC_DATA_DIR`, `/data`), and a coach clone's `npm run sync` mirrors part of it instead of syncing on its own
([`docs/data-pipeline.md` → Coach as a client](../../docs/data-pipeline.md#coach-as-a-client-of-a-loop-server)).
`src/files-export.js`:

- **Per user.** The routes serve the **token's own user's** tree: the env token is user 1, a machine token its user, a
  refresh child's run credential its run's user. User 1's tree is the configured `HC_DATA_DIR` / `HC_FILES_DIR` /
  `HC_SITE_DIR` exactly as before; another user's is `users/<id>/` under each of them (`lib/user-paths.mjs`). The folder
  `users` is reserved at those roots: user 1's listing never includes it, and no part of a request picks a root (`..`,
  `users/<id>/…`, another user's `files/users/…` and a symlink into another user's tree are refused). The manifest's `site`
  is that user's `status.json`. Everything below applies inside each user's roots.
- **Allowlist.** `extract/`, `profile/`, `foodlog/`, `files/documents/` and `files/manuals/` (`files/` is
  `HC_FILES_DIR` when set), recursively, regular files only. Never `cache/` (the document copies: the clone pulls
  those through `/documents/:kind`, with its local-edit protection), `files/import/` (the Health zips), `import-work/`,
  `import-state.json`, nor, inside the allowlisted folders, a hidden name (`.shortcut-cache.json`), a temp, lock or
  backup file (`*.tmp`, `*.lock`, `*.bak`) or a symlink (file or folder: never followed, listed or served).
- **Manifest.** `GET /export/files` lists them sorted by path with `size`, `sha256` and `mtimeMs`, plus `site`: the
  last publish's `processedSeq` and a failed build's `error` / `errorSeq` from `HC_SITE_DIR/status.json` (what a
  client waits on after its `POST /sync`). The sha256 is cached per file by (size, mtimeMs), so a client polling the
  manifest every 2 s only re-hashes what changed.
- **Download.** `GET /export/file?path=` serves one path that is in the manifest at request time (listed again on
  every request), opened without following a symlink, streamed with its `content-length`. A malformed path is
  `400 invalid_path`; anything else not listed (a folder, `cache/plan.json`, a file deleted since) is `404 not_found`.
- **Inside the folder, proven after the open.** `O_NOFOLLOW` only covers the last path component, so the opened
  file is checked before a byte is sent: it must be the inode the listing saw (dev, ino) and sit at the listed place
  with no symlink below the data root (the kernel's path in `/proc/self/fd/<fd>`; without `/proc`, a component
  `lstat` walk). A folder swapped for a symlink between the listing and the open (`extract/sub` → an outside folder)
  is a `404`, never served; the manifest opens each file the same way before hashing it, so it never carries an
  outside file's size or sha256. The listing itself never descends into a symlinked folder.
- **The base may be a mount.** The data root and the files folder itself (`HC_FILES_DIR`, `/data/files`) may be a
  bind mount or a symlink, by design (the owner's mounts): their real path is the reference, and the rules above
  apply to everything below them.
- **Security.** The bearer token (the env `INGEST_TOKEN`, a machine token or a run credential), checked first: no token is
  `401` even for a bad path. Outside
  container mode the routes are not mounted, so a host-mode server answers the plain `404` of an unknown path, which
  is how a clone tells the two apart. loop-web's nginx never proxies them (`scripts/loop-web-config.test.mjs`).
- **Logs.** `{"event":"export_files","count","bytes"}` and `{"event":"export_file","bytes"}`: never a path (document
  names are personal) nor any content; a failure logs only its error code. A listed file the manifest could not open
  (unreadable, swapped for a symlink, outside its folder) is left out of the manifest with one
  `{"event":"export_file_skipped","code","count"}` line per reason (`EACCES`, `ELOOP`, `ENOENT`, `not_file`,
  `outside`): the code and a count, no path. Every line also carries `"user":<id>` for a user other than the owner (the owner's lines are unchanged).

## iOS Shortcut ingestion

A plain iOS Shortcut can feed the same endpoint as Health Auto Export: it runs
"Find Health Samples" queries, joins each result into a newline-separated string
and POSTs one JSON object to `/ingest/health-auto-export` with the bearer token
and an `Automation-Name` header (stored in `raw_payload.automation`).

```json
{
  "hrv":    "2030-01-02T08:00:00+01:00;42.1\n…",
  "rhr":    "2030-01-02T00:05:00+01:00;55\n…",
  "weight": "2030-01-02T07:00:00+01:00;70.3\n…",
  "sleep":  "2030-01-01T23:30:00+01:00;2030-01-02T01:00:00+01:00;Core\n…"
}
```

Point metrics (hrv, rhr, vo2max, weight, bodyfat, leanmass, waist, wrist_temp,
hr_recovery) are
`start;value[;source]` (body fat / lean mass carry the scale's source), day-grouped values from the phone (active/basal energy, respiratory and
walking_hr means where `0` = no data, dietary intake as `diet_kcal` / `diet_protein` /
`diet_carbs` / `diet_fat`, and steps sent
per device as `steps_watch` / `steps_phone`, because a merged steps total sums the
devices) are `start;value`, sleep is `start;end;stage`. The full key table and a
step-by-step build are in [`docs/ios-shortcut.md`](../../docs/ios-shortcut.md). A key is omitted or empty when its query
returned nothing. Runs may overlap (rolling window); the reader dedups.

### Reading payloads back: `GET /export/raw`

| Query        | Meaning |
| ------------ | ------- |
| `automation` | required; matches the `Automation-Name` header |
| `since_id`   | return rows with `id >` this (default `0`) |
| `limit`      | page size, default 500, max 1000 |

Rows come back oldest first; page by passing the last `id` as `since_id`. A page also
stops after the payload that takes its stored sizes (`byte_size`) past **32 MB**, always holding at least one
row, so 500 payloads of up to 8 MB never sit in the service's 512 MB at once; such a byte-capped page is
shorter than `limit` and answers `X-Has-More: true` (otherwise `false`; the body stays a plain array). A
client that stops at the first short page (the repo's sync today) picks up the rest from its cursor on its
next run; one that reads the header pages on. Same constant-time bearer check as ingest, and only counts are
logged (`exported`, with `more`). The repo's
`npm run sync` (`data/apple-health/sync-shortcut.mjs`) uses it to merge Shortcut
samples into the Apple Health extract CSVs (export rows win; Shortcut rows fill
only dates the export does not cover, tagged `source=Shortcut`).

### Reading Strava activities back: `GET /export/strava`

| Query        | Meaning |
| ------------ | ------- |
| `since_id`   | return rows with `id >` this (default `0`) |
| `limit`      | page size, default 500, max 1000 |

Rows come back oldest first, one per stored `strava_activity`, with only the
fields the workout sync needs — never the activity `name` or the full stored
payload. `start_local` is read from the JSON payload (`start_date_local`)
rather than the `start_local` column, because the upsert in `sync.js` never
refreshes that column on an edit. Same constant-time bearer check as every
other endpoint here, and only counts are logged. The repo's
`data/apple-health/sync-strava.mjs` uses it to merge Strava activities into the
Apple Health extract CSVs the same way the Shortcut sync does (export rows
win; Strava rows fill only dates the export does not cover, tagged
`source=Strava API`).

If the image predates this endpoint, `GET /export/strava` answers `404` — the
`loop-ingest` container needs a rebuild/restart (`docker compose up -d
--build loop-ingest`) before the Strava sync can run. The same applies when a
new field is added to the response (e.g. `total_elevation_gain`, which feeds the
`elevation_m` column of `workouts.csv`): an un-rebuilt image still answers, but
without the field, so the column stays blank until the rebuild and the next
`npm run sync:strava` (which prints a stale-image warning when no activity carries
elevation). Likewise `start_utc` (Strava's UTC `start_date`) and `device_watts` (true only for a
real power meter) feed `rides.csv` and the power-meter correction of the Watch's active energy on
ride days; without them the sync warns and the correction stays off. `trainer` (Strava's indoor
flag) files a trainer ride as `IndoorCycling`; without it the sync warns and indoor rides stay outdoor.

### Per-workout HR zones: the HR-stream backfill (`hr_hist`)

After each successful activity pull (and after the athlete refresh, so the two never overlap) the
sync loop runs ONE bounded batch of the HR-stream backfill (`src/hr-zones.js`, table
`strava_activity_hr` from `sql/008_strava_hr.sql`, a core migration): for activities that have
heart rate (`has_heartrate` / `average_heartrate`) and no stored row yet, newest first, it calls
`GET /activities/{id}/streams?keys=time,heartrate&key_by_type=true` and stores only an aggregate —
seconds spent at each whole bpm (`hr_hist`, `{"142": 37, ...}`), never the raw stream. Each sample
owns the time until the next one; a gap over 30 s (pause, dropout), a non-increasing time and a
missing or implausible (< 30 / > 250 bpm) reading add nothing. `GET /export/strava` returns it as
`hr_hist` (null until the backfill reaches the activity, or when it has no HR); the repo's
`sync-strava.mjs` cuts the zones (% of max HR) from it, so a change of max HR never needs a refetch.

**Rate limits.** Strava allows 100 requests / 15 min and 1000 / day per app, shared with the
activity pull (1-2 calls per run) and the daily athlete refresh. The backfill fetches at most
**10 streams per run**, and never more than **30 in the last 15 min** or **300 in the last 24 h**,
counted from `strava_activity_hr.fetched_at` (a restart does not reset the budget). With the 30-min
loop that is ~300 activities a day: a history of ~1000 activities with HR fills in about 3-4 days,
then each new activity is picked up by the next run. Every definite answer is stored and never asked
again (`ok`, `no_hr` = no HR stream, `not_found` = 404). The streams of a private activity need the
`activity:read_all` scope the service already asks for.

**Failures and back-off** (`sql/009_strava_hr_retry.sql`). Each streams request is aborted after
**15 s** (`STREAMS_TIMEOUT_MS`). A **429** is app-wide: it stops the whole batch and records nothing
(`strava_hr_backfill_failed`, `rateLimited: true`). A **transient** failure of one activity — a 5xx,
a network error or the timeout — only skips that activity: it is stored as status `retry` with
`attempts` + 1 and `last_error_at` (`strava_hr_activity_failed` in the log) and the batch goes on with
the next activity. A `retry` row is due again **30 min × 2^(attempts − 1)** after its last failure
(30 min, 1 h, 2 h, 4 h; capped at 24 h); the **5th** failure stores status **`failed`** and the
activity is never asked again (it has no `hr_hist`, so its day panel shows no zones). A failed call
still sets `fetched_at`, so it counts against the budget. Any other error (token refresh, 401, the
database) stops the batch without recording anything. None of this ever fails the activity sync or
its status. To list or re-arm given-up activities:
`SELECT activity_id, attempts, last_error_at FROM strava_activity_hr WHERE status = 'failed'`;
deleting a row makes the backfill fetch it again.

Strava also exposes the athlete's own heart-rate zones (`GET /athlete/zones`, needs
`profile:read_all`); they are NOT used: the page applies one documented % of max HR model
(docs/training.md) so the zones stay comparable with the reference.

**Rollout.** `docker compose up -d --build loop-ingest` (runs the idempotent `008_strava_hr.sql`
and `009_strava_hr_retry.sql`);
the backfill starts on the next sync run. An older image keeps answering `/export/strava` without
`hr_hist`, and the page simply shows no zones.

### Naming and describing an activity: `POST /strava/activities/:id/annotate`

Lets the owner's tools say what an activity WAS (for example the training session of that day, from a
private script in `local/`): body `{ "name"?: string ≤ 255, "description"?: string ≤ 8000, "dry_run"?: bool,
"overwrite"?: bool }`,
`Content-Type: application/json`, the bearer token. The route reads the activity detail from Strava
(`GET /activities/:id`; `/export/strava` never exports names), then writes with one `PUT` only what is safe:

- the **description** only when the activity has none (blank counts as none);
- the **name** only when it is Strava's automatic title: the WHOLE title is `<time of day> <sport>` in English
  (`Morning Run`, `Lunch Ride`, `Evening Weight Training`) or `<sport> <time of day>` in Spanish
  (`Carrera matutina`, `Bicicleta por la tarde`), over a closed list of Strava sport names
  (`isDefaultActivityName`). Anything else, a time-of-day word inside a longer title included (`Night Owls 10K`,
  `Tirada larga de la tarde con Ana`), is a title the owner typed and stays.

So it never overwrites what the owner wrote, and calling it twice changes nothing the second time.
`overwrite: true` lifts both guards for an edit the owner asked for explicitly ("put today's intervals in that
run"): every given field that differs is replaced. Every answer carries `current_name` and
`current_description`, so a caller can read them with `dry_run` first and merge rather than replace.
The bearer check comes first (`401` before any other answer). `dry_run: true` answers the same decision (`current_name`, `name_is_default`, `had_description`,
`name_changed`, `description_changed`) and writes nothing. A rename also updates the stored row's `name`.

It needs the `activity:write` scope: a token authorized without it answers
`409 strava_write_scope_missing` (grant it with the steps under "Gear needs the `profile:read_all`
scope" below; the read sync keeps working meanwhile). Each Strava call times out after 15 s
(`502 strava_network`); a `429` is `429 strava_rate_limited` (two calls per activity, from Strava's shared
budget of 100 requests / 15 min). Not proxied by loop-web's nginx: only a client holding `INGEST_TOKEN`
reaches it, on the ingest port. Log events: `strava_annotated` (`id`, which fields), `strava_annotate_failed`.

### Reading the athlete profile back: `GET /export/athlete`

The sync loop also refreshes a snapshot of the Strava **athlete** (name, city/state/country,
profile photo URLs, measurement preference, athlete type) and their **gear** at most once per
24 h (`src/athlete.js`, table `strava_athlete` from `sql/004_athlete.sql` +
`sql/005_athlete_refresh.sql`). It starts in the background AFTER a successful activity pull has
been recorded, so `POST /sync` and the status never wait on it: `GET /athlete`, then `GET /gear/{id}`
for every bike / shoe on the athlete plus every `gear_id` seen on stored activities (brand, model,
frame type, weight, distance in metres, retired flag). Only one refresh runs at a time, and its
Strava calls are aborted after 60 s. A failed refresh is logged (`strava_athlete_failed`), its time
is stored in the row (`last_failure_at`, so a restart does not retry at once), it is retried after
1 h, and it never fails the activity sync or its status. When a `GET /gear/{id}` fails transiently
(5xx / network) the snapshot is still saved, flagged `gear_partial`, and refreshed again after 1 h
instead of 24 h; a 4xx for one gear id (missing scope, not the athlete's) is a final answer.

The response carries profile fields only: never the athlete id, username, sex, body weight or the
raw payload (the repo takes body weight from the scale). `devices` is derived from the stored
activities' `device_name` (`[{name, count, lastUsed}]`, `lastUsed` = the local start day of the
newest activity); summary activities normally carry it, and an activity without it is simply not
counted. Photo URLs are returned only when they are `https://` (Strava sends a relative
placeholder path when the athlete has no photo). The repo's `npm run sync`
(`data/profile/sync-profile.mjs`) reads it into the gitignored `loop-data/profile/`.

**Gear needs the `profile:read_all` scope; naming activities (`POST /strava/activities/:id/annotate`) needs
`activity:write`.** The steps below grant any scope a token authorized earlier lacks. Strava returns `bikes` / `shoes` (and
`measurement_preference`) on `GET /athlete` only for a token granted `profile:read_all`. With a
`read,activity:read_all` token they are absent: the service then sets `gearScopeMissing: true`
(coarse flag, never an error) and still tries `GET /gear/{id}` for the gear ids seen on
activities. To grant the scope (nothing the running service uses changes until step 4, so every
step before it can be abandoned safely):

1. Back up `.env`: `cp .env .env.bak`.
2. Run `node scripts/strava-auth.js` (it asks for
   `scope=read,activity:read_all,activity:write,profile:read_all`; the authorize URL is
   `https://www.strava.com/oauth/authorize?client_id=<id>&response_type=code&redirect_uri=http://localhost/exchange_token&approval_prompt=force&scope=read,activity:read_all,activity:write,profile:read_all`)
   and let it write the new refresh token into `.env`. Check the URL Strava redirects to: its
   `scope=` parameter must include `profile:read_all` and `activity:write` (the consent screen lets you untick them).
3. Verify the new token BEFORE dropping the stored one. With the values from `.env` (type them or
   `set -a; . ./.env; set +a` in a subshell; never paste them into a shared log):
   ```bash
   curl -s -X POST https://www.strava.com/oauth/token \
     -d client_id="$STRAVA_CLIENT_ID" -d client_secret="$STRAVA_CLIENT_SECRET" \
     -d grant_type=refresh_token -d refresh_token="$STRAVA_REFRESH_TOKEN" | grep -o '"token_type":"Bearer"'
   ```
   It must print `"token_type":"Bearer"`; an `errors` / `invalid` body means the token in `.env` is
   wrong, so stop here and restore `.env.bak`. If the response carries a `refresh_token` different
   from the one in `.env`, Strava rotated it: put the new value in `.env` (the old one no longer works).
4. Back up, then drop the stored rotated token, which still carries the OLD scopes and would
   otherwise keep winning over `.env` (it is not rejected, just narrower):
   ```bash
   docker exec loop-db psql -U health -d health -c "DROP TABLE IF EXISTS strava_token_backup; CREATE TABLE strava_token_backup AS TABLE strava_token"
   docker exec loop-db psql -U health -d health -c "DELETE FROM strava_token"
   ```
5. Force a fresh snapshot instead of waiting 24 h:
   `docker exec loop-db psql -U health -d health -c "DELETE FROM strava_athlete"`, then restart
   (`docker compose up -d --force-recreate loop-ingest`, which also re-reads `.env`).
6. Check it worked: `curl -s localhost:8088/sync/status` must show no `lastStravaError`
   `strava_auth` after the first pull, and `GET /export/athlete` must carry `gearScopeMissing: false`.
   Then `docker exec loop-db psql -U health -d health -c "DROP TABLE strava_token_backup"`.

**Rollback** (step 6 shows `strava_auth`): restore the old credentials and restart:
`cp .env.bak .env`, then
`docker exec loop-db psql -U health -d health -c "INSERT INTO strava_token SELECT * FROM strava_token_backup ON CONFLICT (id) DO NOTHING"`
and `docker compose up -d --force-recreate loop-ingest`. The service is back on the old token and
the old scopes; re-run the steps from 2 when ready. Before step 4 nothing needs rolling back (the
stored token is untouched): just `cp .env.bak .env`.

`GET /export/athlete` needs an image rebuild (`docker compose up -d --build loop-ingest`,
which also runs the idempotent `004_athlete.sql`); an older image answers `404` and the profile
sync keeps its previous files.

After adding new Shortcut keys (e.g. `waist`, `diet_*`), run `npm run sync -- --full` once so
payloads already in the local cache are re-parsed; send `waist` in centimetres (see
`docs/ios-shortcut.md`).

## Strava

Optional. Without Strava credentials (the `STRAVA_*` values, which are **user 1's**, or a user's own, see
[Providers per user](#providers-per-user)) the service runs Apple Health ingestion
alone and `/sync/strava` answers `409`.

When configured, activities are pulled every `STRAVA_SYNC_MINUTES` (one scheduler walks every user that has Strava, one after
the other) and upserted
into `strava_activity` by id, read from Strava's `id_str` (ids can pass 2^53 from 2027-06-01, beyond what a
JavaScript number holds exactly). Each run re-reads a seven-day overlap window, so an
activity edited after upload — renamed, or given a description by the coach — is
picked up on the next pass rather than frozen at its first version.

The pull asks Strava for the activities after a cursor (the newest stored start minus that overlap, or
the beginning of time on a fresh database), which Strava returns oldest first, and upserts every page
of 100 as it arrives. So the first pull of a long history needs no single long run: if Strava's rate
limit (100 requests / 15 min) or anything else stops it partway, the pages already stored stay, and the
next run continues from the newest one instead of starting over.

Each run's outcome goes to the freshness status (`/sync/status`) as a coarse code. Writing that status is
bookkeeping apart from the pull: if it fails (the database down) it is logged as its own
`sync_status_write_failed` event (`outcome: ok | error`), never reported as a Strava failure, and a failed pull
still answers with its own error.

Access tokens are refreshed in memory with a 60-second slack; callers that need one while a refresh is
running (the activity pull, the athlete refresh, the HR backfill) wait for that same refresh. The refresh token
is the durable credential, and Strava may **rotate** it on any refresh: the
service stores the rotated value in the user's row of the `strava_token` table and
prefers it over `STRAVA_REFRESH_TOKEN`, which stays the owner's bootstrap for a fresh
database. If the stored token is rejected (for example after you re-authorized
and put a new token in `.env`), the env token is tried once (the owner's only: a user without
the env bootstrap has none to fall back to). A failing store
never blocks a refresh. The token is never returned by any endpoint or logged.
A failed or rate-limited sync is logged and never takes the ingest endpoint
down with it. Every Strava request times out after 15 s and one run stops after 200 pages (20,000 activities;
what it stored stays, the next run continues), so a hung request never blocks the shared sync. The database pool logs an idle client's error (a Postgres restart) instead of
crashing, gives up connecting after 5 s (so `/healthz` answers while the database is down) and cancels a
statement after 30 s.

### Getting the Strava credentials (once, ~5 minutes)

1. **Create an API application** at <https://www.strava.com/settings/api> (logged in to Strava). Any name
   and category; *Website* `http://localhost`; **Authorization Callback Domain: `localhost`**. Note the
   **Client ID** and **Client Secret** it shows.
2. **Authorize your own account.** Open this URL in the browser where you are logged in, with your
   Client ID in place of `CLIENT_ID`:

   ```text
   https://www.strava.com/oauth/authorize?client_id=CLIENT_ID&response_type=code&redirect_uri=http://localhost/exchange_token&approval_prompt=force&scope=read,activity:read_all,activity:write,profile:read_all
   ```

   Click *Authorize*. The browser then lands on `http://localhost/exchange_token?...&code=XXXX&scope=...`
   and shows an error page — **that is expected**. Copy the `code` value from the address bar.
   The scopes: `activity:read_all` reads your activities (private ones included), `profile:read_all`
   your bikes and shoes, `activity:write` lets your tools name and describe an activity
   (`POST /strava/activities/:id/annotate`; it never changes anything else). Without it everything but that
   route works.
3. **Exchange the code for a refresh token** within a few minutes (the code is single-use and expires).
   Easiest: put `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET` in `.env` and run `node scripts/strava-auth.js`
   from this folder; it asks for the code and writes the refresh token into `.env` (then skip to step 4's
   `docker compose up -d`). On a **loop-server** install (`docker/docker-compose.yml`, whose image files are read-only)
   put both in `docker/.env`, `docker compose up -d`, then run the same helper inside the container with `--print`:

   ```sh
   docker compose exec loop-server node services/loop-ingest/scripts/strava-auth.js --print
   ```

   It reads the two values from the container's environment, asks for the code and prints the
   `STRAVA_REFRESH_TOKEN=...` line instead of writing a file: put it in `docker/.env` and `docker compose up -d`
   (step 4). By hand:

   ```sh
   curl -s -X POST https://www.strava.com/oauth/token \
     -d client_id=CLIENT_ID -d client_secret=CLIENT_SECRET \
     -d code=XXXX -d grant_type=authorization_code | grep -o '"refresh_token":"[^"]*"'
   ```

4. **Fill `.env`** with `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET` and `STRAVA_REFRESH_TOKEN`, then
   `docker compose up -d`. Check: `curl -s localhost:8088/sync/status` shows `"stravaConfigured":true`,
   and after the first pull `lastStravaOkAt` has a time and `/healthz` is not `degraded`.

A `401` / `invalid_grant` in step 3 means the code was used or expired: repeat step 2. Revoke access any
time at <https://www.strava.com/settings/apps>.

### Providers per user

One install serves several people, each with their OWN Strava and Garmin. A user's credentials are resolved in one place
(`src/provider-sync.js`):

1. **The user's own row** in `provider_credential` (`sql/025_provider_credential.sql`) wins. A Strava row holds that user's OWN
   Strava API app (client id + secret: an app may be limited to one athlete, so nothing assumes a shared app); their rotating refresh
   token keeps living in `strava_token`. A Garmin row holds their API key and, optionally, the expiry date.
2. **The env values** (`STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REFRESH_TOKEN`, `GARMIN_API_KEY`,
   `GARMIN_API_KEY_EXPIRES`) are the **owner's (user 1) only**: an install with just env values behaves exactly as before, and a
   user other than 1 NEVER uses them. When a row wins for the owner, the env refresh token is not used either (it belongs to the env's
   app).
3. No row and not the owner: that user has no provider (`409 … not configured`, `stravaConfigured: false` in their status).

There is no in-page OAuth callback (no new public route): the operator connects a user with the user script, which prints the
authorize URL of the user's Strava app, reads the client secret and the pasted code **without echo** (or from a piped stdin), exchanges
it and stores the app and the refresh token for THAT user:

```bash
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js strava andrea --client-id 123456
printf '%s\n%s\n' "$CLIENT_SECRET" "$CODE_OR_REDIRECT_URL" | docker compose exec -T loop-server node services/loop-ingest/scripts/user.js strava andrea --client-id 123456
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js garmin andrea --expires 2031-06-30
docker compose exec loop-server node services/loop-ingest/scripts/user.js strava andrea --remove    # also garmin andrea --remove
```

The Strava app must list `localhost` as its authorization callback domain, as for the owner. Secrets are never an argument and never
printed or logged. `strava <user> --remove` also deletes that user's stored refresh token (for the owner it returns them to the env
values; re-run `strava-auth.js` if the env refresh token is stale). The server notices a changed row at that user's next Sync or its
next scheduled pull (the sync object of a user is built lazily and rebuilt when their row changes). The secrets sit in the database
in clear (like the rotated refresh token always did): protect backups like the rest of the database. They are never sent to the page
build, a log, an error or `/sync/status` (which carries only `stravaConfigured`, `garminConfigured` and the Garmin expiry date, per user).

Schedulers: ONE per provider (Strava every `STRAVA_SYNC_MINUTES`, Garmin every `GARMIN_SYNC_MINUTES`) walks the users that have
credentials, one after the other (never two pulls of one provider at once); one user's failure is logged (`strava_sync_failed` /
`garmin_sync_failed`, with the user id and a coarse code or message, never a credential) and the next user still runs. `POST /sync`
pulls the **session user's** providers (each user's own 5-minute cooldown); the HR-stream backfill budget and the athlete refresh are
per user.

## Garmin

Optional. Without a Garmin key (`GARMIN_API_KEY`, the owner's, or a user's own, [Providers per user](#providers-per-user)) nothing changes: no Garmin loop, `/sync/status` says `garminConfigured: false`,
`GET /export/garmin` answers `200 []` and `POST /sync/garmin` `409`. It feeds the plan page's **planned workout vs
what was done** per session (Garmin Connect Personal API; the client side is `docs/data-pipeline.md`).

- **The key.** Create a personal API key at <https://connect.garmin.com/app/settings/personalApiToken> and put it in
  `GARMIN_API_KEY` (`docker/.env` on a loop-server install, then `docker compose up -d`; the owner's) or, for any user, store it with
  `scripts/user.js garmin <username>` ([Providers per user](#providers-per-user)). It is never logged, never in an error (it is
  scrubbed), never passed to the page build (not in `builder.js`'s child allowlist), never in `/sync/status`. The service exchanges it for a short-lived access token
  (`POST /personalapitoken-service/personal-api/personal-api-key/token`, `Authorization: ApiKey <key>`), kept in
  memory and re-obtained 60 s before it runs out (23 h when Garmin does not say); a data call answered `401` gets
  one fresh token and one retry.
- **Expiry.** A key lasts at most a year and the API does not report its expiry date: copy the date Garmin shows
  into `GARMIN_API_KEY_EXPIRES` (`YYYY-MM-DD`; anything else reads as unset). `/sync/status` returns it as
  `garminKeyExpires` and the page warns from 7 days before. A refused key (`401` / `403` on the token exchange, or a
  data call still refused with a fresh token) is recorded as `lastGarminError: "garmin_auth"` and the page shows
  the Garmin item as failing: create a new key, replace both values, `docker compose up -d`. Other failures are
  `garmin_network` (Garmin unreachable, a 15 s timeout) or `garmin_other`.
- **The loop.** Every `GARMIN_SYNC_MINUTES` (default 60, 1-10080; checked only when the env key is set; one scheduler walks every user
  with a key), plus `POST /sync`
  (under the same 5 min cooldown as Strava, its own last success) and `POST /sync/garmin`, all sharing ONE in-flight
  run. A run walks the activity list newest first (pages of 100, at most 100 pages) and upserts every page into
  `garmin_activity` as it arrives. Until one full walk of the history has finished, every run walks it all (so a
  first pull cut short never leaves a gap); afterwards a run stops at the newest stored start minus seven days.
- **The planned workout.** After an ok run a background batch asks, for at most 50 activities with no answer yet,
  newest first, `GET /activity-service/activity/{id}/workouts`, and stores in `garmin_activity_workout` the first
  workout's steps in a compact form (`i, intensity, dur_type, dur, target, low, high, value`: no workout or step
  names, no notes) as `ok`, or `none` when it followed no workout. A failure of one activity stores `retry` and
  backs off like the HR backfill (30 min doubling, capped at 24 h; the fifth failure gives up as `failed`, exported
  as `none`); a refused token or a `429` stops the batch.
- **Isolation.** Its tables are their own optional migration group (`015_garmin.sql`): a failure leaves the loop off
  and its routes at `503`. Its status lives in its own row (`garmin_sync_state`), never in the Strava fields, and a
  Garmin failure never touches the Strava pull, the build trigger (`POST /sync` still writes it, bounded by the same
  90 s wait) or any other route; what is stored stays.

## Database migrations

On every start the service applies the `sql/` files listed in `src/migrations.js`, in order:

- **Ledger.** The table `schema_migrations` (`name`, `checksum`, `applied_at`) records each file that ran;
  a recorded file never runs again. Each pending file runs in one transaction together with its ledger row,
  so it is either applied and recorded, or neither.
- **One migrator at a time.** The run holds a Postgres advisory lock (`pg_advisory_lock`, key `0x4c4f4f50`),
  so two processes starting together never migrate concurrently; the second waits, then finds everything
  recorded.
- **No statement timeout.** The pool's 30 s `statement_timeout` (meant for requests) is off for the migration
  run, the lock wait included (`SET statement_timeout = 0`); the client gets it back (`RESET`) before it returns
  to the pool.
- **Optional groups.** A failing core file fails the start; a failing optional group (`food`, `settings`,
  `profile`, `journal`, `documents`, `garmin`) is rolled back, logged (`<group>_migration_failed`), left unrecorded and retried on
  the next start, and only its routes answer `503` meanwhile. `013_settings_locale.sql` sits in the `settings`
  group, so if it ever failed, all of `/food/settings` (goal, target weight and language) would answer
  `503 settings_unavailable` until it applies.
  `014_food_serving_default.sql` sits in the `food` group the same way: a failure would turn every `/food`
  route to `503` until it applies.
- **Installs from before the ledger** (before the release that added it) have every file applied and none
  recorded: on their first start with the ledger every file runs once more (each is idempotent: `IF NOT
  EXISTS`, `ON CONFLICT DO NOTHING`, 009's `CHECK` dropped and re-created; no row is touched) and is
  recorded. Nothing to do by hand.

**Rule: never edit an applied migration; add a new file.** The ledger keeps each file's sha-256 (line
endings normalised); if a recorded file's content changed, the service refuses to start and logs
`startup_failed` with `migration <file> was changed after it was applied ...`. Restore the original file
(`git checkout -- sql/<file>`) and put the change in a new `sql/0NN_<name>.sql`, listed in `src/migrations.js`
(`CORE_MIGRATIONS` or an `OPTIONAL_MIGRATIONS` group); `test/migrations.test.js` fails if a file is missing,
listed twice or out of numeric order. Write new files idempotently too (`IF NOT EXISTS`), so a partly
recovered database can replay them.

Tests against a real Postgres (`test/pg/`): `TEST_DATABASE_URL=postgres://postgres:x@127.0.0.1:5544/postgres
npm run test:pg`, with any Postgres 17 where that user may `CREATE DATABASE` (e.g. a throwaway
`docker run --rm -e POSTGRES_PASSWORD=x -p 127.0.0.1:5544:5432 postgres:17-alpine`). Each test file creates
its own empty database and drops it; without the variable those tests skip (so `npm test` needs no
database). CI runs them in the `postgres` job.

## Configuration

Copy `.env.example` to `.env` and fill it in (`openssl rand -hex 32` for the
token). `.env` is gitignored and must stay that way.

| Variable            | Meaning |
| ------------------- | ------- |
| `INGEST_TOKEN`      | Bearer token; refuses to start under 32 characters |
| `POSTGRES_*`        | Database credentials. Compose hands them to the service as separate fields (with `DB_HOST=loop-db`), never as a URL, so the password may hold any character (`@ : / ? # %`) |
| `DATABASE_URL`      | Optional, outside compose: a connection string that wins over `DB_HOST` + `POSTGRES_*` (percent-encode special characters in its password there) |
| `INGEST_PORT`       | Required: host port (the host's sync scripts and `refresh.sh` call `http://localhost:<INGEST_PORT>`; loop-web does not use it, it proxies over `loop-net`); compose refuses to start without it (`set INGEST_PORT in services/loop-ingest/.env`). The host-side sync scripts read it from this file too, so a second install on another port syncs from its own service |
| `INGEST_BIND`       | Optional host address to publish `INGEST_PORT` on: `127.0.0.1` (recommended; loop-web is unaffected, [`docs/lan-services.md` → Network and bind address](../../docs/lan-services.md#network-and-bind-address)); not the LAN IP (the host's sync scripts and `refresh.sh` call `localhost`, so they would stop syncing); `[::1]` for IPv6 loopback. Empty = every address, as before. **Docker ignores ufw**: a published port bypasses ufw / firewalld, so on a host with a public address set this |
| `HC_VERSION`        | Tag of the `mralexandersaavedra/loop-ingest` image `docker compose pull` / `up -d` uses; default = this clone's release version (the value in `docker-compose.yml`). `docker compose up -d --build` builds from the clone and tags that build with this value |
| `HC_INSTANCE`       | Empty by default. A name for a second install on the same host (`second`): suffixes the compose project, container names, database volume and the `loop-net` network. Set the same value in `services/loop-web/.env` ([`../loop-web/README.md` → Running a second install](../loop-web/README.md#running-a-second-install-another-person-same-host)) |
| `MAX_BODY_BYTES`    | Upload ceiling, default 8 MB (what loop-web forwards; a Shortcut payload is a few hundred KB); a larger upload (declared or streamed) gets a `413` response before the connection is closed. Raise it only for a direct client that sends more, within the 512 MB container limit. A whole number of bytes from 1024 to 1 GiB (no unit: `8m` is refused) |
| `STRAVA_SYNC_MINUTES` | Minutes between Strava pulls, default `30`; a number from 1 to 10080 (a week) |
| `PORT`              | The port inside the container, default `8088` (compose sets it; an integer 1–65535). `DB_PORT` (outside compose, default `5432`) is checked the same way |
| `TRIGGER_DIR`       | Where `POST /sync` writes `refresh`; compose sets `/trigger` (bind mount of `./trigger`) |
| `HC_BUILD`          | Unset (default): `POST /sync` writes the trigger file for the host. `container`: build the page in this container ([Container mode](#container-mode)); any other value stops the service at start |
| `HC_SITE_DIR`       | Container mode: where the page and `status.json` are published, default `/site` |
| `HC_REFRESH_MINUTES` | Container mode: minutes between the timer's builds, default `60`; a number from 5 to 1440 |
| `FOOD_ALLOWED_HOSTS` | Extra host names (comma / space separated) the `/food/*` and `/journal/*` Host + Origin checks accept besides IP literals, `localhost`, `loop-ingest` and `host.docker.internal`; empty by default. Mirror loop-web's `PLAN_WEB_EXTRA_HOSTS` |

A numeric variable that is set but not valid (`STRAVA_SYNC_MINUTES=0`, `MAX_BODY_BYTES=8m`, `PORT=abc`) stops
the service at start with one `startup_failed` log line naming it (`invalid STRAVA_SYNC_MINUTES="0": expected a
number from 1 to 10080`), instead of a 1 ms Strava loop or no upload cap; unset or empty keeps the default.

## Running

```sh
docker compose up -d --build
curl -s localhost:8088/healthz   # {"ok":true,...}
npm ci && npm test   # or, from the repo root: npm run test:services
```

**Container hardening** (`docker-compose.yml`, pinned by `scripts/loop-web-config.test.mjs`). Both containers
run with a read-only root filesystem, `no-new-privileges`, every Linux capability dropped, memory / CPU /
process limits and logs rotated at 3 x 10 MB:

| Container | Writable | Capabilities kept | Limits |
| --- | --- | --- | --- |
| `loop-db` | the data volume, tmpfs `/var/run/postgresql`, `/tmp` | `CHOWN`, `DAC_READ_SEARCH`, `SETUID`, `SETGID` (the entrypoint owns its dirs by `postgres`, then drops to it; without any of them it does not start) | 1 GB, 2 CPUs, 256 processes |
| `loop-ingest` | `/trigger` (bind mount), tmpfs `/tmp` | none (it runs as `node`) | 512 MB, 1 CPU, 128 processes |

**Stopping.** On `SIGTERM` (`docker compose stop` / `restart` / `up -d` recreating it) the service stops the
Strava loop, stops accepting connections and lets in-flight requests finish for up to 10 s
(`SHUTDOWN_DEADLINE_MS`), then closes what is left, writes a pending refresh trigger, closes the database pool
and exits 0; compose gives it `stop_grace_period: 20s` before a `SIGKILL`.

The image installs from the committed `package-lock.json` (`npm ci --omit=dev`), so a
rebuild gets the same dependency tree; after changing a dependency in `package.json`, run
`npm install` here and commit the updated lockfile.

## Exposing it

**Never expose the ingest port to the internet** (it is published only for the host's sync scripts; loop-web reaches the service over `loop-net`). The phone reaches it through `services/loop-web`, which forwards
only `POST /ingest/health-auto-export` and `POST /api/sync` (see
[`docs/ios-shortcut.md` → Where the phone sends the data](../../docs/ios-shortcut.md#where-the-phone-sends-the-data)):

- **Home Wi-Fi only:** `http://<server-ip>:8090`. Plain HTTP: the bearer token and every health payload
  travel unencrypted over your LAN. Acceptable only on a trusted home network.
- **From anywhere:** an HTTPS tunnel or reverse proxy in front of loop-web
  ([`../loop-web/README.md` → Exposing behind an SSO tunnel](../loop-web/README.md#exposing-behind-an-sso-tunnel)).

Rotate the token (`openssl rand -hex 32`, update `.env` and the Shortcut) if it may have been exposed.

Two caveats for any client (the iOS Shortcut or Health Auto Export):

1. If a proxy in front enforces its own interactive login, the client cannot complete it — it is not
   a browser. Bypass the login for exactly the two routes above and rely on the bearer token.
2. Apple only allows reading HealthKit while the iPhone is unlocked, so trigger the sync when the phone
   is in use (the Shortcut: an *open app* automation) rather than overnight.

[hae]: https://apps.apple.com/app/id1115567069

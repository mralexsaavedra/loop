# LOOP server: the images, the page and the data service

`docker/`: the `loop-server` and `loop-web` images and their compose file; the sync protocol, the freshness line,
security and exposure, health + tokens; the older host mode (`services/loop-web` + `services/loop-ingest`, `refresh.sh`).

> **Reference** — how this area is built, for anyone changing it (keep it in sync with the code in the same
> commit). Setting up or using the page? Start at the [documentation index](README.md); installing:
> [`README.md` → Setup](../README.md#setup).

## On this page

- [The stack — `docker/`](#the-stack--docker): [a second install](#a-second-install), [network and bind address](#network-and-bind-address)
- [The page and its data routes](#the-page-and-its-data-routes) (both modes: sync protocol, freshness line, security, limits, Strava health, Garmin)
- [Development / legacy host mode](#development--legacy-host-mode--servicesloop-web--servicesloop-ingest)

## The stack — `docker/`

Three containers from `docker/docker-compose.yml` + `docker/example.env`, which is all an install needs (no clone,
no Node, cron, systemd unit, `refresh.sh` or branch guard on the host): the official `postgres` (`loop-db`), the
`loop-server` image (`docker/loop-server.Dockerfile`, built from the repo root), which carries the data service AND
the page toolchain and builds + publishes the page **inside the container** (`HC_BUILD=container`), and the
`loop-web` image (`docker/loop-web.Dockerfile`), nginx serving that page on the LAN. A `vX.Y.Z` tag publishes both
images to Docker Hub as `mralexandersaavedra/loop-server` and `mralexandersaavedra/loop-web`, `linux/amd64` +
`linux/arm64` ([`development.md` → Releasing](development.md#releasing)); `HC_VERSION` in `.env` (default: the release
the compose file came with) picks the tag. The compose file also keeps a `build:` section per image (context `..`,
the repo root), used only by `docker compose up -d --build` from a clone: with only the two files, `docker compose up
-d` pulls the images (it would try that build only if the pull failed, e.g. an `HC_VERSION` that was never
published).

- **Build loop.** `POST /sync` and an in-process timer (`HC_REFRESH_MINUTES`, default 60, plus one build 5 s after
  start) run `scripts/refresh.mjs` as a child process, one at a time, clicks during a build coalescing onto one
  follow-up run. Same sequence protocol, coalescing and deferral as the trigger file
  ([`services/loop-ingest/README.md` → Container mode](../services/loop-ingest/README.md#container-mode)). With
  several users every user has their own build, sequence and folders, still one child at a time
  ([per-user data roots and the page build](#per-user-data)).
- **One pass** (`scripts/refresh.mjs`, [`development.md` → Commands](development.md#commands)): the Apple Health
  import (non-fatal, below), sync from the service (non-fatal), validate the plan and build the personal page (each under a timeout), sanity check, atomic
  publish of `index.html` and then `status.json` (`publishedAt`, `commit` = the image version, `processedSeq`;
  `error` `build` / `sanity` / `lock` with `errorSeq` keeps the last good page), then the device manuals from
  `files/manuals/` into `manuales/`, best effort.
- **Page language.** `HC_LOCALE` (`es` / `en`, in `docker/.env`; empty = the plan's language, else English) is the
  default; a language chosen in the page's profile sheet (Language) wins over it and rebuilds the page
  ([`plan-page.md` → Build](plan-page.md)).
- **Apple Health import.** Drop the iPhone's export zip, as it is, into the files folder's `import/` on the host
  (`${HC_FILES_LOCATION}/import/`); the next pass (the Sync button, or the hourly timer) imports it with
  `scripts/import-health.mjs` ([`data-pipeline.md` → Apple Health export and extract](data-pipeline.md#apple-health-export-and-extract)):
  newest zip, skipped when its sha256 was already imported, streamed into `/data/import-work/` (the data volume:
  plan for about the export's uncompressed size, ~1 GB, free there while it runs), extracted, then synced on top.
  It runs under its own `HC_IMPORT_TIMEOUT` (default 1800 s); a failure or timeout is logged and recorded in
  `/data/import-state.json` (`lastError`), never a `status.json` error: the page is rebuilt from the last extract.
  The refresh lock stays fresh meanwhile. A real ~44 MB iPhone zip (~920 MB export) took ~31 s to import and the
  whole pass ~45 s, the container's memory peaking at ~470 MB (limit 1536 MB). By hand:
  `docker compose exec loop-server npm run import:health` from the folder holding `docker-compose.yml` (`-- --force`
  re-imports the same zip).
- **No plan document yet** (a fresh install): the page is built with the example plan and the onboarding's
  targets, with a build `WARNING` ([`nutrition.md` → Build, check and generated files](nutrition.md#build-check-and-generated-files)).
- **Storage.** `/data` (volume `loop-server-data`): the data root (`HC_DATA_DIR`: extract, food log, profile,
  document copies). `/site` (volume `loop-site`): the published page. `${HC_FILES_LOCATION:-./files}` → `/data/files`,
  **read-only**: the owner files folder on the host (`import/`, `manuals/`, `documents/`), only ever read, so a
  folder Docker created root-owned works; the import's state and work file live in `/data`. The database keeps today's volume name
  (`loop-db-data`), so an install's data carries over.
- **loop-web.** The same digest-pinned `nginx:alpine` as `services/loop-web`, with `services/loop-web/nginx.conf.template`
  and `hosts.sh` **copied in unchanged** (one source: the audited config above, never a second copy under `docker/`,
  never a bind mount). It mounts only the `loop-site` volume, read-only, so nothing else of the server's data is
  reachable over HTTP, and proxies exactly the routes listed above. `loop-server` carries the network alias
  `loop-ingest` on `loop-net`, so the template's upstream (`loop-ingest:8088`) and the data service's Host allowlist
  stay as they are. `PLAN_WEB_PORT` (default 8090), `PLAN_WEB_BIND` and `PLAN_WEB_EXTRA_HOSTS` work as in host mode
  (mirror the names in `FOOD_ALLOWED_HOSTS`). The image's html folder is owned by uid 1000: Docker seeds an empty
  named volume from the first container that mounts it, and `loop-server` (the `node` user) must be able to publish
  into it whichever container compose creates first.
- **Compose** (`docker/docker-compose.yml` + `docker/example.env`): `loop-db` + `loop-server` + `loop-web` (which
  starts once `loop-server` is healthy: while `loop-server` is unhealthy, `docker compose up` does not start the page
  either; `docker compose logs loop-server` says why), the same `HC_INSTANCE` naming (containers, volumes, `loop-net`),
  `INGEST_PORT` / `INGEST_BIND` and hardening as today: read-only root filesystems; `loop-server` with tmpfs for `/tmp`
  and Astro's caches, no capability, `init`; `loop-web` with tmpfs for `conf.d`, nginx's cache, `/run` and `/tmp`, only
  `CHOWN`, `SETGID`, `SETUID`; no privilege gain and limits on all three. `scripts/loop-server-compose.test.mjs` pins
  it (including one `docker compose config` render). The repo-root `.dockerignore` is default-deny, so no personal
  file reaches the build context; from `services/loop-web` only the template and `hosts.sh` get in
  (`scripts/dockerignore.test.mjs`).
- **Coach clones are clients.** The server owns the processed data in `/data`; a clone of the repo opened in
  Claude Code (on a laptop or on the server) points `INGEST_URL` at `INGEST_PORT` and sets `INGEST_TOKEN` to the
  server's, and its `npm run sync` then MIRRORS the server instead of syncing on its own: `POST /sync`, wait for the
  server's `processedSeq` (`HC_SYNC_WAIT`, default 120 s), the documents, then `extract/`, `profile/`, `foodlog/`,
  `files/documents/` and `files/manuals/` by sha256 ([`data-pipeline.md` → Coach as a client](data-pipeline.md#coach-as-a-client-of-a-loop-server)).
  It reads them through `GET /export/files` + `GET /export/file`, bearer-token routes that only container mode
  serves and loop-web never proxies ([`services/loop-ingest/README.md` → Files export](../services/loop-ingest/README.md#files-export-exportfiles-and-exportfile-container-mode)).
  Documents and manuals go into the server's files folder (`${HC_FILES_LOCATION}`), not the clone's.
- **Strava's first authorization.** Put `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET` in `docker/.env`,
  `docker compose up -d`, then `docker compose exec loop-server node services/loop-ingest/scripts/strava-auth.js --print`:
  it asks for the code and prints the `STRAVA_REFRESH_TOKEN=...` line for `docker/.env` (the image writes no file);
  `docker compose up -d` again ([`services/loop-ingest/README.md` → Getting the Strava credentials](../services/loop-ingest/README.md#getting-the-strava-credentials-once-5-minutes)).
- **Another person's Strava and Garmin** (multi-user): each person has their own, stored per user with the user script, no env
  values: `docker compose exec -it loop-server node services/loop-ingest/scripts/user.js strava <username> --client-id <their Strava
  app's id>` (prints the authorize URL, asks for the client secret and the code without echo) and `... garmin <username> [--expires
  YYYY-MM-DD]`; `--remove` ends one. The env values below are the owner's only ([Strava and Garmin per user](#providers-per-user)).
- **Garmin (optional).** Create a personal API key at <https://connect.garmin.com/app/settings/personalApiToken>, put
  it in `docker/.env` as `GARMIN_API_KEY` with the expiry date Garmin shows as `GARMIN_API_KEY_EXPIRES` (`YYYY-MM-DD`;
  a key lasts at most a year), optionally `GARMIN_SYNC_MINUTES` (default 60), then `docker compose up -d`. The key stays
  in `loop-server`'s environment (the owner's; another user's is stored with the user script) and never in a log, an error or the page build's environment;
  `curl -s localhost:8088/sync/status` then shows `"garminConfigured":true` and, after the first pull, `lastGarminOkAt`
  ([Garmin](#garmin) below). Without the key nothing changes.
- **Same-host rule.** The container names (`loop-db`, `loop-web`), the database volume (`loop-db-data`) and `loop-net`
  are the host-mode ones on purpose: the database carries over when an install moves to the images, and the old and
  the new stack of one install can never run side by side on one host (stop the host-mode stacks first).

### A second install

Another person on the same host: a second folder with its own copy of the two files and its own `.env`, where
`HC_INSTANCE` is a short name (e.g. `second`) and `INGEST_PORT` / `PLAN_WEB_PORT` are free ports (e.g. `8089` /
`8091`). `HC_INSTANCE` suffixes the compose project, the container names (`loop-server-second`), the volumes and
the network (`loop-net-second`), so the two installs share nothing; each has its own `INGEST_TOKEN`, database and
files folder. Check: `docker ps` lists both sets, and each page's `status.json` its own build. Its coach clone
points `INGEST_URL` at that install's `INGEST_PORT`.

### Network and bind address

loop-web reaches the data service over the stack's own network (`loop-net`, or `loop-net-<instance>`): nginx
proxies to `http://loop-ingest/...`, an `upstream` holding `loop-ingest:8088 resolve` that Docker's embedded DNS
(`resolver 127.0.0.11`) looks up at run time, with `Host: loop-ingest` on the hop (an allowed name in the data
service's Host check); `loop-server` carries the network alias `loop-ingest`. So the proxy never depends on the data
port published on the host. That publish (`INGEST_PORT`, required) serves the coach clone's `npm run sync` (and the
iOS Shortcut if it posts there directly instead of through loop-web). Hence the binds:

- `INGEST_BIND=127.0.0.1` (the `example.env` default) is the recommended hardening: loopback only, so nothing on
  the LAN reaches `/export/*`, `/sync/strava`, `/strava/activities/*` or the food log except through loop-web's nginx, and a coach clone on
  the server itself syncs from `http://127.0.0.1:<INGEST_PORT>`. A coach clone on another computer needs the port
  on the LAN: set `INGEST_BIND` to the server's LAN IP (never on a host whose address is public without a firewall
  in front: `/export/*` is guarded only by `INGEST_TOKEN`), or empty for every address. Docker-published ports bypass
  ufw / firewalld, so this is the only filter on them.
- `PLAN_WEB_BIND` is the page's address: the LAN IP on a host with a public address, empty otherwise.

**Start order.** `loop-web` starts once `loop-server` is healthy (`depends_on`), and `loop-server` once `loop-db` is.
nginx follows the container's new address after `loop-server` is recreated (within the resolver's 10 s); meanwhile
the proxied routes answer `502` / `504` and the page itself is still served.

## The page and its data routes

Both modes serve the same page with the same nginx configuration (`services/loop-web/nginx.conf.template`, copied
unchanged into the `loop-web` image), and the page is served to a person only through the service's session check
([how a page is served](#how-a-page-is-served)): gzipped (server level: the page, CSS / JS / JSON, ≥ 1 KB, level 5, `Vary`;
the seven proxied data routes (`/api/sync`, `/api/sync/status`, `/api/food/`, `/api/journal/`, `/api/auth/`, `/api/admin/`,
`/ingest/health-auto-export`) are `gzip off` — their responses reflect request input next to stored data, a
BREACH-style oracle; pinned by `scripts/loop-web-config.test.mjs`). The page is rebuilt hourly AND on demand under a
**sequence protocol** (no clock comparison anywhere):

- **Trigger and sequence protocol.** The page's Sync button and the Shortcut's last step `POST <page address>/api/sync`
  (loop-web nginx) → the data service's `POST /sync`, which numbers the click (`trigger_seq`) and pulls Strava (at
  most once per 5 min). In the images (container mode) the same process then runs `scripts/refresh.mjs` (above); in
  host mode it writes the seq to a trigger file that `refresh.sh` picks up ([host mode](#development--legacy-host-mode--servicesloop-web--servicesloop-ingest)).
  Either way the build publishes `processedSeq` in `status.json`, and the page reloads once that covers its seq.
  Clicks coalesce (the service never refuses or drops one, only nginx's rate limit answers `429` to a runaway
  client). `POST /sync` triggers the build of the **session's user** only, with that user's own sequence
  ([per-user data roots and the page build](#per-user-data)). Service side (seq persistence, coalescing and deferred writes, shutdown and crash recovery,
  `/sync/status`): [`services/loop-ingest/README.md` → On-demand refresh](../services/loop-ingest/README.md).
- **Freshness line** (`web/src/client/freshness.ts`, copy `web/src/i18n/sync-templates.mjs`, markup
  in `layouts/Plan.astro` above the nav): at view time it reads `GET /api/sync/status` and
  `/status.json`; the top bar shows a dot + the Shortcut age ("hace 5 min"), and the per-source line
  "Atajo: hace 5 min · Strava: hace 2 h · Página: hace 1 min" (> 24 h `--mid` + a short hint, > 72 h
  `--low`; the dot takes the worst level) is the summary's title / aria-label and fills the popover a
  tap on it toggles (Esc / a tap outside closes it). Sync POSTs, then polls both every 5 s: `processedSeq >= seq`
  → reload; `errorSeq >= seq` (status.json) or `lastTriggerErrorSeq >= seq` (ingest) → fail fast with
  "No se pudo actualizar: <reason>" (`errors` map; unknown code → generic reason); 5 min → "No se pudo
  actualizar, reintenta". The block ships `hidden` and stays hidden when `/api/sync/status` is
  unreachable (example build, file://, the claude.ai artifact, a clone without ingest). Nothing
  time-based is baked, so builds stay byte-identical.
- **Security + exposure.** `POST /sync` and `GET /sync/status` carry no bearer token on purpose (a
  static page cannot hold a secret); who may call them is the [login](#login-loops-own-accounts) (a session once any
  user has a password; open single-user mode before that, exactly as before). The trigger only schedules work the
  services already do on a timer, reads no body and returns only a seq; status returns timestamps, seqs and COARSE codes
  (`strava_auth`, `strava_network`, `strava_other`, `strava_token_save`, `trigger_write`, `build` in the server image's container mode;
  `garmin_auth`, `garmin_network`, `garmin_other` in `lastGarminError`), cached 5 s,
  never health data or raw error text (messages stay in logs; tests pin the key set and no leaks).
  loop-web nginx proxies EXACTLY `/api/sync` + `/api/sync/status` (exact-match, method-restricted;
  `POST /api/sync` deliberately needs no custom CSRF header, unlike `/api/food/*` and `/api/journal/*`: a
  cross-site form can at most queue a page rebuild and a Strava pull, it reads and changes no data (the answer is
  only a sequence number) and calls within a minute coalesce, while a required header would break the iOS
  Shortcut's header-less step 5)
  plus the food log prefix `/api/food/*` → ingest `/food/*` (GET / POST / PUT / DELETE, 16 KB, the
  `X-HC-Food` header forwarded; see [`nutrition-food-log.md` → Security](nutrition-food-log.md#security)), the journal prefix `/api/journal/*` →
  ingest `/journal/*` (GET / PUT, 16 KB, the `X-HC-Journal` header forwarded; `docs/journal.md`), the login prefix `/api/auth/*` →
  ingest `/auth/*` (GET / POST, 16 KB, the `X-HC-Auth` header and `X-Forwarded-Proto` forwarded; cookies pass through untouched), the admin prefix `/api/admin/*` →
  ingest `/admin/*` (GET / POST / PUT / DELETE, 16 KB, the `X-HC-Admin` header forwarded) and EXACTLY `POST /ingest/health-auto-export`
  → the same ingest route (the iOS Shortcut upload when loop-web is the public entry and ingest is not
  exposed: `Authorization` / `Automation-Name` / `Content-Type` forwarded, no `Bearer` token → `401`
  before the body is read, ingest checks the bearer, `client_max_body_size 8m` = ingest's
  `MAX_BODY_BYTES` default, 8 MB; a payload holding `\u0000` is a `400 nul_character`, which jsonb cannot
  store); every other `/api/` or `/ingest/`
  path 404, never `/export/*`, `/sync/strava` or `/sync/garmin` (pinned by `scripts/loop-web-config.test.mjs`).
  Static device manuals: EXACTLY `/manuales/<MANUAL_FILE_RE>` (a quoted regex location; GET / HEAD,
  `types { }` + `default_type application/pdf`, `Content-Disposition: inline`, `X-Content-Type-Options:
  nosniff`, `Content-Security-Policy: default-src 'none'; object-src 'self'` (not `sandbox`, which
  blocks the browsers' built-in PDF viewer), `Cache-Control: no-cache` re-added since a location `add_header` drops the server one,
  `autoindex off`, `try_files $uri =404`); every other `/manuales/` path 404; NOT in any SSO bypass
  (behind the tunnel it stays behind SSO). A
  server-level guard (next to the Host check) answers `400` when the RAW path (before `?`) holds `..`,
  `%2e`, `%2f`, `%5c` (any case) or `//`, so an SSO proxy matching bypass rules on the raw path cannot
  be walked to the page (`/ingest/%2e%2e/index.html`). Behind an SSO tunnel (one resource →
  loop-web:8090), bypass SSO for exactly `/ingest/*` and `/api/sync` (EXACT, never a prefix), verify
  from outside that `/ingest/%2e%2e/status.json` does not return the file, keep `INGEST_TOKEN` (it also
  guards `/export/*`) ≥ 32 random bytes, and
  add the public host to `PLAN_WEB_EXTRA_HOSTS` + `FOOD_ALLOWED_HOSTS` (`services/loop-web/README.md`,
  "Exposing behind an SSO tunnel"). Every path
  (the page included) answers only a Host that is an IP literal, `localhost` or a name in
  `PLAN_WEB_EXTRA_HOSTS`, else `421` (DNS rebinding; how to add a name: [`nutrition-food-log.md` → Security](nutrition-food-log.md#security)).
  The ingest service itself is never exposed: loop-web is the only entry (it reaches the service over the
  `loop-net` Docker network, never through the published ingest port), and nothing forwards `/export/*`,
  `/sync/strava`, or the ingest port. Docker-published ports bypass ufw / firewalld: on a host with a public
  address set `INGEST_BIND=127.0.0.1` and `PLAN_WEB_BIND` to the LAN IP (both optional, unset = every address;
  [Network and bind address](#network-and-bind-address)). Every failed bearer check is logged as a counted
  `unauthorized` event (path, reason, client address; never the token). Response headers on every path:
  nosniff, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP `frame-ancestors 'none'`, COOP and
  CORP `same-origin`, and a `Permissions-Policy` turning off camera, microphone, geolocation, payment and USB.
- **Container hardening.** All three containers run read-only (tmpfs for what they write), with every
  capability dropped but the few their entrypoints need (`loop-db`: `CHOWN`, `DAC_READ_SEARCH`, `SETUID`,
  `SETGID`; `loop-web`: `CHOWN`, `SETUID`, `SETGID`; `loop-server` / host-mode `loop-ingest`: none), `no-new-privileges`, memory / CPU /
  process limits and json-file logs rotated at 3 x 10 MB; `loop-web` has a healthcheck on `/nginx-health`
  (nginx answers it, no proxy). Details: each service's README; pinned by `scripts/loop-web-config.test.mjs`.
- **Rate limits.** nginx `limit_req` on the seven proxied locations only (`429` over the burst, per client
  address): `/api/sync`, `/api/sync/status`, `/api/food/*`, `/api/journal/*`, `/api/auth/*`, `/api/admin/*` share 10 r/s, burst 60;
  `/ingest/health-auto-export` 60 r/min, burst 20. The page, `status.json` and `/manuales/` are never limited
  (pinned by `scripts/loop-web-config.test.mjs`).
- **Health + tokens.** `/healthz` stays 200 but adds `degraded: true` when Strava is configured and its
  PERSISTED last success is > 6 h old or missing (a restart does not reset it). A refresh token rotated
  by Strava is stored in `strava_token` (3 save attempts with backoff; on failure it is kept in memory,
  status shows `strava_token_save`, and the save is retried next refresh) and preferred over
  `STRAVA_REFRESH_TOKEN` (the bootstrap); a failed store read is retried next refresh; a rejected
  stored token falls back to the env one once. Concurrent callers share one in-flight token refresh. The
  activity pull walks ascending from a cursor (newest stored start − 7 days, or 0 on an empty database) and
  upserts each page of 100 as it arrives, so a first pull of a long history stopped by a `429` resumes from
  what it stored on the next run. Rolling this out needs an ingest rebuild
  (`docker compose up -d --build`, runs the idempotent `sql/003_sync.sql`).
- **HR-stream backfill.** After each successful Strava pull the loop fetches at most 10 activity HR
  streams (newest first, never more than 30 per 15 min / 300 per 24 h, counted in
  `strava_activity_hr`), stores only seconds per bpm (`hr_hist`, never the stream) and exports it on
  `GET /export/strava` for the per-workout HR zones; details and limits in
  `services/loop-ingest/README.md` ("Per-workout HR zones"). Each streams request times out after
  15 s; a 429 stops the batch, but a 5xx / timeout of one activity only skips it with a per-activity
  back-off (30 min × 2^(attempts − 1), cap 24 h) and the 5th failure marks it `failed`, so one bad
  activity can not block the rest. Rollout: `docker compose up -d --build loop-ingest` (runs the
  idempotent `sql/008_strava_hr.sql` and `sql/009_strava_hr_retry.sql`), then `npm run sync` once the
  backfill has run.
- <a id="providers-per-user"></a>**Strava and Garmin per user.** Each user syncs with their OWN credentials. A user's row in
  `provider_credential` (`sql/025`: their own Strava API app, client id + secret, or their Garmin key and expiry; written only by
  `scripts/user.js strava|garmin <username>`) wins; the env values (`STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`,
  `STRAVA_REFRESH_TOKEN`, `GARMIN_API_KEY`, `GARMIN_API_KEY_EXPIRES`) are the **owner's (user 1) only**, so an install with env
  values alone changes nothing and a non-owner never uses them; a user with neither has no provider. One sync object per user with
  credentials (built on first use, rebuilt when their row changes) and ONE scheduler per provider that walks those users in turn
  (never two pulls of one provider at once; one user's failure never stops the next). `POST /sync` pulls the session user's providers;
  `POST /sync/strava`, `POST /sync/garmin` and `POST /strava/activities/:id/annotate` act for the token's user (`409 … not configured`
  when they have none); `/sync/status` reports `stravaConfigured`, `garminConfigured` and `garminKeyExpires` per user; `/healthz`'s
  `degraded` and `strava` / `garmin` flags describe the owner's. The secrets are never in an argument, a log, an error, a status or
  the page build; they sit in the database in clear, so protect backups like the rest of it. Setup and `--remove`:
  [`services/loop-ingest/README.md` → Providers per user](../services/loop-ingest/README.md#providers-per-user).
- <a id="garmin"></a>**Garmin.** Optional (`GARMIN_API_KEY` for the owner, or a user's own key, [above](#providers-per-user)), apart from Strava in every way: its own loop
  (`GARMIN_SYNC_MINUTES`, default 60), its own guard (the timer, `POST /sync` under the same 5 min cooldown, and the
  bearer `POST /sync/garmin` share one run), its own status row (`garmin_sync_state`) and its own optional migration
  group (`sql/015_garmin.sql`; a failure leaves Garmin off and its routes at `503`). A run pulls the activity list
  newest first into `garmin_activity` (a full walk until one has finished, then the newest stored start − 7 days);
  after an ok run up to 50 activities get their planned workout (`garmin_activity_workout`: the compact steps, no names
  or notes; per-activity retry and back-off like the HR backfill). `GET /export/garmin` (bearer, `since_id` paging like
  `/export/strava`) returns per activity the start, type, duration, power, HR and `plan_status` / `plan`, never names,
  notes or the raw payload; without the key it answers `200 []`. `/sync/status` adds `garminConfigured`,
  `lastGarminOkAt`, `lastGarminError` and `garminKeyExpires` (from `GARMIN_API_KEY_EXPIRES`; the API does not report
  the expiry), and `/healthz` adds `garmin: enabled` only when Garmin is configured (without it the body is unchanged; Garmin never
  makes it `degraded`).
  **When the key expires or is refused**: the token exchange answers `401` / `403`, the run records `garmin_auth`, the
  page's freshness line shows Garmin as failing (and warns from 7 days before `GARMIN_API_KEY_EXPIRES`); everything
  stored stays and the Strava pull, the build and the other routes go on. Fix: create a new key at the address above,
  replace `GARMIN_API_KEY` and `GARMIN_API_KEY_EXPIRES` in `docker/.env`, `docker compose up -d`. Details:
  [`services/loop-ingest/README.md` → Garmin](../services/loop-ingest/README.md#garmin).
- <a id="login-loops-own-accounts"></a>**Login (LOOP's own accounts).** LOOP authenticates people itself (not a
  reverse-proxy identity header). There is no sign-up: the operator creates users and passwords with the user script
  (below). **Open mode:** while NO user has a password the server behaves exactly as before the login existed: `/food/*`,
  `/journal/*`, `POST /sync` and `GET /sync/status` act for user 1 without a session, and the start-up log says so once
  (`{"event":"auth_mode","mode":"open",…}`). As soon as any user has a password, those routes need a session
  everywhere (`401 {"error":"unauthenticated"}` without one) and act on the session's user, so a user's session never
  reads or writes another user's food log, journal, settings or sync status (`GET /sync/status` answers the session's own
  freshness; `POST /sync` is that user's own page rebuild and pull of THEIR providers, it returns only a sequence number). The answer
  is cached so a request is not a second query: an "open" answer for at most 2 s (so a password set by the script, a
  separate process, ends open mode within 2 s; setting one inside the server's own process drops it at once), a
  "login required" answer for the life of the process; a failing check is a `500`, never an open door. Bearer-token
  routes (`/ingest`, `/export/*`, `/documents/*`, `/sync/strava`, `/sync/garmin`) are unchanged and still act for user 1;
  `/healthz` stays open.
  - **Routes** (JSON; `/api/auth/*` through loop-web, `/auth/*` on the service). Every one needs `X-HC-Auth: 1` (`403
    forbidden`, reads included: from another site it forces a CORS preflight this server never approves, which also
    keeps a "login CSRF" out), the Host allowlist (`421`) and, for the POSTs, the Origin / `Sec-Fetch-Site` check (`403
    forbidden_origin`); login also needs `Content-Type: application/json` (`415`) and a body of at most 16 KB (`413`).
    `POST /auth/login` `{username, password}` → `200 {username}` + `Set-Cookie`; a malformed body is `400 bad_json` /
    `400 bad_request`; EVERY credential failure (unknown user, a user without a password, a wrong password, a username or
    password no user could have) is the same `401 {"error":"invalid_credentials"}`. `POST /auth/logout` → `204`, the
    session row deleted and the cookie cleared (`Max-Age=0`), also without a session. `GET /auth/session` → `200
    {"open":true}` in open mode, `200 {"open":false,"username":…,"admin":…,"sharing":…}` with a session (`admin`: this user may
    manage users and view the people who share; `sharing`: this user's consent to be viewed; both are read with the
    session on every request, so a change holds at once), `401 {"error":"unauthenticated"}` without one. Unknown `/auth/*` path `404`, wrong method `405`.
  - **Session cookie** `hc_session`: 32 random bytes (base64url), `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`
    and `Secure` when the browser used HTTPS. HTTPS is read from `X-Forwarded-Proto: https` only, which loop-web's
    nginx sets (`$hc_forwarded_proto`: the tunnel's own `https`, else the scheme nginx saw); a client reaching the
    service directly can send it too, which can only add or drop `Secure` on that client's own cookie. The database
    stores only the SHA-256 of the token (`app_session`, `sql/023_auth.sql`), the user, created / last-seen / expiry times;
    deleting a user deletes their sessions. A session ends at a FIXED 30 days after the login (signing in again renews
    it; the login also ends the session it was sent with); `last_seen_at` slides, written at most once a minute. An
    expired or unknown token is "no session"; expired rows are deleted at every login and, at most once a minute, when a
    lookup misses. `SameSite=Lax` also keeps the cookie off cross-site `POST /sync`.
  - **Passwords** (`src/password.js`): `node:crypto` scrypt, a random 16-byte salt per password, stored in
    `app_user.password_hash` as `scrypt$N=65536,r=8,p=1$<salt>$<key>` (base64url; 32-byte key; the parameters are in the
    string, so they can be raised later and old hashes keep verifying, within bounds: N a power of two 2^10 to 2^20, r and p ≤ 16, scrypt memory 128·N·r at most 256 MiB and N·r·p at most 2^22; a stored string outside them, such as a damaged or tampered row, is refused before any scrypt runs, so it cannot ask for gigabytes); compared with
    `timingSafeEqual`; `NULL` = the user cannot sign in. An unknown username, or a user without a password, is checked
    against a dummy hash made with the same parameters, so it costs the same work and gives the same answer as a wrong
    password. Passwords are 12 to 256 characters; usernames are lowercase `[a-z0-9._-]`, 1 to 64 characters, and are
    folded to lowercase before any comparison. Nothing secret is ever logged (events carry the client address and, on a
    success, the username) or put in an error body.
  - **Brute force**: login attempts are limited per client address (30 per 15 minutes) AND per username (8 failed
    attempts per 15 minutes), `429 {"error":"rate_limited"}` before any password work (in-memory counters, a restart
    starts fresh), on top of nginx's `limit_req`. The address is the one nginx saw the browser at: loop-web sets
    `X-HC-Client-Address` on every `/api/auth/` request (always overwriting what the browser sent) and the service keys
    the address budget on it when it is one IP literal, else on the socket peer; so one client's junk requests cannot
    lock everybody else out. **Residual risks:** (1) a client that reaches the service port directly (loopback-only by
    default, `INGEST_BIND`) can send any `X-HC-Client-Address`: it can spread its own attempts over many addresses or
    spend another address's budget, but the per-username cap still holds for every username, so it gains no extra
    guesses and no way in; (2) behind a TLS tunnel in front of loop-web, nginx sees only the tunnel's address, so every
    person shares one address budget (30 attempts per 15 minutes); (3) an anonymous client can lock a NAMED user out:
    8 wrong passwords for `andrea` make every login of `andrea` answer 429 until the window ends (up to 15 minutes), the
    right password included. That is a lock-out of one name, never a way in. The username budget counts failed attempts
    only: it is taken before the password is checked (parallel guesses cannot beat the cap) and that one attempt is given
    back when the login succeeds, but only while the window it was taken from is still the live one (failures recorded in
    the same window stay counted, and after a rollover the refund does nothing, so it never erases a failure somebody else
    recorded in the new window), so a user's own sign-ins never use it up.
  - **User script** (`services/loop-ingest/scripts/user.js`; in the image
    `docker compose exec loop-server node services/loop-ingest/scripts/user.js …`): `add <username>` (no password: it cannot
    sign in), `set-password <username>` (asked twice without echo on a terminal, `-it`; with a piped stdin the whole
    input minus one trailing newline, `printf '%s' "$PW" | docker compose exec -T loop-server node … set-password andrea`;
    never an argument; ends every session of that user), `list` (usernames, whether a password is set, created date,
    admin, shares; never a hash), `admin <username> on|off` (the admin flag of `sql/026`: the install's first user is the
    admin after the migration; the only admin is never turned off) and `share <username> on|off` (that user's consent to
    be viewed read-only by the admins, off for every new user), `rename <old> <new>` (only the name changes: sessions, tokens and data keep working; a taken name is
    refused), `delete <username>` (the user and **every** row and folder of theirs, **never undoable**: dump the database
    first; one transaction over every table of `IMPORT_TABLES`, then the folders `users/<id>/` under the data root, the site
    folder and the files folder, whose path is printed to remove by hand when it is read-only; the owner, user 1, is never
    deleted; the username typed again on a terminal or `--confirm <username>` is required, else exit 2 and nothing changes;
    `--dry-run` lists the rows per table and the folders and deletes nothing), and the `token` commands of the [machine tokens](#machine-tokens) below. Setting the first password ends open mode. A restart with NO password left (for example after restoring a
    backup taken before any password existed) starts in open mode again: every person route then acts for user 1 without
    a login, and the start-up log says `"mode":"open"`; set a password again before exposing the server.
  - **Admin routes** (`src/admin-routes.js`, `/admin/*`, from the page `/api/admin/*`): the user management of the
    script, for a signed-in **admin** (`app_user.is_admin`, `sql/026`: the install's first user after the migration;
    `user.js admin <username> on|off` for anybody else). Only a session counts: open mode is `403 login_required`, no
    session `401`, a session that is not an admin `403 forbidden`, and a machine token or a run credential is never an
    admin. The role is read with the session on every request. `GET /admin/users` (username, whether a password is set,
    admin, sharing, created, `owner`, `self`; never a hash), `POST /admin/users {username}` (`201`; `409
    username_taken`, `400 invalid_username`), `PUT /admin/users/<name> {username}` (rename), `DELETE /admin/users/<name>
    {confirm: <name>}` (everything of that user, **never undoable**; `403 owner_never_deleted` for user 1, `403
    cannot_delete_self`, `400 confirmation_mismatch`; answers `{deleted, manual}` where `manual` lists a folder it could
    not remove, the read-only files folder of the default install), `GET` / `POST /admin/users/<name>/tokens` (`POST
    {label}` answers `{id, token}`: the token is in that one answer and nowhere else, only its hash is stored) and
    `DELETE /admin/tokens/<id>` (`204`). Strava and Garmin of any user: `GET /admin/users/<name>/providers` (`{strava,
    garmin, garminExpires}`: what is connected, never a secret), `POST /admin/strava/authorize-url {clientId}` (`{url}`,
    the address that person opens signed in to THEIR Strava), `PUT /admin/users/<name>/strava {clientId, clientSecret,
    code}` (the user's own API app; `code` is the code or the whole redirected address; `200 {athlete, scope}`; `400
    invalid_client_id` / `invalid_client_secret` / `no_code`, `502 strava_refused` / `strava_no_refresh_token` /
    `strava_unreachable`; nothing is stored on a failure and Strava's own text is never passed on), `PUT
    /admin/users/<name>/garmin {apiKey, expires}` (`expires` a `YYYY-MM-DD` date or `''`; `204`) and `DELETE` on both
    (`204`). A stored secret is never answered by any route, and a connection made or removed here holds for that
    user's next sync at once. Same layers as the login routes with the header `X-HC-Admin: 1`; every change is
    one log event with the admin's and the target's username, never a token. The rules shared with the script (token
    label, token issue, the order of a delete, what a pasted secret may be, the Strava connection) live once in
    `src/user-admin.js`; Strava's authorization steps are `src/strava-oauth.js`.
  - **Password links** (`src/password-links.js`, `sql/027`): so that an admin never knows a password, `POST
    /admin/users/<name>/password-link` answers `201 {token, expires}`, a one-time link token (`hcp_` + 32 random bytes;
    only its SHA-256 is stored) valid for 48 hours; a user has at most one, a new one cancels the old one. Whoever holds
    it sets that user's password once with `POST /auth/password {token, password}` → `204` (no session needed and none
    started): the password is set, every session of that user ends and the link is deleted, in one statement, so two
    requests with the same link cannot both win. `400 invalid_password` (12 to 256 characters; the link stays usable),
    `410 invalid_link` for a link that is unknown, expired, used or malformed (one answer for all, and decided before any
    password hashing). The route shares the login's per-address budget. Neither a link nor a password is ever logged.
    The page puts the token in the address's fragment (`/#set-password=<token>`), which browsers never send to a server.
  - **Coach view** (`sql/026` + `sql/028`, `src/sessions.js`): an admin can look, **read-only**, at the page and data of
    a person who agreed to it. Consent is `app_user.share_with_coach`, off for every new user: the person switches it
    with `POST /auth/sharing {sharing}` (their own session only; the operator can set it for them with `user.js share
    <username> on|off`). `POST /auth/view {username}` starts the view on the admin's session (`403 not_shared` for
    anything else: not an admin, no such user, a user who does not share, yourself; one answer), `POST /auth/unview`
    ends it, and `GET /auth/session` says `viewing`. While a session views somebody:
    every route a person uses (`/food/*`, `/journal/*`, `GET /sync/status`, the page, `status.json` and the manuals
    through `GET /site`) answers the **viewed** user's data, and **every request that is not a `GET` or `HEAD` is `403
    {"error":"read_only"}`, whatever the route** (`/auth/*` excepted, so the view and the session can be ended): one
    check in `server.js` before every other route, so a route added later cannot forget it, and `identify()` refuses
    the same request again as a backstop. The view counts only while the viewer is an admin, the viewed user shares and
    is somebody else; the three conditions are in the query that reads the session, so consent taken back, or a role
    removed, ends the view at the very next request. It ENDS: the same statement that takes consent back (or removes
    the role) clears the view from the sessions that had it, so giving consent again later starts nothing by itself.
    While a session views somebody the `/admin/*` routes answer `403 viewing`, reads included. It lives on the session row: per browser, gone at sign-out, and
    cleared when the viewed user is deleted. Starting a view is logged (`view_started`, who and whom). The server's
    owner can always read the database: the switch is about what the page shows and to whom, not a technical barrier
    against the person who runs the install.
  - **A second user is safe to add** now that [each person is served only their own page](#how-a-page-is-served): the page,
    `status.json` and the manuals go through the service's session check, and `/users/<id>/…` is not reachable by URL. What
    is still **per install** (not per user): the install defaults (`HC_LOCALE`, `HC_VERSION`); the provider accounts are per user
    ([Strava and Garmin per user](#providers-per-user)); see [per-user data](#per-user-data). Only the page of the SESSION's user is ever sent; the API routes
    behind it answer `401` without a session as before.
- <a id="machine-tokens"></a>**Machine tokens (per user).** The clients that are not a person at the page (the iPhone Shortcut or
  Health Auto Export upload, a coach clone, the server's own refresh child) send `Authorization: Bearer <token>` and act
  for the user the token belongs to. Two kinds of token exist:
  - **The env `INGEST_TOKEN` is user 1's token** (the owner's). It is not stored in the database, is compared in constant
    time, and works exactly as before: an existing Shortcut, coach clone or refresh child keeps working across the upgrade
    with no change.
  - **A per-user machine token** (`hct_` plus 43 characters: 32 random bytes) is issued by the operator and belongs to one
    user. The database keeps only its SHA-256 (`machine_token`, `sql/024_machine_token.sql`: owner user, hash, a short
    label, created / last-used / revoked times); the token itself is shown once and cannot be shown again, so a lost one is
    revoked and replaced. Deleting a user deletes their tokens. There is no self service: tokens are made with the user
    script, `docker compose exec loop-server node services/loop-ingest/scripts/user.js …`:
    `token add <username> [label]` (prints the token alone on stdout, once; the confirmation goes to stderr, so
    `TOKEN=$(… token add andrea iphone)` captures only the token), `token list <username>` (id, label, created, last used,
    revoked; never a token or a hash) and `token revoke <id>` (idempotent; the id is a positive safe integer, anything else, such as a number above 2^53 that would
    round to a neighbour, is a usage error with exit 2 and revokes nothing; exit 1 for an unknown id).
  - **Checking.** An unknown, malformed or revoked token is the same `401 {"error":"unauthorized"}` as a wrong env token, with
    the same audit log line (`reason` `invalid`, `malformed` or `missing`; never the token). Revocation takes effect on the
    very next request: there is no cache, one indexed lookup by hash per request (the env token costs none). `last_used_at`
    is written at most once per 5 minutes per token, not per request (the row itself decides, so it holds across
    processes). A database that cannot be read answers a database token with `500` (the generic error body of the route, no
    detail, on every bearer route), never a pass and never an action for any user; the env token needs no database.
    **No failure budget for unknown tokens, on purpose.** A well-shaped `hct_…` token that is not in the table costs one
    indexed read by hash and answers the same `401`; there is nothing to guess (256 random bits), so a budget would only
    protect the database from load, and it cannot be keyed safely: loop-web's `/ingest/health-auto-export` location does not
    forward the client address (only `/api/auth/` sets `X-HC-Client-Address`), so behind nginx, and behind a tunnel in
    front of it, every client reaches the service from one socket peer. A per-address budget would then be one budget for
    everybody, and anybody who can send junk tokens could lock every Shortcut upload out; a global cap would have the same
    effect on valid tokens, because telling a valid token from an unknown one IS the lookup. The load is bounded where the
    address is real: nginx's `hc_ingest` zone (60 requests per minute per address, burst 20) on the one public location,
    and the loopback-only default of the service port for every other bearer route.
  - **What a token can reach.** `POST /ingest/health-auto-export`, `GET /export/raw`, `/export/strava`, `/export/garmin`,
    `/export/athlete`, `GET` / `PUT /documents/:kind` act for the token's user only (the same automation name, activity id or
    document kind of two users never meets), and so do `GET /export/files` and `GET /export/file` (the token user's own
    data root and files folder, [below](#per-user-data)). `POST /sync/strava`, `POST /sync/garmin` and `POST /strava/activities/:id/annotate`
    act for the token's user too: their own Strava / Garmin credentials ([above](#providers-per-user)), their own activity rows; a token
    whose user has no such provider gets `409 {"error":"strava not configured"}` (`"garmin not configured"`) and nothing runs or is
    written to Strava. User 1's database tokens and the env token behave as before. The server's own refresh child holds a run
    credential, user 1's too ([below](#per-user-data)); a run credential is `GET` / `HEAD` only, so it never starts a sync.
- <a id="tenancy"></a>**Data ownership (tenancy).** The database is multi-tenant, although an install still serves one
  person (`HC_INSTANCE` is unchanged, and so is every route in open mode). `app_user` (`id`, `username`, `created_at`) lists the
  people; user 1 (`owner`) is created by `sql/016_tenancy_core.sql` and owns everything stored before it. Every
  per-person table has `user_id` (`NOT NULL`, foreign key to `app_user`, **no default**: an insert that forgets the user
  fails instead of landing on user 1): `raw_payload`, `strava_activity`, `strava_activity_hr`, `food_product`,
  `food_recipe`, `food_log`, `journal_day`, `app_document`, `garmin_activity`, `garmin_activity_workout`, and the eight
  former one-row tables (`strava_sync_state`, `sync_status`, `strava_token`, `strava_athlete`, `app_settings`,
  `journal_settings`, `app_profile`, `garmin_sync_state`), which are now one row per user, keyed by `user_id` (the `id`
  column and its `CHECK (id = 1)` are gone). Keys and unique indexes are per user: `journal_day` (user, date),
  `app_document` (user, kind; each user's `revision` counts that user's saves), `strava_activity` and `garmin_activity`
  (user, provider id; their child tables follow through a composite foreign key), the barcode of an active
  `food_product` and the `request_id` of a `food_log` entry (a retry is idempotent within one user). Food products and
  recipes are owned per user, not shared. The files follow the migration groups: `016` is core (`app_user` and the core
  tables), `017` food, `018` settings, `019` profile, `020` journal, `021` documents and `022` garmin, so a failing
  optional group still disables only its own feature.
  In the code, every store function (`services/loop-ingest/src/*-db.js`) takes the user id as an explicit, required
  argument (`fn(pool, userId, …)`; the store objects take it first in every method; a missing or invalid id throws, there
  is no default user inside a store) and filters its SQL by it. Only the route and composition layers choose the user, in
  one place, `src/tenancy.js` and its callers: the routes a person uses (`/food/*`, `/journal/*`, `POST /sync`,
  `GET /sync/status`) ask the login's `identify(req)` ([below](#login-loops-own-accounts)); the bearer-token routes
  (`/ingest`, `/export/*`, `/documents/*`, `/sync/strava|garmin`, annotate) ask `machineUserId(req)`, the user of the
  token the bearer check accepted ([machine tokens](#machine-tokens)); it fails closed: a request the check never bound
  (a route that forgot to call it) throws, so the route answers `500` and acts for nobody, never for user 1; `DEFAULT_USER_ID` (1) is for the background work `server.js` wires
  (the sync loops, the freshness status, the start-up repair).
  Isolation and the upgrade of a single-user database are tested on a real Postgres (`npm run test:pg`:
  `tenancy.pg.test.js`, `migrations.pg.test.js`; the login: `auth.pg.test.js`; the machine tokens: `machine-token.pg.test.js`).
- <a id="per-user-data"></a>**Per-user data roots and the page build (container mode).** Everything on disk is per user
  now, and the page is built once per user. The path rule lives in ONE place, `lib/user-paths.mjs` (pure path math, loaded by
  `server.js` in container mode):
  - **User 1 does not move.** The owner of an install that existed before multi-user keeps `HC_DATA_DIR`, `HC_FILES_DIR` (or
    `<data root>/files`) and `HC_SITE_DIR` exactly as configured: an upgrade changes nothing on disk, and a single-user
    install builds, serves and logs exactly what it did before (checked by a differential run of the previous and the
    new server: same HTTP answers, same child environment, same files written, same log lines).
  - **Every other user `<id>`** gets the same layout one level down, under the reserved folder `users`: data root
    `<HC_DATA_DIR>/users/<id>/` (`extract/`, `profile/`, `foodlog/`, `cache/`, `import-state.json`, …), files
    `<files folder>/users/<id>/` (`import/`, `manuals/`, `documents/`; the files folder is `HC_FILES_DIR`, else
    `<HC_DATA_DIR>/files`), page `<HC_SITE_DIR>/users/<id>/` (`index.html`, `status.json`, `manuales/`). The id is a positive
    integer from the database or the session, never a client-supplied path fragment. `users` is **reserved** at those three
    roots and is never user 1's data: user 1's export, import and build only name their own folders, so they never list,
    mirror or publish the `users/` tree (pinned by tests). Back up the three roots as before; the per-user folders are
    inside them.
  - **One refresh pass per user.** Each user has their own build: their own queue entry, sequence (`trigger_seq` row, seeded
    from their own `status.json`), coalescing and one-click-a-minute window, and a child `scripts/refresh.mjs` whose environment
    (still the allowlist; never the database password or a provider secret) carries that user's `HC_DATA_DIR`, `HC_FILES_DIR`,
    `HC_SITE_DIR` and `HC_BUILD_DIR`, so the Health import, the syncs, the build and the manuals all read and write that
    user's folders. User 1's child works in the configured folders, as it always did.
  - **The child's credential (every user, user 1 included).** The server mints a run credential per child run: `hcr_` plus 43
    characters (32 random bytes), in the child's environment as its `INGEST_TOKEN`, never written to disk, the database or a
    log (the server keeps only its SHA-256, in memory, so a restart drops it with its child). The bearer check resolves it in
    memory and binds the request to that user (`machineUserId(req)`, the same seam as the machine tokens); the person routes
    (`/food/*`, `/journal/*`) take it as that user's identity for the syncs that read them, and a revoked or expired one is
    "not signed in", never open mode's user 1. It is **read-only**: only a `GET` (or `HEAD`) is accepted (an ingest, a document save or a
    `POST /sync` with it is `401`), it is revoked the moment the child exits (also after an error or a failed start) and
    has a 6 h backstop lifetime. The owner's child holds one too (it used the env token before): once any password is set
    the env token is not an identity on `/food` and `/journal` (and must not become one for arbitrary clients), while a run
    credential and a user's own **machine token** (`hct_`, read and write: a coach clone logging food for the person it is
    connected as, `scripts/person-api.mjs`; an unknown or revoked one is "not signed in", never open mode's user 1) are, so the owner's food log, journal, settings and onboarding syncs keep working in login-required mode. The
    refresh pass only reads (every request it makes is a `GET`), so a read-only credential is all it needs, and in open mode
    the credential resolves to the same user 1: the owner's build reads and writes exactly what it did. The env token
    itself is never in a child's environment.
  - **Scheduling.** `POST /sync` (a session route) builds the SESSION's user only. The periodic timer (`HC_REFRESH_MINUTES`,
    default 60, one pass shortly after start) covers the owner always, and every other user *in use*: a session that has not
    expired and was seen within the last 30 days, or a machine token that is not revoked and was used within the last 30 days.
    A user with no session, no token use and no data therefore never costs an hourly build; they are built when they click
    Sync, and from their next sign-in on the timer covers them. While no user has a password (open single-user mode) only the
    owner is built. The owner's build is requested FIRST on every tick, from memory, and never waits on the database: the lookup
    of the other users (open mode, active sessions and tokens, each user's stored sequence) is bounded to 30 s, a lookup that
    does not answer is logged once (`build_users_timeout`) and given up (its late answer is dropped) and the next tick asks
    again, so a hung or failing database never stops the owner's periodic build. The owner has ONE queue entry: a click
    (no user named) and a tick during a running owner build coalesce into one follow-up build on the highest sequence.
    Builds are **serialised across users**: one child at a time (the page build has install-wide
    locks: `.astro/build.lock`, and one CPU), the waiting users form a first-come queue (a user who asks again while queued
    keeps their place and their requests coalesce on their highest sequence, a user clicking all day goes to the back of
    the line), so nobody starves; one user's failing, crashing or unstartable build is recorded in that user's own status
    (`lastTriggerError: build`, their `status.json`) and the next user's build starts. A child is bounded by
    `refresh.mjs`'s own step timeouts, so a slow build delays the others by at most that. The `refresh.mjs` lock is keyed by
    the site dir, so it is per user (two users never wait on each other's lock; the single builder serialises them).
  - **Per user:** `trigger_seq`, the click coalescing, `GET /sync/status` (the session's user), `status.json` (`processedSeq`
    of that user's last publish), the Strava / Garmin credentials and syncs, the Health import (`<files>/import`), the device manuals (`<files>/manuals` into
    `<site>/manuales`) and `import-state.json`. **Still install-wide:** the install's
    defaults (`HC_LOCALE`, `HC_VERSION`). Without container mode (the host's trigger file) there is one rebuild for the whole
    install, so another user's `POST /sync` answers `409 {"error":"per_user_build_unsupported"}`.
  - **`GET /export/files` and `GET /export/file`** serve the **token user's own** data root and files folder (the env token
    is user 1, a machine token its user, a child's run credential its run's user): the manifest, the file bytes and
    `site` (that user's `status.json`) are theirs, the allowlist (`extract/`, `profile/`, `foodlog/`, `files/documents/`,
    `files/manuals/`, regular non-hidden files, no symlinks, nothing under `cache/`, `import/` or the work dir) holds inside
    each user's roots, and no part of the request picks a root: `..`, an absolute path, `users/<id>/…`, another user's
    `files/users/…` and a symlink pointing into another user's tree are all refused (`400` / `404`). `npm run connect` and a
    client-mode `npm run sync` therefore work with any user's machine token and mirror that user's data only
    ([`data-pipeline.md` → Coach as a client](data-pipeline.md#coach-as-a-client-of-a-loop-server)).
- <a id="how-a-page-is-served"></a>**How a page is served (each person only their own).** The pages contain health data, so
  nginx no longer serves the site folder: the four paths a browser can ask for (`/` and `/index.html`, `/status.json`,
  `/manuales/<file>.pdf`) are **proxied to the data service**, which decides who gets which file and answers with an
  `X-Accel-Redirect`; nginx follows it into an **internal** location over the static site tree. The decision is in the
  service (`services/loop-ingest/src/site-routes.js`, `GET /site` with `X-HC-Site: 1` and the matched path in
  `X-HC-Site-Path`), so it is tested there; nginx only obeys.
  - **The decision** (the session's identity, [login](#login-loops-own-accounts); the run credentials of the refresh children
    are NOT a way to a page):
    - open mode (no user has a password): the owner's file for everybody, `X-Accel-Redirect: /_open/<file>`, as before
      logins existed;
    - a session: `/_user/<file>` for user 1 (the site folder's root) and `/_user/users/<id>/<file>` for user `<id>` (their
      own folder, the id from the database); the id of one user can never name another's tree;
    - no session: the **sign-in page** (`/_user/signin.html`, below) for the page request, `401 {"error":"unauthenticated"}`
      for `status.json` and a manual (never the owner's);
    - a user whose page is not built yet (just created): a small constant HTML, `202`, "Your page is being prepared" in
      English and Spanish, that reloads itself every 10 s, and ONE build request for that user (at most one a minute); never
      the owner's page. The same small page is shown to a signed-out visitor while the sign-in page has not been
      published yet. It holds no data and no script;
    - the path is checked against an **allowlist** (`/`, `/index.html`, `/status.json`, a manual with the publisher's own
      file-name pattern): `..`, encoded or absolute paths, double slashes, `users/…`, `signin.html`, the marker and
      anything else is `404`, never a path the client chose into the tree;
    - the database cannot answer: `503 {"error":"unavailable"}` (nginx then falls back only as below). Layers like the
      other page routes: the Host allowlist (`421`), `X-HC-Site` (`403`), `GET` / `HEAD` only (`405`).
    The service never sends a page itself, only the redirect header (no body, no type, no cache header): the one HTML it
    writes is the constant "being prepared" text.
  - **nginx** (`services/loop-web/nginx.conf.template`, pinned by `scripts/loop-web-config.test.mjs`): `= /`, `= /index.html`,
    `= /status.json` and the manuals regex set `$hc_site_path` and `rewrite … last` into ONE internal proxy block,
    `= /_hc/site` (GET only, the browser's cookie forwarded, its `Authorization` dropped, no body, its own rate budget
    `hc_site`, 30 requests per second per address with a burst of 100, `gzip off`), which proxies to the service. Two
    **internal** regex locations receive the redirect (`/_(open|user)/` + `index.html`, `status.json`, `signin.html`, or a
    manual, optionally under `users/<digits>/`) and serve the file from the site folder with the seven security headers every
    served file had, plus the cache headers below. `location /` is a `404`, so `/users/…`, `/signin.html`, the open-mode marker
    and half-written temp files are not reachable by URL, with or without a session, and a request for `/_open/…` or
    `/_user/…` itself is a `404` (internal). The `/api/*` routes, their headers and their rate limits are unchanged.
  - **Open mode shows no difference to a browser:** the same URLs, bodies and response headers (`Cache-Control: no-cache`, or
    `no-cache, no-store` for `status.json`, the same security headers, no `Vary` of ours); the template's header set is
    checked against the previous one by the test. `/index.html` and the manuals keep working; a `POST` to the page is now
    `403` (it was `405`), and files that happened to sit in the site folder without being the page (a half-written temp
    file) are no longer served.
  - **The sign-in page for a visitor without a session** is the page build's second output, `web/pages/signin.astro` →
    `signin/index.html`, published by every refresh pass as `<site>/signin.html` ([`plan-page.md` → The sign-in
    page](plan-page.md#the-sign-in-page)). It holds no data of anybody (a build seeded with markers gives the same bytes) and
    shows the same sign-in sheet as the page does on a `401`; after a successful sign-in the browser reloads `/` and gets
    that person's own page. It must exist before a password can: every pass writes it, including the boot pass; until the
    first one has published it, a signed-out visitor gets the "being prepared" page.
  - **Caching.** A response that is anybody's own is `Cache-Control: private, no-store` and `Vary: Cookie`: the page, status.json
    and manuals of a signed-in person, and the sign-in page. No shared cache keeps them and the browser does not either, so a
    sign-out followed by another person's sign-in in the same browser cannot show the first person's page. The open-mode set
    keeps the old values (the page and manuals `no-cache`, status.json `no-cache, no-store`).
  - <a id="when-the-service-is-down"></a>**When the service is down** nginx cannot tell who is asking, so it **fails closed**. The service keeps a marker file,
    `<site>/.hc-open-mode`, that exists exactly while no user has a password (it writes it at start-up, after removing a stale
    one, and checks every 2 s). nginx (`@hc_open_fallback`, after a `502` / `503` / `504` from the service) serves the owner's static files
    only while the marker exists (so a single-user install keeps serving its page while the service restarts, as before), else
    answers `503`. A login-required install never has the marker, so a service that is down never opens the owner's page.
    The user script removes the marker itself the moment it sets a password (`set-password`, run inside `loop-server`, where it
    sees the site folder), so a server that is stopped, or that cannot reach the database, does not leave the page open.
    **Residual risk:** a password written to the database by any other means while the service is not running leaves the marker
    until the service's next start; check that `.hc-open-mode` is gone (`docker compose exec loop-server ls -a /site`). Only the container mode keeps the marker; in
    host mode (below) there is none, so the page answers `503` whenever the service is down.
  - **Upgrading:** `loop-web` and `loop-server` must be updated **together** (the compose file does): the new nginx asks a service
    route that an old `loop-server` does not have, so the page would answer `404`. See
    [`guides/upgrading.md`](guides/upgrading.md).
  - **Host mode** (`services/loop-web` + `refresh.sh`): the same template and decision, but the service does not own the site
    folder there, so there is no marker (`503` when the service is down), no per-user build (another user's page is never
    built: its person gets the "being prepared" page; `POST /sync` answers `409 per_user_build_unsupported`) and the sign-in
    page is published by `refresh.sh`. Passwords and several users need the container mode.
  - Tests: `services/loop-ingest/test/site-routes.test.js` (the decision table, path validation, the marker),
    `test/pg/site.pg.test.js` (real users and sessions, the operator script), `scripts/loop-web-config.test.mjs` (the template
    and the e2e stand-in), `web/test/signin-page.test.mjs`, and `e2e/lan/multi-user.spec.mjs` (an isolated login-required stack).
    **Not verifiable without nginx and a browser:** the template has only been checked statically; the CI Docker job must
    start the `loop-web` image against `loop-server` with a password set and check the table above with `curl` (a visitor gets
    the sign-in page, `/users/2/` and `/_open/index.html` are `404`, `status.json` `401`, each person's cookie their own page,
    the service stopped gives `503`, and with no password `200`).


## Development / legacy host mode — `services/loop-web` + `services/loop-ingest`

The setup before the images, kept for development and for installs not yet moved to them: a clone on a Linux host
runs `services/loop-ingest` (the data service + `loop-db`, built from the clone with `docker compose up -d --build`;
its image is no longer published) and `services/loop-web` (nginx with the template bind-mounted, serving
`services/loop-web/site/`) as two compose stacks, and builds the page on the HOST. The ordered install, the units and
the second-install steps: [`services/loop-web/README.md` → Install (host)](../services/loop-web/README.md#install-host).
Moving a host-mode install to the stack (same database volume, ports and token; backups, seeding the data volume,
verification, rollback): [`guides/upgrading.md` → Moving a host-mode install to the images](guides/upgrading.md#moving-a-host-mode-install-to-the-images).

- **Trigger.** `POST /sync` writes the seq atomically to `services/loop-ingest/trigger/refresh`; a systemd path unit
  (plus an hourly cron line) runs `refresh.sh` on the host, at most one rebuild per minute. Host side (`refresh.sh`
  passes, `status.json` and its error codes, the systemd units and their hardening):
  [`services/loop-web/README.md` → How a refresh works](../services/loop-web/README.md).
- **refresh.sh** keeps its resilience rules (failed sync still rebuilds, flock, `npm ci` only on a
  lockfile change, a failed build keeps the last good page). Each pass records the trigger seq it
  started from; a successful publish writes `site/status.json` = `{publishedAt, commit, branch,
  processedSeq}` atomically (`processedSeq` never goes backwards; the last good fragment is kept in
  `services/loop-web/.refresh-state`, outside `./site`). After a pass it re-reads the trigger and runs
  again (max 3 passes) if the seq advanced, so clicks during a run are never lost. Early exits add
  `{error, errorSeq}` WITHOUT touching `publishedAt`/`processedSeq`: codes `branch` (branch guard,
  still exit 0, unless `PLAN_WEB_ALLOW_BRANCH=1`), `install`, `build`, `sanity`, `lock` (on-demand lock
  wait timed out; a cron skip is not an error). `sync` / `generate` run under `PLAN_WEB_STEP_TIMEOUT`
  (300 s), `npm ci` under `PLAN_WEB_CI_TIMEOUT` (900 s). No git `safe.directory` override (the unit
  runs as the repo owner). The clone must stay on `main`.
- **Network.** The ingest compose file names its default network `loop-net${HC_INSTANCE:+-${HC_INSTANCE}}`; loop-web
  joins it as an `external` network, so the ingest stack starts first (`docker compose up -d` there creates
  `loop-net`; loop-web without it stops with `network loop-net declared as external, but could not be found`).
  `INGEST_BIND=127.0.0.1` (`services/loop-ingest/.env`) is the recommended hardening, but not the LAN IP: the host's
  sync scripts and `refresh.sh` call `localhost:<INGEST_PORT>`, so a LAN-IP-only publish breaks `npm run sync` and the
  Sync button (the page would silently rebuild from old CSVs). Before `loop-net`, nginx went through
  `host.docker.internal` (the Docker bridge gateway), which a `127.0.0.1` or LAN-IP publish does not cover.
- **An install from before `loop-net`** upgrades with `docker compose up -d --build --force-recreate` in
  `services/loop-ingest` (both containers move to `loop-net`; without `--force-recreate` compose keeps `loop-db` and it
  fails with `could not find a network matching network mode loop-ingest_default`), then `docker compose up -d
  --force-recreate` in `services/loop-web` ([upgrading](guides/upgrading.md)); `docker network rm loop-web_default`
  removes the old unused network. Pinned by `scripts/loop-web-config.test.mjs` (both compose files agree on the
  name, no `host.docker.internal` proxy left).

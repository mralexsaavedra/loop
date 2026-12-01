# Profile

Avatar button, profile sheet, profile sources, goal setting, device manuals, the in-page onboarding.

> **Reference** — how this area is built, for anyone changing it (keep it in sync with the code in the same
> commit). Setting up or using the page? Start at the [documentation index](README.md).

On this page:

- [Avatar button and sheet wiring](#avatar-button-and-sheet-wiring)
- [The profile sheet](#the-profile-sheet): [goal setting](#goal-setting), [upcoming events](#upcoming-events), [body, gear, devices, supplements, Strava](#body-gear-devices-supplements-strava), [empty state and styles](#empty-state-and-styles)
- [Profile sources](#profile-sources): [`profile.json`](#profilejson-schema-and-validation), [Strava snapshot](#strava-snapshot-strava-profilejson--avatarjpg), [derived weight and age](#derived-weight-and-age)
- [One source of truth per user fact](#one-source-of-truth-per-user-fact): [`settings.json`](#settingsjson), [`onboarding.json`](#onboardingjson)
- [Ingest side: Strava athlete and gear scope](#ingest-side-strava-athlete-and-gear-scope)
- [Build](#build)
- [Device manuals (LAN page only)](#device-manuals-lan-page-only)
- [In-page onboarding (no AI coach needed)](#in-page-onboarding-no-ai-coach-needed): [layout](#layout), [screens](#screens), [errors and screen readers](#errors-and-screen-readers), [keyboard](#keyboard), [sports and day types](#sports-and-day-types), [saving](#saving), [first run and entry points](#first-run-and-entry-points)

## Avatar button and sheet wiring

A Strava / WHOOP-style profile, honest data only.

- **Avatar button** (`web/src/components/Avatar.astro`): a round button in the top bar on every tab — left on a
  phone, at the right end beside Sync from 900 px. Shows the photo, else the initials, else a generic person
  icon; ≥ 44px; NOT a tab. Its name is "Open profile", or with initials "SS, open profile" (`openIni`: the name
  starts with the text it shows, WCAG 2.5.3 Label in Name).
- **The view**: `web/src/client/profile.ts` (inlined before detail.ts) registers `window.HCViews.profile`;
  detail.ts renders any registered view in the same modal (focus, inert, Esc, Back).
- **Deep link**: `#profile` (instead of `#detail/<metric>`). The sheet it opens on load can render before the LAN
  settings answer (`HCSettings.ready()` still false), without the target weight field and the Language section;
  when they arrive and the sheet is still open, profile.ts draws it again (keeping the focused control), once.
- **Focus trap**: the Tab trap also cycles through `<summary>` and a checked radio.
- **Focused open**: `HCDetail.open(key, date, { focus: '<selector>' })` opens a view focused (and scrolled) on
  one of its controls instead of the close button.
- **Header row**: photo / initials / icon, full name, age, location. On the LAN page an **Edit** chip
  (`.chip.pf-edit`, `data-onb-open`) at the end of the row opens the
  [in-page onboarding](#in-page-onboarding-no-ai-coach-needed); it renders only when `I18N_ONB`, the
  `onboarding` view and `HC.lan()` are all present.

## The profile sheet

Order: header → goal → upcoming events → Body → Gear → Devices → Supplements → Strava → Account (only with a login on the server, below; for an admin it leads to the [People](#people-admin-only) sheet).

### Goal setting

The FIRST section under the header (also on the onboarding sheet), heading `Objetivo`.

- Three labelled radios `Mantener` / `Bajar` / `Ganar`, each with a one-line description (`"Mantener tu
  peso"`, `"Déficit suave (~−350 kcal/día, sin tocar los días de bici)"`, `"Superávit suave (~+300
  kcal/día)"`).
- **The kcal**: `lib/profile/goal.mjs` `goalOptions(resolveTargets(plan))` — mean goal − maintain over rest and
  the short day types (gym, hybrid, indoor, run), rounded to 10; "bike days untouched" only when bike / bikeLong equal maintain. Baked as
  `PROFILE.goals` by `web/pages/index.astro`, never typed.
- **Ownership**: the goal belongs to Nutrition (`client/nutri-day.ts`, inlined before profile.ts).
  - The checked radio is `HCNutri.state().goal`.
  - A change calls `HCNutri.setGoal`, which writes the key `hc.nutri.goal` (fallback `page.goal`) and refreshes
    the summary, plan, fuelling, Home card, rings and the kcal chip at once.
- No `HCNutri` or no options → the section is omitted.
- **LAN page**: the goal is also stored on the SERVER, and the section adds `Peso objetivo` (target weight), a
  status line and the Progress line (see [`nutrition-food-log.md` → Progress](nutrition-food-log.md#progress)).
- **Language** (LAN page only, right after the goal): `Idioma` / `Language` with `Español` / `English`; a change
  is stored on the server and rebuilds the page in that language (see
  [`nutrition-food-log.md` → Settings](nutrition-food-log.md#settings-goal-target-weight)).

### Upcoming events

Heading `Próximas pruebas`; sits right after the goal. Omitted without events.

- Upcoming events soonest first, with `Hoy` / `Mañana` / `Dentro de N días` from `HC.daysOld` on the viewer's
  clock (nothing time-based baked); each row: type · date · location.
- Past events folded in a `<details>` (`Pasadas (n)`, newest first).
- All past → `No hay pruebas próximas.`

### Body, gear, devices, supplements, Strava

| Section | Content |
| --- | --- |
| Body (`Cuerpo`) | Height, latest weight + weigh-in date; without either, a note that the coach adds the height |
| Gear (`Material`) | Bikes, shoes; km to 1 decimal in `--num`; primary badge; retired ones folded in a `<details>`; a `--mid` hint on active shoes ≥ `SHOE_REPLACE_KM` (700): "consider replacing, ~700–800 km typical life"; the scope note instead when gear is missing ([gear scope](#gear-scope)); shown only when Strava is connected (a snapshot with a `fetchedAt`, or one carrying gear): a LOOP server writes an empty placeholder snapshot (`fetchedAt: null`) before Strava is set up, and then the block is omitted |
| Devices (`Dispositivos`) | Manual first; Strava-derived ones deduped by name (case-insensitive), usage merged into a manual entry of the same name (which keeps its `manual`); `hiddenDevices` dropped; a "Manual" link per device with a manual ([device manuals](#device-manuals-lan-page-only)); none → "your coach adds them to your profile" |
| Supplements (`Suplementos`) | Name, dose, meal; omitted when there are none |
| Strava | Focus + snapshot date |

### Account and sign-out (only with a login on the server)

LOOP's own login ([`lan-services.md`](lan-services.md) → Login) has a page side, `web/src/client/signin.ts`
(`window.HCAuth`, details in [`plan-page.md`](plan-page.md) → Sign-in sheet). When the session check answers
`{open: false, username}` the sheet ends with an **Account** section (`Cuenta`): "Signed in as <username>" and a
**Sign out** button (`Cerrar sesión`). A tap posts `/api/auth/logout` and the sign-in sheet opens; if the server does
not answer, the section says so and the session stays. The section is drawn ONLY for that answer: open single-user mode
(`{open: true}`, no password exists yet), a server that predates `/auth` (404), no answer, a page opened from a file and
the example / demo build have no session, so the sheet is exactly as before. A sheet drawn before the session answer
(a `#profile` link) is drawn again when it arrives (and again when who / admin / viewing changes; a sharing change is saved in
place). Copy: `account` in `web/src/i18n/profile-templates.mjs`.

Two more rows, both hidden while the session is **viewing** somebody (they belong to the signed-in person, not to the page shown):

- **Share with my coach** (`Compartir con mi entrenador`), for every signed-in person: a switch (`HC.switchBtn`, `role="switch"`)
  with a one-line hint (it lets the admin see your page, read-only; turn it off any time). A tap calls `HCAuth.setSharing`
  (`POST /api/auth/sharing`); the line below says "Saving…", "Saved" or "Not saved: {reason}" in the goal section's words and the
  switch only flips once the server said so. Off for new people ([`lan-services.md`](lan-services.md) → Coach view).
- **People** (`Personas`) with a **Manage** button, for an admin only (`HCAuth.state().admin`): it opens the People sheet.

### People (admin only)

`registerView('people')` in `web/src/client/profile.ts`, its own sheet (opened from the Account row, so the profile stays short
and a phone gets one task per screen; copy `people` in `profile-templates.mjs`, es + en; no module of its own: a new script
would need the manifest and the baked copy). It does what `/api/admin/*` offers ([`lan-services.md`](lan-services.md) → Admin
routes, password links), through `HC.jsonApi('/api/admin', 'X-HC-Admin', …)`; usernames go into paths with
`encodeURIComponent`, a non-admin (or a viewing admin) sees "Only an admin can manage people." and the page makes no request.

Layout: two cards, like the profile's own sections. The first lists everybody; a person's **Manage** opens their panel
right under THEIR row (`#pp-panel`, one slot that follows the open row; that row's button becomes **Close**), as an inset
card (`.pp-panel`). The panel starts with the everyday actions (View their page when they share, Password link); what is
rare (Rename, Machine tokens, Strava and Garmin, Delete) waits in closed folds (`details.pp-fold`), so opening a person
shows a few lines, not every form. The second card adds a person. The status line (`#pp-msg`) is at the top of the list.

- **List** (`GET /users`): the username with small badges (Owner, You, Admin, No password yet, Shares) and **Manage**; **Add a
  person** (`POST /users {username}`) opens that person's panel.
- **A person's panel** (one at a time, under the list):
  **View their page** (only when they share and are not you: `HCAuth.view`, which reloads into the [coach view](plan-page.md#coach-view-banner-and-notice));
  **Password link** (`POST /users/<name>/password-link` → the page's own address + `#set-password=<token>` in a read-only field
  with **Copy** and the expiry; shown ONCE, held in memory only and dropped at the next action; the admin never sees a password);
  **Rename** (`PUT /users/<name>`); **Machine tokens** (`GET` / `POST /users/<name>/tokens {label}`: the token is shown once with
  Copy; `DELETE /tokens/<id>` revokes); **Strava** (client id → `POST /strava/authorize-url` → a link to open signed in to THEIR
  Strava, only an `https:` address is ever drawn → client secret + pasted code or redirected address → `PUT /users/<name>/strava`;
  **Remove** = `DELETE`); **Garmin** (`PUT /users/<name>/garmin {apiKey, expires}`, `expires` a `YYYY-MM-DD` date or `''`; **Remove**);
  **Delete** (not offered for the owner or yourself: the admin types the username again, `DELETE /users/<name> {confirm}`; the
  `manual` folders it could not remove are listed).
- **Secrets** are `type="password"` fields with `autocomplete="off"`, cleared after every use (success or not) and never written
  back into the page; a stored secret is never answered by any route. Nothing of People touches `localStorage`.
- **Errors**: every code the routes document has its own readable line (`people.errors`: `invalid_username`, `username_taken`,
  `confirmation_mismatch`, `strava_refused`, `strava_unreachable`, …, plus `forbidden`, `login_required`, `read_only`,
  `rate_limited`, `offline`); an unknown code reads as a generic line, never the raw code. One request at a time.
- Not a deep link: `people` is not in `lib/nav/tabs.mjs` `VIEW_TAB`, so a reload on `#people` lands on the default tab.

### Per-browser storage and the coach view

The page keeps a few per-browser conveniences in `localStorage` / `sessionStorage` under keys that are NOT per person.
Two kinds:

- **The person's data** (`nutri-day.ts`: `hc.nutri.goal`, `hc.nutri.goalPending`, `hc.nutri.dayType`, `hc.nutri.rideMin`,
  `hc.nutri.guide`, `hc.nutri.planOpen`; `settings.ts` reads the pending goal through it). While the tab shows ANOTHER
  person's page these are neither read nor written: `nutri-day.ts` answers "no storage" when `sessionStorage`
  `hc.viewing` is set, and works in memory, as it does in a frame without storage. So the admin's cached goal is not
  shown on the viewed page, is not overwritten by the viewed person's, and no pending goal of the admin is pushed.
- **Layout and fold preferences** (the Inicio order of `home-dash.ts` / `home-order.ts`, the Entreno window of
  `training-activity.ts`, the History fold in `detail.ts`, `hc.onboarding.later`): the viewer's own taste, shared on
  purpose; they hold nothing of anybody's data.

`hc.viewing` (the viewed person's username, per tab) is written by `client/signin.ts`: before the reload of `view()` /
`unview()`, and corrected on every session answer. When the server's `viewing` and the tab's flag differ (a view started
or ended in another tab, consent taken back, an admin role removed) the flag is fixed and the page reloads once, so the
HTML and the data on screen always belong to the same person. A tab without working `sessionStorage` never reloads for
this (the banner still follows the server).

### Empty state and styles

- Nothing known at all → only the onboarding hint (the coach adds the profile; name, photo and gear arrive with Strava).
- Footnote: age from the birthdate on the viewer's device, weight = latest weigh-in; the "not the Strava value" clause
  only when Strava is connected (as for Gear). No sheet copy names a file path, a repo folder or a command (a server
  user has no clone; guarded in `web/src/client/profile.test.mjs`).
- Styles: `web/src/styles/profile.css` (tokens only).

## Profile sources

All optional, read by `lib/profile/read.mjs` `loadProfile` and merged by the pure `lib/profile/profile.mjs`
`buildProfile`. Manual wins over Strava for the same field.

### `profile.json` schema and validation

`loop-data/cache/profile.json` (gitignored; tracked template `profile/profile.example.json`, synthetic).
With the LAN data service, this file mirrors a document in its database: after editing it, run `npm run documents -- push profile` (an edit not pushed is kept, and `npm run sync` warns about it); [`data-pipeline.md` → Owner documents](data-pipeline.md#owner-documents-scriptssync-documentsmjs-first-step-of-npm-run-sync).

| Field | Rule |
| --- | --- |
| `birthdate` | `YYYY-MM-DD` |
| `heightCm` | number |
| `sex` | optional, `male` \| `female`: picks the sex-specific reference curve of the fitness age (see `docs/health-tab.md` "Fitness age"); absent = no fitness age |
| `maxHr` | optional, bpm 100–230: the max HR of the per-workout HR zones (see [`data-pipeline.md` → Per-workout HR zones](data-pipeline.md#per-workout-hr-zones-workout-zonescsv)) |
| `devices` | `[{name, type: watch\|bike-computer\|ems\|other, since?: YYYY-MM, manual?: "<file>.pdf"}]`; `manual` = a bare file name in `loop-data/files/manuals/` (`MANUAL_FILE_RE`: no folders, no `..`) |
| `hiddenDevices` | `[name]`: left out of Devices, case-insensitive, manual and Strava-derived alike; applied at build time, never baked (for a device Strava saw once) |
| `supplements` | `[{name, dose?, meal}]` (see [`nutrition.md` → Supplements](nutrition.md#supplements)) |
| `events` | `[{name, date: YYYY-MM-DD, type?: hyrox\|race\|sportive\|other, location?}]`: upcoming races; baked sorted by date (`EVENT_TYPES`) |
| `name` / `city` | optional overrides |

Validated by `validateManual`:

- **Build**: a malformed file is IGNORED with a `WARNING:` naming the reason; the page still builds from the
  Strava + derived data.
- **`npm run check`** (`build-web.mjs --check`, `checkManualProfile`): FAILS on it with the same reason.

### Strava snapshot (`strava-profile.json` + `avatar.jpg`)

`loop-data/profile/strava-profile.json` + `loop-data/profile/avatar.jpg` (gitignored), written by
`data/profile/sync-profile.mjs` (`npm run sync:profile`, part of `npm run sync`, before the settings sync) from
the ingest service's `GET /export/athlete`.

- **Fields**: name, city / country, photo URL, athlete type (focus), bikes / shoes (name, brand / model, frame
  type, weight, distance in m, retired, primary), `gearScopeMissing`, and devices seen on stored activities
  (`device_name` → count + last day).
- **Device kind** (`deviceType`, from explicit brand + model lines only):

  | Kind | Matches |
  | --- | --- |
  | watch | Apple Watch, Garmin Forerunner / fēnix / Venu / Instinct / vivoactive / Epix |
  | bike computer | Garmin Edge, Wahoo ELEMNT, Hammerhead Karoo, COROS DURA |
  | other | Polar H10 / Verity sensors and anything unknown |

- The snapshot is rewritten only when its content changed.
- **Avatar** (`profile_medium`):
  - Downloaded only from Strava's photo hosts (`AVATAR_HOSTS`: `dgalywyr863hv.cloudfront.net` or
    `*.strava.com`, https, `redirect: 'error'`), streamed with a hard 60 KB cap.
  - Kept only if the response is `image/jpeg` AND starts with the JPEG magic bytes.
  - `avatarSourceUrl` in the snapshot records the URL the saved photo came from, set only after a successful
    download (the photo is written before the JSON).
  - A download is planned whenever it differs from `profileMedium` or the file is missing, so a failed
    download is retried next run and keeps the old photo (warning, exit 0).
  - Strava with no photo → the avatar is removed.
- **Failures**: no token / unreachable service / an ingest image without the endpoint (404) → exit 1, no file
  touched; any other failure → a one-line `ERROR:` and exit 1.
- A broken snapshot file is ignored by the build, never fatal.

### Derived weight and age

- **Weight** = the newest row of `weight.csv` with its date: the page passes `profile.mjs` `newestWeight` over
  `readExtract`'s `series.weight` as `loadProfile({ weight })`, so the file is read once per build.
  `loadProfile` never reads the extract, so omitted = no weigh-in. Never Strava's weight.
- **Age** is computed client-side from `birthdate` on the viewer's clock, so builds stay byte-identical.

## One source of truth per user fact

Read as FILES by the read-only coach subagents (see [`knowledge-base.md`](knowledge-base.md)):

| Fact | Source |
| --- | --- |
| Weight | `weight.csv` (live) |
| Name, sex, height, birthdate, devices, supplements, events | `loop-data/cache/profile.json` |
| Goal + target weight | `loop-data/profile/settings.json` |
| Stable context (injuries, history, preferences) | `profile/about-me.md` — never numbers in prose |

In the data service, name, sex, birthdate and height are stored ONCE, in the profile document (the database
copy of `loop-data/cache/profile.json`, [`data-pipeline.md` → Owner documents](data-pipeline.md#owner-documents-scriptssync-documentsmjs-first-step-of-npm-run-sync)),
whoever writes them: the coach's `npm run documents -- push profile` or the page's onboarding wizard, whose save
the service splits (its own fields to `app_profile`, the identity merged into the profile document at the next
revision; `services/loop-ingest/src/profile-db.js`). `GET /food/profile` composes them back, so `onboarding.json`
carries the same values as `loop-data/cache/profile.json`. An onboarding saved before this layout has its identity moved into
the document when the service starts (a value the document already has wins; the onboarding values it replaces are named in the `profile_identity_moved` log line).

### `settings.json`

`loop-data/profile/settings.json` (gitignored with the data root) = `{goal, targetWeightKg, locale, updatedAt, fetchedAt}`
(`locale` = the page language chosen on the page, `null` when not chosen or the service predates it; the page build
reads it).

- Written by `data/profile/sync-settings.mjs` (`npm run sync:settings`, step of `npm run sync` before
  `sync:foodlog`) from the ingest service's `GET /food/settings` (the server-side goal,
  [`nutrition-food-log.md` → Settings](nutrition-food-log.md#settings-goal-target-weight)).
- Request: `INGEST_URL`, `X-HC-Food: 1`, no token; the URL's host must be an IP literal, `localhost` or in
  `FOOD_ALLOWED_HOSTS`.
- Atomic; rewritten only when goal / target / updatedAt changed or the stored `fetchedAt` is from an earlier
  UTC day.
- Unreachable / 404 / 421 / 503 / a malformed body → a `WARNING:` line, the old file kept, exit 0.
- The goal list and target range are copies of `foodlog.mjs` `SETTINGS_GOALS` / `FOOD_LIMITS.targetWeight*`
  (a test pins them).
- The page does not read it (it asks the service directly).

### `onboarding.json`

`loop-data/profile/onboarding.json` (gitignored with the data root) = the in-page onboarding document (profile +
accepted nutrition targets of a user without an AI coach).

- Written by `scripts/sync-onboarding.mjs` (`npm run sync:onboarding`, step of `npm run sync` right after the
  settings) from `GET /food/profile` (same layer and headers as the settings; shape check
  `lib/profile/onboarding.mjs`).
- A wizard never completed writes nothing; a missing / old service or a malformed body is a `WARNING:`, the old
  file kept, exit 0.
- **The build uses it** (personal only, `lib/load/inputs.mjs`):
  - its name / sex / birthdate / height win over `loop-data/cache/profile.json` (`loadProfile({onboarding})`): with the data
    service both come from the same stored values (above), so they agree; devices, events, supplements and max
    HR stay in the file;
  - its accepted targets replace the plan's `targets.byGoal`;
  - the goal setting offers only the goals its safety screen allowed (`goalOptions(targets, allowed)`).
- Targets outside `lib/nutrition/energy.mjs` `checkTargets` hard bounds, or a malformed file → a build
  `WARNING:` and ignored (the plan's own targets are used).
- **Older profiles** (saved before the `hybrid` / `indoor` / `run` day types: four cells per goal) keep working:
  `normalizeOnboarding` fills each missing one of those cells from that goal's `gym` cell (a missing `rest` /
  `gym` / `bike` / `bikeLong` cell is still an error), the ingest service's `PUT /food/profile` does the same
  (`PROFILE_FILL_FROM_GYM` in the generated `profile-rules.js`), and the build bounds only the cells the file
  really has (`checkTargets(…, days)`), so the copies never drop the profile. Saving the onboarding again
  computes real cells for them.
- No file → the page is built from `loop-data/cache/profile.json` and the plan alone.

## Ingest side: Strava athlete and gear scope

`services/loop-ingest/src/athlete.js` (its SQL in `athlete-db.js`), table `strava_athlete`, `sql/004_athlete.sql` +
`005_athlete_refresh.sql`.

### Refresh

- After a successful Strava pull has been recorded, the sync kicks off a refresh of `GET /athlete` +
  `GET /gear/{id}` (the athlete's gear and every `gear_id` on stored activities, ≤ 20):
  - in the background, not awaited by `POST /sync`; one refresh in flight; Strava calls aborted after 60 s;
  - at most once per 24 h.
- A failure is logged, stored in the row (`last_failure_at`, so a restart does not retry at once), retried
  after 1 h, and never fails the activity pull.
- A transient (5xx / network) `/gear/{id}` failure saves the snapshot with `gear_partial` and refreshes it again
  after 1 h; a 4xx for one id is final.

### `GET /export/athlete`

- Bearer, like every `/export/*`.
- Returns profile fields only — never the athlete id, username, sex, weight or raw payload; photo URLs only
  when `https://`.

### Gear scope

- Strava returns bikes / shoes only for a token with `profile:read_all`; without it `gearScopeMissing: true`
  (coarse flag) and the sheet asks to reconnect Strava with that permission.
- Re-authorize (steps in `services/loop-ingest/README.md`):
  1. back up `.env`;
  2. re-run `services/loop-ingest/scripts/strava-auth.js` (on a server from the images:
     `docker compose exec loop-server node services/loop-ingest/scripts/strava-auth.js --print`, which prints the
     `STRAVA_REFRESH_TOKEN=...` line for `.env` instead of writing it, then `docker compose up -d`);
  3. VERIFY the new token against Strava's token endpoint;
  4. only then back up and delete the stored `strava_token` row (it keeps the old scopes) and the
     `strava_athlete` row (to refresh now).
- Rollback = restore `.env.bak` + the backed-up token row.
- Rollout: on a server from the images, a new image (`docker compose pull && docker compose up -d`); in host mode
  `docker compose up -d --build loop-ingest` → `npm run sync` → `npm run generate`.

## Build

- `Avatar.astro` bakes `PROFILE` (the `photo` data URI replaced by a boolean) + `I18N_PROFILE`
  (`web/src/i18n/profile-templates.mjs`, es/en).
- The image is inlined ONCE, in the button's `<img id="avatar-img">`; profile.ts copies it from there only if it
  is a `data:image/jpeg;base64,` URI.
- Example mode reads the synthetic `profile/profile.example.json` + `data/demo/strava-profile.json` and never a
  photo (initials).

## Device manuals (LAN page only)

The user's PDFs live in `loop-data/files/manuals/` (gitignored); only the file names are baked.

### Publishing

`scripts/publish-manuals.mjs` (`npm run publish:manuals`, rules in `lib/profile/manuals.mjs`) copies ONLY the
PDFs named by the visible devices' `manual` into `services/loop-web/site/manuales/` and removes everything else
there.

- A file is copied only if it is a regular file directly in `loop-data/files/manuals/` (opened `O_NOFOLLOW`, a symlink
  refused), starts with `%PDF-`, and is ≤ `MAX_MANUAL_BYTES` (50 MB).
- Copies are atomic and skipped when identical.
- A missing / refused file = a warning (exit 0); a broken / invalid profile document leaves the folder untouched; a
  symlinked output folder = exit 1.
- On a LOOP server (the Docker images), the `loop-server` container's refresh (`scripts/refresh.mjs`) runs it after
  writing `status.json`, publishing the PDFs in `<HC_FILES_LOCATION>/manuals/` (the server's files folder, mounted
  read-only at `/data/files`) into the site's `manuales/`, under its own 30 s timeout (`HC_REFRESH_MANUALS_TIMEOUT`),
  best effort (logged, never an error code). Manuals go into the SERVER's folder: a coach clone's mirror copies them
  into its `loop-data/files/manuals/`, and a PDF put only in the clone is kept but never published.
- Host mode (development / legacy): `refresh.sh` runs it after writing `status.json` (a waiting Sync is already
  done), under its own 30 s timeout (`PLAN_WEB_MANUALS_TIMEOUT`), best effort (logged, never an error code).

### The "Manual" link

- The sheet writes a "Manual" link (`.pf-manual`, ≥ 44 px, `target="_blank" rel="noopener"`, labelled
  `Manual de <device> (PDF, …)`) `hidden`.
- profile.ts reveals it only when `HEAD /manuales/<file>` answers 200 with an `application/pdf` type (one probe
  per file per load), so a static copy (e.g. a claude.ai artifact), `file://` and the example build (whose
  synthetic device names a manual) never show it.
- nginx side: see [`services/loop-web/README.md` → Security and exposure model](../services/loop-web/README.md#security-and-exposure-model).

## In-page onboarding (no AI coach needed)

`web/src/client/onboarding.ts` registers the `onboarding` view (deep link `#onboarding`; LAN page only, since it
saves to the ingest service). Copy: `web/src/i18n/onboarding-templates.mjs` (`I18N_ONB`, baked by
`components/Avatar.astro`).

### Layout

A full-screen flow in the sheet, one question per screen: a `bare` sheet view with its own header.

- **Header**: ONE back arrow (on the cover it closes) + a segmented progress bar (`.onb-prog`, one segment per
  screen) + "Later".
- **Question**: large (`.onb-q`).
- **Options**: big cards — the `.seg` chip radios / checkboxes stretched by `.onb-card` / `.onb-in`: outlined, a ✓
  on the picked one.
- **Numbers**: large centred numbers for height / weight / target (`.onb-big`).
- **Continue**: pinned at the bottom (`.onb-nav`).
- The cover lists the three parts; the summary's average sits inside a ring (`.onb-ring`).

### Screens

1. **Welcome**, then **name** (optional), **sex**, **date of birth**, **height**, **weight** (prefilled from the
   newest weigh-in) and **activity outside training** (`sedentary` / `light` / `active` = the NEAT factor).
2. **Sports** — every `HC_ENERGY.SPORTS` key as a card (at least one), then one screen per picked sport: its usual
   session length (30 min … 4:00 pills) and times a week (1-7); a new pick starts at 1:00 × 3 (cycling 2:00 × 2).
3. **Safety** — pregnancy / breastfeeding (women), illness or medication, two eating-relationship questions. The
   answers are never saved: only the goals they allow (`goals`); pregnancy or under 18 stop here with a referral.
4. **Goal** — the goals `HC_ENERGY.screenPerson` allows (illness / eating answers offer maintenance only; BMI <
   18.5 removes the cut), then an optional **target weight** for a cut or bulk (`checkTargetWeight`).
5. **Summary**:
   - the week's average kcal for the goal as the hero number (each sport's sessions on its day type, the other
     days rest, more than 7 sessions scaled to 7) and protein;
   - one row per day type the sports reach (`usedDayTypes`) with its sports and kcal;
   - "Adjust the numbers" unfolds the kcal / protein / fat grid (carbs the remainder); `checkTargets` errors on
     those day types block the step, warnings only inform; "Recalculate" drops the edits;
   - the ±10 % disclaimer.
6. **Your data** — five numbered steps:
   1. the shared iOS Shortcut (an "Open" chip);
   2. the page's own origin to put in place of `TU-SERVIDOR`, with a "Copy" chip (`navigator.clipboard`; the
      page never names a data endpoint);
   3. where the token comes from (never shown);
   4. the Strava guide;
   5. the history: a one-off Apple Health export sent as a .zip to whoever runs the server (README → Setup →
      Server, step 5), the Shortcut keeping it current afterwards.

### Errors and screen readers

- A refused step re-renders with the inline error and an empty live region (`#onb-status`, `role="status"`), then
  sets its first error into that region in place, so it is announced (WCAG 4.1.3): "Pick one.", "Pick at least
  one.", a field's range, or on the summary the first blocking bound with its day ("Rest day: Below the safe
  minimum (1200 kcal).").
- A field with no label of its own (the date, height and weight screens) is named by the screen's question
  (`<h3 class="onb-q" id="onb-q-<screen>">`) plus its unit: `aria-labelledby="onb-q-height onb-heightCm-unit"`
  ("How tall are you? cm").
- The error `<small>` has an id (`onb-err-<field>`); the field (on a card screen, its first option) carries
  `aria-invalid="true"` and `aria-describedby` pointing at it, and focus moves there.
- Summary grid: each cell's name includes its day type (a visually hidden prefix, "Rest day kcal"); every cell of a
  row is described by that row's messages (`onb-msg-<day>-<n>`), and the cell a `checkTargets` error is about
  (kcal, protein or fat) is `aria-invalid`.

### Keyboard

- Enter in a field or on a card presses the primary button (Start / Continue / Save; Close on a stop) with the
  same checks; a focused button or link clicks itself.
- Esc closes it like every sheet.

### Sports and day types

The document may carry `sports` — `[{sport, minutes, perWeek}]`, one entry per sport.

- **Sports** (`energy.mjs` `SPORTS`): strength, running, cycling, swimming, hybrid = HYROX / CrossFit, team,
  yoga = yoga / pilates, other.
- **Limits**: minutes 15-600, 1-14 per week (`SPORT_MINUTES`, `SPORT_PER_WEEK`).
- **Service copy**: the ingest service validates `PUT /food/profile` against `services/loop-ingest/src/profile-rules.js`,
  GENERATED from `lib/profile/onboarding.mjs` `SERVER` (sex, activity levels, sports, day types, and the age, height,
  weight and sport bounds of `energy.mjs`). Change the lib, then `npm run gen:profile-rules`; never hand-edit it
  (`scripts/gen-profile-rules.test.mjs` fails while it is stale).
- **Day type per session** (`dayTypeOfSport(sport, minutes)`; the length cut-offs are `daytype.mjs` `DETECT`'s,
  through `dayTypeOfMinutes`):

  | Session | Day type |
  | --- | --- |
  | ≥ 150 min, any sport | very long (`bikeLong`) |
  | 75 – < 150 min, any sport | long (`bike`) |
  | < 75 min strength | `gym` |
  | < 75 min hybrid | `hybrid` |
  | < 75 min running | `run` |
  | < 75 min cycling | `indoor` |
  | < 75 min any other sport | `gym` |

  Its default exercise (`EXERCISE`): gym MET 6 × 1 h, hybrid 8 × 1 h, indoor 7 × 1.25 h, run 9 × 1 h, bike 7 × 2 h,
  bikeLong 7 × 3.5 h. The summary's weekly average counts every day type the sports reach.

- That day type's exercise becomes the time-weighted MET and average length of its sessions (`exerciseFor`);
  day types no sport reaches keep `EXERCISE`. `usedDayTypes` lists the ones a week has.
- Without `sports` the numbers are the `EXERCISE` defaults.
- `HC_ENERGY` is `lib/nutrition/energy.mjs` itself, published from its `CLIENT` descriptor by
  `web/src/client/lib-globals.ts`, so the page and the build compute the same numbers
  (`web/test/client-globals-build.test.mjs` runs both).

### Saving

"Save and finish":

1. PUTs the document with its `sports` (`/api/food/profile`);
2. saves the goal and target weight through `HCSettings`;
3. presses the page's Sync button, so the next build bakes the accepted targets (the
   [`onboarding.json` precedence](#onboardingjson)).

### First run and entry points

- It opens on its own once, when the server has neither an onboarding document nor a goal and the page was not
  opened on a sheet deep link.
- "Later" is remembered in `localStorage` (`hc.onboarding.later`, a convenience only).
- In the admin's coach view (the tab shows another person's page, `sessionStorage` `hc.viewing`) the assistant never
  opens by itself and asks the server nothing: the page is read-only and the profile is that person's to fill in. Opened
  by hand there, **Save** answers "Read-only: you are viewing another person's page. Nothing was saved." without a
  request; a save the server refuses with `403 read_only` gets the same line, never "server error".
- The profile sheet opens it from the **Edit** chip at the end of its header row (name, age, place) on the LAN
  page.

# Plan page — Astro build, tabs, look

The single-file Astro page in `web/`: build modes, shared client helpers, tabs and sections, URL hash, look & typography.

> **Reference** — how this area is built, for anyone changing it (keep it in sync with the code in the same
> commit). Setting up or using the page? Start at the [documentation index](README.md).

**On this page**

- [Build & single-file output](#build--single-file-output)
- [Compute modules & the fs boundary](#compute-modules--the-fs-boundary)
- [Bakes & the golden guard](#bakes--the-golden-guard)
- [Client scripts](#client-scripts)
- [Shared client helpers (`HC`)](#shared-client-helpers-hc)
- [Page copy, brand & header](#page-copy-brand--header)
- [Top bar](#top-bar)
- [Bottom dock & the "+" button](#bottom-dock--the--button)
- [Tabs and sections](#tabs-and-sections)
- [URL hash & navigation](#url-hash--navigation)
- [Look & typography](#look--typography)

## Build & single-file output

ONE Astro project in `web/` builds to a single self-contained HTML file: no external requests, no
`_astro/` asset directory, with its own Content-Security-Policy ([below](#content-security-policy)).
`scripts/build-web.mjs` drives the build:

```
node scripts/build-web.mjs [--mode personal|example] [--locale es|en]   # or DATA_MODE/LOCALE env vars
```

It writes `web/dist/<mode>/index.html` and, next to it, the data-free [sign-in page](#the-sign-in-page) `signin/index.html`. Builds started at the same time run their Astro step one after another
(lock `.astro/build.lock`): Astro keeps its prerender chunks in one shared `.astro/.prerender`, so two concurrent builds
would delete each other's chunks.

- `npm run build` = personal / es (default, the gitignored real files); `npm run build:example` =
  example / en: the tracked `.example` seeds plus the tracked, clearly SYNTHETIC demo extract in
  `data/demo/extract/` (no personal files needed; shows every dial and section).
- `DATA_MODE=personal|example` selects the mode (env var or `--mode`).
- The page language (`web/src/env.mjs` via `lib/locale.mjs` `resolveLocale`, shared with `generate.mjs` for
  plan-tables.md; `PAGE_LOCALES` = `es` | `en`): an explicit `LOCALE` env var / `--locale` (developer and test override) → the language chosen on the page (`settings.json` `locale`, set in
  the profile sheet's Language section and synced by `npm run sync`; personal mode only) → `HC_LOCALE` (the
  server's env: `docker/.env`, or the host's environment) → `plan.locale` (the user's
  `loop-data/cache/plan.json` sets `locale:"es"`) → `en`. Nothing chosen and no `HC_LOCALE` = exactly the old
  rule. A malformed `settings.json` or an unknown value is ignored, never a failed build.
- Optional data (Apple Health extract CSVs) renders a defined empty state when absent, in either mode —
  the build never fails on missing optional data.

### Demo data

- `scripts/make-demo-data.mjs` (`npm run demo:data`) writes it from a seeded PRNG and a FIXED end date
  (deterministic bytes; `--end/--days/--seed`). Every row is tagged `Demo …`; `data/demo/README.md` says
  it is fake. Never put real measurements in `data/demo/` (it is tracked).
- A test fails if the tracked files drift from the generator: re-run it after changing the generator or a
  CSV schema.
- The example page reads as stale a few days after the demo end date (normal staleness handling).

### Inlined scripts and CSS are slimmed

- `web/layouts/Plan.astro` inlines every client script (the esbuild bundle of each `web/src/client/*.ts`)
  through `web/src/slim-script.mjs` `slimScript` (esbuild `transformSync`; esbuild is declared in package.json at
  the exact version astro / vite lock): `minifyWhitespace`, `legalComments: 'none'`, `charset: 'utf8'`; NO
  identifier renaming, NO syntax rewriting, still a plain inline script (not `type="module"`).
- The built page drops comments and may re-print quotes / number literals (`'x'` → `"x"`): a test that
  matches a script in the built HTML compares against `slimScript(source)` or a whitespace / quote
  tolerant regex, never the raw file. Baked JSON globals are not touched.
- CSS: the `page-post-build` integration (`web/astro.config.mjs`) runs every built `<style>` through
  `slimStyle` (same module, esbuild `loader: 'css'`, whitespace + comments only; Vite's `cssMinify` stays
  off), so CSS tests parse it through `web/test/css-scan.mjs` (`a>b`, `[t=x]`).
- `web/test/css-parity.test.mjs` checks the example build's declarations against
  `web/test/fixtures/css-expected.json` both ways (dropped/changed AND added fail). After a deliberate CSS
  change: `npm run test:css:update` (after `npm test` / `npm run pretest`; keeps key order, appends new
  keys, deletes stale ones).

### Content-Security-Policy

The `page-post-build` integration (`web/astro.config.mjs`) writes the policy LAST, after the CSS is slimmed,
from `web/src/csp.mjs`, as a `<meta http-equiv="Content-Security-Policy">` right after `<meta charset>`
(so it also applies when the file opens from disk):

| Directive | Value | Why |
| --- | --- | --- |
| `default-src` | `'none'` | anything not listed is refused |
| `script-src` | one `'sha256-…'` per distinct inline `<script>` body | every script is `is:inline`; never `'unsafe-inline'`, so inline event handlers are blocked |
| `style-src` | `'unsafe-inline'` | the client writes computed `style="width:…"` attributes into its markup, which no hash can cover |
| `img-src`, `font-src` | `data:` | favicon, touch icon, avatar and the two fonts are inlined data URIs |
| `connect-src` | `'self'` | the LAN APIs (`/api/*`, `/status.json`, the `/manuales/` probe) are same-origin |
| `base-uri`, `form-action`, `object-src` | `'none'` | no `<base>`, no native form submit, no plugins |

- No inline `on*=` handler anywhere: navigation is delegated. `client/core.ts` listens on the document for
  `data-tab-go="<tab>"` (empty = the default tab: the wordmark) and `data-jump="<id>"` (in-page links);
  `client/score.ts` for the load pages' `data-mod="<modality>"` pills (it exposes the setter as `window.HCScore.setMod`, never a bare global).
- The personal plan's trusted notes (`page.notes`) may still write the legacy `onclick="jump('<id>')"` /
  `onclick="setTab('<tab>')"`: the build rewrites exactly those two into `data-jump` / `data-tab-go` and
  warns (`page-csp: … inline handler(s)`) about any other handler, which the browser would block.
- A change to a script body after the policy is written breaks its hash: the policy step stays last.
- The LAN server adds only `frame-ancestors 'none'` as a header (a meta policy cannot carry it;
  `services/loop-web/nginx.conf.template`); browsers enforce both.
- Guards: `web/test/csp.test.mjs` (built page: no `on*=` handler, the meta first in `<head>`, `script-src`
  = exactly the hashes of its scripts, no `'unsafe-*'`) and `web/src/csp.test.mjs` (the helpers).

## Compute modules & the fs boundary

The domain compute (macros, training program/dashboard, health aggregation) lives in root `lib/*.mjs`,
shared by the Astro build, `data/nutrition/generate.mjs` and the test suite — one source, not three.

- Compute modules take their data as arguments and never import `fs`. Disk I/O is confined to the area readers `lib/<area>/read.mjs` (`health`, `journal`, `nutrition`,
  `profile`, `score`, `training`) plus two named exceptions: `lib/load/inputs.mjs` (the build-input loader)
  and `lib/profile/manuals.mjs` (write-side manual publisher).
- The HR zone model `lib/training/hr-zones.mjs` is pure; the `loop-data/cache/profile.json` max HR the Strava sync cuts
  zones with is read by `lib/profile/read.mjs` `readProfileMaxHr`.
- `lib/fs-boundary.test.mjs` pins that exact set (a new compute module that imports `fs` fails the suite)
  and that no compute module imports a reader: only the `read.mjs` files (`lib/extract/read.mjs`
  included) and the three `fs` exceptions may import a `read.mjs`.

### Read at the edge

- `lib/extract/read.mjs` `readExtract(extractDir)` is the only extract reader; its only caller (tests
  aside) is the composition root `web/src/bakes.mjs` `computeBakes`, which calls it once and passes the
  result to the pure cores:
  `lib/score/index.mjs` `buildScoresFrom(inputs, {sex})` over `recoveryFrom`, `loadFrom`, `strainFrom`,
  `stressFrom`, `energyFrom`, `journalFrom`, …; `lib/health/aggregate.mjs` `healthFrom`,
  `lib/detail/detail.mjs` `detailFrom`, `lib/nutrition/intake.mjs` `intakeFrom`,
  `lib/training/{dashboard,activity}.mjs` `dashboardFrom` / `activityFrom`. A build reads every extract
  file exactly once; the profile's newest weigh-in comes from `series.weight` (`lib/profile/read.mjs`
  never reads the extract).
- `computeBakes` otherwise reads only non-extract files (the profile JSONs, the avatar, the synced food
  log), parses nothing and imports no `fs` (it only calls the area readers, so it is not in the
  fs-boundary set).
- `workouts.csv`, `hr-hourly.csv` and `workout-zones.csv` are read once and projected several ways: the
  readers expose the cells / lines read and pure `*FromCells` / `*FromLines` projections.
- `readExtract(null)` = every value null, `journal` `[]`. The result is deep-frozen, so a core that sorts
  or assigns into its shared inputs throws instead of changing another score.
- No per-directory `build*(extractDir)` wrappers: tests run the pure `*From` cores over `readExtract` or
  over readExtract-shaped literals.

### Lib code in the page

- Only modules that neither import `fs` nor import a reader can ship in the page: `web/src/client/lib-globals.ts`
  imports their `CLIENT` descriptors and esbuild bundles them like any client script ("Globals from `lib/`" below).
- The string-aware scanner `lib/format/js-scan.mjs` strips comments and string / template / regex literal
  contents for static scans: the registerView scan (`web/src/client/util.test.mjs`) runs it over every client
  script, subdirectories included.

## Bakes & the golden guard

- `web/pages/index.astro` gets every extract-dependent view-model (`nut`, `dash`, `activity`, `health`,
  `profile`, `scores`, `detail`, `intake`) from ONE Astro-free call, `web/src/bakes.mjs`
  `computeBakes(env)` (env = `resolveEnv()`).
- `web/test/golden-bake.test.mjs` runs that function for the example env (tracked seeds +
  `data/demo/extract`), for an EMPTY extract dir and for NO extract dir (`extractDir` null), under a fixed
  clock (`2026-09-28T20:00:00Z`, the demo extract's last day) and `TZ=UTC`. It canonicalises the result
  (sorted keys; `profile.photo` reduced to `'[photo]'` / `null`), compares it to
  `web/test/fixtures/bake-golden.{example,empty,null}.json` and fails with the first differing JSON paths.
- A refactor of a compute module must leave all three unchanged; a deliberate output change runs
  `npm run golden:bake -- --update` and reviews the fixture diff.

### Personal golden (owner-local)

The personal data has what the demo lacks (rides, power). Run it before and after a refactor in the
clone that holds the data.

| Command | Behaviour |
| --- | --- |
| `npm run golden:bake -- --personal` | First run writes `web/test/.golden/bake-golden.personal.json` (gitignored, never commit it); later runs compare (exit 1 on a diff, paths and counts only, never values); exit 2 when `loop-data/cache/plan.json` is missing |
| `… --personal --update` | Rewrites it |
| `… --personal --root <clone>` (or `--root=<clone>`) | From a branch worktree without personal data: reads the data AND the golden from `<clone>` (e.g. the main clone, where the golden was just written) while this checkout's code computes the bakes; never writes into `<clone>` (a missing golden there is exit 2) unless `--update` is passed |

A missing `--root` value or `--root` without `--personal` is exit 2 (`web/test/golden-root.test.mjs`).

## Client scripts

### Module scripts (TypeScript)

Every client script is a **module** (`web/src/client/*.ts`; no classic `*.js` script is left, and
`web/test/script-manifest.test.mjs` refuses a new one). It is TypeScript checked
with `strict` (`web/src/client/tsconfig.json`, part of `npm run typecheck`), and it can `import` lib modules
directly (`home-week.ts` imports `fin` from `lib/nutrition/num.mjs` instead of reading `HC.fin`). At build time
`web/src/client-bundle.mjs` bundles it with esbuild into ONE IIFE (types stripped, imports inlined; no
minification). `astro.config.mjs` exposes the result as the virtual module `virtual:client-modules`, and
`layouts/Plan.astro` inlines it at the module's place in the manifest as a plain inline script, so the page
stays one file and the CSP hashes it like any other script. The tests run the same bytes
(`clientScriptSource(file)`). The page globals a module reads are typed in `web/src/client/page-globals.d.ts`:
`HC` with util.ts's own inferred API (`HCApi`), so every call into it is checked; `LOCALE` and every copy table
(`I18N_*`) with the type of their own `web/src/i18n/*-templates.mjs` module (its `en` table; each nested table also takes
a runtime string key, as the scripts look up a kind or a range); `SCORES` with the return type of
`lib/score/index.mjs`'s `buildScoresFrom`, which TypeScript infers from the lib module itself (its JSDoc `@typedef`s:
the monitor cards, the stress and energy days, the journal insights, each a union on its `state` / `ok` / `now`, so
the scripts' own checks narrow it; the scripts import those typedefs instead of keeping copies); `DETAIL` with
`lib/detail/detail.mjs`'s `DetailBake` (`DetailMetric`: the common series fields + what each kind adds); `DIALS`,
`DASH`, `INTAKE` and `ACTIVITY` with their builders' return types (`ACTIVITY` = `lib/training/activity.mjs`'s
`activityBake` over its `Activity` typedef); `HEALTH` with `lib/health/aggregate.mjs`'s section typedefs (each
`{hasData: false}` or its data); `NUTRI` with `lib/nutrition/today.mjs`'s `buildNutriToday`, `FOOD_BASICS` with
`buildBasics`, `NUTRI_ARC` and `TRAINING_META` with their literal shapes; `PROFILE` with `lib/profile/profile.mjs`'s
`Profile` (`photo` reduced to a flag, as Avatar.astro bakes it); `NAV` and `FOOD_CONST` with the lib constants they
copy (`NAV`'s maps as string records, looked up with a runtime key); `TRAINING` / `TRAINING_META` with
`lib/training/program.mjs`'s `ProgramSession` and `trainingMeta`; the `HC_*` globals with what `lib-globals.ts`
publishes: each module's `CLIENT` descriptor, its `consts` and `fns` (`ClientOf`), so a call into `HC_SCALE` / `HC_GUIDE`
/ `HC_FUEL` … is checked against the lib function's own JSDoc. No page global is `any` any more. A JSDoc cast inside
a lib function (`/** @type {…} */ ({})`) ships in the page as a comment (the bundle is not minified). A script reads a copy table through a guarded alias (`var T = (… ? null : I18N_X)!; if (!T) return;`): the
`!` is type-only (esbuild drops it) and says what the guard already enforces, because the closures that read `T` are
declared before the guard and TypeScript cannot carry its narrowing into them. Every client script is a module script now (the last, `util.ts`, sets `globalThis.HC` itself: once bundled into an IIFE its `var HC` is no longer a page global).

ESLint lints only `*.js` / `*.mjs`: for a module script `tsc` takes its place (`strict` for undefined names and
shapes, `noUnusedLocals` for ESLint's `no-unused-vars`; unused parameters stay allowed, as ESLint's `args: 'none'`).

A module script runs in **strict mode**: the client `tsconfig.json` sets `strict`, which implies `alwaysStrict`, so
esbuild opens every bundle with `"use strict";` (a plain script would run sloppy). For these scripts that changes
nothing observable: they assign no undeclared variable (ESLint `no-undef` already forbade it), use no `this` outside
methods, write no baked or frozen global, and `delete` only own properties of their own objects. A new module
script must keep to that: the `HC_*` constants are the lib's own frozen objects, and a write into one throws here.

### Script order: one manifest

The client scripts are inline `is:inline` scripts (IIFE bundles, not ES modules) that talk only through page globals, so their order is
a contract. `web/src/client/manifest.mjs` (`CLIENT_SCRIPTS`) is its ONE source: `layouts/Plan.astro`
inlines every client script in that order, after the bakes; `lib-globals.ts` (the `HC_*` lib globals) is
first, then `util.ts`. Each entry declares:

| Field | Meaning |
| --- | --- |
| `provides` | top-level `var` / `function` names + every `window.X =` write |
| `requires` | globals READ while it runs at load, each baked or provided EARLIER (reads in handlers, timers and fetch answers do not count) |
| `probes` | load-time reads of a LATER script's global, always feature-detected; the later script calls back |

- `web/test/script-manifest.test.mjs` checks every file is listed once and inlined in that order,
  `provides` against a static scan, `requires` / `probes` against the order, and runs a vm load trace of
  the example page (`web/test/script-trace.mjs`: plain load + the `#profile`, `#tonight`, `#detail/sleep`
  deep links) that fails on any undeclared load-time read or `window` write.
- A new script goes into the manifest at its place; the test names what to declare.
- A factory-only script (`detail-state.ts`, `detail-chart.ts`: one `window.X = function`, nothing read at
  load) declares `requires: []`: its reads happen when its caller invokes it, so the trace counts them on
  the caller (`detail.ts`), and a load-time read added to the factory itself fails the trace as an
  undeclared require.

## Shared client helpers (`HC`)

`web/src/client/util.ts` is inlined right after `lib-globals.ts` (and after `var NAV` and `var HC_CONST`, baked by
`layouts/Plan.astro` from `lib/stale.mjs`) and exposes the global `HC` (window.HC). The client scripts
read these instead of redefining them (a test guards it). Tests load it with `web/test/client-util.mjs`
`loadUtil(ctx)`.

| Helper | What it does |
| --- | --- |
| `lan()` | false when the page is opened from `file://`: every LAN fetch — `/api/food/*`, `/api/journal/*`, `/api/sync/status` + Sync, `/status.json`, the `/manuales/` probe — is skipped there and the page degrades exactly as with the services down, with no console errors; read at call time, no location = served |
| `jsonApi(base, header, timeoutMs)` | THE fetch wrapper of the LAN JSON APIs (`food-core.ts`: `/api/food` + `X-HC-Food`, `journal.ts`: `/api/journal` + `X-HC-Journal`): `api(method, path, body?)` resolves a 2xx's JSON (`{}` without one), rejects `{code, field, status}` (`offline` / status 0 with no answer, a timeout or `file://`); built on `fetchTimeout`, the body read inside its timeout |
| `fetchTimeout(url, init, ms, read?)` | THE timed fetch (`jsonApi`, `freshness.ts` via `fetchJson`, `profile.ts`'s `/manuales/` probe at 10 s): rejects `{name: 'TimeoutError'}` after `ms` and aborts the request (`AbortController` when present), so a hung service never leaves the Sync button busy. `read(res)` reads the body inside the same timeout (a stalled body times out too) and its result resolves. The caller's `init` is copied, never mutated; a caller `init.signal` is combined with the timeout's (`AbortSignal.any`, else relayed by hand) and its abort rejects at once with `{name: 'AbortError'}` |
| `onUnauthenticated(fn)` | `fn` runs when ANY `/api/` call answers `401 {error: 'unauthenticated'}` (the session ended; the body is read on a clone, so the caller still gets the answer). `/api/auth/*` is excluded (its 401 is a wrong password), and nothing else notifies, so open mode, a 404 and a 5xx are untouched. One hook in `fetchTimeout`, so food, journal, settings, sync and freshness are all covered; its only listener is the sign-in sheet ([below](#sign-in-sheet)) |
| `onReadOnly(fn)` | the coach view's twin of `onUnauthenticated`: `fn` runs when ANY `/api/` call answers `403 {error: 'read_only'}` (the session is viewing another person, [below](#coach-view-banner-and-notice); the body is read on a clone). Same exclusions: `/api/auth/*` and anything outside `/api/` never notify, and a `403` with another error is untouched. One hook in `fetchTimeout`; its only listener is `signin.ts`, which writes the notice into the banner |
| `fetchJson(url, init, ms)` | `fetchTimeout` + the JSON body of a 2xx (`null` otherwise), read inside the timeout: `freshness.ts`'s status reads + Sync POST at 15 s |
| `esc` (`null` / `undefined` → `''`), `format`, `isoDate`, `todayIso`, `daysOld`, `shiftIso`, `MS_PER_DAY`, `STALE_DAYS` | string / ISO date helpers, constants |
| `nf`, `num`, `int`, `pct`, `hours`, `duration` (h:mm), `numInput` (an input's value, never grouped) | thin wrappers adding the page `LOCALE` to `HC_FMT` |
| `fmtDate`, `fmtMonth`, `weekdayIndex` | the ONE display-date formatter (below) |
| `detailAttrs`, `registerView` / `view` | detail-sheet openers and registered views; `registerView` is the one writer of `window.HCViews` ([`detail-views.md`](detail-views.md)) |
| `rolloverAction`, `publishAction` | the midnight rollover and the new-publish reload (below) |

### Globals from `lib/`

`web/src/client/lib-globals.ts` (first in the manifest, before util.ts) imports each module's plain `CLIENT`
descriptor (`{consts, hidden, fns}`) and publishes `globalThis.HC_X` = its `consts` then its `fns`, so the page
carries ONE copy of each lib function. `HC_FMT` is the ONE number formatter (`lib/format/numbers.mjs`; rules in
[`design-system.md`](design-system.md) → "Numbers"). The same script publishes:

| Global | Source | Read by |
| --- | --- | --- |
| `HC_BAND` — recovery 0–100 bands `PCT_GOOD` / `PCT_LOW` / `pctBand` | `lib/score/recovery.mjs` | the recovery % colour and the energy bank (instead of literals) |
| `HC_ADH` — food log adherence | `lib/nutrition/adherence.mjs` | `client/adherence.ts` (instead of a copy) |
| `HC_PROG` — weight progress | `lib/nutrition/progress.mjs` | `client/progress.ts` |
| `HC_NSCORE` — nutrition score | `lib/nutrition/nutri-score.mjs` | `client/nutri-score.ts` |
| `HC_FOODLOG` — food log formula | `lib/nutrition/foodlog.mjs` | `client/food-core.ts` |
| `HC_DAYTYPE` / `HC_FUEL` — day type detection, ride fuelling | `lib/nutrition/daytype.mjs` / `fuel.mjs` | `client/nutri-day.ts` |
| `HC_SCALE` — portion scaling | `lib/nutrition/scale.mjs` + `amounts.mjs`, `num.mjs` `round2`, `units.mjs`, `fill.mjs`, `fuel.mjs` | `client/nutri-day.ts` |
| `HC_GUIDE` — portion guide | `lib/nutrition/guide.mjs` + `num.mjs` `fin`, `amounts.mjs` `floorToStep`, `names.mjs` `foldName` | `client/nutri-day.ts` |
| `HC_ENERGY` — onboarding energy math | `lib/nutrition/energy.mjs` | `client/onboarding.ts` |

A global merged from several modules throws at load if one name carries two different values. Tests:
`web/src/client/lib-globals.test.mjs` (parity, the bundle in a vm) and `web/test/client-globals-build.test.mjs`
(the built page). Constants come baked from `lib/` (`STALE_DAYS` via `HC_CONST`; the calendar's
`windowDays` / `levelMin` via `activityBake` into `ACTIVITY`), never as client literals.

### Dates

- `fmtDate` ("lun 29 sept" / "Mon 29 Sep"); `weekdayIndex`: Monday = 0. Names are baked as `I18N_DATE`
  from `web/src/i18n/date-templates.mjs`, not Intl, whose ICU builds disagree.
- EVERY user-visible date goes through it (ISO only in data attributes / ids). A test fails on any
  `toLocale*String` / `Intl.DateTimeFormat` in `web/src/client`; `loadUtil` bakes `I18N_DATE` by `LOCALE`.

### Midnight rollover

- core.ts captures the viewer's day at load and, when the page becomes visible on another day, reloads
  once, so the dials, top-bar date, timeline, day type and rings move to the new day.
- While the page is BUSY — the detail sheet `#detail` open, a My products / My recipes editor open (a
  form field inside `#fp-body` / `#fr-body`) or a text field focused — it waits: a 1 s watcher runs only
  while there is something to wait for, stops on `none` (hidden page, clock back) and is re-armed by
  `visibilitychange` / `pageshow`.
- A `location.reload()` that throws (sandboxed frame) is retried only by a later event, never in a loop.

### New publish reload

- A page kept open shows the publish it loaded; a home-screen web app on iOS comes back exactly as it was left.
  core.ts reads `/status.json` at load (the baseline `publishedAt`) and again on every `visibilitychange` /
  `pageshow` while visible; a later `publishedAt` (a Sync from the Shortcut, the hourly rebuild, another device)
  reloads the page once.
- Same path as the midnight rollover: `HC.publishAction` answers `reload` / `defer` / `none`, the busy rule and the
  1 s watcher are shared. No baseline (the service down, a `file://` copy) never reloads; a hidden page reads
  nothing.

### Sign-in sheet

`web/src/client/signin.ts` (`window.HCAuth`, copy `I18N_SIGNIN` from `web/src/i18n/signin-templates.mjs`) is the page side of
LOOP's own login ([`lan-services.md`](lan-services.md) → Login). It asks `GET /api/auth/session` once at load, through
`HC.jsonApi('/api/auth', 'X-HC-Auth', …)`, and keeps one of four states:

| Answer | State | Page |
| --- | --- | --- |
| `200 {open: true}` | `open` (no user has a password: single-user mode) | as always; no sheet, no Sign out |
| `200 {open: false, username, admin, sharing, viewing}` | `signedin` | as always; the profile sheet shows Sign out, the sharing switch and, for an admin, People ([`profile.md`](profile.md)); `viewing` set = the [coach view](#coach-view-banner-and-notice) |
| `401` | `signedout` | the sign-in sheet opens |
| anything else (404 from a server without `/auth`, 5xx, no answer, an odd body) | `unknown` | as always |

A page opened from a file (`HC.lan()` false), the example / demo build and a browser without `fetch` never ask. In every
case but `401` the page is exactly as it was before the login existed.

- **The sheet** (`#signin`, created on first need and appended to `<body>`; styles are the existing `dt-sheet`, `food-field`,
  `food-btn` ones, no new CSS): username, password, submit. `autocomplete="username"` / `current-password`, no
  autocapitalize / autocorrect / spellcheck, `<form>` so Enter submits and a password manager fills it. It opens on the
  session `401` at load and whenever any `/api/` call answers `401 unauthenticated` later (`HC.onUnauthenticated`). It
  cannot be dismissed while signed out: no close control, no Escape or scrim handling, and the page (`.wrap`) and an
  open detail sheet behind it are `inert`.
- **Submit** posts `/api/auth/login {username, password}`. Failures are readable: wrong credentials (`401
  invalid_credentials`), too many attempts (`429 rate_limited`), no answer, any other error. The password is cleared from
  the field the moment the form is submitted and lives only in one local variable: never in storage, the state or a
  global. On success the page reloads, which loads the live data exactly as a normal load does.
- **Sign-out** lives in the profile sheet (`HCAuth.signOut()`, `POST /api/auth/logout`), then the sheet opens.
- **State and methods.** `HCAuth.state()` is `{status, username, admin, sharing, viewing}`: `admin` and `sharing` are booleans, `viewing`
  is the viewed person's username or `null`; a server that predates them (or an odd value) means `false` / `false` / `null`, and
  they are `false` / `false` / `null` outside `signedin`. `onChange` listeners hear a change of any of them. Beside `check()` and
  `signOut()`: `setSharing(on)` (`POST /api/auth/sharing {sharing}`, resolves the saved value; the profile's switch), `view(name)`
  (`POST /api/auth/view {username}`) and `unview()` (`POST /api/auth/unview`): after a successful `view` / `unview` the page
  reloads, because the HTML itself belongs to another person; all three reject `{code, status}` on a failure.
- **Set-password mode.** The address fragment `#set-password=<token>` (`^hcp_[A-Za-z0-9_-]{43}$`; the fragment never reaches a
  server, [`lan-services.md`](lan-services.md) → Password links) turns the sign-in sheet / [sign-in page](#the-sign-in-page)
  into a "Choose your password" form: two password fields (`new-password` autofill hints) with ONE show / hide control, 12 to
  256 characters and both equal (checked in the page, nothing is sent and the text stays on a mistake), then `POST
  /api/auth/password {token, password}` with the `X-HC-Auth` header. `204` → the fragment is removed (`history.replaceState`)
  and the normal form shows with "Password set. Sign in." (no session is started). Errors: `400 invalid_password`, `410
  invalid_link` ("This link is no longer valid. Ask for a new one."), `429 rate_limited`, offline, anything else generic; the
  fields are cleared and the link is kept until it is spent. The token lives in one local variable: never logged, stored,
  put in another URL, the state or a global (guarded in `signin.test.mjs`).

#### Coach view: banner and notice

While `viewing` is set (an admin looking, read-only, at a person who shares, [`lan-services.md`](lan-services.md) → Coach view)
`signin.ts` puts a banner as the FIRST element of `<body>` (`#hc-coach`, `.coach-bar` in `profile.css`): "Viewing {name} ·
read-only" and a "Back to my page" button (`HCAuth.unview()`, then the reload). It is in flow, so it covers nothing at rest, and
sticky, so it stays while scrolling; its top padding is the iOS safe area; it sits under the detail sheets (z 59, they are
full-screen) and the mini dial slides in below it (`html.coach-on`). Every write is refused by the server (`403 read_only`);
the page does not disable its controls: `HC.onReadOnly` makes the banner's text read "Read-only: you are viewing {name}'s
page." for five seconds (a live region, `#coach-txt`) instead of a generic failure. A refused write on a page that did not know
it was a view asks the session once and draws the banner. The sharing switch and the People area are not drawn while viewing.
Per-browser state: see [`profile.md`](profile.md) → Per-browser storage and the coach view.
- The static page is not served without a session either: a visitor with no session gets the data-free
  [sign-in page](#the-sign-in-page) instead ([`lan-services.md` → How a page is served](lan-services.md#how-a-page-is-served)).

### The sign-in page

The build has a SECOND output: `web/pages/signin.astro` → `signin/index.html` next to `index.html` (`--outdir` and every
mode, the fixtures included). `scripts/refresh.mjs` (and `services/loop-web/refresh.sh`) publish it in every pass as
`<site>/signin.html`; the data service shows it, through loop-web, to a visitor with NO session once a password exists
(`services/loop-ingest/src/site-routes.js`). Why a second page of the same build and not a hand-written file: it is the same
sign-in sheet as the page opens on a `401` (`client/signin.ts`, copy `I18N_SIGNIN`), bundled and hashed by the same CSP
machinery, so there is one copy of the strings and one set of tests.

- **Data-free by construction.** The file imports no env, bake, plan, profile, tab or avatar: only the design tokens and base
  styles, the three client scripts (`lib-globals.ts`, `util.ts`, `signin.ts`), the sign-in and date copy, the fonts and the
  favicon. One build serves every visitor: `web/test/signin-page.test.mjs` builds a personal page seeded with markers and
  requires the sign-in page to be byte-for-byte the example build's.
- **Language.** There is no user yet, so both copies are baked and the browser's language picks one (`es*` → Spanish, else
  English; `<html lang>` follows) in a small boot script that defines `LOCALE`, `HC_CONST`, `I18N_SIGNIN` and `I18N_DATE`.
- **Behaviour.** The sheet opens on the `401` of `GET /api/auth/session`; after a successful sign-in the page reloads and
  loop-web serves that person's own page. A last inline script reloads once more (at most once every 15 s, so it can never
  loop) if the session check says signed in or open mode (a sign-in in another tab, a password removed).
- **Same rules as the page:** self-contained, no external reference, every script inline and in the CSP's `script-src` hashes
  (`web/astro.config.mjs` post-processes every built `.html`), `connect-src 'self'`; no `unsafe-inline` for scripts.
- Opened as a local file, or the example / demo build: nothing asks anything (`HC.lan()` is false), so the page is blank dark
  with no sheet; it is not linked from anywhere.

## Page copy, brand & header

### Personal copy

All personal COPY (page title/kicker/h1/sub/footer, per-slot notes, which tabs/sections to hide) lives in
`loop-data/cache/plan.json`'s `page` block (`page.notes.<slotId>`, `page.hideTabs: ["hoy"]`, etc.) — never hardcoded
in tracked Astro/JS source, which stays fully generic.

### No hero header

- Only `page.title` is required; `page.h1` / `page.sub` / `page.kicker` are optional and validated when
  present (h1 a non-empty string, sub a string).
- The page draws no header block: `layouts/Plan.astro` renders ONE visually hidden `<h1 class="sr-only">`
  with `page.h1` (else the page title); the kicker / subtitle are not shown. The page opens on the top bar
  and the dials.

### Brand

- **LOOP.** `<title>` and `<meta name="apple-mobile-web-app-title">` = the product name (`strings.brand`,
  every locale; `page.title` only names the hidden h1 when `page.h1` is absent).
- Icons ship as `data:` URIs in `<head>` (the output guard's `html-scan.mjs` treats `data:` hrefs as
  self-contained): favicon = `loop-favicon.svg` (32 px rounded dark tile, vertical gradient `#283037` →
  `#111619`, the three-arc ring); `apple-touch-icon` = `loop-touch-icon.png` (180×180, full square: iOS
  rounds it).
- **Wordmark** (`.wordmark`, rendered by `layouts/Plan.astro` INSIDE `.topbar` between the avatar and the
  date pill, every tab): a `<button>` named "LOOP · Home" that opens Home — `data-tab-go=""`, the
  first visible tab, scrolled to the top.
  - Phone: the bar's middle column. From 900 px: the bar's first column on the left (the 960 px column's
    left edge, 30 px letters ≈ 20 px caps) and the avatar moves to the right end beside freshness / Sync,
    so the pill stays centred (`desktop.test.mjs` pins it).
  - "LOOP": L and P as Syncopate Bold outlines (never the font: Apache 2.0,
    `web/src/fonts/LICENSE-Syncopate.txt`), the first O a plain ring, the second the three-arc ring (sleep
    · recovery · strain clockwise from 12 o'clock).
  - 19 px letters (caps ~12.7 px); letters + plain ring `currentColor` (`--ink`); arcs coloured by
    `--sleep` / `--good` / `--strain` in `layout.css` (the svg's hex attributes are only the standalone
    fallback).
- All four files in `web/src/assets/` are GENERATED: geometry in `scripts/loop-logo.mjs` (ring r = 50 −
  sw/2, arcs C/3 − sw − 3 with round caps, rings 0.71em on the baseline −0.02em, the same 0.14em gap ink
  to ink between every pair of neighbours, so P's wide left side bearing adds nothing), written by
  `node scripts/make-logo.mjs path/to/Syncopate-Bold.ttf` (source + sha256 in the script header).
  `scripts/loop-logo.test.mjs` fails if they are hand-edited; `web/test/brand.test.mjs` pins the built
  head and wordmark.

## Top bar

`<header class="topbar">` (the page's banner landmark), above the dock, on every tab: a 3-column grid so the middle stays centred.

| Width | Layout |
| --- | --- |
| Phone | row 1: avatar · wordmark · freshness / Sync; row 2: the date pill, centred |
| ≥ 900 px | one row: wordmark left · pill · Sync + avatar right |

- **Avatar** (`components/Avatar.astro`): 36 px circle in a 44 px target; opens the profile sheet.
- **Date pill** (`.date-pill`, uppercase, letter-spaced): "‹ HOY ›" / "‹ TODAY ›". Home only:
  `.wrap:has(> main > .tab-panel[data-tab="home"][hidden]) > .topbar > .date-pill` hides it, and the other tabs
  show their centred title under the header row. Inside it, `<time id="today-date">` holds the viewer's
  full date ("mié 30 sept" / "Wed 30 Sep"), written client-side by `web/src/client/today-date.ts` with
  `HC.fmtDate`, for assistive tech only (nothing time-based baked: builds stay byte-identical).
- **Freshness**: status dot (worst source level) + `#fresh-sum` (the Shortcut age); tap = the per-source
  popover `#fresh-pop`, right-aligned under the bar, capped at its width.
- **Sync** (`#sync-btn`): icon-only circular-arrows SVG, `aria-label`, 44 px; `is-busy` spins it while
  syncing (no spin under reduced motion).
- **Stacking**: `#fresh-pop` and the sync line `#sync-msg` are z 40 — over the dock (z 30) and the
  collapsed dial row (z 25), under the detail sheet (z 60).

### Day stepping

`client/today-date.ts`, `window.HCDay`.

- `#day-prev` ‹ / `#day-next` › (44 px targets overhanging the 32 px pill, line chevrons) step Home one day
  back / forward.
- › is disabled on the viewer's today; ‹ at the oldest reachable day = the baked history's first day
  (`SCORES.days.from`, `lib/score/days.mjs`, 14 days), never more than `NAV.day.maxDays` (30) before today.
- Both ship `hidden`; the script shows them (and adds `.has-steps`) only when a past day is in reach. No
  data, or data far behind the viewer's clock, leaves the pill as it is (no dead control).
- On a past day the label (`#day-word`) shows its date ("mar 6 oct", uppercased by CSS → "MAR 6 OCT"), and
  the label button (`#day-lbl`, `aria-disabled` on today) returns to today
  (`aria-label` "<date> · Volver a hoy"). A day change is announced by a separate sr-only status
  (`#day-live`, `role="status"`: the date, or "Hoy · <date>" back on today; empty on load), never by a live
  button (it would read its name twice). The pill stays 32 px tall; the label's hit area is a 44 px band
  (`.day-lbl::before`, like the chips') and the chevrons are 44 px targets that overhang it.
- Keyboard: ← / → while focus is inside the pill (focus moves to the label when the focused chevron turns
  off).
- The day is in the hash (`#d=YYYY-MM-DD`, see [URL hash & navigation](#url-hash--navigation)), replaced —
  never pushed — and only while Home is shown and the sheet is closed.
- `HCDay` = `{sel() (null = today), iso(), oldest(), set(iso|null), step(±1), hash(), on(fn)}`; listeners
  run in their own try/catch.
- What follows the day on Home: [`home-tab.md`](home-tab.md).

## Bottom dock & the "+" button

### Dock

- `.dock`, every width (the only nav): a floating rounded tab bar (`rgba(var(--nav-rgb), 0.94)`,
  blurred, 24 px radius, max 440 px, centred); four equal icon + small sentence-case label buttons
  (active white, inactive `--faint`) that fit a 360 px phone next to the "+", safe-area insets on
  bottom/left/right.
- Markup: a labelled `<nav class="tabnav">` of plain `<button type="button" id="t-<tab>" data-tab-go="<tab>">`;
  the shown tab's button carries `aria-current="page"` (moved by `client/core.ts` `showTab`). No
  `role="tab"` / `aria-pressed` (that mix is invalid ARIA); `web/test/nav-shell.test.mjs` pins it.
- No top nav at any width, so jump targets only clear the collapsed dial row (`scroll-margin-top: 64px`).
- `--dock-room` (`calc(96px + env(safe-area-inset-bottom))`: the 64 px bar, its 10 px lift, 22 px of air,
  the home-indicator inset) keeps the bottom free: the body pads every tab's end with it and
  `html { scroll-padding-bottom }` keeps a focused or jumped-to element above the bar
  (`web/test/mobile.test.mjs`).

### "+" action button

- `#act` (`client/nav-actions.ts`): a separate 56 px white circular button to the RIGHT of the dock,
  outside the tab nav. Its popover `#act-pop` is a labelled `role="group"` of buttons, not a dialog.
- Opens a navy → violet popover card (12 px radius, gradient from `--link` at 15 % to `--insight-b` at
  62 %, each mixed into `--surface`; 47 px icon + uppercase label rows) over a scrim that dims the page
  40 % with a 4 px blur; the "+" turns 45° into an "×" labelled "Cerrar acciones".
- Escape, the button or a tap outside closes it; Tab stays inside; focus returns to the button.
- Lists only REAL actions available on this page, decided at view time:

| Action | Opens | Shown only once |
| --- | --- | --- |
| **Añadir comida** | the food log's add sheet, `HCViews['food-add']` via the detail sheet | `/api/food/products` answered (the same LAN-only gating as Registrar) |
| **Completar el diario** | the journal sheet, `HCViews.journal` ([`journal.md`](journal.md)) | `/api/journal/settings` answered |
| **Sincronizar** | clicks the top bar's Sync | the freshness group is shown, i.e. `/api/sync/status` answered |

- They appear asynchronously (`food-log.ts`, `journal.ts`, `freshness.ts` call `HCActions.refresh()`).
  The root and every row ship `hidden`: in the example build, `file://` or a static copy the "+" never
  shows (no dead control).

### Keyboard shortcuts

`client/shortcuts.ts` adds single keys with no modifier, like GitHub or Gmail. It is inlined before
`deepdive.ts` / `detail.ts` so its help sheet is a registered view (`HC.registerView('shortcuts')`, deep link
`#shortcuts`, `VIEW_TAB` null) when detail.ts reads the URL.

| Key | Does |
| --- | --- |
| `1` … `4` | presses the n-th visible tab button (`#t-<key>` in `NAV.tabs` order; a hidden tab shifts the numbers) |
| `a` | add food: `HCActions.run('food')` (the add sheet the "+" opens; LAN only) |
| `d` | the journal: `HCActions.run('journal')` (LAN only) |
| `?` | the help sheet: each visible tab by its button's name, `a` / `d` only when their views exist, and the add sheet's keys ([`nutrition-food-log.md`](nutrition-food-log.md) → Add sheet → Keyboard). Copy: `I18N_DETAIL.shortcuts` |

A key is ignored while typing (input, textarea, select, contenteditable, IME composition), with Ctrl / Cmd / Alt (the
browser keeps Cmd+1 … for its own tabs), while a sheet (`HCDetail.state()`) or the "+" popover is open, and
when something else already handled it (`defaultPrevented`). `HCActions.run(name)` (`nav-actions.ts`) runs an
action only when it is available and returns whether it ran, so a shortcut for a missing action does nothing.

## Tabs and sections

Four tabs, one question each (WHOOP-style: the glance on Home, the detail one tap away), switched by the
bottom dock. Blocks inside a tab are SECTIONS (`data-section="<key>"`,
`id="sec-<key>"`).

- **Landmarks**: the top bar is the `<header>`, the four `.tab-panel`s sit in one `<main class="panels">`
  (`layouts/Plan.astro`; the dock and the footer stay outside it), and each panel is a `role="region"` named
  by its nav button (`aria-labelledby="t-<key>"`); a tab `page.hideTabs` removes has no button, so its panel
  gets neither attribute (`web/test/nav-shell.test.mjs`, `hide-tabs.test.mjs`).
- **Focus on a tab switch**: only a USER's switch (`client/core.ts`, the delegated `data-tab-go` click) moves
  focus to the new panel's first visible `h1`–`h3` (made `tabindex="-1"`, focused with `preventScroll`), or the
  panel itself without one; the initial load, a hash restore and Back never move focus.
- **Live regions**: never on a whole card re-rendered with `innerHTML` (`#eat-body`, `#nutri-target`,
  `#nutri-score`, `#nutri-progress`, `#food-adherence`: a screen reader would re-read the card on every render);
  a short `role="status"` line announces the change instead (the food log's `#food-msg`: "Added …", "Deleted …")
  (`web/test/content.test.mjs`).

| Tab (key) | Content, top to bottom |
| --- | --- |
| 🏠 Home (`home`) | TODAY: Sleep / Recovery / Load dials; monitor tiles (summary + HRV); "My day": the advice as the outlook bar + "Today's activities" (last night's sleep, the day's workouts, the programmed session `hoy` as a row); "today you eat" card (today's day type + goal and target kcal/macros, link to Nutrition); Tonight, My plan, My dashboard |
| 🏃 Training (`entreno`) | centred title + ⓘ; per-modality load summary cards, caveats behind ⓘ (`load`: `#score-load`, the detail behind the load dial); the Activity card — total time with W / M / 6M, sessions / days / per week, modality split bar, compact 30-day calendar (`calendar`: `#train-activity`); running table, cycling table, load vs recovery (`sessions`: `#health-train`); Intensity (HR) and the rest of the workouts dashboard (`dash`) |
| 💗 Health (`health`) | centred title + ⓘ over a green glow; the health monitor list (`#monitor`, Home's summary tile jumps here); Recovery (`#hl-recovery`: the recovery card `#score-recovery`, plus any of resting HR / HRV / respiratory rate / wrist temp the monitor lacks); Fitness (VO₂max, walking HR); Sleep (`#hl-sleep`); Body composition; Activity; Energy (expenditure + the intake cards until Nutrition takes them) — metric rows, notes behind ⓘ |
| 🍽️ Nutrition (`nutricion`) | the centred title + ⓘ header (like Health / Training), then today (`dia`: Resumen de hoy (kcal ring + macro rows) + intake rings, Registrar (the FOOD LOG, LAN page only), Plan de hoy (a PORTION GUIDE: Desayuno / Comida / Cena + Extras with today's budgets, in a `<details>` fold, collapsed by default), Avituallamiento on bike days, Balance (intake vs expenditure + the macro split), Progreso (weight vs the goal), Constancia (food log adherence, LAN page only)); Mis productos + Mis recetas (collapsible, LAN page only, no section key: rendered with `dia`); Tablas (`tablas`, collapsible: FIXED reference values per natural unit, never portions). There is no train/rest toggle: Resumen de hoy's day type is the one selector. Details: [`nutrition.md`](nutrition.md), [`nutrition-food-log.md`](nutrition-food-log.md) |

### Tab and section keys

- `lib/nav/tabs.mjs` is the ONE source of the tab keys (`TAB_KEYS`) and of the legacy-section map
  (`SECTION_TAB`); the page derives each tab's section list from it (`sectionsOf`) and bakes both as `NAV`
  for core.ts.
- Panels, sections, baked globals and scripts always stay in the build (the shared
  `components/Bake.astro` renders once from `web/pages/index.astro`, outside every section; Tablas is
  server-rendered from `lib/nutrition/reference.mjs` and needs no bake or script).

### `page.hideTabs` (resolved by `resolveNav`)

| Key | Effect |
| --- | --- |
| top-level (`home`/`entreno`/`health`/`nutricion`) | removes that nav button |
| section (`hoy`/`load`/`calendar`/`sessions`/`dash`/`dia`/`tablas`) | renders that section `hidden` |
| `registro` (deprecated, `DEPRECATED_SECTIONS` in `lib/nav/tabs.mjs`) | still accepted (an existing personal plan may carry it) and a no-op — never counts towards hiding Nutrition |

- Nutrition and Training are made ONLY of sections (they carry `sections` in `resolveNav`): each
  disappears when ALL its sections are hidden — hiding `dash` alone hides only the dashboard, Training
  stays.
- The visible tab on load is the first remaining one; hiding every tab fails the build.
- `setTab('<legacy key>')` opens the hosting tab and scrolls to the section (`setTab('dash')` opens
  Training).
- The intake rings read today's target from Resumen de hoy ([`nutrition.md`](nutrition.md)), whatever
  `page.hideTabs` hides; the "today you eat" card drops its link when Nutrition is hidden.
- Taps open the **detail sheet** ([`detail-views.md`](detail-views.md)), never a jump into another tab,
  so they work whatever `page.hideTabs` hides (core.ts `jumpOr` remains as API, unused by any card).

## URL hash & navigation

### Tab hash

- The open tab lives in the hash (`#home` / `#entreno` / `#health` / `#nutricion`), so a reload, a
  bookmark and the midnight rollover reopen it. core.ts `setTab` writes it with `history.replaceState`
  (never `pushState`: Back does not walk through tabs, it keeps closing the detail sheet).
- A legacy section key writes its HOSTING tab's hash; a hidden tab (no nav button) is never written;
  nothing is written while the sheet is open (its `#detail/…` owns the URL).
- `window.HCNav.hash()` = the current tab's hash, read by detail.ts.
- core.ts runs in one function scope; its page globals are only `setTab`, `jump`, `jumpOr`, `currentTab`
  (read by today-date.ts) and `HCNav`.
- `jump(id)` scrolls smoothly, instantly when the viewer prefers reduced motion
  (`prefers-reduced-motion: reduce`, read per jump).
- Every history / location access is in a try/catch (a sandboxed frame still switches tabs).

### On load and on `hashchange`

| Hash | On load | On `hashchange` |
| --- | --- | --- |
| visible tab | opens that tab | switches tab |
| none, hidden or unknown | opens the default tab (the one the server rendered); the URL is replaced to match | switches nothing |
| sheet deep link (`#detail/…`, view keys) | left to detail.ts; its HOST tab is shown underneath | switches nothing (never fights detail.ts's popstate) |
| `ANCHOR_TAB` anchor (`#monitor` → `health`) | shows its tab, keeps the hash, scrolls to the block | same |
| `#d=YYYY-MM-DD` | shows Home and KEEPS the hash | same |

- Host tabs: `DETAIL_TAB` / `VIEW_TAB` in `lib/nav/tabs.mjs`, baked in `NAV` — Health metrics → `health`,
  `workouts` / `load-*` → `entreno`, `food-add` → `nutricion`, `hoy-session` / `tonight` / `dash-edit` →
  `home`, `profile` → none = the default tab. A test pins every `DETAIL_KEYS` key.
- A deep link that opens NO sheet (`#detail/<unknown or no-data metric>`, a bad view key) is replaced by
  the tab hash once detail.ts has run (when its initial open did not happen).
- `#food-add` is left alone: its view registers only after the food API answers (async) and detail.ts does
  not reopen it then, so it stays in the URL until the next tab tap or sheet close.

### Past day of Home

- `#d=YYYY-MM-DD` (`DAY_HASH` in `lib/nav/tabs.mjs`, baked as `NAV.day`; `parseDayHash` / `dayHash` for
  tests). client/today-date.ts validates the day and replaces an out-of-reach one with `#home`.
- While a past day is selected Home's hash is that day — `setTab('home')` and `HCNav.hash()` (a closed
  sheet) write `#d=…`, not `#home` — so a reload, Back to Home and the midnight rollover keep the day.

### No element id equals a tab key

The browser would scroll a `#<tab>` load to it: the Home advice host is `#home-advice` and the Health host
`#health-body` (a content test checks the built page).

## Look & typography

Dark, data-first design language: colour carries meaning, never decoration. Which token an element uses
(card radius / padding, the hero-number scale, section vs caps type) is in
[`design-system.md`](design-system.md), enforced by `web/test/design-system.test.mjs`.

### Colour tokens

All colours are tokens in `web/src/styles/tokens.css`; the palette is sampled from a reference fitness app.

| Token(s) | Role |
| --- | --- |
| `--ground-top` → `--ground-mid` → `--ground` | the blue-grey page gradient |
| `--card-bg` = `--surface`, `--card-radius`, `--card-pad` | flat cards: one radius and padding, no gradient, no shadow; no border on Home's cards, Health's recovery card and the eat card (`.sc-card`, `.eat-card`, `.wp`) |
| `--surface-2` / `--rail` / `--track` | nested tiles / inset troughs / dial and bar tracks |
| `--ink` (white), `--muted`, `--faint` | the three text tiers |
| `--good` / `--mid` / `--low` · `--up` / `--down` | state · better / worse deltas |
| `--trend` · `--strain` · `--sleep` | neutral data lines / sparklines · load · sleep |
| `--accent` | ACTIONS only (white: filled buttons with black `--on-accent` ink, active nav, focus) |
| `--link` | inline text links (`.lnk`) |

### Contrast

- The tokens.css header lists every text token's WCAG ratio on `--surface`;
  `web/test/tokens-contrast.test.mjs` recomputes them (AA 4.5:1 on `--surface` and `--ground`).
- Two documented exceptions keep the reference value: `--low` (3.89:1 on a card) is for large numbers,
  dials, bars and dots only — small red text uses `--low-ink`; on a nested tile (`--surface-2`) `--faint`
  and `--strain` are AA-large only, so small text there prefers `--muted`.

### Layout

- Wide screens (>= 900 px): the background stays full-bleed; the top bar, tab panels and footer are ONE
  centred column capped at `--content-max` (960 px — a little wider than the 760 px detail sheets).
- No multi-column page grids on desktop ("too compressed"): every tab is the phone's stack, wider. Only a
  card's own inner layout may split (Nutrition's summary card: kcal dial | day type + macro bars).
  `web/test/desktop.test.mjs` pins the 960 px column and the absence of multi-column grids.
- Desktop details: Home's three dials are one centred group (`--dial-size` 168 px, a fixed 72 px gap) with
  the strength / hybrid / run / bike pills centred under the load dial; its monitor tiles take their natural height with
  the value one size up; Tonight's dashed line is capped at 560 px, centred; Training's 30-day calendar is
  capped at 640 px, centred, tiles 48 px tall ([`training.md`](training.md)); `--fs-2xs` (auxiliary text)
  goes from 10.5 to 11.5 px.

### Native controls & mobile

- Dark native controls: `color-scheme: dark` (`:root` + a `<meta name="color-scheme">`) and a
  `theme-color` meta read at build time from `--ground-top` (the top of the page background; a test pins
  them equal).
- No `apple-mobile-web-app-*` metas (a home-screen app would draw the top bar under the status bar).
- Phones (< 900 px): every text input / select / textarea is `--fs-input` (16px), so iOS never zooms into a
  focused field — one `:is()` rule in `base.css` that out-ranks the form-control classes
  (`web/test/mobile.test.mjs`).
- Small pills keep their look with a centred 44px `::before` hit band (the load dial's modality switch,
  `.chip.dial-mod`).

### Icons & labels

- Nav tab icons are inline SVG line icons keyed by tab (`TAB_ICONS` in `web/layouts/Plan.astro`, same
  drawing as the day-type icons; the active tab paints icon + label white) — no emoji.
- Headings and labels (`h2`, dial labels, the date pill, the "+" rows) are caps; the dock's tab labels are
  small sentence case.
- Caps labels are bold (`--label-weight` 700), `--label-track` (+0.08em), sized by the caps role tokens.

### Fonts

| | Text: `--sans` = "HC Text" | Numbers: `--num` = "HC Num" |
| --- | --- | --- |
| Source | **Inter 4.1 (variable, SIL OFL 1.1, no Reserved Font Name)** | **D-DIN Bold, SIL OFL 1.1** |
| Subset | ~26 KB: Basic Latin + Latin-1 (every Spanish letter and sign) + the typographic signs the page prints | ~1.5 KB numerals only: digits, + - , . % × h space |
| Rebuild | `node scripts/subset-text-font.mjs path/to/InterVariable.ttf` (from the official `Inter-4.1.zip` release of rsms/inter; harfbuzz through the `subset-font` devDependency; deterministic output) | `python3 scripts/subset-num-font.py D-DIN-Bold.ttf` (needs `fonttools` + `brotli`) |
| Licence | `web/src/fonts/OFL-Inter.txt` | `web/src/fonts/OFL.txt` |

- Text: one code-point list in `web/src/fonts/text-font-ranges.mjs` feeds both the subset and the
  `@font-face` `unicode-range` (emoji and ✓ fall back to the system sans); weight axis cut to 400–800
  (every weight the CSS uses), optical size pinned to 14, and NO `tnum` feature — body sets `tabular-nums`
  for the numerals, and Inter's tabular set also widens the hyphen, colon and space, which gaps running
  text, so text figures stay proportional and aligned numbers use `--num`.
- Named "HC Text" (like "HC Num") so a locally installed full Inter never mixes with the subset; the OFL
  forbids the Reserved Font Name "D-DIN" on a modified version, so the numerals subset is renamed too.
- Both are inlined as base64 `@font-face` by `web/layouts/Plan.astro` (`?inline` import), so the page stays
  one file with zero font requests; the text font adds ~35 KB to the page.
- The output guard test pins both `@font-face` rules (family, weight range, `unicode-range`), that each
  committed woff2 is what gets inlined, and the base64 budgets (numerals 40 KB, text 48 KB).
- Never embed a commercial font or copy another product's name, logo or icons.

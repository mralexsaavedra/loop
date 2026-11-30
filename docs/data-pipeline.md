# Data pipeline — Apple Health extract, Shortcut sync, Strava and Garmin syncs

How the raw sources become the CSVs in `loop-data/extract/` that every page and analysis reads.

The paths below are under the default data root `loop-data/` (gitignored). With `HC_DATA_DIR` set, every
script writes and reads under that data root instead (same layout: `extract/`, `foodlog/`, `profile/`, `cache/`
for the documents, `files/import/export.xml` for the Health export); `lib/paths.mjs` and
[`development.md`](development.md#where-the-data-files-live) have the table and the one-time
`npm run migrate:data-root` for a clone from before it.

On a LOOP server with several users, user 1 (the owner of an install from before multi-user) keeps the data root and the
files folder exactly where they are, and every other user has the same layout under `users/<id>/` of each (their data root
`<HC_DATA_DIR>/users/<id>/`, their files `<files folder>/users/<id>/`): the server's per-user refresh child is simply this
same pipeline run with that user's `HC_DATA_DIR` and `HC_FILES_DIR`, so the Health import (`files/import/`), the syncs and the
manuals follow the user's own folders ([`lan-services.md` → Per-user data roots and the page build](lan-services.md#per-user-data);
the path rule is `lib/user-paths.mjs`). `users` is reserved at those roots, never user 1's data. A coach clone is not
affected: it always has one flat data root, whichever user's token it holds.

**The data root guard** (`scripts/lib/data-root-guard.mjs`). A data root (`HC_DATA_DIR`) or files folder
(`HC_FILES_DIR`) inside the clone is accepted only when `git check-ignore` matches it (the default `loop-data/` is in
`.gitignore`; so is anything under `backups/`). Otherwise the commands that write there stop before writing anything,
with `ERROR: the data root <path>/ (HC_DATA_DIR) is inside this clone and git does not ignore it: ...` and exit 1:
`npm run sync`, `npm run import:health`, `npm run migrate:data-root`, `npm run connect`, `npm run documents`, and the
single syncs run on their own: `npm run sync:shortcut`, `sync:strava`, `sync:profile`, `sync:settings`,
`sync:onboarding`, `sync:documents`, `sync:foodlog`, `node scripts/sync-journal.mjs` and
`node data/apple-health/extract.mjs` (their `runCli(..., { guardDataRoot: true })`). A folder outside the clone, or a
clone that is not a git work tree (the `loop-server` image, a zip download), passes. The page build, `generate` and
`npm run publish:manuals` only read the data root (the manuals are copied into the site folder), so they do not
check it.

> **Reference** — how this area is built, for anyone changing it (keep it in sync with the code in the same
> commit). Setting up or using the page? Start at the [documentation index](README.md).

**On this page**

- [Apple Health extract + iOS Shortcut sync](#apple-health-extract--ios-shortcut-sync)
  - [Apple Health export and extract](#apple-health-export-and-extract)
  - [Energy source precedence](#energy-source-precedence)
  - [The export's partial last day](#the-exports-partial-last-day)
  - [Shortcut merge into the extract](#shortcut-merge-into-the-extract)
  - [Energy hourly (`active-energy-hourly.csv`)](#energy-hourly-active-energy-hourlycsv)
  - [Heart-rate hourly (`hr-hourly.csv`)](#heart-rate-hourly-hr-hourlycsv)
  - [Module notes](#module-notes)
  - [Sleep (`sleep-daily.csv`)](#sleep-sleep-dailycsv)
- [Strava sync](#strava-sync)
  - [`rides.csv`](#ridescsv)
  - [Per-workout HR zones (`workout-zones.csv`)](#per-workout-hr-zones-workout-zonescsv)
- [Garmin sync](#garmin-sync)
  - [`workout-plans.csv`](#workout-planscsv)
- [Journal export (`scripts/sync-journal.mjs`, part of `npm run sync`)](#journal-export-scriptssync-journalmjs-part-of-npm-run-sync)
- [Owner documents (`scripts/sync-documents.mjs`, first step of `npm run sync`)](#owner-documents-scriptssync-documentsmjs-first-step-of-npm-run-sync)
- [Coach as a client of a LOOP server](#coach-as-a-client-of-a-loop-server)

## Apple Health extract + iOS Shortcut sync

### Apple Health export and extract

- **Read the cached extract first**: `loop-data/extract/*.csv` (weight, bodyfat, rhr, vo2max,
  hrv, steps-daily, active/basal-energy-daily, dietary-daily, sleep-daily, workouts) + `_meta.json`
  (ranges, row counts, caveats).
- **A new export, the easy way: `npm run import:health`** (`scripts/import-health.mjs`; the loop-server image runs it
  before every sync). Drop the iPhone's zip (Health → profile → Export All Health Data) into
  `loop-data/files/import/` as it is, then run it:
  - it takes the NEWEST `*.zip` (or a plain `export.xml`) in that folder by modification time, and skips it when it is
    the last successful import (`loop-data/import-state.json`): the same name, size and modification time skips
    without reading the file (a ~1 GB plain `export.xml` is not re-hashed every hourly pass), else the same sha256;
    `--force` imports it again. A skip also clears a `lastError` left by an older bad file;
  - from a zip it streams the export entry (`apple_health_export/exportación.xml` on a Spanish iPhone,
    `export.xml` in English: matched accent- and case-insensitively, since the iPhone writes the name in decomposed
    UTF-8 without the zip's UTF-8 flag; else the one other `.xml` next to `export_cda.xml`; two exact matches, e.g.
    both `export.xml` and `exportación.xml`, are refused as ambiguous) into
    `loop-data/import-work/export.xml.<pid>.tmp`, checking its CRC-32 (`scripts/lib/zip.mjs`, Node's zlib: no
    `unzip` binary, zip64 for an export over 4 GB). The output is capped at `HC_IMPORT_MAX_BYTES` (default
    10737418240 = 10 GiB; a 10-year Apple Watch export is a few GB), checked against the entry's declared size before
    streaming and again while streaming, so a hostile zip cannot fill the disk; a bad value exits 2. The work file lives on the data root, never in the files folder
    (it may be read-only), and is removed in every outcome; the zip is never modified, moved or deleted;
  - it refuses a truncated export (no closing `</HealthData>`) and an empty one (no `<Record` at all, e.g.
    `<HealthData></HealthData>`; scanned while the zip entry is streamed or the plain `export.xml` hashed, no second
    full read), then runs `extract.mjs --source <that file>`: the
    same code path as the manual way below, so the extract is byte-identical;
  - it records `{file, sha256, size, mtimeMs, importedAt, exportLastDate, rows}` in `import-state.json` and prints counts
    only. Exit 0 also for nothing to do (no import folder, nothing in it, already imported); exit 1 for a corrupt
    zip, a zip without exactly one export, an export over the cap, a truncated or empty export or a failed extract:
    the previous extract is untouched and `import-state.json` gets `lastError {at, file, sha256, code, message}`
    (`corrupt`, `no-export`, `too-large`, `truncated`, `empty`, `extract`, `interrupted` for a SIGTERM; the next import that succeeds clears it). A file that failed is tried
    again on the next run.
  - Then `npm run sync` layers the iOS Shortcut data on top, exactly as after the manual way (below: a re-extract
    drops the Shortcut rows and the ledger, the next sync restores them from the cache); pinned by
    `scripts/import-health.test.mjs`.
- **The manual way** (still works): unzip the export yourself, put `export.xml` (renamed from `exportación.xml` on a
  Spanish iPhone) in `loop-data/files/import/`, then `node data/apple-health/extract.mjs` (`--source <file>` reads
  another file; `--help` prints the usage, any other argument exits 2 before reading the export), then
  `npm run sync`.
- The raw `export.xml` is ~700 MB-1 GB — only stream/grep it directly for a series not in the cache.
- **Body metrics** carry a `source` column. Weight mixes scales — compare body fat within one scale only.
- **Source cells** (`source` of the readings, steps, sleep and workouts) go through one helper,
  `csvSource` in `lib/extract/samples.mjs`, on both the export and the Shortcut path: XML entities (`&amp;`,
  `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&#NNN;`, `&#xHH;`) are decoded once, then every comma and line break becomes
  a space (the CSVs are unquoted), so `Scale, Kitchen &amp; Co` is `Scale  Kitchen & Co` from either path. A
  name with no comma, line break or entity is unchanged. An extract written before this rule keeps its old
  cells (a comma-named source shifted the columns; entities stayed encoded) until
  `node data/apple-health/extract.mjs` is re-run.
- **Steps** are deduped to max-per-device per day. Summing devices double-counts (it inflates the NEAT
  figure).
- **Resting HR** (`rhr.csv`) is Apple's measured `RestingHeartRate` (the Watch). For a device that writes
  heart rate but no resting HR (Mi Fitness and similar), the extractor DERIVES one per day
  (`samples.mjs` `derivedRestingHr`), source `<app> (derived)`, counted in `_meta.json` `rows.rhr_derived`:
  - the lowest 30-minute rolling mean of that date's heart-rate samples between 00:00 and 07:00 (local
    clock of the sample start), a window counting only with ≥ 4 samples, and the night needing samples in
    ≥ 3 clock hours. A fixed window, not the sleep window: most such nights have no sleep row, and one
    window keeps the days comparable for the recovery baseline (night-shift sleep is missed).
  - Mi Fitness stamps every heart-rate record at the clock hour (`hh:00:00`, several records per hour), so
    a window there is that hour's records; a real per-sample stream rolls across the hour.
  - Measured always wins: no derived value on a date with a measured one (any source), none from a source
    that wrote any `RestingHeartRate`, none from an Apple Watch. A Watch user's measured rows are unchanged;
    an older non-Watch band's night heart rate (e.g. a Zepp band before the Watch, when nothing measured
    resting HR) also yields derived rows on those dates.
  - The Shortcut sync derives it too, with the same function and thresholds, from the cached heart-rate
    samples (`hr_t` / `hr_v` pointed at the band's app, see [ios-shortcut.md](ios-shortcut.md)), but ONLY
    while the Shortcut has never delivered a measured resting HR (no `rhr` point in its cache, which keeps
    every payload's): an Apple Watch Shortcut sends `rhr`, so its output is byte-identical. Rows are tagged
    `Shortcut (derived)` (sync-owned, rebuilt every run, `_meta.json` gets a note while any exist) and,
    like every Shortcut row, fill only dates with no export row, so a measured or export-derived value wins.

### Energy source precedence

Active / basal energy: per DAY and type ONE source wins and only its sum is written, never a sum
across sources (each device / app writes its own estimate of the same burn; RENPHO's weigh-in BMR
as Basal Energy doubled basal). Precedence lives in `lib/extract/samples.mjs` `energySource` / `pickEnergySource`:

| Rank | Source | Match |
| --- | --- | --- |
| 1 | Apple Watch | `APPLE_WATCH_RE`, the same anchored `/^Apple\s+Watch\b/i` as `sessions.mjs` (pinned by a test) |
| 2 | A dedicated wrist-wearable app | `ENERGY_WEARABLES`: Zepp / Zepp Life, Mi Fit / Mi Fitness, Amazfit, Garmin Connect, Polar Flow, Fitbit, Huawei Health (older history from another app, e.g. before an Apple Watch, is covered too) |
| 3 | The iPhone | `/^iPhone\b/i` |
| — | Everything else: EXCLUDED | Scales (RENPHO, OKOK, Withings / Health Mate, which serves both scales and watches) and training / nutrition apps (Hevy, Nike *, Strava, YAZIO, Merge, Training, ROXFIT…) |

- Two sources of one rank on a day → the larger total (then name ascending).
- A day with excluded sources only has NO row.
- `_meta.json` `energySources` = days won per family and type
  (`{active: {"Apple Watch": n, "Zepp": n, "iPhone": n}, basal: {…}}`).

### The export's partial last day

- The export's LAST date is a PARTIAL day (`export.xml` is taken mid-day).
- `_meta.json` `exportLastDate` = `<ExportDate>`, else the newest record date.
- The daily TOTAL series (steps, active / basal energy, exercise, distance, flights, dietary) skip it;
  means, points, sleep and workouts keep it.
- These rules need a re-run of `node data/apple-health/extract.mjs` on the export to take effect.
- The Shortcut sync takes over that date for daily totals (see below).

### Shortcut merge into the extract

Between exports, `npm run sync` (`data/apple-health/sync-shortcut.mjs`) pulls iOS Shortcut payloads
from the optional `services/loop-ingest` service (`GET /export/raw`) and merges
hrv/rhr/vo2max/weight/bodyfat/leanmass/waist/steps/energy/dietary/sleep/respiratory/walking-HR/
wrist-temp/hr-recovery/exercise/distance/flights into those CSVs. How to build the Shortcut and every
payload key: [`docs/ios-shortcut.md`](ios-shortcut.md) — keep its key table in sync with the `METRICS`
table.

**Export vs Shortcut**

- Export rows win. Shortcut rows are rebuilt each run and fill only dates the export lacks — so re-run
  sync after `extract.mjs`.
- EXCEPT the export's partial last day: for a daily-total metric (`total: true` in `METRICS`)
  `exportLastDate` is treated like a sync-owned date. The Shortcut total wins it, and the export row is
  dropped when there is none (a 971-step / 1-min export morning never beats a complete Shortcut day).

**Incremental cache and tagging**

- Sync is incremental: a local gitignored `extract/.shortcut-cache.json` of deduped samples + the last
  payload id. `npm run sync -- --full` rebuilds it (needed once after adding a key, since the
  incremental sync only parses payloads newer than the cache).
- **On a server installed with the images** the cache lives in the loop-server `/data` volume and the server folds
  the payloads itself (a coach clone ignores `--full`, see [Coach as a client](#coach-as-a-client-of-a-loop-server)).
  Rebuild it inside the container, from the folder with the server's `docker-compose.yml` and `.env`:

  ```bash
  docker compose exec loop-server npm run sync -- --full
  ```

  It runs as the image's `node` user with the container's environment (`HC_BUILD=container`, so every sync script
  runs: no client mode; `INGEST_URL` defaults to the service on `localhost:8088` inside the container; the extract
  lock keeps it apart from a refresh running at the same time) and ends with the usual per-sync lines (`npm notice`
  lines about a newer npm are harmless). The rebuilt extract reaches the page on the next pass: the page's Sync
  button, the hourly refresh (`HC_REFRESH_MINUTES`) or `curl -X POST http://127.0.0.1:<INGEST_PORT>/sync` on the
  server. Verified on a throwaway stack of images built from this release (2026-10-17): the cache is rebuilt from every payload and
  the next pass publishes a new `status.json`.
- Payloads (and Strava activities) are fetched in keyset pages (`fetchPages` in `sync-common.mjs`): a full
  page whose last id is missing or not greater than the previous `since_id` stops the sync with
  `unexpected paging cursor`, and 10 000 pages is a hard cap, so a misbehaving service can never loop it. A
  short page ends the paging unless the service answers `X-Has-More: true` (`/export/raw` cuts a page at its
  32 MB byte budget), so a full re-sync of a large history still completes in one run.
- Rows are tagged `source=Shortcut`, except body comp (keeps the real scale source for the
  latest-source logic) and energy (no source column).
- `_meta.json` `shortcutSync.owned` lists every date sync wrote, per CSV. It is written FIRST (before the CSVs and the
  cache), like the Strava sync's: a crash mid-write leaves a ledger that already owns those dates, so the next
  run drops and rebuilds the Shortcut rows instead of keeping them as export rows.

**Point keys** (one row per sample)

- `rhr` is deduped by TIMESTAMP only: Apple rewrites the day's RHR at the same stamp; the latest
  payload wins; an older cache is re-keyed in place.
- `weight` takes an optional 3rd field (the scale / app), kept as the row's source like `bodyfat`
  (no field → `Shortcut`).
- Phantom weights (`dropPhantomWeights`): a weight stamped EXACTLY 00:00:00 local or 00:00:00 UTC
  (e.g. `02:00:00+02:00`) with no body-fat sample (any source) within ±10 min is dropped as a phantom
  date-only entry (the Health profile weight / a manual entry without a time). A smart scale writes
  body fat with every weigh-in, so a real weigh-in is kept.
- `bodyfat` accepts a fraction (`0.184`) or a percent (`18.4`).
- `waist` accepts cm, or metres (`0.84`), which it converts. The metres check (value below 3) cannot
  tell inches from cm, so `33` in would be stored as 33 cm.

**Day totals** (one row per day)

- The latest payload wins a day.
- Each payload's oldest (window-truncated) day is ignored: a "last N days" query starts mid-day, so
  that day is partial. The four `diet_*` keys share one oldest day, since they fold into one row.
- A `0` on `respiratory` / `walking_hr` (from *Fill Missing*) means no data.
- Steps = MAX of the per-device day totals (`steps_watch`, `steps_phone`; source
  `Shortcut Watch` / `Shortcut iPhone`), mirroring max-per-device. A merged iOS `steps` total sums the
  devices (double-counts), so that key is ignored.
- Dietary: the four `diet_*` keys become one row per day. A day without `diet_kcal`, or with 0 kcal,
  is skipped; a missing macro stays blank.
- `exercise_watch` / `distance_watch` / `flights_watch` = Watch-filtered day totals →
  `exercise-minutes-daily.csv` / `distance-daily.csv` / `flights-daily.csv`. Same daily-total rules;
  a 0 day = no data, like the export.

**Parsing values**

- Decimal commas (`42,1`) are accepted.
- Distance is stored in km, accepting a `km` / `m` / `mi` unit (`6.2`, `6200 m`, `3.9 mi`). A bare
  number > 100 is read as metres (`100` = 100 km, `101` = 101 m).
- With both separators the last one is the decimal (`1.234,5 m`); a repeated single separator
  (`1.234.567`) is rejected.
- Counts (steps, flights, exercise minutes) are whole numbers, so one kind of separator followed by
  exactly three digits is a thousands group: `12.345` / `12,345` steps = 12 345, `1.234.567` = 1 234 567
  (`12,5` is still 12.5).

**Sleep**: only asleep stages build the night (rules under [Sleep](#sleep-sleep-dailycsv)); a segment
starting after 18:00 belongs to the next morning's night. In-bed-only nights are never estimated here
(`sleepNights(segs, { estimateInBed: false })`): the payload has no per-sample source, so a band's InBed and
the iPhone's Sleep Schedule InBed would be one "Shortcut" source. Estimated nights come from the export only.

### Energy hourly (`active-energy-hourly.csv`)

`active_energy_hourly` (Watch-only Active Energy, Group by HOUR, 3 days) → `active-energy-hourly.csv`.

| Column | Meaning |
| --- | --- |
| `date` | Date |
| `hour_start` | The hour start as ISO with offset (the payload stamps the hour's first sample, e.g. `2030-01-02T09:07:12+01:00;275.3`) |
| `kcal` | Active energy in that hour |
| `source` | `Shortcut` |

- One row per clock hour, keyed by local hour + offset, so a DST fall-back night keeps both 02:00 hours.
- Each payload's oldest, window-truncated HOUR is dropped; the latest payload wins an hour.
- Tagged `Shortcut`, so every row is rebuilt each run — the export never writes this file.
- It only feeds the power-meter ride correction (Health tab → Energy): the Watch's energy during the
  ride hours is replaced by the ride's power-based energy (Strava kJ), never lowering a day.

### Heart-rate hourly (`hr-hourly.csv`)

**Input.** `hr_t` + `hr_v` (Watch Heart Rate, NO grouping, 1 day) or the older `hr_samples`
(`ISO;bpm` lines); a payload may carry both, and they are unioned.

- `hr_t` / `hr_v` are two parallel lists of Start Dates and Values, zipped by line number.
- A value's leading number is the bpm (`72`, `72 count/min`, `72 lpm` or `72,5`).
- Lists of different lengths are dropped whole with a sync `WARNING`, never mis-paired. A blank line
  counts unless it is blank in both.
- Samples are deduped by their exact instant across payloads: a later payload's samples at an instant
  replace the cached ones there, so an overlapping run never counts a sample twice. Several values at
  ONE instant all survive (a band such as Mi Fitness stamps every record of an hour at `hh:00:00`; a
  Watch never repeats an instant, and its cache is keyed exactly as before). A cache filled before this
  rule kept one value per band hour: `npm run sync -- --full` refetches the payloads and recovers them.
  Samples must be 25–240 bpm.
- Several samples at one instant share that instant's coverage (to the next instant, max 10 min) evenly.
- The raw samples stay in the local cache; the CSV is rebuilt every run from the whole cache.

**Output** (`lib/health/hr-hourly.mjs`): one row of aggregates per clock hour, keyed by local hour +
offset (like the energy hours).

| Column | Meaning |
| --- | --- |
| `date`, `hour_start` | Date and hour start (ISO with offset) |
| `avg`, `max`, `min`, `n` | Aggregates of the hour's samples |
| `covered_min` | Each sample covers the time until the next sample, at most 10 min (the newest covers nothing), all of it in the hour the sample falls in |
| `act_min` | The part of `covered_min` inside a Strava activity window (`workout-zones.csv` `start` + `elapsed_s`) |
| `hist` | Covered seconds per whole bpm outside activities (`bpm:s` pairs, space-separated; < 50 bpm omitted: always zone 0) |
| `source` | The row's source |

- The activity exclusion is why `npm run sync` runs the Strava sync BEFORE the Shortcut sync.
- Readers: day strain (`lib/score/strain.mjs`, `analysis/methodology.md`) reads `hist`; the stress
  estimate (`lib/score/stress.mjs`) reads `avg`, `covered_min`, `act_min` and `hist` per waking hour.
- The older `hr_hourly` key (hourly sums) is ignored.

### Module notes

- Unreachable service → the sync exits non-zero without touching files.
- Row helpers are shared in `lib/extract/samples.mjs`, so both paths (extract and sync) format rows identically.
- Every sync script (`data/apple-health/sync-*.mjs`, `data/nutrition/sync-foodlog.mjs`,
  `data/profile/sync-*.mjs`, `scripts/sync-*.mjs`) shares `sync-common.mjs`: `fetchJson` (one timed GET),
  `writeAtomic` (temp file + rename), the service `.env` (`INGEST_ENV_FILE` when set, else
  `services/loop-ingest/.env`, for `INGEST_TOKEN` / `INGEST_PORT`) and one command line (`parseCli` /
  `runCli`): `--help` prints the usage and exits 0; an unknown flag or a stray argument prints `ERROR:` +
  the usage and exits 2 before any request or write; a failure `main` did not handle prints one `ERROR:`
  line and exits 1. Each script's exported `main` returns its exit code (never `process.exit`) and takes its
  `env`, `log`, `error`, `fetchImpl` and output dir as injectable options, so a test calls it in-process. The
  Shortcut and Strava syncs share `_meta.json` under one lockfile (`withLock`, `_meta.json.lock` holding the
  pid): it is released only by the process whose pid it holds, and a lock older than 2 min is reclaimed by
  an atomic rename that only one process can win (a fresh lock that took its place is put back). The
  food-log sync warns `unexpected response` for a body it cannot read (the service was reached) and
  `could not read the food log` when the service is not. Only the Shortcut sync takes a flag (`--full`); `npm run sync -- --full` passes it to
  that script alone.
- `extract.mjs` runs only as the entry point (`isMain`), and writes every CSV and `_meta.json` atomically,
  under the same `_meta.json.lock` as the syncs, and only after reading the whole file: a read error, or an
  export without its closing `</HealthData>` (truncated: a copy still in progress, a full disk), prints one
  `ERROR:` line, exits 1 and keeps the previous extract.
- `writeAtomic` (`sync-common.mjs`) writes a `.tmp` next to the file and renames it; a failed write or rename
  removes the `.tmp` (it holds personal data) before the error goes up.

### Sleep (`sleep-daily.csv`)

`date,asleep_hours,source,bedtime,waketime,rem_h,deep_h,core_h,unspec_h,awake_h,inbed_h`, one row
per wake-up night, written identically by `extract.mjs` and the Shortcut sync (`samples.mjs`
`sleepNights` / `sleepRow`).

- Only ASLEEP segments (Core / Deep / REM / Asleep-unspecified, English or Spanish Shortcut names) build
  the night: blocks under 60 min apart, the main sleep inside 20:00–12:00, naps excluded, max minutes
  across sources per night.
- `asleep_hours` (the union of the main sleep's asleep intervals) and `bedtime` / `waketime` (first
  asleep start / last asleep end, decimal local hour) are unchanged by the stage columns.
- Awake / InBed records never create a night or make a source win, except an ESTIMATED night (below).

**Estimated nights (in-bed-only bands).** Some bands (Mi Fitness and similar) write only `InBed`, never an
asleep value. For such a source, a night with no asleep night from ANY source gets its main in-bed block
as the sleep estimate (`samples.mjs` `inBedNights`):

- Apple Health export only: the Shortcut sync passes `estimateInBed: false` (its payload has no per-sample
  source, so the iPhone's Sleep Schedule InBed could not be left out). Between two exports a non-Watch
  user gets no new estimated nights from the Shortcut.
- Eligible source: one that never wrote an asleep sample in the export, and never the iPhone (its InBed is
  the Sleep Schedule window, not a measurement). An Apple Watch writes asleep stages, so it never
  estimates. Apple Watch output is byte-identical.
- The same block / main-sleep / nap rules as asleep data (the band's 0.3–1 h afternoon fragments are naps),
  and the main block must last at least 3 h (`MIN_INBED_NIGHT_MIN`: the real records split into fragments
  under 3 h and whole nights of 5–10 h). Two eligible sources on one night: the longer block wins.
- The row: `asleep_hours` = the in-bed time, `bedtime` / `waketime` = the block's start / end,
  `source` = `<app> (in bed)` (`IN_BED_SUFFIX`), every stage
  column blank (a filled `inbed_h` would read as 100 % efficiency). No new column: the positional readers
  and the schema are unchanged; `readSleep` sets `estimated: true` on such a row.
- The page labels it ([health-tab.md → Sleep](health-tab.md#sleep), the sleep sheet). It overstates real
  sleep by the time awake in bed.

Stage columns (hours, blank = unknown):

| Column | Meaning |
| --- | --- |
| `rem_h` / `deep_h` / `core_h` | The winning source's main-sleep minutes per stage; blank on an unstaged night (Asleep-unspecified only) |
| `unspec_h` | Asleep-unspecified (and pre-iOS 16 `Asleep`) minutes — older Watch data and third-party trackers (Zepp, Mi Fit), kept separate, not folded into core |
| `awake_h` | That source's Awake records clipped to the sleep window (bedtime → waketime) |
| `inbed_h` | The sleep window united with ANY source's overlapping InBed records (the iPhone writes InBed from the bedtime schedule, the Watch never does), so without an InBed record it is the window itself (asleep + the awake time inside it) |

- Readers (`lib/health/read.mjs` `readSleep`) are positional: five-column rows (without the stage
  columns) read the stages as `null`.
- Stages need `node data/apple-health/extract.mjs` on a new export (history) and
  `npm run sync -- --full` (Shortcut nights already cached).

## Strava sync

**`npm run sync:strava`, part of `npm run sync`.** Pulls every activity the ingest service
(`services/loop-ingest`) has stored from Strava via `GET /export/strava` and merges translated rows
into `workouts.csv`, tagged `source=Strava API`, so a ride logged only on Strava (no Watch record)
still shows up.

**Type mapping**

- Cycling-family sport types (incl. e-bike) translate to the same `Cycling` type as Apple Health
  uses, so they land in the `bike` modality.
- An indoor ride (Strava's `trainer` flag, or a `VirtualRide`) is written as `IndoorCycling`: still
  the `bike` modality (every reader matches `/Cycling/`), shown as "Rodillo" / "Indoor ride" on the
  page. `rides.csv` and the HR zones keep every ride. Without the flag (an ingest image that does not
  export `trainer`) a ride stays `Cycling` and the sync warns that the image is stale.
- Racket, team and outdoor sports map to the Apple type the Watch writes (Tennis, Squash, Badminton,
  Pickleball, Soccer, Basketball, Volleyball, Golf…; Padel keeps its name), all in the `other`
  modality, so a Watch Tennis row and a Strava Tennis row merge into ONE session (pinned by a test).
- Strava's `WeightTraining` (Hevy's upload) maps to `TraditionalStrengthTraining` (the `strength`
  modality); `HighIntensityIntervalTraining`, `Crossfit` and the generic `Workout` (→ `Other`, the
  Watch's generic label) are `hybrid` (`lib/training/modality.mjs`).
- An unknown sport falls back to `Unmapped` (→ `other`, never gym) and is listed in `_meta.json`
  `stravaSync.unmapped`.

**Merge and dedupe**

- Strava rows are ALWAYS kept, also on dates the export covers (Strava is the only source of Relative
  Effort, kJ and elevation). They are rebuilt each run and removed only by their `Strava API` tag.
- Dedupe happens at READ time: every workouts.csv reader goes through `lib/training/sessions.mjs`
  `mergeSameDay`, which keeps ONE source per date + physical family (gym = strength + hybrid / run / bike /
  other), then splits the surviving rows by modality.
- Source order: "Strava API" > "Strava" (the Strava app's HealthKit copy) > Apple Watch > any other
  app, when the winner covers at least half of the loser's minutes (`SUPERSEDE_MIN_COVERAGE`); lower
  coverage = a different session, both counted.

**Accepted limitations**

- A Strava activity deleted upstream is never removed from the local CSV (ingest never deletes).
- An edit made more than 7 days ago is never picked up (the ingest service's Strava loop only re-reads
  a 7-day overlap window).
- `GET /export/strava` requires an ingest image rebuild/restart
  (`docker compose up -d --build loop-ingest`) — an un-rebuilt image answers `404` and the sync exits
  non-zero with a message saying so, touching no files.

### `rides.csv`

The same pull writes `rides.csv` (gitignored, rebuilt from scratch every run, one row per
cycling-family activity):

| Column | Meaning |
| --- | --- |
| `date` | Date |
| `start` | The local start as ISO WITH its UTC offset (Strava `start_date_local` − `start_date`) |
| `elapsed_s` | Elapsed time (moving time when absent) |
| `kilojoules` | Strava kJ |
| `device_watts` | `true` only for a real power meter |
| `source` | The row's source |

- A separate file, not new workouts.csv columns: the window is Strava-only data with one reader (the
  energy correction), so extract.mjs, the positional workouts readers and the demo generator stay
  untouched.
- It needs `start_utc` + `device_watts` from `GET /export/strava` (an ingest image rebuild). An older
  image leaves `start` / `device_watts` blank, the sync prints a stale-image warning, and no ride
  corrects anything.
- `_meta.json`: `rows.rides` and `stravaSync.rides` = `{rows, power (device_watts true + kJ), withStart
  (start with offset)}`, plus a sentence in the Strava sync note.

### Per-workout HR zones (`workout-zones.csv`)

The same pull writes `workout-zones.csv` (gitignored, rebuilt from scratch every run, sorted by local
start; readers are positional):

`date,activity_id,type,max_hr,max_hr_source,hr_avg,hr_max,z0_s,z1_s,z2_s,z3_s,z4_s,z5_s,source,start,elapsed_s`

- `type` = the workouts.csv type.
- `start` = local ISO start with its offset, blank when the ingest image does not export `start_date`;
  `elapsed_s` = elapsed, else moving time. Together they are the activity window `hr-hourly.csv`
  leaves out (day strain).
- Built from the per-activity HR histogram `hr_hist` (seconds per whole bpm) that the ingest service
  builds from Strava's HR streams (`services/loop-ingest/README.md` "Per-workout HR zones": at most 10
  streams per sync run, newest first, so a long history fills in over a few days).

Zone model (`lib/training/hr-zones.mjs`, the reference's), % of max HR:

| Zone | Z0 | Z1 | Z2 | Z3 | Z4 | Z5 |
| --- | --- | --- | --- | --- | --- | --- |
| % max HR | < 50 % | 50–60 | 60–70 | 70–80 | 80–90 | ≥ 90 % (above the max counts as Z5) |

- The lower bound is inclusive and the comparison exact (no rounding).
- Max HR = `loop-data/cache/profile.json` `maxHr` when set (source `profile`, read by `lib/profile/read.mjs`
  `readProfileMaxHr`; an invalid value is warned about and ignored), else the highest Strava
  `max_heartrate` of the 365 days ending at the newest activity (source `observed`; anchored to the
  data, not the clock, so a re-run writes the same bytes). Every row records the max HR it used.
- Because the zones are cut locally from the histogram, a new max HR re-cuts every workout on the next
  sync with no Strava call.
- Back-compat: an activity without `hr_hist` (not fetched yet, no HR) has no row; an ingest image
  without the field at all prints a stale-image warning and the file is not created; a missing file =
  no zones on the page.
- `_meta.json`: `rows['workout-zones']` and `stravaSync.zones = {rows, maxHr, maxHrSource}`.
- Strava's own athlete HR zones (`GET /athlete/zones`, needs `profile:read_all`) are an alternative
  that is NOT used, so the page keeps one documented model.

## Garmin sync

**`npm run sync:garmin`, part of `npm run sync` (right after the Strava sync). Optional.** Pulls every
activity the ingest service has stored from the Garmin Connect Personal API via `GET /export/garmin` (same
token, base URL and keyset paging as `/export/strava`; the server side, the key and its status fields are in
[`lan-services.md`](lan-services.md)) and rebuilds `workout-plans.csv`: what was planned vs what was done, per
session (shown in the day sheet, [`detail-views.md`](detail-views.md)).

- **Optional:** with no Garmin key for the token's user (the env `GARMIN_API_KEY` is the owner's; another user's is stored with
  `scripts/user.js garmin <username>`), `/export/garmin` answers `[]` and the sync keeps the
  file as it is (none is created). No ingest token, an older ingest image (`404`), a `503` or a refused
  connection is a one-line note and exit 0, never a failed `npm run sync`, and the file is left untouched:
  stored plans stay.
- **Type mapping:** the Garmin `typeKey` is mapped onto a Strava sport type and run through the Strava sync's
  own `workoutType` (so the same `SPORT_TYPE_MAP` and indoor rule): `indoor_cycling` / `virtual_ride` →
  `IndoorCycling`, the other cycling keys → `Cycling`, the running keys → `Running`, an unknown key →
  `Unmapped`. A Garmin and a Strava copy of one session land in the same modality.
- **Privacy:** only the contract's step keys are written (no activity or workout names, no notes), even if the
  server sent more.

### `workout-plans.csv`

Gitignored, rebuilt from scratch every run, sorted by local start, one row per activity whose
`plan_status` is `"ok"` (`"none"` = no planned workout, `"pending"` = not fetched yet; both skipped):

| Column | Meaning |
| --- | --- |
| `date` | Local date |
| `start` | The local start as ISO WITH its UTC offset (as `rides.csv`), blank when unusable |
| `type` | The workouts.csv type (see the mapping above) |
| `duration_s` | Duration done, whole seconds |
| `avg_power` / `norm_power` | Average / normalized power done, W (blank when absent) |
| `avg_hr` | Average HR done, bpm (blank when absent) |
| `plan` | The planned steps as CSV-quoted JSON: `[{i, intensity, dur_type, dur, target, low, high, value}]` (Garmin's stepIndex, intensity, duration type and value, target type and range; a `REPEAT_UNTIL_STEPS_CMPLT` step repeats the steps from stepIndex `dur` up to it, `value` times in all) |

- Read by `lib/training/read.mjs` `readWorkoutPlans` (null without the file); `web/src/bakes.mjs` hands the rows
  to the DETAIL bake.
- `_meta.json` is not touched.

## Journal export (`scripts/sync-journal.mjs`, part of `npm run sync`)

The behaviour journal the LAN page writes (`docs/journal.md`) is snapshotted into the extract so the
build (`lib/journal/bake.mjs`: the My journal card's checks and the behaviour insights) and read-only
consumers never query Postgres.

- `GET <INGEST_URL>/journal/summary` (header `X-HC-Journal: 1`) for the last 366 days ending on the
  local date → `loop-data/extract/journal-daily.csv` (gitignored with the extract).
- Header `date,<behaviour keys…>,notes`, one row per journaled day: `1` / `0` for a yes / no behaviour,
  the drinks count as is, blank = not answered, the note quoted (`lib/journal/journal.mjs`
  `journalCsv` / `parseJournalCsv`).
- Columns are read by header NAME: a behaviour missing from an older file is unanswered, and a column
  this version does not know is kept (written back after the behaviours) but never read as a behaviour.
- Inside the window the server wins (an emptied day disappears); older rows are kept.
- `journal-daily.meta.json` = `{from, to, days, fetchedAt}` (its own file, never `_meta.json`).
- An unreachable / old service (404, 503, 421, 429, a malformed body) = one `WARNING:` line, the old
  files kept, exit 0; only a failed write exits 1.
- The demo extract carries a synthetic `journal-daily.csv` from `scripts/make-demo-data.mjs`.

## Owner documents (`scripts/sync-documents.mjs`, first step of `npm run sync`)

The profile, the nutrition plan and the training program live in the data service's database
(`/documents/:kind`, [`services/loop-ingest/README.md` → Documents](../services/loop-ingest/README.md#documents-documentskind))
and, in a clone, in the files the build, the other syncs and the coach read:

| Document | File |
| --- | --- |
| `profile` | `loop-data/cache/profile.json` |
| `plan` | `loop-data/cache/plan.json` |
| `training` | `loop-data/cache/training.json` |

**Changing one** (the coach does this for you): `npm run sync`, edit the file, then
`npm run documents -- push <profile|plan|training|all>`. The first push of a document is its import: it saves at
revision `0` (the revision a document has before its first save).

- **push** checks the file with the full rules the page build applies (`validateNutrition` with
  `ingredients.json`, `validateProgram`, `validateManual`) and sends nothing when one fails. It saves at the
  revision of your last sync or push, so a database changed since then (another clone, the other machine, the
  page's onboarding wizard, which saves name / sex / birthdate / height into the profile) is
  never overwritten: the push refuses and names both ways out, `pull <kind> --force` (take the database's;
  your file is backed up) or `push <kind> --force` (replace the database's). A file equal to the database's
  only records the state.
- **pull** (`npm run documents -- pull <kind|all> [--force]`) is the sync for the named documents, but exits 1
  when one was not written (no token, a service error, a local edit kept) or could not be.
- `push all` skips a document whose file does not exist (an install without a training program); naming that
  kind alone is an error. A database without the document (a first import, or a database reset) takes the
  push whatever the sync state says.
- **The sync** (`npm run sync:documents` alone) runs first, because `sync-strava.mjs` reads `maxHr` from
  `loop-data/cache/profile.json`. With the bearer token (`INGEST_TOKEN`, else the service's `.env`), each saved document is
  written to its file, atomically, as 2-space JSON in the document's key order, and only when the content
  changed (compared as parsed JSON: the same content in another formatting is left untouched). A document
  never saved (`null`) leaves its file alone.
- **A hand edit is never lost.** The sync state (`loop-data/cache/.sync-state.json`, gitignored) records the
  revision and content hash of each document as last synced or pushed. A file that differs from it AND from
  the database (an edit not pushed yet, a file from before the documents existed, a broken file) is kept, with a
  `WARNING:` naming `push` and `pull --force`. `--force` backs the file up to
  `backups/<same path>.documents.bak` (the newest only) before replacing it.
- **A document left at its old path** (`profile/profile.json`, `data/nutrition/plan-data.json`,
  `data/training/training-data.json`, a clone not migrated yet) is one `WARNING:` per sync (and per personal page
  build): nothing reads it any more, so edits there are ignored; `npm run migrate:data-root` moves it.
- No token, an unreachable / old service (404, 503, 401) or a body that is not the document's shape = one
  `WARNING:` line per document, the file kept, exit 0; only a failed write exits 1 (the other documents still sync).

## Coach as a client of a LOOP server

On a LOOP server installed with the images (`docker/docker-compose.yml`, `HC_BUILD=container`) the server owns the
processed data: its own refresh folds the Shortcut payloads and Strava activities into the extract in its `/data`
volume. A coach clone (the repo opened in Claude Code, on a laptop or on the server) does not fold anything itself:
`npm run sync` MIRRORS the server's data root (`scripts/sync-client.mjs`, wired in `scripts/sync-all.mjs`).

**Setup: `npm run connect -- <url>`** (`scripts/connect.mjs`), once per clone, with the server's data port
(`INGEST_PORT` of its `docker/.env`, e.g. `npm run connect -- http://192.168.1.10:8088`). It asks for the token in
the terminal without echoing it (the server's `INGEST_TOKEN`; or `INGEST_TOKEN` set for that one command), checks
`GET <url>/export/files` with it and saves `{url, token}` in **`loop-data/server.json`** (the data root's, mode 600,
gitignored with it). The token is never printed.

The token is the one of the person the clone belongs to: the server's `INGEST_TOKEN` is the owner's (user 1), and any other
person uses a per-user machine token the operator issues with `user.js token add <username>`
([`lan-services.md` → Machine tokens](lan-services.md#machine-tokens)); every read and write the clone makes (the exports, the
owner documents, the annotate call) then acts for that person only. **A non-default user's clone mirrors that user's data**:
`/export/files` and `/export/file` serve the token user's own data root and files folder, which on the server sit under
`users/<id>/` (`<HC_DATA_DIR>/users/<id>/`, and `<files folder>/users/<id>/` for the documents and manuals;
[`lan-services.md` → Per-user data roots and the page build](lan-services.md#per-user-data)), so `npm run connect` with that
token saves it and `npm run sync` mirrors that user's `extract/`, `profile/`, `foodlog/`, `files/documents/` and
`files/manuals/` into the clone's own flat data root (the clone never sees `users/`, and never another user's file: the
server picks the root from the token, nothing in the request does). The owner's clone (the env `INGEST_TOKEN`) is unchanged.
**Providers are per user** ([`lan-services.md` → Strava and Garmin per user](lan-services.md#providers-per-user)): `POST /sync/strava|garmin`
and the annotate call run that token user's own Strava / Garmin (`409 … not configured` when they have none). To set a person up, the operator
runs `scripts/user.js strava <username> --client-id <their Strava app's id>` (it prints the authorize URL and asks for the client secret and
the code without echo) and `scripts/user.js garmin <username> [--expires YYYY-MM-DD]` on the server; their data then syncs into their own rows
and their own clone mirrors it.

| `GET /export/files` answers | `npm run connect` |
| --- | --- |
| `200` | saves it: `Connected: <url> is a LOOP server; saved to loop-data/server.json (mode 600)...`; exit 0 |
| `401` | `ERROR: <url> refused the token (HTTP 401)...; nothing saved`; exit 1 |
| `404` | `ERROR: <url> has no /export/files (HTTP 404): a host-mode LOOP server ...; nothing saved`; exit 1 (a clone of a host-mode server syncs on its own: `INGEST_URL` / `INGEST_TOKEN` or `services/loop-ingest/.env`) |
| no answer, anything else | `ERROR: could not reach <url> ...` / `... answered HTTP <n> ...; nothing saved`; exit 1 |

`npm run connect -- --forget` removes the saved server. Every sync script then resolves the server in this order
(`scripts/lib/sync-common.mjs`), each of `INGEST_URL` and `INGEST_TOKEN` on its own: the environment, then
`loop-data/server.json`, then the clone's `services/loop-ingest/.env` (`INGEST_TOKEN=`, `INGEST_PORT=` →
`http://localhost:<port>`, the host-mode setup). The saved token is used only when the resolved URL is the saved
one (compared without a trailing slash, scheme and host case-insensitive): an env `INGEST_URL` pointing at another
server never receives it and falls through to the `.env` token. A broken `server.json` is skipped. Then `npm run sync` as always,
in any terminal.

**Detection.** `npm run sync` first asks `GET /export/files` with the token
([`services/loop-ingest/README.md` → Files export](../services/loop-ingest/README.md#files-export-exportfiles-and-exportfile-container-mode)):

| Answer | What `npm run sync` does |
| --- | --- |
| `200` (a container-mode server) | client mode, below |
| `404` (a host-mode server, or an image from before this route) | every sync script, as before, after `Note: <url>/export/files answered HTTP 404 (no /export/files: a host-mode server); running the local syncs` |
| `401` | stops with `ERROR: ... refused the ingest token (HTTP 401)`, naming `npm run connect` and `INGEST_TOKEN`; exit 1 |
| `403` (another user's machine token) | the local syncs, as for any other status: `Note: <url>/export/files answered HTTP 403; running the local syncs` |
| no answer, another status | every sync script, which warn as before, after `Note: <url>/export/files did not answer (<code>)` / `answered HTTP <n>; running the local syncs` |
| no token | every sync script, which warn as before |

Inside the server itself (`HC_BUILD=container`, its refresh runs `scripts/sync-all.mjs`) the scripts always run: the
server is the source, never a client of itself.

**Client mode**, in order:

1. **Refresh.** `POST /sync` (what the page's Sync button does), then the manifest is polled every 2 s until the
   server's published `processedSeq` reaches the returned seq, so the mirror holds the data of this very moment. At
   most `HC_SYNC_WAIT` seconds (default 120): after that, or when the server's page build failed for that seq, one
   `WARNING:` and the data is pulled anyway. `npm run sync -- --no-refresh` skips this step (mirror what the server
   has now). `--full` is ignored (the server keeps the Shortcut cache: rebuild it on the server with
   `docker compose exec loop-server npm run sync -- --full`, [Shortcut merge into the extract](#shortcut-merge-into-the-extract)).
2. **Documents.** `scripts/sync-documents.mjs`, exactly as above: `loop-data/cache/` keeps its local-edit protection
   (an edit not pushed yet is kept with its `WARNING:`).
3. **Mirror.** The allowlisted folders of the server's data root: `extract/`, `profile/`, `foodlog/`,
   `files/documents/` and `files/manuals/` (in the clone `files/` is `HC_FILES_DIR` when set). A file is downloaded
   only when its sha256 differs from the local copy, into a hidden temp file next to it, checked against the
   manifest's size and sha256 and only then renamed into place (a mismatch keeps the local file: `WARNING:`, exit 1;
   run the sync again).

   **The mirror ledger.** `loop-data/.mirror-state.json` (the data root's, mode 600) lists every path this clone
   wrote from the server, with its sha256. Only a file **in the ledger** that the server no longer lists is removed;
   under `files/` it is **moved** to `backups/<path>.mirror.bak` in the clone (e.g.
   `backups/files/manuals/edge.pdf.mirror.bak`; the newest one only), never unlinked. A file the clone has and the
   server never sent (a PDF added only in the clone's `files/documents/`, a local import) is the clone's own: it is
   never removed, and one `WARNING: <path> is not on the server and was never mirrored from it: kept` names it the
   first time. A clone file under `files/` that the server's copy would replace while the ledger does not hold it as
   is (never mirrored, or edited since) is copied to `backups/<path>.mirror.bak` first (`Backed up <path> ...`). The
   first client sync (no ledger yet) removes nothing: it seeds the ledger with the files that match the manifest by
   sha256 plus what it downloads. **The server's `files/` folder is still the one to add documents and manuals
   to**: the page, the coach on other clones and the backups only see the server's.

   Never touched: `cache/`, `files/import/`, hidden, temp, lock or backup files, symlinks, and anything outside
   those folders. A manifest naming any path outside the allowlist, or a name the server never lists (hidden,
   `*.tmp`, `*.lock`, `*.bak`, at any depth), is refused as a whole (`ERROR:`, nothing written or removed). Each
   removal is printed as `Removed <path>` (outside `files/`) or `Moved <path> to <backup>` (its path only, never its
   content); `npm run sync -- --verbose` also prints `Downloaded <path>` for each download. It ends with one line:
   `Mirror: <n> files on the server: <d> downloaded, <u> unchanged, <r> removed[, <f> failed]`.

   **Safety stops** (`ERROR:`, exit 1, nothing downloaded or removed):

   | Case | Override |
   | --- | --- |
   | The server lists no files while the clone has mirrored files (in the ledger; an empty or wrong volume on the server?) | `npm run sync -- --allow-empty`; with more than 5 mirrored files the run also removes all of them, so it needs `--allow-empty --allow-removals` |
   | The run would remove more than half of the clone's mirrored files (in the ledger), and more than 5 | `npm run sync -- --allow-removals` |
   | An allowlisted folder, or the default files folder (`loop-data/files`), is a symlink in the clone | none: make it a real folder (`HC_FILES_DIR` may point anywhere) |

   A subfolder inside them that is a symlink in the clone is never written through: that file fails with a
   `WARNING:` (exit 1), the rest is mirrored. A second
   `--no-refresh` run downloads nothing; with the refresh, the server's own pass rewrites its `fetchedAt` stamps
   (`extract/journal-daily.meta.json`, sometimes `_meta.json`), so one or two small files come down each time.

Exit code: 1 when the documents sync or the mirror failed (every step still runs), else 0.

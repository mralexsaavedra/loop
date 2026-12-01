/**
 * Moves ANOTHER LOOP install into this one as a new user (scripts/import-install.js is the operator's tool; this is the
 * logic, so it can be tested). The other install's database is a restored dump in a scratch database (the SOURCE, opened
 * read-only); only its user 1 is imported, into an existing, EMPTY user of this install (the TARGET). docs/guides/several-people.md.
 *
 * The rules (S3 isolation, S4 nothing lost, S5 the point):
 *   - both migration ledgers (schema_migrations: file names AND hashes) must be identical, and every listed table must have the
 *     same columns on both sides: the tool never changes the schema and never touches the ledger;
 *   - the source may hold data for user 1 only (a source with another user's rows is refused);
 *   - the import writes ONLY rows with the target user's id and ONLY under that user's roots (lib/user-paths.mjs);
 *   - ONE transaction on the target: any failure rolls every table back (sequence values taken are not returned, a gap is
 *     harmless); the files are copied into a staging folder first and renamed into place only after the commit;
 *   - IMPORT_TABLES lists EVERY table with a `user_id` column, in copy order, with how each is copied. A test fails when a table
 *     with `user_id` is missing from it, so a later migration cannot be left out silently;
 *   - a value is copied through its text form (`col::text`, cast back to the column's type), so every type survives exactly
 *     (a JSON document keeps its key order, a number its digits, a timestamp its instant).
 *
 * Copy modes: `natural` = the primary key (besides user_id) is kept as it is, under the new user id; `remap` = a generated id
 * (BIGSERIAL): new ids come from the target's own sequence, so they never collide with another user's, and every column that
 * REFERENCES one is rewritten with the same map (listed in `refs`); `providers` = a secret of the source's provider accounts, only
 * with --with-providers; `skip` = never imported.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { createPool } from './db.js'
import { userRoots, OWNER_USER_ID } from '../../../lib/user-paths.mjs'

/** @typedef {import('./db.js').Pool} Pool @typedef {import('./db.js').Queryable} Queryable */
/** @typedef {'natural' | 'remap' | 'providers' | 'skip'} CopyMode */
/** @typedef {{ table: string, mode: CopyMode, note: string }} TableSpec */

/** The only user taken from the source: the owner of a single-user install (sql/016). */
export const SOURCE_USER_ID = 1
/** At most this many rows, and about this many characters of text, per INSERT (a row over the budget goes alone): raw_payload rows can be megabytes each. */
const BATCH = 500
const BATCH_BYTES = 32 * 1024 * 1024
/** The first FETCH, before any row size is known. */
const FIRST_FETCH = 50

/** A refusal: the message is safe to print and tells the operator what to change. Nothing was written. */
export class Refusal extends Error {}

/**
 * EVERY table with a `user_id` column, in copy order (parents before children), and what is done with it. Keep it in step
 * with the migrations: test/pg/import-install.pg.test.js fails for a table with `user_id` that is not listed here.
 * @type {TableSpec[]}
 */
export const IMPORT_TABLES = [
  { table: 'raw_payload', mode: 'remap', note: 'generated id (BIGSERIAL) replaced from the target sequence in the source order; nothing references it' },
  { table: 'strava_activity', mode: 'natural', note: 'key (user_id, Strava activity id) kept under the new user id' },
  { table: 'strava_activity_hr', mode: 'natural', note: 'key (user_id, activity_id) kept; its composite foreign key follows strava_activity' },
  { table: 'strava_sync_state', mode: 'natural', note: 'the history cursor that matches the imported activities; one row per user' },
  { table: 'strava_athlete', mode: 'natural', note: 'the athlete / gear snapshot; one row per user' },
  { table: 'strava_token', mode: 'providers', note: 'the Strava refresh token: only with --with-providers, because two installs must not rotate the same token' },
  { table: 'sync_status', mode: 'skip', note: 'run state of the source server (trigger sequence, last sync errors): the new user starts fresh' },
  { table: 'food_product', mode: 'remap', note: 'generated id replaced; referenced by food_recipe.ingredients[].productId and food_log.ref_id (ref_type product)' },
  { table: 'food_recipe', mode: 'remap', note: 'generated id replaced; its ingredients JSON is rewritten with the product map; referenced by food_log.ref_id (ref_type recipe)' },
  { table: 'food_log', mode: 'remap', note: 'generated id replaced; ref_id rewritten with the product or recipe map by ref_type; request_id kept (unique per user)' },
  { table: 'app_settings', mode: 'natural', note: 'one row per user, key user_id' },
  { table: 'app_profile', mode: 'natural', note: 'one row per user, key user_id' },
  { table: 'app_document', mode: 'natural', note: 'key (user_id, kind); revision and the JSON text kept as they are' },
  { table: 'journal_day', mode: 'natural', note: 'key (user_id, date)' },
  { table: 'journal_settings', mode: 'natural', note: 'one row per user, key user_id' },
  { table: 'garmin_activity', mode: 'natural', note: 'key (user_id, Garmin activity id) kept under the new user id' },
  { table: 'garmin_activity_workout', mode: 'natural', note: 'key (user_id, activity_id) kept; its composite foreign key follows garmin_activity' },
  { table: 'garmin_sync_state', mode: 'natural', note: 'history_complete and the freshness status that match the imported activities; one row per user' },
  { table: 'provider_credential', mode: 'providers', note: 'the Strava app and the Garmin key: only with --with-providers' },
  { table: 'app_session', mode: 'skip', note: 'sessions are never moved: the person signs in again on this install' },
  { table: 'machine_token', mode: 'skip', note: 'machine tokens are never moved (only their hash exists): issue new ones with user.js token add' },
  { table: 'password_link', mode: 'skip', note: 'a pending one-time password link is never moved: issue a new one on this install' }
]

/** @param {string} id */
const quote = (id) => `"${id.replace(/"/g, '""')}"`

// ---------------------------------------------------------------- database

/**
 * The source pool: every connection of it is read-only (`default_transaction_read_only`), so even a bug of this tool could not
 * write to the other install's restored dump. @param {string} url @param {{ log?: (line: string) => void }} [o] @returns {Pool}
 */
export function openSourcePool (url, { log = () => {} } = {}) {
  return createPool(/** @type {import('./db.js').Connection} */ (/** @type {unknown} */ ({ connectionString: url, options: '-c default_transaction_read_only=on' })), { log })
}

/** @param {Queryable} db @param {string} label */
async function readLedger (db, label) {
  try {
    const { rows } = await db.query('SELECT name, checksum FROM schema_migrations ORDER BY name')
    return new Map(rows.map((r) => [String(r.name), String(r.checksum)]))
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err).code === '42P01') throw new Refusal(`the ${label} database has no migration ledger (schema_migrations): it is not a LOOP database, or it never ran a server of this version`)
    throw err
  }
}

/** Both ledgers must be the same files with the same hashes. @param {Map<string, string>} source @param {Map<string, string>} target */
function assertSameLedger (source, target) {
  for (const name of [...new Set([...source.keys(), ...target.keys()])].sort()) {
    if (!source.has(name)) throw new Refusal(`migration ${name} is applied in this install but not in the source: update the other install to this version first, restore its dump again, then retry`)
    if (!target.has(name)) throw new Refusal(`migration ${name} is applied in the source but not in this install: update this install to a version that has it, then retry`)
    if (source.get(name) !== target.get(name)) throw new Refusal(`migration ${name} has a different hash in the source and in this install: the two installs are not on the same version`)
  }
}

/** @param {Queryable} db @param {string} table @returns {Promise<{ name: string, type: string }[]>} */
async function columnsOf (db, table) {
  const { rows } = await db.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])
  return rows.map((r) => ({ name: String(r.name), type: String(r.type) }))
}

/** @param {Queryable} db */
async function identityOf (db) {
  const { rows } = await db.query("SELECT current_database() AS db, current_setting('port') AS port, extract(epoch FROM pg_postmaster_start_time())::text AS started")
  return `${rows[0].db}|${rows[0].port}|${rows[0].started}`
}

/** The first table of `specs` that holds a row of `userId` (name), or null. @param {Queryable} db @param {number} userId @param {TableSpec[]} specs */
async function firstTableWithRows (db, userId, specs) {
  for (const { table } of specs) {
    if ((await db.query(`SELECT 1 FROM ${table} WHERE user_id = $1 LIMIT 1`, [userId])).rows.length) return table
  }
  return null
}

/** The tables this run copies (providers only on request). @param {boolean} withProviders */
const copiedTables = (withProviders) => IMPORT_TABLES.filter((t) => t.mode === 'natural' || t.mode === 'remap' || (withProviders && t.mode === 'providers'))

/** @typedef {{ table: string, mode: CopyMode, note: string, rows: number | null }} TableResult */

/**
 * Copies one table of the source's user 1 to the target user. `write` false = read and check only (a dry run): the rows are read
 * and every reference is resolved, nothing is written and no sequence value is taken. Rows are inserted in batches of at most
 * `batchRows` rows AND about `batchBytes` characters of text (a single row over the budget goes alone); the cursor is read in
 * steps sized from the rows seen so far, so memory stays flat even for rows of megabytes.
 * @param {{ src: Queryable, tgt: Queryable, spec: TableSpec, cols: { name: string, type: string }[], userId: number, write: boolean,
 *   maps: Map<string, Map<string, string>>, batchRows: number, batchBytes: number }} c @returns {Promise<number>} the rows read
 */
async function copyTable ({ src, tgt, spec, cols, userId, write, maps, batchRows, batchBytes }) {
  const { table } = spec
  const remap = spec.mode === 'remap'
  const cursor = `import_${table}`
  const select = cols.map((c) => `${table}.${quote(c.name)}::text AS ${quote(c.name)}`).join(', ')
  // the cursor keeps the memory flat for a table of hundreds of megabytes (raw_payload)
  await src.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${select} FROM ${table} WHERE ${table}.user_id = ${SOURCE_USER_ID}${remap ? ` ORDER BY ${table}.id` : ''}`)
  /** @type {Map<string, string>} */
  const idMap = new Map()
  if (remap) maps.set(table, idMap)
  /** @type {Record<string, string | null>[]} */
  let pending = []
  let pendingBytes = 0

  /** Remaps, resolves and writes the pending rows as one INSERT. */
  async function flush () {
    const rows = pending
    pending = []
    pendingBytes = 0
    if (!rows.length) return
    if (remap) {
      /** @type {string[]} */
      let fresh
      if (write) {
        const got = await tgt.query('SELECT nextval(pg_get_serial_sequence($1, $2))::text AS id FROM generate_series(1, $3::int)', [table, 'id', rows.length])
        fresh = got.rows.map((r) => String(r.id))
      } else fresh = rows.map((r) => String(r.id))
      rows.forEach((r, n) => { idMap.set(String(r.id), fresh[n]); r.id = fresh[n] })
    }
    for (const row of rows) rewriteReferences(table, row, maps)
    if (write) await insertBatch(tgt, table, cols, rows, userId)
  }

  let total = 0
  let seenRows = 0
  let seenBytes = 0
  for (;;) {
    const average = seenRows ? Math.max(1, seenBytes / seenRows) : 0
    const step = seenRows ? Math.min(batchRows - pending.length, Math.max(1, Math.floor((batchBytes - pendingBytes) / average))) : Math.min(FIRST_FETCH, batchRows)
    const { rows } = await src.query(`FETCH ${Math.max(1, step)} FROM ${cursor}`)
    if (!rows.length) break
    total += rows.length
    for (const row of rows) {
      let bytes = 0
      for (const c of cols) { const v = row[c.name]; if (v != null) bytes += String(v).length }
      seenRows++
      seenBytes += bytes
      if (pending.length && pendingBytes + bytes > batchBytes) await flush()
      pending.push(row)
      pendingBytes += bytes
      if (pending.length >= batchRows || pendingBytes >= batchBytes) await flush()
    }
  }
  await flush()
  await src.query(`CLOSE ${cursor}`)
  return total
}

/**
 * The columns that point at a generated id of another imported table (found in the migrations' foreign keys AND in the stores'
 * references that have no foreign key: a JSON array of ingredients, a plain bigint with a type next to it). A reference the
 * source cannot resolve is a refusal: the rows would otherwise point at somebody else's product.
 * @param {string} table @param {Record<string, string | null>} row @param {Map<string, Map<string, string>>} maps
 */
function rewriteReferences (table, row, maps) {
  /** @param {string} from @param {string} id @param {string} where */
  const resolve = (from, id, where) => {
    const fresh = maps.get(from)?.get(id)
    if (fresh === undefined) throw new Refusal(`${table} "${row.name ?? row.label}": ${where} points at ${from} ${id}, which the source does not have; fix or remove it in the source, then retry`)
    return fresh
  }
  if (table === 'food_recipe') {
    const ingredients = JSON.parse(String(row.ingredients))
    if (!Array.isArray(ingredients)) throw new Refusal(`food_recipe: ingredients is not a list in recipe ${row.name}`)
    for (const ing of ingredients) {
      // a product ingredient {productId, amount}; a basic snapshot {basic, name, unit, amount, per100} has no id to follow
      if (ing && typeof ing === 'object' && ing.productId != null) ing.productId = Number(resolve('food_product', String(ing.productId), 'an ingredient'))
    }
    row.ingredients = JSON.stringify(ingredients)
  } else if (table === 'food_log' && row.ref_id != null) {
    row.ref_id = resolve(row.ref_type === 'recipe' ? 'food_recipe' : 'food_product', String(row.ref_id), `the ${row.ref_type} reference`)
  }
}

/** One INSERT per batch: the text of every column goes through unnest and is cast back to the column's type.
 * @param {Queryable} tgt @param {string} table @param {{ name: string, type: string }[]} cols @param {Record<string, string | null>[]} rows @param {number} userId */
async function insertBatch (tgt, table, cols, rows, userId) {
  const data = cols.filter((c) => c.name !== 'user_id')
  const arrays = data.map((c) => rows.map((r) => r[c.name]))
  const items = cols.map((c) => (c.name === 'user_id' ? `$${data.length + 1}::bigint` : `u.c${data.indexOf(c)}::${c.type}`))
  const from = arrays.map((_, k) => `$${k + 1}::text[]`).join(', ')
  const sql = `INSERT INTO ${table} (${cols.map((c) => quote(c.name)).join(', ')}) SELECT ${items.join(', ')} FROM unnest(${from}) AS u(${data.map((_, k) => `c${k}`).join(', ')})`
  const done = await tgt.query(sql, [...arrays, userId])
  if (done.rowCount !== rows.length) throw new Error(`${table}: ${done.rowCount} rows written of ${rows.length}`)
}

// ---------------------------------------------------------------- files

const TOP_REASONS = new Map([
  ['users', 'reserved folder (it holds other people\'s data on a multi-user install): never copied'],
  ['server.json', 'a coach connection file (it holds a token), not part of a user\'s data']
])

/** @param {string} child @param {string} parent */
const isInside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * A folder that is absent or empty is a place to copy into; anything else is refused (the tool never overwrites).
 * @param {string} dir @param {string[]} [ignore] names that do not count (the reserved `users` folder of the owner's root)
 */
export function assertEmptyTarget (dir, ignore = []) {
  /** @type {fs.Stats} */
  let st
  try {
    st = fs.statSync(dir)
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err).code === 'ENOENT') return
    throw err
  }
  if (!st.isDirectory()) throw new Refusal(`${dir} exists and is not a folder: the tool never overwrites`)
  if (fs.readdirSync(dir).some((n) => !ignore.includes(n))) throw new Refusal(`${dir} is not empty: the tool never overwrites; move it away (or pick another user) and retry`)
}

/** @typedef {{ files: number, dirs: number, bytes: number, skipped: { path: string, reason: string }[] }} CopyResult */

/**
 * Copies a folder tree. It never follows a symlink (a link, inside or out of the folder, is listed as skipped), copies regular
 * files only, refuses to overwrite (`wx`), keeps modification times and names everything it leaves out. `dryRun` counts only.
 * @param {{ from: string, to: string, skipTop?: string[], silentTop?: string[], dryRun?: boolean }} o @returns {Promise<CopyResult>}
 */
export async function copyTree ({ from, to, skipTop = [], silentTop = [], dryRun = false }) {
  /** @type {fs.Stats} */
  let st
  try {
    st = await fs.promises.lstat(from)
  } catch {
    throw new Refusal(`${from} does not exist`)
  }
  // the operator named this folder itself: a link to it is theirs to follow, once; nothing inside it is
  const root = st.isSymbolicLink() ? await fs.promises.realpath(from) : from
  if (!(await fs.promises.stat(root)).isDirectory()) throw new Refusal(`${from} is not a folder`)
  /** @type {CopyResult} */
  const result = { files: 0, dirs: 0, bytes: 0, skipped: [] }
  /** @param {string} rel @param {string} reason */
  const skip = (rel, reason) => { result.skipped.push({ path: rel, reason }) }
  if (!dryRun) await fs.promises.mkdir(to, { recursive: true })

  /** Reading the SOURCE failed with a permission error: that is the source's problem (never reported as an unwritable destination).
   * @template T @param {string} at @param {() => Promise<T>} read @returns {Promise<T>} */
  async function readable (at, read) {
    try {
      return await read()
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err).code
      if (code === 'EACCES' || code === 'EPERM') throw new Refusal(`cannot read ${at} (${code}): the other install's data is not readable for the user this server runs as; make it readable (for files copied with docker cp: chmod -R a+rX on the copy), then retry (nothing was written)`)
      throw err
    }
  }

  /** @param {string} dir @param {string} dst @param {string} rel */
  async function walk (dir, dst, rel) {
    const entries = (await readable(dir, () => fs.promises.readdir(dir, { withFileTypes: true }))).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (!rel && silentTop.includes(entry.name)) continue
      if (!rel && skipTop.includes(entry.name)) { skip(relPath, TOP_REASONS.get(entry.name) ?? 'left out on purpose'); continue }
      const srcPath = path.join(dir, entry.name)
      const dstPath = path.join(dst, entry.name)
      const info = await readable(srcPath, () => fs.promises.lstat(srcPath))
      if (info.isSymbolicLink()) skip(relPath, 'symbolic link (never followed)')
      else if (info.isDirectory()) {
        result.dirs++
        if (!dryRun) await fs.promises.mkdir(dstPath)
        await walk(srcPath, dstPath, relPath)
      } else if (info.isFile()) {
        if (dryRun) {
          // the counting pass also proves the file can be read (the real run would fail on it after staging started)
          await readable(srcPath, () => fs.promises.access(srcPath, fs.constants.R_OK))
          result.files++
          result.bytes += info.size
          continue
        }
        // O_NOFOLLOW: a file swapped for a link after the listing is not followed either
        /** @type {fs.promises.FileHandle} */
        let handle
        try {
          handle = await readable(srcPath, () => fs.promises.open(srcPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)))
        } catch (err) {
          if (/** @type {{ code?: string }} */ (err).code === 'ELOOP') { skip(relPath, 'symbolic link (never followed)'); continue }
          throw err
        }
        try {
          const opened = await handle.stat()
          if (!opened.isFile()) { skip(relPath, 'not a regular file'); continue }
          await pipeline(handle.createReadStream({ autoClose: false }), fs.createWriteStream(dstPath, { flags: 'wx', mode: opened.mode & 0o777 }))
          await fs.promises.utimes(dstPath, opened.atime, opened.mtime)
          result.files++
          result.bytes += opened.size
        } finally {
          await handle.close()
        }
      } else skip(relPath, 'not a regular file (socket, device or pipe)')
    }
  }
  await walk(root, to, '')
  return result
}

/** Rejects (with the system's own code: EACCES, EROFS, EPERM) when nothing could be created under `dir`: asked of its nearest existing ancestor.
 * @param {string} dir */
async function assertWritable (dir) {
  let at = dir
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at)
  await fs.promises.access(at, fs.constants.W_OK | fs.constants.X_OK)
}

/** The one folder inside the data root a source may be staged in (docs/guides/several-people.md); the operator removes it after the import. */
export const STAGING_DIR = 'import-staging'

/**
 * The folders to copy: the source data root into the user's data root, and its `files/` folder (if it is one) into the user's
 * files folder (lib/user-paths.mjs is the one rule of where those are).
 * @param {string} sourceData @param {{ dataDir: string, filesDir?: string | null, siteDir: string }} roots @param {number} userId
 */
async function fileSections (sourceData, roots, userId) {
  const r = userRoots({ ...roots, filesDir: roots.filesDir ?? null }, userId)
  const filesTo = r.filesDir ?? path.join(r.dataDir, 'files')
  const from = await fs.promises.realpath(sourceData).catch(() => { throw new Refusal(`${sourceData} does not exist`) })
  // the source must be neither the install's own roots nor a parent of where the copy goes (that would copy the owner's data, or itself)
  for (const base of [roots.dataDir, roots.filesDir ?? path.join(roots.dataDir, 'files')]) {
    const real = await fs.promises.realpath(base).catch(() => base)
    if (from === real) throw new Refusal(`--source-data ${sourceData} is this install's own data folder: name the OTHER install's data folder`)
    // users/ under this install's roots holds the other people of THIS install: never a source
    const others = path.join(real, 'users')
    if (from === others || isInside(from, others)) throw new Refusal(`--source-data ${sourceData} is the folder of another user of this install: name the OTHER install's data folder`)
    // anywhere else inside this install's roots (its extract/, its files/documents...) is this install's own data, not the other's
    // ... except the one staging folder of the data root: in the container the data volume is the only place the other
    // install's files can be put (the root is read-only, /tmp is a small tmpfs), and nothing of this install ever lives there
    const staging = path.join(await fs.promises.realpath(roots.dataDir).catch(() => roots.dataDir), STAGING_DIR)
    if (from === staging || isInside(from, staging)) continue
    if (isInside(from, real)) throw new Refusal(`--source-data ${sourceData} is inside this install's own data (${real}): place the OTHER install's data in ${staging} or outside them, then name that folder`)
  }
  for (const to of [r.dataDir, filesTo]) {
    if (isInside(to, from)) throw new Refusal(`--source-data ${sourceData} contains the destination ${to}: name the OTHER install's data folder`)
  }
  const filesSrc = path.join(from, 'files')
  const hasFiles = await fs.promises.lstat(filesSrc).then((s) => s.isDirectory(), () => false)
  const ignore = userId === OWNER_USER_ID ? ['users'] : []
  /** @type {{ name: string, from: string, to: string, skipTop: string[], silentTop: string[], prefix: string, ignore: string[] }[]} */
  const sections = [{ name: 'data', from, to: r.dataDir, skipTop: ['users', 'server.json'], silentTop: hasFiles ? ['files'] : [], prefix: '', ignore }]
  if (hasFiles) sections.push({ name: 'files', from: filesSrc, to: filesTo, skipTop: ['users'], silentTop: [], prefix: 'files/', ignore })
  return sections
}

// ---------------------------------------------------------------- the import

/** @typedef {{ name: string, to: string, files: number, bytes: number, skipped: { path: string, reason: string }[] }} FileResult */
/** @typedef {{ userId: number, dryRun: boolean, tables: TableResult[], files: FileResult[] | null }} ImportResult */

/**
 * @param {{ source: Pool, target: Pool, username: string, withProviders?: boolean, dryRun?: boolean, sourceData?: string | null,
 *   roots?: { dataDir: string, filesDir?: string | null, siteDir: string } | null, batchRows?: number, batchBytes?: number }} o
 * `batchRows` / `batchBytes`: the bounds of one INSERT (defaults 500 rows, 32 MiB of text; lowered by the tests).
 * @returns {Promise<ImportResult>} a Refusal (nothing written) or any other error (rolled back) is thrown
 */
export async function importInstall ({ source, target, username, withProviders = false, dryRun = false, sourceData = null, roots = null, batchRows = BATCH, batchBytes = BATCH_BYTES }) {
  const src = await source.connect()
  /** @type {import('./db.js').PoolClient | null} */
  let tgt = null
  /** @type {{ stage: string, to: string }[]} */
  const stages = []
  let committed = false
  try {
    await src.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await src.query("SET LOCAL DateStyle = 'ISO, MDY'")
    await src.query("SET LOCAL TimeZone = 'UTC'")

    // the two databases must be two databases, on the same migrations and the same columns
    if (await identityOf(src) === await identityOf(target)) throw new Refusal('the source and this install are the same database: restore the other install\'s dump into a scratch database and point SOURCE_DATABASE_URL at it')
    assertSameLedger(await readLedger(src, 'source'), await readLedger(target, 'target'))
    /** @type {Map<string, { name: string, type: string }[]>} */
    const columns = new Map()
    for (const { table } of IMPORT_TABLES) {
      const [a, b] = [await columnsOf(src, table), await columnsOf(target, table)]
      if (!a.length || !b.length) throw new Refusal(`table ${table} is missing in the ${a.length ? 'target' : 'source'} database: a migration group did not run`)
      if (JSON.stringify([...a].sort((x, y) => (x.name < y.name ? -1 : 1))) !== JSON.stringify([...b].sort((x, y) => (x.name < y.name ? -1 : 1)))) throw new Refusal(`table ${table} has different columns in the source and in this install`)
      columns.set(table, b)
    }

    // the source: a single-user install (user 1 only), with something to import
    for (const { table } of IMPORT_TABLES) {
      if ((await src.query(`SELECT 1 FROM ${table} WHERE user_id <> $1 LIMIT 1`, [SOURCE_USER_ID])).rows.length) throw new Refusal(`the source has rows of another user in ${table}: only a single-user install (user 1) can be imported`)
    }
    if ((await src.query('SELECT 1 FROM app_user WHERE id <> $1 LIMIT 1', [SOURCE_USER_ID])).rows.length) throw new Refusal('the source has more than one user (app_user): only a single-user install can be imported')
    if (!(await firstTableWithRows(src, SOURCE_USER_ID, copiedTables(withProviders)))) throw new Refusal('the source has no data of user 1 to import')

    // the target user: it exists and has NO data in any table this run copies
    const found = await target.query('SELECT id FROM app_user WHERE username = $1', [username])
    if (!found.rows.length) throw new Refusal(`no user ${username} in this install: create it first with user.js add ${username}`)
    const userId = Number(found.rows[0].id)
    const occupied = await firstTableWithRows(target, userId, copiedTables(withProviders))
    if (occupied) throw new Refusal(`${username} already has data (first in ${occupied}): the import needs a user with none`)

    // the files: where they go must be free, and what goes is counted (a dry run stops here)
    /** @type {FileResult[] | null} */
    let files = null
    const sections = sourceData ? await fileSections(sourceData, roots ?? (() => { throw new Error('the server\'s data folders are unknown') })(), userId) : []
    for (const s of sections) assertEmptyTarget(s.to, s.ignore)
    if (sections.length) {
      files = []
      const token = randomBytes(4).toString('hex')
      for (const s of sections) {
        const stage = path.join(path.dirname(s.to), `.import-${userId}-${token}-${s.name}`)
        /** @type {CopyResult} */
        let done
        try {
          // counted first: a section with nothing to place (an empty files/ folder) touches no folder, and a dry run refuses what
          // the real run could not write
          done = await copyTree({ from: s.from, to: stage, skipTop: s.skipTop, silentTop: s.silentTop, dryRun: true })
          if (done.files || done.dirs) {
            await assertWritable(path.dirname(s.to))
            if (!dryRun) {
              stages.push({ stage, to: s.to })
              await fs.promises.mkdir(path.dirname(s.to), { recursive: true })
              done = await copyTree({ from: s.from, to: stage, skipTop: s.skipTop, silentTop: s.silentTop })
            }
          }
        } catch (err) {
          const code = /** @type {{ code?: string }} */ (err).code
          if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') throw new Refusal(`cannot write to ${path.dirname(s.to)} (${code}): the folder is read-only or not writable for this user, so the ${s.name} of the other install cannot be placed; leave it out of the copied folder (nothing was written)`)
          throw err
        }
        files.push({ name: s.name, to: s.to, files: done.files, bytes: done.bytes, skipped: done.skipped.map((k) => ({ ...k, path: s.prefix + k.path })) })
      }
    }

    // the database: one transaction (a dry run reads and resolves every reference, and writes nothing)
    /** @type {TableResult[]} */
    const tables = []
    /** @type {Map<string, Map<string, string>>} */
    const maps = new Map()
    const run = !dryRun
    if (run) {
      tgt = await target.connect()
      await tgt.query('BEGIN')
      await tgt.query("SET LOCAL DateStyle = 'ISO, MDY'")
      await tgt.query("SET LOCAL TimeZone = 'UTC'")
      // two imports into one user serialise here; the emptiness is checked again under the lock
      await tgt.query('SELECT id FROM app_user WHERE id = $1 FOR NO KEY UPDATE', [userId])
      const again = await firstTableWithRows(tgt, userId, copiedTables(withProviders))
      if (again) throw new Refusal(`${username} already has data (first in ${again}): the import needs a user with none`)
    }
    const writer = /** @type {Queryable} */ (run ? tgt : target)
    const copied = new Set(copiedTables(withProviders).map((t) => t.table))
    for (const spec of IMPORT_TABLES) {
      if (!copied.has(spec.table)) { tables.push({ ...spec, rows: null }); continue }
      const rows = await copyTable({ src, tgt: writer, spec, cols: /** @type {{ name: string, type: string }[]} */ (columns.get(spec.table)), userId, write: run, maps, batchRows, batchBytes })
      tables.push({ ...spec, rows })
    }
    if (tgt) { await tgt.query('COMMIT'); committed = true }

    // placed only after the commit: a failure above leaves no folder behind (a failure HERE keeps the staging folder, named in the error)
    for (const { stage, to } of stages.splice(0)) {
      try {
        await fs.promises.rename(stage, to)
      } catch (err) {
        throw new Error(`the database import is committed, but ${stage} could not be moved to ${to} (${/** @type {Error} */ (err).message}): move it there by hand`, { cause: err })
      }
    }
    return { userId, dryRun, tables, files }
  } catch (err) {
    if (tgt && !committed) await tgt.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    await src.query('ROLLBACK').catch(() => {})
    src.release()
    if (tgt) tgt.release()
    for (const { stage } of stages) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}

/** A count for the report. @param {number} n @param {string} one @param {string} [many] */
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

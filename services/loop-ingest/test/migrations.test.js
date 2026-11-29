import test from 'node:test'
import assert from 'node:assert/strict'
import { runMigrations, checksum, MIGRATION_LOCK_KEY } from '../src/migrations.js'

/**
 * A fake pool whose one client records every statement and keeps an in-memory schema_migrations ledger.
 * `fail` maps a migration's SQL text to the error it throws; `applied` seeds the ledger {file: checksum}.
 */
/** @param {{ fail?: Record<string, string>, applied?: Record<string, string> }} [options] */
function fakePool ({ fail = {}, applied = {} } = {}) {
  const ledger = new Map(Object.entries(applied))
  /** @type {string[]} */
  const log = []
  /** @type {readonly unknown[] | null} */
  let pending = null // the ledger row of the open transaction, committed on COMMIT
  let released = 0
  const client = {
    /** @param {string} sql @param {readonly unknown[]} [params] @returns {Promise<{ rows: unknown[] }>} */
    async query (sql, params = []) {
      log.push(params.length ? `${sql.trim().split('\n')[0]} [${params.join(',')}]` : sql.trim().split('\n')[0])
      if (fail[sql]) throw new Error(fail[sql])
      if (/^SELECT name, checksum FROM schema_migrations/.test(sql)) return { rows: [...ledger].map(([name, c]) => ({ name, checksum: c })) }
      if (/^INSERT INTO schema_migrations/.test(sql)) pending = params
      if (sql === 'COMMIT' && pending) { ledger.set(/** @type {string} */ (pending[0]), /** @type {string} */ (pending[1])); pending = null }
      if (sql === 'ROLLBACK') pending = null
      return { rows: [] }
    },
    release () { released++ }
  }
  // the fake pool has only the connect() runMigrations calls, and its client only query + release
  const pool = /** @type {import('../src/db.js').Pool} */ (/** @type {unknown} */ ({ connect: async () => client }))
  return { pool, log, ledger, released: () => released }
}
const readSql = async (/** @type {string} */ f) => `SQL ${f}`
const ran = (/** @type {string[]} */ log) => log.filter((l) => l.startsWith('SQL '))

test('first boot: every file runs once inside its own transaction and is recorded in the ledger, under the advisory lock', async () => {
  const f = fakePool()
  const r = await runMigrations(f.pool, { core: ['001', '005'], optional: { food: ['006'] }, readSql, log: () => {} })
  assert.deepEqual(r, { food: true })
  assert.deepEqual(ran(f.log), ['SQL 001', 'SQL 005', 'SQL 006'])
  assert.equal(f.log[0], 'SET statement_timeout = 0', 'no statement timeout for the lock wait and the migrations')
  assert.equal(f.log[1], `SELECT pg_advisory_lock($1) [${MIGRATION_LOCK_KEY}]`, 'the lock comes next')
  assert.equal(f.log.at(-2), `SELECT pg_advisory_unlock($1) [${MIGRATION_LOCK_KEY}]`, 'and is released')
  assert.equal(f.log.at(-1), 'RESET statement_timeout', 'the pooled client gets the pool timeout back before release')
  assert.match(f.log[2], /CREATE TABLE IF NOT EXISTS schema_migrations/)
  const i = f.log.indexOf('SQL 001')
  assert.deepEqual(f.log.slice(i - 1, i + 3), ['BEGIN', 'SQL 001', `INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2) [001,${checksum('SQL 001')}]`, 'COMMIT'])
  assert.deepEqual([...f.ledger.keys()], ['001', '005', '006'])
  assert.equal(f.released(), 1)
})

test('a later boot runs only the files the ledger does not hold yet', async () => {
  const f = fakePool({ applied: { '001': checksum('SQL 001'), '006': checksum('SQL 006') } })
  await runMigrations(f.pool, { core: ['001', '009'], optional: { food: ['006'] }, readSql, log: () => {} })
  assert.deepEqual(ran(f.log), ['SQL 009'])
})

test('an applied file whose content changed refuses to start, before any migration runs, naming the file and the rule', async () => {
  const f = fakePool({ applied: { '001': checksum('SQL 001'), '009': checksum('the original 009') } })
  await assert.rejects(
    runMigrations(f.pool, { core: ['001', '009', '012'], optional: {}, readSql, log: () => {} }),
    (/** @type {Error & { code?: string }} */ err) => {
      assert.equal(err.code, 'migration_checksum_mismatch')
      assert.match(err.message, /009 was changed after it was applied/)
      assert.match(err.message, /never edit an applied migration; add a new sql\/ file instead/)
      return true
    })
  assert.deepEqual(ran(f.log), [], 'nothing ran, not even the new 012')
  assert.equal(f.log.at(-2), `SELECT pg_advisory_unlock($1) [${MIGRATION_LOCK_KEY}]`, 'the lock is released on the way out')
  assert.equal(f.released(), 1)
})

test('CRLF line endings do not change the checksum (a Windows checkout is the same migration)', () => {
  assert.equal(checksum('A;\r\nB;\r\n'), checksum('A;\nB;\n'))
  assert.notEqual(checksum('A;\n'), checksum('A; \n'))
})

test('a failing OPTIONAL group is rolled back, logged and reported, never thrown, and stays pending for the next boot', async () => {
  /** @type {{ event?: string }[]} */
  const logged = []
  const f = fakePool({ fail: { 'SQL 006': 'permission denied for schema public' } })
  const r = await runMigrations(f.pool, { core: ['001', '005'], optional: { food: ['006'], journal: ['010'] }, readSql, log: (l) => logged.push(JSON.parse(l)) })
  assert.deepEqual(r, { food: false, journal: true })
  assert.deepEqual(ran(f.log), ['SQL 001', 'SQL 005', 'SQL 006', 'SQL 010'])
  assert.ok(f.log.includes('ROLLBACK'))
  assert.deepEqual([...f.ledger.keys()], ['001', '005', '010'], '006 is not recorded')
  assert.deepEqual(logged.filter((l) => l.event === 'food_migration_failed'), [{ event: 'food_migration_failed', message: 'permission denied for schema public' }])
})

test('a failing CORE migration still fails the start (ingest cannot run without its tables), and releases the lock', async () => {
  const f = fakePool({ fail: { 'SQL 002': 'boom' } })
  await assert.rejects(runMigrations(f.pool, { core: ['001', '002'], optional: { food: ['006'] }, readSql, log: () => {} }), /boom/)
  assert.deepEqual([...f.ledger.keys()], ['001'])
  assert.equal(f.log.at(-2), `SELECT pg_advisory_unlock($1) [${MIGRATION_LOCK_KEY}]`)
  assert.equal(f.released(), 1)
})

test('every sql/*.sql file is listed exactly once, core and each optional group in numeric order', async () => {
  const { readdir } = await import('node:fs/promises')
  const { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS } = await import('../src/migrations.js')
  const onDisk = (await readdir(new URL('../sql/', import.meta.url))).filter((f) => f.endsWith('.sql')).sort()
  const listed = [...CORE_MIGRATIONS, ...Object.values(OPTIONAL_MIGRATIONS).flat()]
  assert.deepEqual([...listed].sort(), onDisk, 'a new sql/ file must be added to CORE_MIGRATIONS or an OPTIONAL group, or it never runs')
  assert.equal(new Set(listed).size, listed.length, 'a migration is listed twice')
  for (const files of [CORE_MIGRATIONS, ...Object.values(OPTIONAL_MIGRATIONS)]) assert.deepEqual(files, [...files].sort(), 'out of numeric order')
})

test('migrations run without the pool\'s 30 s statement_timeout, which is restored even when a core migration fails', async () => {
  const f = fakePool({ fail: { 'SQL 002': 'boom' } })
  await assert.rejects(runMigrations(f.pool, { core: ['001', '002'], optional: {}, readSql, log: () => {} }), /boom/)
  assert.equal(f.log[0], 'SET statement_timeout = 0')
  assert.equal(f.log.at(-1), 'RESET statement_timeout')
  assert.equal(f.released(), 1)
})

test('the Garmin tables are their own optional group (a failure disables only Garmin), the other groups unchanged', async () => {
  const { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS } = await import('../src/migrations.js')
  assert.deepEqual(OPTIONAL_MIGRATIONS.garmin, ['015_garmin.sql', '022_garmin_tenancy.sql'])
  assert.ok(!CORE_MIGRATIONS.includes('015_garmin.sql'))
  assert.deepEqual(Object.keys(OPTIONAL_MIGRATIONS), ['food', 'settings', 'profile', 'journal', 'documents', 'garmin'])
  const f = fakePool({ fail: { 'SQL 015_garmin.sql': 'boom' } })
  const r = await runMigrations(f.pool, { core: ['001'], optional: { food: ['006'], garmin: ['015_garmin.sql'] }, readSql, log: () => {} })
  assert.deepEqual(r, { food: true, garmin: false })
})

// --- tenancy (sql/016..022): every per-person table has an owner, and a file sits in the group of the tables it alters ---

test('tenancy: every table created by 001-015 gets user_id (NOT NULL via a dropped DEFAULT, FK to app_user), in a file of its own group', async () => {
  const { readFile } = await import('node:fs/promises')
  const { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS } = await import('../src/migrations.js')
  const sqlOf = (/** @type {string} */ f) => readFile(new URL(`../sql/${f}`, import.meta.url), 'utf8')
  const groups = { core: CORE_MIGRATIONS, ...OPTIONAL_MIGRATIONS }
  const isTenancy = (/** @type {string} */ f) => /^(01[6-9]|02\d)_/.test(f)
  /** table -> group, from the CREATE TABLEs of the pre-tenancy files */
  /** @type {Map<string, string>} */
  const owner = new Map()
  /** group -> the tables its tenancy files alter */
  /** @type {Map<string, Set<string>>} */
  const altered = new Map()
  /** @type {Map<string, string>} */
  const alteredBy = new Map()
  for (const [group, files] of Object.entries(groups)) {
    for (const f of files) {
      const sql = await sqlOf(f)
      if (!isTenancy(f)) {
        for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) owner.set(m[1], group)
        continue
      }
      for (const m of sql.matchAll(/ALTER TABLE (\w+) ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user \(id\);/g)) {
        altered.set(group, (altered.get(group) ?? new Set()).add(m[1]))
        alteredBy.set(m[1], f)
        assert.match(sql, new RegExp(`ALTER TABLE ${m[1]} ALTER COLUMN user_id DROP DEFAULT;`), `${f}: ${m[1]} keeps no default (an insert without a user must fail)`)
      }
    }
  }
  assert.ok(owner.size >= 18, [...owner.keys()].join(', '))
  const tenancyCore = await sqlOf('016_tenancy_core.sql')
  assert.match(tenancyCore, /CREATE TABLE app_user \(/)
  assert.match(tenancyCore, /INSERT INTO app_user \(id, username\) VALUES \(1, '\w+'\)/, 'user 1 owns the existing data')
  for (const [table, group] of owner) {
    assert.ok(alteredBy.has(table), `${table} has no user_id: add it in a tenancy file of the ${group} group`)
    assert.ok(altered.get(group)?.has(table), `${table} (created in the ${group} group) is altered by ${alteredBy.get(table)}, which is listed in another group`)
  }
  assert.deepEqual([...alteredBy.keys()].filter((t) => !owner.has(t)), [], 'a tenancy file alters a table no earlier file creates')
})

test('tenancy: the singleton tables lose their id and are keyed by user_id; keys that named only the old id are re-scoped', async () => {
  const { readFile } = await import('node:fs/promises')
  const all = (await Promise.all(['016_tenancy_core.sql', '017_food_tenancy.sql', '018_settings_tenancy.sql', '019_profile_tenancy.sql', '020_journal_tenancy.sql', '021_documents_tenancy.sql', '022_garmin_tenancy.sql']
    .map((f) => readFile(new URL(`../sql/${f}`, import.meta.url), 'utf8')))).join('\n')
  for (const t of ['strava_sync_state', 'sync_status', 'strava_token', 'strava_athlete', 'app_settings', 'journal_settings', 'app_profile', 'garmin_sync_state']) {
    assert.match(all, new RegExp(`ALTER TABLE ${t} DROP COLUMN id;\\s+ALTER TABLE ${t} ADD PRIMARY KEY \\(user_id\\);`), `${t} is one row per user`)
  }
  for (const key of ['strava_activity ADD PRIMARY KEY \\(user_id, id\\)', 'strava_activity_hr ADD PRIMARY KEY \\(user_id, activity_id\\)', 'journal_day ADD PRIMARY KEY \\(user_id, date\\)',
    'app_document ADD PRIMARY KEY \\(user_id, kind\\)', 'garmin_activity ADD PRIMARY KEY \\(user_id, id\\)', 'garmin_activity_workout ADD PRIMARY KEY \\(user_id, activity_id\\)']) {
    assert.match(all, new RegExp(`ALTER TABLE ${key}`), key)
  }
  assert.match(all, /food_product_user_barcode_uq ON food_product \(user_id, barcode\) WHERE barcode IS NOT NULL AND NOT archived/)
  assert.match(all, /food_log_user_request_uq ON food_log \(user_id, request_id\) WHERE request_id IS NOT NULL/)
  assert.match(all, /FOREIGN KEY \(user_id, activity_id\) REFERENCES strava_activity \(user_id, id\) ON DELETE CASCADE/)
  assert.match(all, /FOREIGN KEY \(user_id, activity_id\) REFERENCES garmin_activity \(user_id, id\) ON DELETE CASCADE/)
})

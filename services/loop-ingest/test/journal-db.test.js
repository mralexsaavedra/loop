import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createJournalStore } from '../src/journal-db.js'

/** @typedef {import('../src/db.js').QueryResult} QueryResult */
/** @param {(sql: string, values?: readonly unknown[]) => { rows: unknown[] }} [handler] */
function fakePool (handler = () => ({ rows: [] })) {
  /** @type {{ sql: string, values?: readonly unknown[] }[]} */
  const calls = []
  return {
    calls,
    /** @param {string} sql @param {readonly unknown[]} [values] @returns {Promise<QueryResult>} */
    query: async (sql, values) => { calls.push({ sql, values }); return /** @type {QueryResult} */ (handler(sql, values)) }
  }
}

test('migration 010_journal.sql is its own optional group and is idempotent', async () => {
  assert.deepEqual((await import('../src/migrations.js')).OPTIONAL_MIGRATIONS.journal, ['010_journal.sql', '020_journal_tenancy.sql'])
  const sql = await readFile(fileURLToPath(new URL('../sql/010_journal.sql', import.meta.url)), 'utf8')
  for (const table of ['journal_day', 'journal_settings']) assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`))
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/)
})

test('getDay maps the row (date string, ISO timestamp); a missing day is null', async () => {
  const pool = fakePool(() => ({ rows: [{ date: '2030-01-10', answers: { nap: true }, notes: null, updated_at: new Date('2030-01-10T21:00:00Z') }] }))
  const d = await createJournalStore(pool).getDay(1, '2030-01-10')
  assert.deepEqual(d, { date: '2030-01-10', answers: { nap: true }, notes: null, updatedAt: '2030-01-10T21:00:00.000Z' })
  assert.match(pool.calls[0].sql, /WHERE user_id = \$1 AND date = \$2::date/)
  assert.deepEqual(pool.calls[0].values, [1, '2030-01-10'], 'the user id reaches the SQL')
  assert.equal(await createJournalStore(fakePool()).getDay(1, '2030-01-10'), null)
})

test('putDay is a parameterized upsert on (user, date); answers sent as JSON text', async () => {
  const pool = fakePool(() => ({ rows: [{ date: '2030-01-10', answers: { alcohol: 1 }, notes: "O'Brien", updated_at: null }] }))
  await createJournalStore(pool).putDay(1, { date: '2030-01-10', answers: { alcohol: 1 }, notes: "O'Brien" })
  assert.match(pool.calls[0].sql, /ON CONFLICT \(user_id, date\) DO UPDATE/)
  assert.doesNotMatch(pool.calls[0].sql, /O'Brien/)
  assert.deepEqual(pool.calls[0].values, [1, '2030-01-10', '{"alcohol":1}', "O'Brien"])
})

test('disabled list: none without a row; setDisabled upserts the one row', async () => {
  assert.deepEqual(await createJournalStore(fakePool()).getDisabled(1), [])
  const pool = fakePool(() => ({ rows: [{ disabled: ['nap'] }] }))
  assert.deepEqual(await createJournalStore(pool).setDisabled(1, ['nap']), ['nap'])
  assert.match(pool.calls[0].sql, /ON CONFLICT \(user_id\) DO UPDATE/)
  assert.deepEqual(pool.calls[0].values, [1, ['nap']])
})

test('listRange / deleteDay / getDisabled scope their SQL by the user id', async () => {
  const pool = fakePool()
  const store = createJournalStore(pool)
  await store.listRange(1, '2030-01-01', '2030-01-31')
  await store.deleteDay(1, '2030-01-10')
  await store.getDisabled(1)
  assert.match(pool.calls[0].sql, /WHERE user_id = \$1 AND date BETWEEN \$2::date AND \$3::date/)
  assert.deepEqual(pool.calls[0].values, [1, '2030-01-01', '2030-01-31'])
  assert.match(pool.calls[1].sql, /DELETE FROM journal_day WHERE user_id = \$1 AND date = \$2::date/)
  assert.deepEqual(pool.calls[1].values, [1, '2030-01-10'])
  assert.match(pool.calls[2].sql, /FROM journal_settings WHERE user_id = \$1/)
  assert.deepEqual(pool.calls[2].values, [1])
})

test('every journal store method refuses a missing or invalid user id before any query (no default user)', async () => {
  const pool = fakePool()
  const store = createJournalStore(pool)
  for (const bad of [undefined, null, 0, -1, 1.5, '1']) {
    for (const call of [
      () => store.getDay(/** @type {any} */ (bad), '2030-01-10'), () => store.putDay(/** @type {any} */ (bad), { date: '2030-01-10', answers: {}, notes: null }),
      () => store.deleteDay(/** @type {any} */ (bad), '2030-01-10'), () => store.listRange(/** @type {any} */ (bad), '2030-01-01', '2030-01-02'),
      () => store.getDisabled(/** @type {any} */ (bad)), () => store.setDisabled(/** @type {any} */ (bad), [])
    ]) await assert.rejects(call, TypeError, String(bad))
  }
  assert.deepEqual(pool.calls, [], 'nothing reached the database')
})

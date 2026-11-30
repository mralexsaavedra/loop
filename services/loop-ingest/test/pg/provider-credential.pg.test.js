/**
 * T5, providers per user, on a real Postgres with the real migrations (sql/025_provider_credential.sql): the upgrade of an
 * install that ran 001-024 with env-only credentials (nothing changes for it), the credential store (one row per
 * user and provider, every statement scoped by user, cascade on user delete, the table's own CHECKs) and the sync registry
 * over real rows: two users each pull with THEIR OWN credentials, a user with none gets "not configured". Skips without
 * TEST_DATABASE_URL.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS, runMigrations } from '../../src/migrations.js'
import { createProviderCredentialStore } from '../../src/provider-credentials-db.js'
import { createTokenStore, upsertActivities } from '../../src/strava-db.js'
import { createProviderSyncs } from '../../src/provider-sync.js'

const quiet = () => {}
const readSql = (/** @type {string} */ f) => readFile(new URL(`../../sql/${f}`, import.meta.url), 'utf8')

/** @typedef {import('../../src/db.js').Pool} Pool @typedef {Awaited<ReturnType<typeof freshDatabase>>} FreshDb */
/** @param {(pool: Pool, db: FreshDb) => Promise<void>} fn */
async function withDb (fn) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try { await fn(pool, db) } finally { await pool.end(); await db.drop() }
}

test('upgrade: an install that ran 001-024 with env-only credentials gains an empty provider_credential and keeps everything; a second boot runs nothing', { skip }, () => withDb(async (pool) => {
  await runMigrations(pool, { core: CORE_MIGRATIONS.filter((f) => f !== '025_provider_credential.sql'), optional: OPTIONAL_MIGRATIONS, readSql, log: quiet })
  assert.equal((await pool.query("SELECT to_regclass('provider_credential') IS NOT NULL AS has")).rows[0].has, false)
  await createTokenStore(pool, 1).save('rotated-refresh-token')
  await upsertActivities(pool, 1, [{ id: 7, id_str: '7', start_date_local: '2030-01-01T10:00:00', sport_type: 'Ride', name: 'x' }])
  /** @type {string[]} */
  const events = []
  await migrate(pool, (l) => events.push(JSON.parse(l).file))
  assert.deepEqual(events, ['025_provider_credential.sql'], 'only the new file ran')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM provider_credential')).rows[0].n, 0)
  assert.equal(await createTokenStore(pool, 1).load(), 'rotated-refresh-token')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM strava_activity WHERE user_id = 1')).rows[0].n, 1)
  // env-only: the owner's sync is built from the environment exactly as before, with no row in the table
  const syncs = createProviderSyncs({ pool, env: { STRAVA_CLIENT_ID: 'env-id', STRAVA_CLIENT_SECRET: 'env-secret', STRAVA_REFRESH_TOKEN: 'env-refresh' }, ownerId: 1, statusFor: () => null, log: quiet })
  assert.ok(await syncs.strava.get(1), 'the owner still has Strava from the env')
  assert.equal(await syncs.strava.get(2), null, 'another user never does')
  /** @type {string[]} */
  const again = []
  await migrate(pool, (l) => again.push(l))
  assert.deepEqual(again, [])
}))

test('the store: one row per user and provider, scoped by user, replaced in place, removed, cascaded; the CHECKs hold', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  await pool.query("INSERT INTO app_user (username) VALUES ('andrea'), ('dad')")
  const store = createProviderCredentialStore(pool)
  assert.equal(await store.get(2, 'strava'), null)
  await store.setStrava(2, { clientId: 'a-id', clientSecret: 'a-secret' })
  await store.setStrava(3, { clientId: 'd-id', clientSecret: 'd-secret' })
  await store.setGarmin(2, { apiKey: 'a-key', expires: '2031-02-03' })
  const a = await store.get(2, 'strava')
  assert.deepEqual([a?.provider, a && 'clientId' in a ? [a.clientId, a.clientSecret] : null], ['strava', ['a-id', 'a-secret']])
  const d = await store.get(3, 'strava')
  assert.equal(d && 'clientId' in d ? d.clientId : null, 'd-id', 'each user reads only their own row')
  const g = await store.get(2, 'garmin')
  assert.deepEqual(g && 'apiKey' in g ? [g.apiKey, g.expires] : null, ['a-key', '2031-02-03'])
  assert.equal(await store.get(3, 'garmin'), null)
  assert.deepEqual(await store.listUsers('strava'), [2, 3])
  assert.deepEqual(await store.listUsers('garmin'), [2])
  // a rewrite replaces the row and changes its version (how a running server notices it)
  const before = a?.version
  await store.setStrava(2, { clientId: 'a-id-2', clientSecret: 'a-secret-2' })
  const after = await store.get(2, 'strava')
  assert.notEqual(after?.version, before)
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM provider_credential WHERE user_id = 2 AND provider = 'strava'")).rows[0].n, 1)
  // removing user 2's row never touches user 3's
  assert.equal(await store.remove(2, 'strava'), true)
  assert.equal(await store.remove(2, 'strava'), false)
  assert.equal((await store.get(3, 'strava'))?.provider, 'strava')
  // the table's own CHECKs: a Strava row without its secret, a Garmin row with a client id, a bad provider
  await assert.rejects(() => pool.query("INSERT INTO provider_credential (user_id, provider, client_id) VALUES (2, 'strava', 'x')"), /check/i)
  await assert.rejects(() => pool.query("INSERT INTO provider_credential (user_id, provider, api_key, client_id) VALUES (3, 'garmin', 'k', 'x')"), /check/i)
  await assert.rejects(() => pool.query("INSERT INTO provider_credential (user_id, provider, api_key) VALUES (3, 'fitbit', 'k')"), /check/i)
  await assert.rejects(() => store.get(0, 'strava'), /user id/)
  await assert.rejects(() => store.get(2, /** @type {any} */ ('fitbit')), /provider/)
  // deleting the user deletes their credentials
  await pool.query('DELETE FROM app_user WHERE id = 2')
  assert.deepEqual(await store.listUsers('garmin'), [])
}))

/** A fake Strava: every token request is recorded with whose app it was; the activity list answers one activity per client. */
function fakeStrava () {
  /** @type {{ clientId: string, refreshToken: string | undefined, grant: string }[]} */
  const tokenCalls = []
  /** @type {string[]} */
  const listAuth = []
  const reply = (/** @type {number} */ status, /** @type {unknown} */ body) => /** @type {Response} */ (/** @type {unknown} */ ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }))
  const fetchImpl = /** @type {typeof fetch} */ (/** @type {unknown} */ (async (/** @type {string | URL} */ url, /** @type {RequestInit} */ init = {}) => {
    const u = new URL(String(url))
    if (u.pathname === '/oauth/token') {
      const b = JSON.parse(String(init.body))
      tokenCalls.push({ clientId: b.client_id, refreshToken: b.refresh_token, grant: b.grant_type })
      return b.grant_type === 'authorization_code'
        ? reply(200, { refresh_token: `first-refresh-${b.client_id}`, scope: 'read', athlete: { firstname: 'A' } })
        : reply(200, { access_token: `acc-${b.client_id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `rotated-${b.client_id}` })
    }
    if (u.pathname === '/api/v3/athlete/activities') {
      const auth = String(/** @type {Record<string, string>} */ (init.headers).authorization)
      listAuth.push(auth)
      const id = auth.replace('Bearer acc-', '')
      return reply(200, u.searchParams.get('page') === '1' ? [{ id: Number(id), id_str: id, start_date_local: '2030-02-01T10:00:00', sport_type: 'Ride', name: `ride of ${id}` }] : [])
    }
    return reply(404, {})
  }))
  return { tokenCalls, listAuth, fetchImpl }
}

test('over real rows: the CLI connects two users, each pulls with THEIR OWN app into THEIR OWN rows, a user with none is "not configured", --remove ends one user only', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const { Readable, Writable } = await import('node:stream')
  const { run } = await import('../../scripts/user.js')
  const { createAuthStore } = await import('../../src/auth-db.js')
  const auth = createAuthStore(pool)
  await auth.addUser('andrea')
  await auth.addUser('dad')
  await auth.addUser('guest')
  const strava = fakeStrava()
  /** @param {string[]} argv @param {string} input */
  async function cli (argv, input) {
    /** @type {string[]} */
    const chunks = []
    const sink = () => new Writable({ write (c, _e, cb) { chunks.push(String(c)); cb() } })
    const code = await run(argv, { pool, stdin: Readable.from([input]), stdout: sink(), stderr: sink(), fetchImpl: strava.fetchImpl })
    return { code, text: chunks.join('') }
  }
  const a = await cli(['strava', 'andrea', '--client-id', '111'], 'secret-of-andrea\ncode-of-andrea')
  const d = await cli(['strava', 'dad', '--client-id', '222'], 'secret-of-dad\nhttp://localhost/exchange_token?state=&code=code-of-dad&scope=read')
  assert.deepEqual([a.code, d.code], [0, 0], a.text + d.text)
  for (const secret of ['secret-of-andrea', 'code-of-andrea', 'first-refresh-111', 'secret-of-dad', 'code-of-dad', 'first-refresh-222']) assert.ok(!(a.text + d.text).includes(secret), secret)
  assert.deepEqual(strava.tokenCalls.map((c) => [c.clientId, c.grant]), [['111', 'authorization_code'], ['222', 'authorization_code']])
  const store = createProviderCredentialStore(pool)
  assert.equal(await createTokenStore(pool, 2).load(), 'first-refresh-111')
  assert.equal(await createTokenStore(pool, 3).load(), 'first-refresh-222')

  const syncs = createProviderSyncs({ pool, env: {}, ownerId: 1, statusFor: () => null, fetchImpl: strava.fetchImpl, log: quiet })
  for (const user of [2, 3]) await (await syncs.strava.get(user))?.runOnce()
  assert.equal(await syncs.strava.get(4), null, 'a user with no credentials is "not configured"')
  assert.equal(await syncs.strava.get(1), null, 'the owner has no env here: no Strava either')
  assert.deepEqual(strava.tokenCalls.slice(2).map((c) => [c.clientId, c.refreshToken, c.grant]), [['111', 'first-refresh-111', 'refresh_token'], ['222', 'first-refresh-222', 'refresh_token']])
  assert.deepEqual(strava.listAuth.slice(0, 2), ['Bearer acc-111', 'Bearer acc-222'])
  // each user's activity landed in their own rows, and their rotated token in their own row
  const rows = (await pool.query('SELECT user_id, name FROM strava_activity ORDER BY user_id')).rows.map((r) => [Number(r.user_id), r.name])
  assert.deepEqual(rows, [[2, 'ride of 111'], [3, 'ride of 222']])
  assert.equal(await createTokenStore(pool, 2).load(), 'rotated-111')
  assert.equal(await createTokenStore(pool, 3).load(), 'rotated-222')
  assert.deepEqual(await syncs.strava.users(), [2, 3])

  // --remove: andrea's app AND her stored token go; dad's stay, and her sync object is gone on the next look
  const gone = await cli(['strava', 'andrea', '--remove'], '')
  assert.equal(gone.code, 0)
  assert.equal(await syncs.strava.get(2), null)
  assert.equal(await createTokenStore(pool, 2).load(), null)
  assert.equal((await store.get(3, 'strava'))?.provider, 'strava')
  assert.equal(await createTokenStore(pool, 3).load(), 'rotated-222')
  // Garmin over real rows: a key with an expiry for one user, none for the other
  assert.equal((await cli(['garmin', 'dad', '--expires', '2031-06-30'], 'dads-garmin-key')).code, 0)
  const g = await store.get(3, 'garmin')
  assert.deepEqual(g && 'apiKey' in g ? [g.apiKey, g.expires] : null, ['dads-garmin-key', '2031-06-30'])
  assert.equal(await store.get(2, 'garmin'), null)
  assert.deepEqual(await syncs.providersOf(3), { strava: true, garmin: true, garminKeyExpires: '2031-06-30' })
  assert.deepEqual(await syncs.providersOf(2), { strava: false, garmin: false, garminKeyExpires: null })
}))

test('the env-only owner keeps working over real rows: a stored token wins as before, the env refresh token is the fallback, and a row for another user changes nothing for them', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  await pool.query("INSERT INTO app_user (username) VALUES ('andrea')")
  const strava = fakeStrava()
  const env = { STRAVA_CLIENT_ID: '999', STRAVA_CLIENT_SECRET: 'env-secret', STRAVA_REFRESH_TOKEN: 'env-refresh' }
  const syncs = createProviderSyncs({ pool, env, ownerId: 1, statusFor: () => null, fetchImpl: strava.fetchImpl, log: quiet })
  await createProviderCredentialStore(pool).setStrava(2, { clientId: '111', clientSecret: 's' })
  await createTokenStore(pool, 2).save('andrea-refresh')
  await (await syncs.strava.get(1))?.runOnce()
  await (await syncs.strava.get(2))?.runOnce()
  assert.deepEqual(strava.tokenCalls.map((c) => [c.clientId, c.refreshToken]), [['999', 'env-refresh'], ['111', 'andrea-refresh']])
  assert.deepEqual(await syncs.strava.users(), [1, 2])
  assert.equal(await createTokenStore(pool, 1).load(), 'rotated-999')
  assert.equal(await createTokenStore(pool, 2).load(), 'rotated-111')
}))

test('strava connect is ONE transaction: when the credential row cannot be written, the refresh token write is undone (the previous token stays), the CLI exits 1 with one line, and a retry stores both', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const { Readable, Writable } = await import('node:stream')
  const { run } = await import('../../scripts/user.js')
  const { createAuthStore } = await import('../../src/auth-db.js')
  await createAuthStore(pool).addUser('andrea')
  await createTokenStore(pool, 2).save('previous-token')
  // the second write fails for real: a trigger refuses every credential insert
  await pool.query("CREATE FUNCTION refuse_credential() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$ LANGUAGE plpgsql")
  await pool.query('CREATE TRIGGER refuse_credential BEFORE INSERT ON provider_credential FOR EACH ROW EXECUTE FUNCTION refuse_credential()')
  const strava = fakeStrava()
  /** @param {string} input */
  async function connect (input) {
    /** @type {string[]} */
    const chunks = []
    const sink = () => new Writable({ write (c, _e, cb) { chunks.push(String(c)); cb() } })
    const code = await run(['strava', 'andrea', '--client-id', '111'], { pool, stdin: Readable.from([input]), stdout: sink(), stderr: sink(), fetchImpl: strava.fetchImpl })
    return { code, text: chunks.join('') }
  }
  const failed = await connect('secret-of-andrea\ncode-of-andrea\n')
  assert.equal(failed.code, 1)
  assert.match(failed.text, /nothing changed/)
  for (const secret of ['secret-of-andrea', 'code-of-andrea', 'first-refresh-111']) assert.ok(!failed.text.includes(secret), secret)
  assert.equal(await createTokenStore(pool, 2).load(), 'previous-token', 'the token write was rolled back')
  assert.equal(await createProviderCredentialStore(pool).get(2, 'strava'), null)
  await pool.query('DROP TRIGGER refuse_credential ON provider_credential')
  const ok = await connect('secret-of-andrea\ncode-of-andrea\n')
  assert.equal(ok.code, 0, ok.text)
  assert.equal(await createTokenStore(pool, 2).load(), 'first-refresh-111')
  assert.equal((await createProviderCredentialStore(pool).get(2, 'strava'))?.provider, 'strava')
}))

// The owner's refresh child once a password exists: it reads its OWN food / journal / settings / onboarding through the
// public routes (real createFoodRoutes / createJournalRoutes over per-user in-memory stores, the real login, the real
// run credentials, the real spawner and the sync scripts' own fetchJson), exactly as another user's child does. The
// env token is never an identity on those routes. In open mode the owner's child sees the same answers it always did.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHandler } from '../src/server.js'
import { createAuthService } from '../src/sessions.js'
import { createFoodRoutes } from '../src/food.js'
import { createJournalRoutes } from '../src/journal.js'
import { createBuilder, createRefreshSpawner } from '../src/builder.js'
import { createRunCredentials, withRunCredential } from '../src/run-credentials.js'
import { withMachineToken, newMachineToken } from '../src/machine-tokens.js'
import { createBearerCheck } from '../src/auth.js'
import { userRoots, userBuildDir } from '../../../lib/user-paths.mjs'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

const ENV_TOKEN = 'e'.repeat(48)
const SYNC_COMMON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'lib', 'sync-common.mjs')

/** The four things a refresh pass reads through the LAN layers, as the sync scripts send them (no Authorization of their own:
 * sync-common's fetchJson adds the run credential held in INGEST_TOKEN). */
const READS = [
  ['settings', '/food/settings', 'x-hc-food'],
  ['onboarding', '/food/profile', 'x-hc-food'],
  ['foodlog', '/food/log/summary?from=2030-01-01&to=2030-01-02', 'x-hc-food'],
  ['journal', '/journal/summary?from=2030-01-01&to=2030-01-02', 'x-hc-journal']
]

/** @param {Record<number, { goal: string, day: string }>} data per-user stores */
function stores (data) {
  const food = /** @type {any} */ ({
    getSettings: async (/** @type {number} */ u) => ({ goal: data[u].goal, targetWeightKg: null, locale: null, updatedAt: null }),
    getProfile: async (/** @type {number} */ u) => ({ name: `profile of ${u}` }),
    listLogRange: async (/** @type {number} */ u) => [{ date: '2030-01-01', meal: 'lunch', kcal: u * 100, protein: 1, carbs: 1, fat: 1, marker: data[u].day }]
  })
  const journal = /** @type {any} */ ({
    listRange: async (/** @type {number} */ u) => [{ date: '2030-01-01', answers: { marker: data[u].day }, notes: null }]
  })
  return { food, journal }
}

async function setup (/** @type {{ passwords: boolean }} */ { passwords }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-child-'))
  const store = memoryAuthStore()
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  await store.addUser('andrea')
  if (passwords) { await auth.setPassword('owner', 'owner has a long password'); await auth.setPassword('andrea', 'andrea has a long password') }
  const runCredentials = createRunCredentials()
  // exactly server.js's order: a run credential first, then a machine token, then the session
  const machineToken = newMachineToken()
  const identify = withRunCredential(withMachineToken((/** @type {any} */ req) => auth.identify(req), async (t) => (t === machineToken ? { userId: 2 } : null)), runCredentials)
  const checkBearer = createBearerCheck(ENV_TOKEN, { log: () => {}, resolveRunToken: runCredentials.resolve })
  const { food, journal } = stores({ 1: { goal: 'owner-goal', day: 'owner-day' }, 2: { goal: 'andrea-goal', day: 'andrea-day' } })
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  server.on('request', createHandler({
    token: ENV_TOKEN, checkBearer, maxBodyBytes: 1024, pool: /** @type {any} */ ({}), ping: async () => {},
    insertRawPayload: async () => ({ id: 1, received_at: 'x' }),
    syncStatus: { health: () => ({}) }, stravaEnabled: false, stravaSync: null,
    identify,
    foodRoutes: createFoodRoutes({ store: food, off: /** @type {any} */ ({}), identify, log: () => {} }),
    journalRoutes: createJournalRoutes({ store: journal, identify, log: () => {} }),
    syncRoutes: /** @type {any} */ ({}), handleExport: async () => {}, handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  // the child: the sync scripts' own fetchJson, the same four reads, its answers written for the test
  const script = path.join(dir, 'refresh.mjs')
  fs.writeFileSync(script, `import fs from 'node:fs'
import { fetchJson } from ${JSON.stringify(SYNC_COMMON)}
const out = {}
for (const [name, p, header] of ${JSON.stringify(READS)}) {
  try { out[name] = await fetchJson(process.env.INGEST_URL + p, null, { headers: { [header]: '1', accept: 'application/json' }, redirect: 'error' }) } catch (e) { out[name] = { status: e.status ?? null } }
}
fs.writeFileSync(${JSON.stringify(path.join(dir, 'out.json'))} + '.' + process.argv[3], JSON.stringify({ out, tokenIsEnv: process.env.INGEST_TOKEN === ${JSON.stringify(ENV_TOKEN)} }))
`)
  const base = { dataDir: path.join(dir, 'data'), filesDir: null, siteDir: path.join(dir, 'site') }
  const spawnRefresh = createRefreshSpawner({
    script, env: { PATH: process.env.PATH, INGEST_TOKEN: ENV_TOKEN, HC_SITE_DIR: base.siteDir, HC_DATA_DIR: base.dataDir }, port, log: () => {},
    userEnv: (id) => (id === 1 ? null : { HC_DATA_DIR: userRoots(base, id).dataDir, HC_FILES_DIR: String(userRoots(base, id).filesDir), HC_SITE_DIR: userRoots(base, id).siteDir, HC_BUILD_DIR: userBuildDir(path.join(dir, 'b'), id) }),
    credentials: runCredentials, ownerId: 1
  })
  const builder = createBuilder({ spawnRefresh, ownerId: 1, log: () => {} })
  /** @param {number} seq @param {number} [userId] */
  const run = async (seq, userId) => {
    builder.request(seq, userId)
    await builder.idle()
    return JSON.parse(fs.readFileSync(path.join(dir, `out.json.${seq}`), 'utf8'))
  }
  return { machineToken, run, runCredentials, url: `http://127.0.0.1:${port}`, close: async () => { builder.stop(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('with a password set, user 1\'s child reads its own settings, onboarding, food log and journal through the public routes; user 2\'s child reads only theirs; neither carries the env token', async () => {
  const t = await setup({ passwords: true })
  try {
    const owner = await t.run(1, 1)
    assert.equal(owner.tokenIsEnv, false)
    assert.deepEqual(owner.out.settings, { settings: { goal: 'owner-goal', targetWeightKg: null, locale: null, updatedAt: null } })
    assert.deepEqual(owner.out.onboarding, { profile: { name: 'profile of 1' } })
    assert.equal(owner.out.foodlog.days[0].k, 100)
    assert.deepEqual(owner.out.journal.days, [{ date: '2030-01-01', answers: { marker: 'owner-day' }, notes: null }])
    const ownerUnnamed = await t.run(2) // the owner's build requested without a user (the single-user shape)
    assert.deepEqual(ownerUnnamed.out, owner.out)
    const andrea = await t.run(3, 2)
    assert.equal(andrea.out.settings.settings.goal, 'andrea-goal')
    assert.equal(andrea.out.foodlog.days[0].k, 200)
    assert.equal(andrea.out.journal.days[0].answers.marker, 'andrea-day')
    assert.equal(t.runCredentials.size(), 0)
  } finally { await t.close() }
})

test('open mode (no password): the owner\'s child reads the same answers', async () => {
  const t = await setup({ passwords: false })
  try {
    const owner = await t.run(1, 1)
    assert.equal(owner.out.settings.settings.goal, 'owner-goal')
    assert.equal(owner.out.onboarding.profile.name, 'profile of 1')
    assert.equal(owner.out.foodlog.days[0].k, 100)
    assert.equal(owner.out.journal.days[0].answers.marker, 'owner-day')
  } finally { await t.close() }
})

test('the env token itself is not an identity on the person routes: 401 once a password exists, open mode\'s user 1 before (unchanged)', async () => {
  for (const passwords of [true, false]) {
    const t = await setup({ passwords })
    try {
      const r = await fetch(`${t.url}/food/settings`, { headers: { 'x-hc-food': '1', authorization: `Bearer ${ENV_TOKEN}` } })
      assert.equal(r.status, passwords ? 401 : 200)
      if (!passwords) assert.equal(/** @type {any} */ (await r.json()).settings.goal, 'owner-goal')
    } finally { await t.close() }
  }
})

test('a machine token is its user on the person routes (the coach clone logging food for them): with a login, in open mode, and a refused one is 401 in both', async () => {
  for (const passwords of [true, false]) {
    const t = await setup({ passwords })
    try {
      const get = (/** @type {string} */ token) => fetch(`${t.url}/food/settings`, { headers: { 'x-hc-food': '1', authorization: `Bearer ${token}` } })
      const mine = await get(t.machineToken)
      assert.equal(mine.status, 200)
      assert.equal(/** @type {any} */ (await mine.json()).settings.goal, 'andrea-goal', 'user 2\'s token reads user 2, never the owner')
      // a token that is not issued (or was revoked) is not signed in, also while the install is still in open mode
      assert.equal((await get(newMachineToken())).status, 401)
      // the custom header every person route needs is still required
      assert.equal((await fetch(`${t.url}/food/settings`, { headers: { authorization: `Bearer ${t.machineToken}` } })).status, 403)
    } finally { await t.close() }
  }
})

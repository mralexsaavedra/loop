// The coach client (scripts/connect.mjs, the client mode of scripts/sync-all.mjs) with a NON-DEFAULT user's machine
// token, against the real HTTP routes: it connects, and its mirror holds that user's files and nobody else's.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFilesExportRoutes } from '../src/files-export.js'
import { createBearerCheck } from '../src/auth.js'
import { createHandler } from '../src/server.js'
import { userRoots } from '../../../lib/user-paths.mjs'
import { main as connect } from '../../../scripts/connect.mjs'
import { main as syncAll } from '../../../scripts/sync-all.mjs'

const ENV = 'e'.repeat(40)
const TOK2 = 'hct_' + 'B'.repeat(43)

async function startServer () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-users-'))
  const base = { dataDir: path.join(dir, 'data'), filesDir: null, siteDir: path.join(dir, 'site') }
  for (const id of [1, 2]) {
    const r = userRoots(base, id)
    /** @param {string} rel @param {string} text */
    const put = (rel, text) => { const f = path.join(r.dataDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
    put('extract/weight.csv', `date,value,source\n2030-01-01,${id}0,Scale\n`)
    put('profile/settings.json', `{"goal":"user${id}"}\n`)
    put('foodlog/foodlog-daily.csv', `user${id}\n`)
    const doc = path.join(r.filesDir ?? path.join(r.dataDir, 'files'), 'documents', 'clinical', 'blood.pdf')
    fs.mkdirSync(path.dirname(doc), { recursive: true })
    fs.writeFileSync(doc, `blood of user ${id}`)
    fs.mkdirSync(r.siteDir, { recursive: true })
    fs.writeFileSync(path.join(r.siteDir, 'status.json'), JSON.stringify({ publishedAt: '2030-01-01T00:00:00Z', commit: '1', processedSeq: 5 }))
  }
  const checkBearer = createBearerCheck(ENV, { log: () => {}, resolveToken: async (t) => (t === TOK2 ? { userId: 2 } : null) })
  const server = http.createServer(createHandler({
    token: ENV, checkBearer, maxBodyBytes: 1024, pool: /** @type {any} */ ({}), ping: async () => {}, insertRawPayload: async () => ({ id: 1, received_at: 'x' }),
    syncStatus: { health: () => ({}) }, stravaEnabled: false, stravaSync: null, foodRoutes: { handle: async () => false },
    filesExportRoutes: createFilesExportRoutes({ available: () => true, ...base, rootsFor: (id) => userRoots(base, id), checkBearer, log: () => {} }),
    identify: async () => null, syncRoutes: { handleSync: () => {}, handleStatus: async () => {} }, handleExport: async () => {}, handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  return { dir, url, close: () => new Promise((resolve) => server.close(resolve)) }
}

/** @param {string} url @param {string} token */
async function clientOf (url, token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-users-clone-'))
  const data = path.join(dir, 'loop-data')
  const env = { SYNC_CLIENT_ROOT: dir, HC_DATA_DIR: data, INGEST_ENV_FILE: path.join(dir, 'none.env') }
  /** @type {string[]} */
  const out = []
  const say = (/** @type {string} */ m) => { out.push(m) }
  const code = await connect({ argv: [url], env: { ...env, INGEST_TOKEN: token }, log: say, warn: say, isTTY: false })
  return { dir, data, env, out, code }
}

test('connect saves a non-default user\'s machine token (the probe is answered with THEIR manifest), and npm run sync then mirrors that user\'s files only', async () => {
  const s = await startServer()
  const c = await clientOf(s.url, TOK2)
  try {
    assert.equal(c.code, 0, c.out.join('\n'))
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.data, 'server.json'), 'utf8')), { url: s.url, token: TOK2 })
    /** @type {string[]} */
    const logs = []
    const code = await syncAll({ 'no-refresh': true }, { env: c.env, spawn: () => ({ status: 0 }), log: (m) => logs.push(m), warn: (m) => logs.push(m) })
    assert.equal(code, 0, logs.join('\n'))
    assert.equal(fs.readFileSync(path.join(c.data, 'extract/weight.csv'), 'utf8'), 'date,value,source\n2030-01-01,20,Scale\n')
    assert.equal(fs.readFileSync(path.join(c.data, 'profile/settings.json'), 'utf8'), '{"goal":"user2"}\n')
    assert.equal(fs.readFileSync(path.join(c.data, 'files/documents/clinical/blood.pdf'), 'utf8'), 'blood of user 2')
    const mirrored = fs.readdirSync(c.data, { recursive: true }).map(String).filter((p) => fs.statSync(path.join(c.data, p)).isFile())
    for (const p of mirrored) assert.ok(!fs.readFileSync(path.join(c.data, p), 'utf8').includes('user1') && !/\b10,Scale|user 1/.test(fs.readFileSync(path.join(c.data, p), 'utf8')), `${p} holds nothing of user 1`)
  } finally { await s.close(); fs.rmSync(s.dir, { recursive: true, force: true }); fs.rmSync(c.dir, { recursive: true, force: true }) }
})

test('connect and the mirror with the OWNER\'s env token still work and mirror the owner\'s files (unchanged)', async () => {
  const s = await startServer()
  const c = await clientOf(s.url, ENV)
  try {
    assert.equal(c.code, 0, c.out.join('\n'))
    const code = await syncAll({ 'no-refresh': true }, { env: c.env, spawn: () => ({ status: 0 }), log: () => {}, warn: () => {} })
    assert.equal(code, 0)
    assert.equal(fs.readFileSync(path.join(c.data, 'profile/settings.json'), 'utf8'), '{"goal":"user1"}\n')
    assert.equal(fs.readFileSync(path.join(c.data, 'files/documents/clinical/blood.pdf'), 'utf8'), 'blood of user 1')
  } finally { await s.close(); fs.rmSync(s.dir, { recursive: true, force: true }); fs.rmSync(c.dir, { recursive: true, force: true }) }
})

test('a revoked or unknown user token is refused by connect (401) and saves nothing', async () => {
  const s = await startServer()
  const c = await clientOf(s.url, 'hct_' + 'Q'.repeat(43))
  try {
    assert.equal(c.code, 1)
    assert.match(c.out.join('\n'), /refused the token \(HTTP 401\)/)
    assert.equal(fs.existsSync(path.join(c.data, 'server.json')), false)
  } finally { await s.close(); fs.rmSync(s.dir, { recursive: true, force: true }); fs.rmSync(c.dir, { recursive: true, force: true }) }
})

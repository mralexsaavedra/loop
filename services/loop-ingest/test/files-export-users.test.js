// /export/files and /export/file per token user (files-export.js `rootsFor`): each user's token sees only their own data
// root and files folder; user 1's export never reaches the reserved users/ tree; traversal is refused per user.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFilesExportRoutes, EXPORT_DIRS } from '../src/files-export.js'
import { createBearerCheck } from '../src/auth.js'
import { createHandler } from '../src/server.js'
import { userRoots, isReservedRootName } from '../../../lib/user-paths.mjs'

const ENV = 'e'.repeat(40)
const TOK2 = 'hct_' + 'B'.repeat(43)
const TOK3 = 'hct_' + 'C'.repeat(43)
const TOKEN_USERS = /** @type {Record<string, number>} */ ({ [TOK2]: 2, [TOK3]: 3 })

/** One install: user 1 at the roots, users 2 and 3 under users/<id>/, each with a marker file in every allowlisted folder. */
function makeInstall (/** @type {{ filesDir?: boolean }} */ { filesDir = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-export-users-'))
  const base = { dataDir: path.join(dir, 'data'), filesDir: filesDir ? path.join(dir, 'files') : null, siteDir: path.join(dir, 'site') }
  for (const id of [1, 2, 3]) {
    const r = userRoots(base, id)
    const files = r.filesDir ?? path.join(r.dataDir, 'files')
    /** @param {string} root @param {string} rel @param {string} content */
    const put = (root, rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content) }
    put(r.dataDir, 'extract/weight.csv', `user ${id} weight\n`)
    put(r.dataDir, 'profile/settings.json', `{"user":${id}}\n`)
    put(r.dataDir, 'foodlog/foodlog-daily.csv', `user ${id} food\n`)
    put(files, 'documents/clinical/blood.pdf', `user ${id} blood`)
    put(files, 'manuals/edge.pdf', `user ${id} manual`)
    put(files, 'import/export.zip', `user ${id} zip`) // never exported
    put(r.dataDir, 'cache/plan.json', `{"user":${id}}`) // never exported
    fs.mkdirSync(r.siteDir, { recursive: true })
    fs.writeFileSync(path.join(r.siteDir, 'status.json'), JSON.stringify({ publishedAt: '2030-01-01T00:00:00Z', commit: '1', processedSeq: 100 + id }))
  }
  return { dir, base }
}

/** @param {ReturnType<typeof makeInstall>} install @param {{ rootsFor?: boolean, log?: (line: string) => void, beforeOpen?: (abs: string) => void, rootsOf?: (id: number) => any }} [opts] */
async function serve (install, { rootsFor = true, log = () => {}, beforeOpen = undefined, rootsOf = undefined } = {}) {
  const checkBearer = createBearerCheck(ENV, { log: () => {}, resolveToken: async (t) => (TOKEN_USERS[t] ? { userId: TOKEN_USERS[t] } : null) })
  const routes = createFilesExportRoutes({
    available: () => true,
    ...install.base,
    checkBearer,
    log,
    ...(beforeOpen ? { beforeOpen } : {}),
    ...(rootsFor ? { rootsFor: rootsOf ?? ((/** @type {number} */ id) => userRoots(install.base, id)) } : {})
  })
  const server = http.createServer(createHandler({
    token: ENV,
    checkBearer,
    maxBodyBytes: 1024,
    pool: /** @type {any} */ ({}),
    ping: async () => {},
    insertRawPayload: async () => ({ id: 1, received_at: 'x' }),
    syncStatus: { health: () => ({}) },
    stravaEnabled: false,
    stravaSync: null,
    foodRoutes: { handle: async () => false },
    filesExportRoutes: routes,
    identify: async () => null,
    syncRoutes: { handleSync: () => {}, handleStatus: async () => {} },
    handleExport: async () => {}, handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  /** @param {string} p @param {string | null} token */
  const get = async (p, token) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
    const buf = Buffer.from(await res.arrayBuffer())
    return { status: res.status, buf, text: buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) }
  }
  return { get, close: () => new Promise((resolve) => server.close(resolve)) }
}

const paths = (/** @type {{ files: { path: string }[] }} */ m) => m.files.map((f) => f.path)
const EXPECTED = ['extract/weight.csv', 'files/documents/clinical/blood.pdf', 'files/manuals/edge.pdf', 'foodlog/foodlog-daily.csv', 'profile/settings.json']

for (const filesDir of [false, true]) {
  test(`manifest per token user (${filesDir ? 'HC_FILES_DIR set' : 'files/ under the data root'}): the env token = user 1, each database token its own user; nobody sees another's file or site status`, async () => {
    const install = makeInstall({ filesDir })
    const s = await serve(install)
    try {
      for (const [token, id] of /** @type {[string, number][]} */ ([[ENV, 1], [TOK2, 2], [TOK3, 3]])) {
        const r = await s.get('/export/files', token)
        assert.equal(r.status, 200, `user ${id}`)
        const m = r.json()
        assert.deepEqual(paths(m), EXPECTED, `user ${id} lists only its own tree (and never users/…, cache/, import/)`)
        assert.equal(m.site.processedSeq, 100 + id, `user ${id}: their own status.json`)
        for (const p of EXPECTED) {
          const f = await s.get(`/export/file?path=${encodeURIComponent(p)}`, token)
          assert.equal(f.status, 200, `${id} ${p}`)
          assert.match(f.text, new RegExp(`user ${id}\\b|"user":${id}`), `user ${id} gets user ${id}'s bytes for ${p}`)
          assert.ok(!f.text.includes(`user ${id === 1 ? 2 : 1}`), `no other user's bytes in ${p}`)
        }
      }
    } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
  })
}

test('traversal: .., absolute, users/<id>/… from any user, symlinks and encoded variants are refused; the other user\'s file never comes back', async () => {
  const install = makeInstall()
  const s = await serve(install)
  try {
    const attempts = [
      'users/2/extract/weight.csv', 'users/1/extract/weight.csv', 'extract/../users/2/extract/weight.csv', '../data/extract/weight.csv',
      '/etc/passwd', `${install.base.dataDir}/extract/weight.csv`, 'extract/./weight.csv', 'extract//weight.csv', 'extract\\weight.csv', 'files/users/2/documents/clinical/blood.pdf',
      'files/documents/../../users/2/files/documents/clinical/blood.pdf', 'files/documents/users/2/clinical/blood.pdf', 'cache/plan.json', 'files/import/export.zip'
    ]
    for (const token of [ENV, TOK2, TOK3]) {
      for (const p of attempts) {
        const r = await s.get(`/export/file?path=${encodeURIComponent(p)}`, token)
        assert.ok([400, 404].includes(r.status), `${p}: ${r.status}`)
        assert.ok(!/user [123] (weight|blood)/.test(r.text), p)
      }
    }
    // a symlink planted inside a user's tree toward another user's file is never listed nor served
    const link = path.join(userRoots(install.base, 2).dataDir, 'extract', 'link.csv')
    fs.symlinkSync(path.join(install.base.dataDir, 'extract', 'weight.csv'), link)
    const folderLink = path.join(userRoots(install.base, 3).dataDir, 'profile', 'ownerdir')
    fs.symlinkSync(path.join(install.base.dataDir, 'profile'), folderLink)
    for (const [token, p] of /** @type {[string, string][]} */ ([[TOK2, 'extract/link.csv'], [TOK3, 'profile/ownerdir/settings.json']])) {
      assert.equal((await s.get(`/export/file?path=${encodeURIComponent(p)}`, token)).status, 404, p)
    }
    assert.deepEqual(paths((await s.get('/export/files', TOK2)).json()), EXPECTED)
    assert.deepEqual(paths((await s.get('/export/files', TOK3)).json()), EXPECTED)
  } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
})

test('user 1\'s export never reaches the reserved users/ tree, even when it holds allowlisted-looking folders', async () => {
  const install = makeInstall({ filesDir: true })
  const s = await serve(install)
  try {
    assert.ok(EXPORT_DIRS.every((d) => !isReservedRootName(d.split('/')[0])), 'the allowlist never names the reserved folder')
    const m = (await s.get('/export/files', ENV)).json()
    assert.ok(m.files.every((/** @type {{ path: string }} */ f) => !f.path.includes('users')), JSON.stringify(paths(m)))
    assert.equal((await s.get(`/export/file?path=${encodeURIComponent('users/2/extract/weight.csv')}`, ENV)).status, 404)
    assert.equal((await s.get(`/export/file?path=${encodeURIComponent('files/users/2/manuals/edge.pdf')}`, ENV)).status, 404)
  } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
})

test('no token, a wrong token and a revoked-looking token are 401 and touch no file; a user with no tree gets an empty manifest, not another\'s', async () => {
  const install = makeInstall()
  const s = await serve(install)
  try {
    assert.equal((await s.get('/export/files', null)).status, 401)
    assert.equal((await s.get('/export/files', 'hct_' + 'Z'.repeat(43))).status, 401)
    // user 3's tree removed: an empty manifest (their site status 0), never user 1's files
    fs.rmSync(userRoots(install.base, 3).dataDir, { recursive: true, force: true })
    fs.rmSync(userRoots(install.base, 3).filesDir ?? '', { recursive: true, force: true })
    fs.rmSync(userRoots(install.base, 3).siteDir, { recursive: true, force: true })
    const r = await s.get('/export/files', TOK3)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json(), { files: [], site: { processedSeq: 0, error: null, errorSeq: null } })
  } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
})

test('without rootsFor (the single-root shape) another user\'s token is still refused 403 user_scope_unsupported, the owner\'s works as before', async () => {
  const install = makeInstall()
  const s = await serve(install, { rootsFor: false })
  try {
    const own = await s.get('/export/files', ENV)
    assert.equal(own.status, 200)
    assert.deepEqual(paths(own.json()), EXPECTED)
    const other = await s.get('/export/files', TOK2)
    assert.equal(other.status, 403)
    assert.deepEqual(other.json(), { error: 'user_scope_unsupported' })
    assert.equal((await s.get(`/export/file?path=${encodeURIComponent('extract/weight.csv')}`, TOK2)).status, 403)
  } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
})

test('the file export log lines name the user for every user but the owner, whose lines are what they always were', async () => {
  const install = makeInstall()
  /** @type {string[]} */
  const lines = []
  const swapped = new Set()
  const s = await serve(install, {
    log: (l) => lines.push(l),
    // a file swapped for a symlink between the walk and the open: skipped with ELOOP, once per user
    beforeOpen: (abs) => { if (abs.endsWith('weight.csv') && !fs.lstatSync(abs).isSymbolicLink() && !swapped.has(abs)) { swapped.add(abs); fs.rmSync(abs); fs.symlinkSync('/etc/hostname', abs) } },
    // user 3's roots cannot be resolved: the error line
    rootsOf: (id) => { if (id === 3) throw Object.assign(new Error('boom'), { code: 'EBOOM' }); return userRoots(install.base, id) }
  })
  try {
    const at = () => { const n = lines.length; return () => lines.slice(n).map((l) => JSON.parse(l)) }
    let seen = at()
    assert.equal((await s.get('/export/files', ENV)).status, 200)
    const owner = seen()
    assert.deepEqual(owner.map((l) => l.event), ['export_file_skipped', 'export_files'])
    assert.deepEqual(Object.keys(owner[0]), ['event', 'code', 'count'], 'the owner\'s skipped line is what it was')
    assert.deepEqual(Object.keys(owner[1]), ['event', 'count', 'bytes'], 'the owner\'s export_files line is what it was')
    seen = at()
    assert.equal((await s.get('/export/files', TOK2)).status, 200)
    const two = seen()
    assert.deepEqual(two.map((l) => [l.event, l.user]), [['export_file_skipped', 2], ['export_files', 2]])
    seen = at()
    assert.equal((await s.get('/export/file?path=profile%2Fsettings.json', ENV)).status, 200)
    assert.deepEqual(Object.keys(seen()[0]), ['event', 'bytes'], 'the owner\'s export_file line is what it was')
    seen = at()
    assert.equal((await s.get('/export/file?path=profile%2Fsettings.json', TOK2)).status, 200)
    assert.equal(seen()[0].user, 2)
    seen = at()
    assert.equal((await s.get('/export/files', TOK3)).status, 500)
    assert.deepEqual(seen(), [{ event: 'export_files_error', code: 'EBOOM', user: 3 }])
    assert.ok(lines.every((l) => !l.includes('weight') && !l.includes('hct_')), 'still no path, no token')
  } finally { await s.close(); fs.rmSync(install.dir, { recursive: true, force: true }) }
})

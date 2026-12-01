/**
 * T4b, the service side: each person is served only their own page. loop-web's nginx proxies the page requests here
 * (GET /site, the path in X-HC-Site-Path) and obeys the answer, an X-Accel-Redirect to an internal location over the
 * static site tree. Everything below goes through the HTTP handler (src/site-routes.js) over the in-memory auth
 * store with real sessions: the status, the redirect target, the headers and the fact that the service itself never
 * sends a page of anybody's.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAuthService } from '../src/sessions.js'
import { createSiteRoutes, createSiteMarker, OPEN_MARKER, SIGNIN_FILE, classifySitePath } from '../src/site-routes.js'
import { createHandler } from '../src/server.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

const PW = { owner: 'owner has a long password', andrea: 'andrea has a long password' }

/** A site dir with the owner's page, andrea's page (when `built`) and the sign-in page (when `signin`). */
function siteDir ({ built = true, signin = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-site-'))
  fs.writeFileSync(path.join(dir, 'index.html'), '<html>OWNER-SECRET</html>')
  fs.writeFileSync(path.join(dir, 'status.json'), '{}')
  if (signin) fs.writeFileSync(path.join(dir, SIGNIN_FILE), '<html>sign in</html>')
  if (built) {
    fs.mkdirSync(path.join(dir, 'users', '2'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'users', '2', 'index.html'), '<html>ANDREA-SECRET</html>')
  }
  return dir
}

/** @param {{ passwords?: boolean, built?: boolean, signin?: boolean, identifyThrows?: boolean, allowedHosts?: string[] }} [o] */
async function setup ({ passwords = true, built = true, signin = true, identifyThrows = false, allowedHosts = [] } = {}) {
  const store = memoryAuthStore()
  const clock = { t: Date.parse('2030-01-10T12:00:00Z') }
  const auth = createAuthService({ store, now: () => clock.t, log: () => {}, params: FAST_SCRYPT, openCacheMs: 0 })
  await store.addUser('andrea')
  if (passwords) for (const [name, pw] of Object.entries(PW)) await auth.setPassword(name, pw)
  const dir = siteDir({ built, signin })
  /** @type {number[]} */
  const builds = []
  /** @type {string[]} */
  const logs = []
  const routes = createSiteRoutes({
    identify: identifyThrows ? async () => { throw new Error('db down') } : (req) => auth.identify(req),
    siteDir: dir,
    requestBuild: (userId) => { builds.push(userId) },
    allowedHosts,
    now: () => clock.t,
    log: (l) => logs.push(l)
  })
  const server = http.createServer(async (req, res) => {
    const url = new URL(/** @type {string} */ (req.url), 'http://localhost')
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end('outer') }
  })
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  /** @param {string | undefined} sitePath @param {{ cookie?: string, method?: string, headers?: Record<string, string | undefined>, urlPath?: string }} [o] */
  function ask (sitePath, { cookie, method = 'GET', headers = {}, urlPath = '/site' } = {}) {
    /** @type {Record<string, string>} */
    const h = { host: 'loop-ingest', 'x-hc-site': '1' }
    if (sitePath !== undefined) h['x-hc-site-path'] = sitePath
    if (cookie) h.cookie = cookie
    for (const [k, v] of Object.entries(headers)) { if (v === undefined) delete h[k]; else h[k] = v }
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve(/** @type {{ status: number, headers: http.IncomingHttpHeaders, text: string }} */ ({ status: res.statusCode, headers: res.headers, text })))
      })
      req.on('error', reject)
      req.end()
    })
  }
  /** The cookie of a fresh session. @param {string} name */
  async function session (name) {
    const s = await auth.login(name, /** @type {Record<string, string>} */ (PW)[name])
    return `hc_session=${/** @type {{ token: string }} */ (s).token}`
  }
  return { ask, session, store, auth, dir, builds, logs, clock, close: () => new Promise((resolve) => server.close(resolve)) }
}

const redirect = (/** @type {{ headers: http.IncomingHttpHeaders }} */ r) => r.headers['x-accel-redirect']

test('open mode: every page file goes to the owner\'s internal path; the service sends no body and no cache or type header of its own', async () => {
  const t = await setup({ passwords: false })
  try {
    const want = { '/': '/_open/index.html', '/index.html': '/_open/index.html', '/status.json': '/_open/status.json', '/manuales/ficha-1.pdf': '/_open/manuales/ficha-1.pdf' }
    for (const [asked, target] of Object.entries(want)) {
      const r = await t.ask(asked)
      assert.equal(r.status, 200, asked)
      assert.equal(redirect(r), target, asked)
      assert.equal(r.text, '', `${asked}: no body`)
      assert.equal(r.headers['cache-control'], undefined, 'caching is nginx\'s: the internal location sets it')
      assert.equal(r.headers['content-type'], undefined)
    }
    const head = await t.ask('/', { method: 'HEAD' })
    assert.equal(redirect(head), '/_open/index.html')
  } finally { await t.close() }
})

test('open mode: a session cookie, junk or not, changes nothing (as before login existed)', async () => {
  const t = await setup({ passwords: false })
  try {
    for (const cookie of ['hc_session=' + 'A'.repeat(43), 'hc_session=junk', undefined]) assert.equal(redirect(await t.ask('/', { cookie })), '/_open/index.html')
  } finally { await t.close() }
})

test('login required, no session: the page request gets the sign-in page; status.json and a manual are 401, never the owner\'s', async () => {
  const t = await setup()
  try {
    const expired = await t.session('andrea')
    t.clock.t += 31 * 86_400_000
    for (const cookie of [undefined, 'hc_session=' + 'B'.repeat(43), 'hc_session=junk', 'other=1', expired]) {
      const page = await t.ask('/', { cookie })
      assert.equal(page.status, 200, String(cookie))
      assert.equal(redirect(page), `/_user/${SIGNIN_FILE}`, String(cookie))
      assert.equal((await t.ask('/index.html', { cookie })).headers['x-accel-redirect'], `/_user/${SIGNIN_FILE}`)
      for (const asked of ['/status.json', '/manuales/ficha-1.pdf']) {
        const r = await t.ask(asked, { cookie })
        assert.equal(r.status, 401, `${asked} ${String(cookie)}`)
        assert.equal(redirect(r), undefined)
        assert.doesNotMatch(r.text, /OWNER|ANDREA/)
      }
    }
    assert.deepEqual(t.builds, [], 'a signed-out visitor requests no build')
  } finally { await t.close() }
})

test('login required: each session gets its own tree and only that (owner at the root, andrea under users/2/)', async () => {
  const t = await setup()
  try {
    const owner = await t.session('owner')
    const andrea = await t.session('andrea')
    const rows = [
      ['/', owner, '/_user/index.html'], ['/index.html', owner, '/_user/index.html'], ['/status.json', owner, '/_user/status.json'], ['/manuales/m.pdf', owner, '/_user/manuales/m.pdf'],
      ['/', andrea, '/_user/users/2/index.html'], ['/index.html', andrea, '/_user/users/2/index.html'], ['/status.json', andrea, '/_user/users/2/status.json'], ['/manuales/m.pdf', andrea, '/_user/users/2/manuales/m.pdf']
    ]
    for (const [asked, cookie, target] of rows) {
      const r = await t.ask(asked, { cookie })
      assert.equal(r.status, 200, `${asked} ${target}`)
      assert.equal(redirect(r), target)
      assert.equal(r.text, '')
    }
  } finally { await t.close() }
})

test('path validation: traversal, other users\' trees, double slashes, encodings and unknown files are 404, never a redirect, for every caller', async () => {
  const t = await setup()
  const open = await setup({ passwords: false })
  try {
    const bad = [
      '/..', '/../index.html', '/../../etc/passwd', '/manuales/../index.html', '/manuales/../../index.html', '/%2e%2e/index.html', '/manuales/%2e%2e/a.pdf',
      '/users/1/index.html', '/users/2/index.html', '/users/2/status.json', '/users/2/', '/users', '/users/', '/users/../index.html',
      '//', '//index.html', '/manuales//a.pdf', '/index.html/', '/index.html/x', '/status.json/', '/ index.html',
      '/manuales', '/manuales/', '/manuales/.pdf', '/manuales/a', '/manuales/a.txt', '/manuales/a.pdf/b', '/manuales/a/b.pdf', '/manuales/-a.pdf', '/manuales/a b.pdf',
      '/manuales/' + 'a'.repeat(125) + '.pdf', '/manuales/a.pdf%00', '/index.html?x=1', '/status.json#a',
      '/signin.html', '/signin', '/.hc-open-mode', '/.status.json.1.tmp', '/favicon.ico', '/_open/index.html', '/_user/users/2/index.html', '/INDEX.HTML', 'index.html', '', '\\index.html', '/index.html\\'
    ]
    const callers = [[t, undefined], [t, await t.session('owner')], [t, await t.session('andrea')], [open, undefined]]
    for (const [who, cookie] of /** @type {[typeof t, string | undefined][]} */ (callers)) {
      for (const p of bad) {
        const r = await who.ask(p, { cookie })
        assert.equal(r.status, 404, `${JSON.stringify(p)} ${cookie ? 'session' : 'none'}`)
        assert.equal(redirect(r), undefined, JSON.stringify(p))
      }
      const missing = await who.ask(undefined, { cookie })
      assert.equal(missing.status, 404, 'no path header')
      assert.equal(redirect(missing), undefined)
      const twice = await who.ask('/index.html', { cookie, headers: { 'x-hc-site-path': '/index.html, /users/2/index.html' } })
      assert.equal(twice.status, 404)
    }
    for (const p of ['/', '/index.html', '/status.json', '/manuales/a.pdf', '/manuales/A-b_c.1.pdf']) assert.ok(classifySitePath(p), p)
    for (const p of [...bad, '/manuales/a\0.pdf', '/index.html\n', '/\nindex.html']) assert.equal(classifySitePath(p), null, JSON.stringify(p))
  } finally { await t.close(); await open.close() }
})

test('a user whose page is not built yet gets a data-free "being prepared" answer and ONE build request; never the owner\'s page', async () => {
  const t = await setup({ built: false })
  try {
    const andrea = await t.session('andrea')
    for (let i = 0; i < 4; i++) {
      const r = await t.ask('/', { cookie: andrea })
      assert.equal(r.status, 202)
      assert.equal(redirect(r), undefined)
      assert.match(String(r.headers['content-type']), /^text\/html/)
      assert.equal(r.headers['cache-control'], 'no-store')
      assert.match(r.text, /being prepared/i)
      assert.match(r.text, /preparando/i)
      assert.doesNotMatch(r.text, /OWNER|ANDREA|SECRET/)
      assert.match(r.text, /Content-Security-Policy/)
      assert.doesNotMatch(r.text, /<script/i)
    }
    assert.deepEqual(t.builds, [2], 'one request for that user within the throttle window')
    t.clock.t += 5 * 60_000
    await t.ask('/', { cookie: andrea })
    assert.deepEqual(t.builds, [2, 2], 'asked again once the window passed')
    // the owner is not "unbuilt": nginx answers 404 itself if the file is missing, no build is requested for them here
    const owner = await t.session('owner')
    assert.equal(redirect(await t.ask('/', { cookie: owner })), '/_user/index.html')
    assert.deepEqual(t.builds, [2, 2])
  } finally { await t.close() }
})

test('login required and the sign-in page is missing: the same tiny data-free answer, never another page', async () => {
  const t = await setup({ signin: false })
  try {
    const r = await t.ask('/')
    assert.equal(r.status, 202)
    assert.equal(redirect(r), undefined)
    assert.match(r.text, /being prepared/i)
    assert.deepEqual(t.builds, [])
  } finally { await t.close() }
})

test('a database failure while deciding is a 503 with no redirect (nginx then falls back only while the open-mode marker exists)', async () => {
  const t = await setup({ identifyThrows: true })
  try {
    const r = await t.ask('/')
    assert.equal(r.status, 503)
    assert.equal(redirect(r), undefined)
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.deepEqual(JSON.parse(r.text), { error: 'unavailable' })
    assert.ok(t.logs.some((l) => /site_decision_failed/.test(l)))
    assert.ok(t.logs.every((l) => !/OWNER|SECRET|hc_session/.test(l)))
  } finally { await t.close() }
})

test('layers: Host allowlist (421), the X-HC-Site header (403), GET / HEAD only (405); other paths are not this route\'s', async () => {
  const t = await setup({ passwords: false })
  try {
    assert.equal((await t.ask('/', { headers: { host: 'evil.example' } })).status, 421)
    assert.equal((await t.ask('/', { headers: { 'x-hc-site': undefined } })).status, 403)
    assert.equal((await t.ask('/', { headers: { 'x-hc-site': '0' } })).status, 403)
    const post = await t.ask('/', { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.allow, 'GET, HEAD')
    assert.equal((await t.ask('/', { urlPath: '/sitemap' })).text, 'outer')
    assert.equal((await t.ask('/', { urlPath: '/site/x' })).text, 'outer')
  } finally { await t.close() }
})

test('createHandler mounts it: /site decides, /healthz and unknown paths are unchanged', async () => {
  const t = await setup({ passwords: false })
  const routes = createSiteRoutes({ identify: async () => ({ userId: 1, username: null, open: true }), siteDir: t.dir, requestBuild: () => {} })
  const handler = createHandler(/** @type {any} */ ({
    maxBodyBytes: 1024, pool: {}, ping: async () => {}, syncStatus: { health: () => ({}) }, stravaEnabled: false, stravaSync: null,
    foodRoutes: { handle: async () => false }, siteRoutes: routes, identify: async () => null, syncRoutes: {}, handleExport: async () => {}, handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  const server = http.createServer(handler)
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  /** @param {string} p @param {Record<string, string>} h */
  const get = (p, h) => /** @type {Promise<{ status: number, headers: http.IncomingHttpHeaders }>} */ (new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: { host: 'loop-ingest', ...h } }, (res) => { res.resume(); res.on('end', () => resolve({ status: /** @type {number} */ (res.statusCode), headers: res.headers })) }).on('error', reject)
  }))
  try {
    const r = await get('/site', { 'x-hc-site': '1', 'x-hc-site-path': '/' })
    assert.equal(r.headers['x-accel-redirect'], '/_open/index.html')
    assert.equal((await get('/healthz', {})).status, 200)
    assert.equal((await get('/nope', {})).status, 404)
  } finally { await new Promise((resolve) => server.close(resolve)); await t.close() }
})

test('marker: created in open mode, removed the moment a password exists, and re-decided across a restart', async () => {
  const store = memoryAuthStore()
  const auth = createAuthService({ store, params: FAST_SCRYPT, log: () => {}, openCacheMs: 0 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-marker-'))
  const marker = path.join(dir, OPEN_MARKER)
  const make = () => createSiteMarker({ siteDir: dir, isOpen: () => auth.isOpen(), log: () => {} })
  const m = make()
  await m.sync()
  assert.equal(fs.existsSync(marker), true, 'open mode: the marker exists')
  await m.sync()
  assert.equal(fs.existsSync(marker), true, 'idempotent')
  await auth.setPassword('owner', PW.owner)
  await m.sync()
  assert.equal(fs.existsSync(marker), false, 'a password exists: gone at the next check')
  // restart: a stale marker left by a previous run (a crash while a password was being set) is removed on start
  fs.writeFileSync(marker, '')
  await make().sync()
  assert.equal(fs.existsSync(marker), false, 'stale marker removed at start')
  // restart in open mode creates it again
  const open = createSiteMarker({ siteDir: dir, isOpen: async () => true, log: () => {} })
  await open.sync()
  assert.equal(fs.existsSync(marker), true)
  // a failing check changes nothing (it never claims open mode) and is logged
  /** @type {string[]} */
  const logs = []
  const failing = createSiteMarker({ siteDir: dir, isOpen: async () => { throw new Error('db down') }, log: (l) => logs.push(l) })
  await failing.sync()
  assert.equal(fs.existsSync(marker), true, 'unchanged')
  fs.rmSync(marker)
  await failing.sync()
  assert.equal(fs.existsSync(marker), false, 'a failing check never creates it')
  assert.ok(logs.some((l) => /site_marker_failed/.test(l)))
})

test('marker: the timer keeps it in step and stops; an unwritable site dir is logged, never thrown', async () => {
  let open = true
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-marker-'))
  const m = createSiteMarker({ siteDir: dir, isOpen: async () => open, log: () => {} })
  const timer = m.start({ intervalMs: 15 })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(fs.existsSync(path.join(dir, OPEN_MARKER)), true)
  open = false
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(fs.existsSync(path.join(dir, OPEN_MARKER)), false)
  timer.stop()
  /** @type {string[]} */
  const logs = []
  const bad = createSiteMarker({ siteDir: path.join(dir, 'no', 'such', 'dir'), isOpen: async () => true, log: (l) => logs.push(l) })
  await bad.sync()
  assert.ok(logs.some((l) => /site_marker_failed/.test(l)))
})

test('the coach view: an admin viewing a user who shares is served THAT user\'s tree; without consent, their own again', async () => {
  const t = await setup()
  try {
    t.store.users[1].sharing = true
    const owner = await t.session('owner')
    const andrea = await t.session('andrea')
    const req = /** @type {any} */ ({ method: 'POST', headers: { cookie: owner } })
    assert.deepEqual(await t.auth.startView(req, 'andrea'), { ok: true, viewer: 'owner', viewing: 'andrea' })
    for (const [asked, target] of [['/', '/_user/users/2/index.html'], ['/status.json', '/_user/users/2/status.json'], ['/manuales/m.pdf', '/_user/users/2/manuales/m.pdf']]) {
      assert.equal(redirect(await t.ask(asked, { cookie: owner })), target, asked)
    }
    assert.equal(redirect(await t.ask('/', { cookie: andrea })), '/_user/users/2/index.html', 'she sees her own, as always')
    t.store.users[1].sharing = false
    assert.equal(redirect(await t.ask('/', { cookie: owner })), '/_user/index.html', 'consent taken back: the owner\'s own page')
    // the other direction: an admin who is not user 1 viewing user 1
    t.store.users[1].admin = true
    t.store.users[0].sharing = true
    assert.deepEqual(await t.auth.startView(/** @type {any} */ ({ method: 'POST', headers: { cookie: andrea } }), 'owner'), { ok: true, viewer: 'andrea', viewing: 'owner' })
    assert.equal(redirect(await t.ask('/status.json', { cookie: andrea })), '/_user/status.json')
  } finally { await t.close() }
})

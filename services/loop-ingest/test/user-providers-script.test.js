/**
 * T5: `scripts/user.js strava | garmin <username>` through its public entry, run(argv, io), with injected in-memory stores and a
 * fake Strava (no database, no network): the authorize URL, the secrets read without echo (a fake terminal) or from a piped stdin,
 * the code exchange, what is stored and for WHICH user, --remove, the refusals, and that no secret (client secret, authorization
 * code, refresh token, Garmin key) ever reaches argv, stdout, stderr or a log. The same script over real rows is in
 * test/pg/provider-credential.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { run, USAGE } from '../scripts/user.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

const SECRET = 'client-secret-0123456789abcdef'
const CODE = 'authorization-code-abcdef123456'
const REFRESH = 'refresh-token-zyxwvu987654321'
const KEY = 'gk-secret-key-0123456789abcdef'

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/** A fake terminal typing the queued chunks one per tick while a listener is attached (same shape as user-script.test.js). */
function fakeTty () {
  const emitter = new EventEmitter()
  /** @type {string[]} */
  const queue = []
  /** @type {boolean[]} */
  const raw = []
  let pumping = false
  function pump () {
    if (pumping) return
    pumping = true
    const step = () => {
      if (queue.length === 0 || emitter.listenerCount('data') === 0) { pumping = false; return }
      emitter.emit('data', /** @type {string} */ (queue.shift()))
      setImmediate(step)
    }
    setImmediate(step)
  }
  return Object.assign(emitter, {
    isTTY: true,
    raw,
    type (/** @type {string[]} */ ...chunks) { queue.push(...chunks); pump() },
    setRawMode (/** @type {boolean} */ on) { raw.push(on) },
    resume () { pump() },
    pause () {},
    setEncoding () {},
    on (/** @type {string} */ event, /** @type {(...a: any[]) => void} */ fn) { emitter.addListener(event, fn); if (event === 'data') pump(); return emitter }
  })
}

function memoryCredentials () {
  /** @type {Map<string, any>} */
  const rows = new Map()
  /** @type {Map<number, string>} */
  const tokens = new Map()
  const store = {
    rows,
    tokens,
    async setStrava (/** @type {number} */ u, /** @type {{ clientId: string, clientSecret: string }} */ c) { rows.set(`${u}:strava`, { ...c }) },
    async setGarmin (/** @type {number} */ u, /** @type {{ apiKey: string, expires?: string | null }} */ c) { rows.set(`${u}:garmin`, { apiKey: c.apiKey, expires: c.expires ?? null }) },
    /** Like the real store: removing a Strava credential removes the stored refresh token, only when the credential row existed. */
    async remove (/** @type {number} */ u, /** @type {'strava' | 'garmin'} */ p) {
      const had = rows.delete(`${u}:${p}`)
      if (had && p === 'strava') tokens.delete(u)
      return had
    },
    /** Like the real store: the token and the row, both or neither (a failing second write undoes the first). */
    async connectStrava (/** @type {number} */ u, /** @type {{ clientId: string, clientSecret: string }} */ app, /** @type {string} */ refreshToken) {
      const before = tokens.get(u)
      tokens.set(u, refreshToken)
      try {
        await store.setStrava(u, app)
      } catch (err) {
        if (before === undefined) tokens.delete(u)
        else tokens.set(u, before)
        throw err
      }
    }
  }
  return store
}

/** A fake Strava token endpoint: records the exchange request. */
function fakeStrava (/** @type {{ status?: number, body?: object }} */ { status = 200, body = { refresh_token: REFRESH, scope: 'read,activity:read_all,activity:write', athlete: { firstname: 'Andrea', lastname: 'X' } } } = {}) {
  /** @type {{ url: string, body: any }[]} */
  const requests = []
  const fetchImpl = /** @type {typeof fetch} */ (/** @type {unknown} */ (async (/** @type {string} */ url, /** @type {{ body: string }} */ init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify({ message: 'detail' }) }
  }))
  return { requests, fetchImpl }
}

async function harness () {
  const store = memoryAuthStore()
  await store.addUser('andrea')
  const creds = memoryCredentials()
  const strava = fakeStrava()
  /** @param {string[]} argv @param {any} [stdin] @param {ReturnType<typeof fakeStrava>} [fake] */
  async function user (argv, stdin = Readable.from([]), fake = strava) {
    const stdout = sink(); const stderr = sink()
    const code = await run(argv, { store: /** @type {any} */ (store), credentialStore: /** @type {any} */ (creds), fetchImpl: fake.fetchImpl, stdin, stdout, stderr, params: FAST_SCRYPT })
    return { code, out: stdout.text(), err: stderr.text() }
  }
  return { store, creds, strava, user }
}
/** Nothing secret in any of these. @param {string} text */
const clean = (text) => { for (const s of [SECRET, CODE, REFRESH, KEY]) assert.ok(!text.includes(s), `a secret leaked: ${s.slice(0, 8)}...`) }

test('strava <username> with a piped stdin: prints the authorize URL for the client id, exchanges the code, stores the app for THAT user and their refresh token; nothing secret is printed', async () => {
  const { creds, strava, user } = await harness()
  const r = await user(['strava', 'andrea', '--client-id', '12345'], Readable.from([`${SECRET}\n${CODE}\n`]))
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /^https:\/\/www\.strava\.com\/oauth\/authorize\?client_id=12345&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%2Fexchange_token&approval_prompt=force&scope=read%2Cactivity%3Aread_all%2Cactivity%3Awrite%2Cprofile%3Aread_all$/m)
  assert.deepEqual(strava.requests.map((q) => [q.url, q.body]), [['https://www.strava.com/oauth/token', { client_id: '12345', client_secret: SECRET, code: CODE, grant_type: 'authorization_code' }]])
  assert.deepEqual([...creds.rows], [['2:strava', { clientId: '12345', clientSecret: SECRET }]], 'user 2 (andrea), never user 1')
  assert.deepEqual([...creds.tokens], [[2, REFRESH]])
  assert.match(r.out, /Strava connected for andrea/)
  assert.match(r.out, /activity:read_all/)
  clean(r.out + r.err)
})

test('strava <username> on a terminal: the secret and the pasted redirect URL are typed without echo; the URL is printed before the prompts', async () => {
  const { creds, user } = await harness()
  const tty = fakeTty()
  tty.type(SECRET, '\r', `http://localhost/exchange_token?state=&code=${CODE}&scope=read,activity:read_all`, '\r')
  const r = await user(['strava', 'andrea', '--client-id=777'], tty)
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.includes('client_id=777'))
  assert.equal(r.err, 'Client secret: \nPaste the code (or the whole redirected URL): \n', 'only the prompts reach stderr: nothing typed is echoed')
  assert.deepEqual(tty.raw, [true, false, true, false])
  assert.deepEqual(creds.rows.get('2:strava'), { clientId: '777', clientSecret: SECRET })
  clean(r.out + r.err)
})

test('strava: a refused exchange stores nothing, says only the status, and leaks nothing; a code-less paste and unknown users are refused', async () => {
  const { creds, user } = await harness()
  const refused = fakeStrava({ status: 400 })
  const bad = await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\n${CODE}\n`]), refused)
  assert.equal(bad.code, 1)
  assert.match(bad.err, /Strava refused the code \(400\)/)
  assert.equal(creds.rows.size + creds.tokens.size, 0)
  clean(bad.out + bad.err)
  const noToken = fakeStrava({ body: { scope: 'read' } })
  assert.equal((await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\n${CODE}\n`]), noToken)).code, 1)
  assert.equal(creds.rows.size, 0)
  // a pasted URL without a code
  const noCode = await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\nhttp://localhost/exchange_token?error=access_denied\n`]))
  assert.equal(noCode.code, 1)
  assert.match(noCode.err, /no authorization code/)
  assert.equal(creds.rows.size, 0)
  const ghost = await user(['strava', 'ghost', '--client-id', '1'], Readable.from([`${SECRET}\n${CODE}\n`]))
  assert.deepEqual([ghost.code, ghost.err], [1, 'no user ghost: create it first with add ghost\n'])
})

test('strava: usage errors (exit 2) never echo an argument: a secret given as an argument, a missing client id, a bad option, piped input of one line', async () => {
  const { creds, strava, user } = await harness()
  for (const argv of [['strava', 'andrea', SECRET], ['strava', 'andrea'], ['strava', 'andrea', '--client-id'], ['strava'], ['strava', 'andrea', '--client-id', '1', '--secret', SECRET], ['strava', 'bad name', '--client-id', '1']]) {
    const r = await user(argv, Readable.from([`${SECRET}\n${CODE}\n`]))
    assert.equal(r.code, 2, argv.join(' '))
    clean(r.out + r.err)
  }
  const oneLine = await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\n`]))
  assert.equal(oneLine.code, 2)
  clean(oneLine.out + oneLine.err)
  assert.equal(creds.rows.size, 0)
  assert.equal(strava.requests.length, 0, 'nothing was sent to Strava')
})

test('strava <username> --remove removes that user\'s credentials only, never reads stdin, never calls Strava', async () => {
  const { creds, strava, user } = await harness()
  await creds.setStrava(2, { clientId: 'a', clientSecret: 'b' })
  await creds.setStrava(1, { clientId: 'owner-app', clientSecret: 'owner-secret' })
  const r = await user(['strava', 'andrea', '--remove'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /Strava removed for andrea/)
  assert.deepEqual([...creds.rows.keys()], ['1:strava'], 'the owner\'s row stays')
  const again = await user(['strava', 'andrea', '--remove'])
  assert.deepEqual([again.code, again.out], [0, 'andrea had no Strava credentials stored\n'])
  assert.equal(strava.requests.length, 0)
})

test('garmin <username> with a piped stdin stores the key (and --expires) for that user; the key is never printed or an argument', async () => {
  const { creds, user } = await harness()
  const r = await user(['garmin', 'andrea', '--expires', '2031-06-30'], Readable.from([KEY + '\r\n']))
  assert.equal(r.code, 0, r.err)
  assert.deepEqual([...creds.rows], [['2:garmin', { apiKey: KEY, expires: '2031-06-30' }]])
  assert.match(r.out, /Garmin key stored for andrea \(expires 2031-06-30\)/)
  clean(r.out + r.err)
  const noExpiry = await user(['garmin', 'andrea'], Readable.from([KEY]))
  assert.equal(noExpiry.code, 0)
  assert.deepEqual(creds.rows.get('2:garmin'), { apiKey: KEY, expires: null }, 'a rewrite replaces the row')
  assert.match(noExpiry.out, /Garmin key stored for andrea\n/)
})

test('garmin on a terminal: typed without echo; refusals (key as argument, bad date, blank or spaced key, unknown user) store nothing and echo nothing', async () => {
  const { creds, user } = await harness()
  const tty = fakeTty()
  tty.type(KEY, '\r')
  const r = await user(['garmin', 'andrea'], tty)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.err, 'Garmin API key: \n')
  assert.deepEqual(tty.raw, [true, false])
  clean(r.out + r.err)
  creds.rows.clear()
  for (const [argv, stdin, code] of /** @type {[string[], string, number][]} */ ([
    [['garmin', 'andrea', KEY], KEY, 2],
    [['garmin', 'andrea', '--expires', '2031-02-30'], KEY, 2],
    [['garmin', 'andrea', '--expires', 'soon'], KEY, 2],
    [['garmin', 'andrea'], '   ', 2],
    [['garmin', 'andrea'], `${KEY} with spaces`, 2],
    [['garmin', 'ghost'], KEY, 1]
  ])) {
    const x = await user(argv, Readable.from([stdin]))
    assert.equal(x.code, code, argv.join(' '))
    clean(x.out + x.err)
  }
  assert.equal(creds.rows.size, 0)
})

test('garmin <username> --remove removes that user\'s key only', async () => {
  const { creds, user } = await harness()
  await creds.setGarmin(2, { apiKey: 'k' })
  await creds.setGarmin(1, { apiKey: 'owner-key' })
  const r = await user(['garmin', 'andrea', '--remove'])
  assert.deepEqual([r.code, r.out], [0, 'Garmin key removed for andrea\n'])
  assert.deepEqual([...creds.rows.keys()], ['1:garmin'])
})

test('a store that fails answers exit 1 with one line and no secret', async () => {
  const { creds, user } = await harness()
  creds.setGarmin = async () => { throw new Error('connection refused') }
  const r = await user(['garmin', 'andrea'], Readable.from([KEY]))
  assert.deepEqual([r.code, r.err], [1, 'failed: connection refused\n'])
})

test('the USAGE text documents both commands and says no secret is an argument', () => {
  assert.match(USAGE, /strava <username> --client-id <id>/)
  assert.match(USAGE, /strava <username> --remove/)
  assert.match(USAGE, /garmin <username> \[--expires YYYY-MM-DD\]/)
  assert.match(USAGE, /garmin <username> --remove/)
  assert.match(USAGE, /never an argument/)
})

test('strava: the refresh token and the credential row are stored together; a failing second write leaves nothing, exits 1 with one line and no secret', async () => {
  const { creds, user } = await harness()
  await creds.tokens.set(2, 'previous-token')
  creds.setStrava = async () => { throw new Error('connection refused') }
  const r = await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\n${CODE}\n`]))
  assert.equal(r.code, 1)
  assert.equal(r.err.trim().split('\n').length, 1, 'one line')
  assert.match(r.err, /nothing changed/)
  assert.equal(creds.rows.size, 0)
  assert.deepEqual([...creds.tokens], [[2, 'previous-token']], 'the first write was undone: the previous token stays')
  clean(r.out + r.err)
})

test('strava --remove deletes the stored refresh token only when a Strava credential row existed; the owner on the env values keeps theirs', async () => {
  const { creds, user } = await harness()
  creds.tokens.set(2, 'andrea-token')
  creds.tokens.set(1, 'owner-rotated-token')
  await creds.setStrava(2, { clientId: 'a', clientSecret: 'b' })
  assert.equal((await user(['strava', 'andrea', '--remove'])).code, 0)
  assert.deepEqual([...creds.tokens], [[1, 'owner-rotated-token']], 'andrea\'s token went with her credentials; the owner\'s stays')
  // the owner without a row (env values): nothing to remove, their stored token is untouched
  const none = await user(['strava', 'owner', '--remove'])
  assert.deepEqual([none.code, none.out], [0, 'owner had no Strava credentials stored\n'])
  assert.deepEqual([...creds.tokens], [[1, 'owner-rotated-token']])
  // the owner with a row of their own: row and token removed, back on the env values
  await creds.setStrava(1, { clientId: 'owner-app', clientSecret: 'owner-secret' })
  const had = await user(['strava', 'owner', '--remove'])
  assert.deepEqual([had.code, had.out], [0, 'Strava removed for owner\n'])
  assert.equal(creds.rows.size, 0)
  assert.equal(creds.tokens.size, 0)
})

test('piped input: trailing blank lines and a final extra newline are ignored; a blank secret or code is still refused', async () => {
  const { creds, user } = await harness()
  for (const tail of ['\n\n', '\r\n\r\n\r\n', '\n  \n']) {
    creds.rows.clear()
    const r = await user(['strava', 'andrea', '--client-id', '1'], Readable.from([`${SECRET}\n${CODE}${tail}`]))
    assert.equal(r.code, 0, JSON.stringify(tail) + r.err)
    assert.deepEqual(creds.rows.get('2:strava'), { clientId: '1', clientSecret: SECRET })
  }
  creds.rows.clear()
  const g = await user(['garmin', 'andrea'], Readable.from([`${KEY}\n\n\n`]))
  assert.equal(g.code, 0, g.err)
  assert.deepEqual(creds.rows.get('2:garmin'), { apiKey: KEY, expires: null })
  creds.rows.clear()
  for (const [argv, stdin] of /** @type {[string[], string][]} */ ([
    [['strava', 'andrea', '--client-id', '1'], `\n${CODE}\n`],
    [['strava', 'andrea', '--client-id', '1'], `${SECRET}\n\n\n`],
    [['strava', 'andrea', '--client-id', '1'], '\n\n'],
    [['garmin', 'andrea'], '\n\n']
  ])) {
    const x = await user(argv, Readable.from([stdin]))
    assert.equal(x.code, 2, argv.join(' ') + JSON.stringify(stdin))
    clean(x.out + x.err)
  }
  assert.equal(creds.rows.size, 0)
})

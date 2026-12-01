/**
 * scripts/user.js through its public entry, run(argv, io), with an injected in-memory store (no database): the
 * commands, the exit codes, and the hidden terminal prompt driven by a fake TTY (backspace, Ctrl-C, Ctrl-D, a
 * pasted two-line answer, the double entry and its mismatch refusal). The same script over real rows is in
 * test/pg/auth.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { run } from '../scripts/user.js'
import { verifyPassword } from '../src/password.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'
import { hashMachineToken, isMachineToken } from '../src/machine-tokens.js'

const PW = 'andrea has a long password'

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/**
 * A fake terminal: `type(...chunks)` queues what the user types; the chunks reach the data listener one per tick, only
 * while one is attached (so what a prompt does not consume waits for the next prompt). `raw` records setRawMode calls.
 */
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
    // the real stream is also async-iterable; user.js must never read a terminal that way
    on (/** @type {string} */ event, /** @type {(...a: any[]) => void} */ fn) { emitter.addListener(event, fn); if (event === 'data') pump(); return emitter }
  })
}

/** @param {{ store?: ReturnType<typeof memoryAuthStore>, stdin?: any }} [o] */
function harness ({ store = memoryAuthStore(), stdin = Readable.from([]) } = {}) {
  /** @param {string[]} argv @param {any} [input] */
  async function user (argv, input = stdin) {
    const stdout = sink(); const stderr = sink()
    const code = await run(argv, { store: /** @type {any} */ (store), stdin: input, stdout, stderr, params: FAST_SCRYPT })
    return { code, out: stdout.text(), err: stderr.text() }
  }
  return { store, user }
}

test('add, list and the usage errors run without a database (injected store)', async () => {
  const { store, user } = harness()
  assert.equal((await user([])).code, 2)
  assert.equal((await user(['--help'])).code, 0)
  assert.equal((await user(['frobnicate'])).code, 2)
  assert.equal((await user(['list', 'extra'])).code, 2)
  assert.equal((await user(['add'])).code, 2)
  assert.equal((await user(['add', 'bad name'])).code, 2)
  const added = await user(['add', 'Andrea'])
  assert.deepEqual([added.code, added.err], [0, ''])
  assert.match(added.out, /created user andrea \(id 2\) without a password/)
  const again = await user(['add', 'andrea'])
  assert.deepEqual([again.code, again.err], [1, 'user andrea already exists\n'])
  assert.equal(store.users.length, 2)
  const list = await user(['list'])
  assert.match(list.out, /^username\tpassword\tcreated\tadmin\tshares\nowner\tnot set\t\d{4}-\d\d-\d\d\tyes\tno\nandrea\tnot set\t\d{4}-\d\d-\d\d\tno\tno\n$/)
})

test('set-password with a piped stdin: the whole input minus one line ending; a password as an argument is refused unechoed', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const asArg = await user(['set-password', 'andrea', PW])
  assert.equal(asArg.code, 2)
  assert.ok(!(asArg.out + asArg.err).includes(PW))
  const set = await user(['set-password', 'andrea'], Readable.from([PW + '\r\n']))
  assert.equal(set.code, 0)
  assert.match(set.out, /password set for andrea; their open sessions were ended/)
  assert.match(set.out, /first password: the page now needs a login/)
  assert.ok(!(set.out + set.err).includes(PW))
  const stored = /** @type {string} */ (store.users.find((u) => u.username === 'andrea')?.passwordHash)
  assert.equal(await verifyPassword(PW, stored), true)
  assert.ok(!(await user(['set-password', 'owner'], Readable.from(['owner has a long password']))).out.includes('first password'))
  assert.match((await user(['list'])).out, /andrea\tset\t/)
  assert.equal((await user(['set-password', 'andrea'], Readable.from(['short']))).code, 2)
})

test('set-password for an unknown user exits 1 (no such user) even when the password is also too short, and asks for nothing', async () => {
  const { user } = harness()
  const piped = await user(['set-password', 'ghost'], Readable.from(['short']))
  assert.equal(piped.code, 1)
  assert.match(piped.err, /no user ghost: create it first with add ghost/)
  assert.doesNotMatch(piped.err, /12 to 256/)
  const tty = fakeTty()
  const typed = await user(['set-password', 'ghost'], tty)
  assert.equal(typed.code, 1)
  assert.ok(!typed.err.includes('New password'), 'no prompt for a user that does not exist')
  assert.deepEqual(tty.raw, [])
})

test('terminal prompt: typed without echo, Backspace deletes, asked twice, never printed', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const tty = fakeTty()
  tty.type('p', 'a', 's', 's', 'x', '\u007f', 'word1234567', '\r')
  tty.type('passx', '\b', 'word1234567', '\n')
  const r = await user(['set-password', 'andrea'], tty)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.err, 'New password for andrea: \nAgain: \n', 'only the prompts reach stderr: nothing typed is echoed')
  assert.ok(!(r.out + r.err).includes('password1234567'))
  assert.deepEqual(tty.raw, [true, false, true, false], 'raw mode on while asking, off again after each answer')
  const stored = /** @type {string} */ (store.users.find((u) => u.username === 'andrea')?.passwordHash)
  assert.equal(await verifyPassword('password1234567', stored), true)
})

test('terminal prompt: a pasted answer with two lines keeps the second line as the confirmation', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const tty = fakeTty()
  tty.type('password1234567\rpassword1234567\r')
  const r = await user(['set-password', 'andrea'], tty)
  assert.equal(r.code, 0, r.err)
  assert.equal(await verifyPassword('password1234567', /** @type {string} */ (store.users[1].passwordHash)), true)
  // and an answer split in odd chunks, the line ending sharing a chunk with the start of the next answer
  const tty2 = fakeTty()
  tty2.type('passwordABCDEFG', '\rpassw', 'ordABCDEFG\r')
  const r2 = await user(['set-password', 'andrea'], tty2)
  assert.equal(r2.code, 0, r2.err)
  assert.equal(await verifyPassword('passwordABCDEFG', /** @type {string} */ (store.users[1].passwordHash)), true)
})

test('terminal prompt: Ctrl-D ends an entry like Enter', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const tty = fakeTty()
  tty.type('password1234567\u0004', 'password1234567\u0004')
  assert.equal((await user(['set-password', 'andrea'], tty)).code, 0)
  assert.notEqual(store.users[1].passwordHash, null)
})

test('terminal prompt: the two entries differing is refused with exit 1 and nothing changes', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const tty = fakeTty()
  tty.type('password1234567\r', 'password7654321\r')
  const r = await user(['set-password', 'andrea'], tty)
  assert.equal(r.code, 1)
  assert.match(r.err, /the two passwords differ; nothing changed/)
  assert.ok(!(r.out + r.err).includes('password'.concat('1234567')))
  assert.equal(store.users[1].passwordHash, null)
  assert.deepEqual(tty.raw, [true, false, true, false])
})

test('terminal prompt: Ctrl-C aborts with exit 1, restores the terminal and changes nothing', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  for (const typed of [['pass', '\u0003'], ['password1234567\r', 'pass\u0003']]) {
    const tty = fakeTty()
    tty.type(...typed)
    const r = await user(['set-password', 'andrea'], tty)
    assert.equal(r.code, 1)
    assert.match(r.err, /failed: aborted/)
    assert.equal(tty.raw.at(-1), false, 'raw mode switched off again')
    assert.equal(store.users[1].passwordHash, null)
  }
})

test('terminal prompt: too short after a matching double entry is a usage-style refusal (exit 2), nothing changed', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const tty = fakeTty()
  tty.type('short\r', 'short\r')
  const r = await user(['set-password', 'andrea'], tty)
  assert.equal(r.code, 2)
  assert.match(r.err, /12 to 256/)
  assert.equal(store.users[1].passwordHash, null)
})

test('a store that fails answers exit 1 with one line, never a stack, and a missing-table error names the fix', async () => {
  const store = memoryAuthStore()
  store.listUsers = async () => { throw Object.assign(new Error('relation "app_user" does not exist'), { code: '42P01' }) }
  const { user } = harness({ store })
  const r = await user(['list'])
  assert.equal(r.code, 1)
  assert.match(r.err, /the database has no login tables yet/)
})

/** An in-memory machine-token store with the contract of machine-token-db.js. */
function memoryTokenStore () {
  /** @type {{ id: number, userId: number, hash: string, label: string, createdAt: Date, lastUsedAt: Date | null, revokedAt: Date | null }[]} */
  const rows = []
  return {
    rows,
    /** @param {{ userId: number, tokenHash: Buffer, label: string }} t */
    async add (t) { rows.push({ id: rows.length + 1, userId: t.userId, hash: t.tokenHash.toString('hex'), label: t.label, createdAt: new Date('2030-03-04T05:06:07Z'), lastUsedAt: null, revokedAt: null }); return { id: rows.length } },
    /** @param {number} userId */
    async listForUser (userId) { return rows.filter((r) => r.userId === userId).map(({ hash: _h, userId: _u, ...r }) => r) },
    /** @param {number} id @param {Date} now */
    async revoke (id, now) {
      const r = rows.find((x) => x.id === id)
      if (!r) return 'missing'
      if (r.revokedAt) return 'already'
      r.revokedAt = now
      return 'revoked'
    }
  }
}

/** @param {string[]} argv @param {ReturnType<typeof memoryAuthStore>} store @param {ReturnType<typeof memoryTokenStore>} tokenStore */
async function tokenRun (argv, store, tokenStore) {
  const stdout = sink(); const stderr = sink()
  const code = await run(argv, { store: /** @type {any} */ (store), tokenStore: /** @type {any} */ (tokenStore), stdin: Readable.from([]), stdout, stderr, params: FAST_SCRYPT })
  return { code, out: stdout.text(), err: stderr.text() }
}

test('token add prints the token once, alone, on stdout; the database gets only its hash; the confirmation is on stderr', async () => {
  const store = memoryAuthStore()
  const tokens = memoryTokenStore()
  await store.addUser('andrea')
  const r = await tokenRun(['token', 'add', 'andrea', 'iphone shortcut'], store, tokens)
  assert.equal(r.code, 0)
  const token = r.out.trimEnd()
  assert.ok(isMachineToken(token), 'stdout is exactly the token')
  assert.equal(r.out, token + '\n')
  assert.deepEqual(tokens.rows.map((t) => [t.userId, t.label, t.hash]), [[2, 'iphone shortcut', hashMachineToken(token).toString('hex')]])
  assert.ok(!JSON.stringify(tokens.rows).includes(token), 'the token itself is never stored')
  assert.ok(!r.err.includes(token), 'nor repeated on stderr')
  assert.match(r.err, /token 1 for andrea \(iphone shortcut\)/)
  // two tokens are two different secrets; the label is optional
  const again = await tokenRun(['token', 'add', 'andrea'], store, tokens)
  assert.notEqual(again.out, r.out)
  assert.equal(tokens.rows[1].label, '')
})

test('token add: an unknown user is exit 1 and issues nothing; a bad username, label or argument count is exit 2', async () => {
  const store = memoryAuthStore()
  const tokens = memoryTokenStore()
  const missing = await tokenRun(['token', 'add', 'nobody'], store, tokens)
  assert.deepEqual([missing.code, missing.out], [1, ''])
  assert.match(missing.err, /no user nobody/)
  for (const argv of [['token', 'add'], ['token', 'add', 'owner', 'a', 'b'], ['token', 'add', 'Bad Name'], ['token', 'add', 'owner', 'x'.repeat(65)], ['token', 'add', 'owner', 'tab\there'], ['token'], ['token', 'nope'], ['token', 'list'], ['token', 'revoke'], ['token', 'revoke', 'abc'], ['token', 'revoke', '0'], ['token', 'revoke', '1', '2']]) {
    const r = await tokenRun(argv, store, tokens)
    assert.equal(r.code, 2, argv.join(' '))
    assert.equal(r.out, '')
  }
  assert.deepEqual(tokens.rows, [], 'nothing was issued')
})

test('token list: id, label, created, last used, revoked, for that user only, and never a token or a hash', async () => {
  const store = memoryAuthStore()
  const tokens = memoryTokenStore()
  await store.addUser('andrea')
  const issued = [(await tokenRun(['token', 'add', 'owner', 'laptop'], store, tokens)).out.trim(), (await tokenRun(['token', 'add', 'andrea', 'phone'], store, tokens)).out.trim()]
  tokens.rows[1].lastUsedAt = new Date('2030-04-05T06:07:08Z')
  assert.deepEqual(await tokenRun(['token', 'revoke', '2'], store, tokens), { code: 0, out: 'token 2 revoked: the next request with it is refused\n', err: '' })
  const mine = await tokenRun(['token', 'list', 'andrea'], store, tokens)
  assert.equal(mine.code, 0)
  assert.equal(mine.out, 'id\tlabel\tcreated\tlast used\trevoked\n2\tphone\t2030-03-04T05:06:07Z\t2030-04-05T06:07:08Z\t' + tokens.rows[1].revokedAt?.toISOString().slice(0, 19) + 'Z\n')
  const owner = await tokenRun(['token', 'list', 'owner'], store, tokens)
  assert.equal(owner.out, 'id\tlabel\tcreated\tlast used\trevoked\n1\tlaptop\t2030-03-04T05:06:07Z\t-\t-\n')
  for (const text of [mine.out + mine.err + owner.out + owner.err]) {
    for (const secret of [...issued, ...tokens.rows.map((t) => t.hash)]) assert.ok(!text.includes(secret))
  }
  assert.deepEqual((await tokenRun(['token', 'list', 'nobody'], store, tokens)).code, 1)
})

test('token revoke: revoked, then already revoked (exit 0, the first date stays), and an unknown id is exit 1', async () => {
  const store = memoryAuthStore()
  const tokens = memoryTokenStore()
  await tokenRun(['token', 'add', 'owner'], store, tokens)
  assert.equal((await tokenRun(['token', 'revoke', '1'], store, tokens)).code, 0)
  const first = tokens.rows[0].revokedAt
  const again = await tokenRun(['token', 'revoke', '1'], store, tokens)
  assert.deepEqual([again.code, again.out], [0, 'token 1 was already revoked\n'])
  assert.equal(tokens.rows[0].revokedAt, first)
  const missing = await tokenRun(['token', 'revoke', '99'], store, tokens)
  assert.deepEqual([missing.code, missing.out, missing.err], [1, '', 'no token 99\n'])
})

test('the usage text lists the token commands', async () => {
  const { user } = harness()
  const r = await user(['--help'])
  for (const line of ['token add <username> [label]', 'token list <username>', 'token revoke <id>']) assert.ok(r.out.includes(line), line)
})

test('token revoke accepts only a safe positive integer: an id above 2^53 is a usage error (exit 2) and revokes nothing, never a neighbour', async () => {
  const store = memoryAuthStore()
  const tokens = memoryTokenStore()
  await tokenRun(['token', 'add', 'owner', 'phone'], store, tokens)
  for (const id of ['9007199254740992', '9007199254740993', '9999999999999999', '0', '-1', '1.5', '01', '1e3', ' 1']) {
    const r = await tokenRun(['token', 'revoke', id], store, tokens)
    assert.deepEqual([r.code, r.out], [2, ''], id)
  }
  assert.equal(tokens.rows[0].revokedAt, null, 'nothing was revoked')
  assert.equal((await tokenRun(['token', 'revoke', '9007199254740991'], store, tokens)).code, 1, 'the largest safe id is accepted (here: no such token, so exit 1)')
  assert.equal((await tokenRun(['token', 'revoke', '1'], store, tokens)).code, 0)
})

test('set-password removes the open-mode marker of the site folder itself: a server that is down (or cannot reach the database) never leaves the owner\'s page open after a password exists', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-user-marker-'))
  try {
    const marker = path.join(siteDir, '.hc-open-mode')
    fs.writeFileSync(marker, '')
    fs.writeFileSync(path.join(siteDir, 'index.html'), 'page')
    const store = memoryAuthStore()
    const io = () => ({ store, stdout: sink(), stderr: sink(), params: FAST_SCRYPT, siteDir })
    // a refused password changes nothing: still open mode, the marker stays
    assert.equal(await run(['set-password', 'owner'], { ...io(), stdin: Readable.from(['short']) }), 2)
    assert.equal(fs.existsSync(marker), true)
    assert.equal(await run(['set-password', 'owner'], { ...io(), stdin: Readable.from([PW]) }), 0)
    assert.equal(fs.existsSync(marker), false, 'gone with the first password')
    assert.deepEqual(fs.readdirSync(siteDir), ['index.html'], 'nothing else is touched')
    // no marker (a second password, host mode) and no site folder at all: still exit 0, nothing created
    assert.equal(await run(['set-password', 'owner'], { ...io(), stdin: Readable.from([PW]) }), 0)
    const gone = { ...io(), siteDir: path.join(siteDir, 'missing'), stdin: Readable.from([PW]) }
    assert.equal(await run(['set-password', 'owner'], gone), 0)
    assert.equal(gone.stderr.text(), '')
    assert.equal(fs.existsSync(path.join(siteDir, 'missing')), false)
  } finally { fs.rmSync(siteDir, { recursive: true, force: true }) }
})

test('set-password: a marker that cannot be removed is said on stderr (remove it by hand) and the password is still set, exit 0', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-user-marker-'))
  try {
    // a non-empty folder where the marker file would be: rm without `recursive` fails
    fs.mkdirSync(path.join(siteDir, '.hc-open-mode', 'x'), { recursive: true })
    const store = memoryAuthStore()
    const io = { store, stdout: sink(), stderr: sink(), params: FAST_SCRYPT, siteDir, stdin: Readable.from([PW]) }
    assert.equal(await run(['set-password', 'owner'], io), 0)
    assert.match(io.stderr.text(), /could not remove .*\.hc-open-mode.*remove it by hand/)
    assert.match(io.stdout.text(), /password set for owner/)
    assert.equal(await store.anyPassword(), true)
  } finally { fs.rmSync(siteDir, { recursive: true, force: true }) }
})

test('admin and share: on / off per user, the only admin is never turned off, unknown users and bad arguments are refused', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  for (const argv of [['admin'], ['admin', 'andrea'], ['admin', 'andrea', 'yes'], ['share', 'andrea', 'on', 'x'], ['share', 'bad name', 'on']]) {
    assert.equal((await user(argv)).code, 2, argv.join(' '))
  }
  assert.deepEqual(await user(['admin', 'nobody', 'on']), { code: 1, out: '', err: 'no user nobody\n' })
  assert.deepEqual(await user(['share', 'nobody', 'on']), { code: 1, out: '', err: 'no user nobody\n' })

  const last = await user(['admin', 'owner', 'off'])
  assert.deepEqual([last.code, last.out], [1, ''])
  assert.match(last.err, /^owner is the only admin; make another user an admin first\. Nothing changed\n$/)
  assert.equal(store.users[0].admin, true)

  const on = await user(['admin', 'Andrea', 'on'])
  assert.deepEqual([on.code, on.err], [0, ''])
  assert.match(on.out, /^andrea is now an admin/)
  assert.equal(store.users[1].admin, true)
  const off = await user(['admin', 'owner', 'off'])
  assert.deepEqual([off.code, off.err, off.out], [0, '', 'owner is no longer an admin\n'])
  assert.equal(store.users[0].admin, false)
  assert.equal((await user(['admin', 'andrea', 'off'])).code, 1, 'andrea is the only admin now')

  assert.equal(store.users[1].sharing, false, 'a new user does not share')
  const share = await user(['share', 'andrea', 'on'])
  assert.deepEqual([share.code, share.err], [0, ''])
  assert.match(share.out, /^andrea now shares their page with the admins/)
  assert.equal(store.users[1].sharing, true)
  assert.equal(store.users[0].sharing, false, 'only the named user changes')
  const unshare = await user(['share', 'andrea', 'off'])
  assert.match(unshare.out, /^andrea no longer shares their page/)
  assert.equal(store.users[1].sharing, false)
  const list = await user(['list'])
  assert.match(list.out, /\nowner\tnot set\t[\d-]+\tno\tno\nandrea\tnot set\t[\d-]+\tyes\tno\n$/)
})

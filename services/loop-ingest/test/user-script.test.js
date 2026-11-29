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
  assert.match(list.out, /^username\tpassword\tcreated\nowner\tnot set\t\d{4}-\d\d-\d\d\nandrea\tnot set\t\d{4}-\d\d-\d\d\n$/)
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

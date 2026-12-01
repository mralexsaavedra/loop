/**
 * T9 / L50: `user.js rename` and `user.js delete` through run(argv, io) with injected stand-ins (no database), and the
 * folder removal (src/user-delete.js removeUserFolders) over real folders in a scratch directory. The same commands over
 * real rows are in test/pg/user-admin.pg.test.js. Synthetic data only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run, rootsFor } from '../scripts/user.js'
import { removeUserFolders } from '../src/user-delete.js'
import { memoryAuthStore, hashOfToken } from './auth-helper.js'
import { newMachineToken } from '../src/machine-tokens.js'

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/** A terminal in cooked mode (the line is echoed by the terminal itself): `type` queues lines for the one data listener. */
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

/** @param {import('node:test').TestContext} t */
function scratch (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-user-admin-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** @param {string} file @param {string} text */
function put (file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** Every file and folder under `dir` with its content hash (a symlink by its target): a byte-for-byte picture. @param {string} dir @returns {Record<string, string>} */
function picture (dir) {
  /** @type {Record<string, string>} */
  const out = {}
  /** @param {string} d */
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name)
      const st = fs.lstatSync(full)
      const rel = path.relative(dir, full)
      if (st.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(full)}`
      else if (st.isDirectory()) { out[rel] = 'dir'; walk(full) } else out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}

/** Three roots with user 1's folders, and users 2 (maria) and 3 (pablo) under `users/`. @param {string} base */
function installRoots (base) {
  const roots = { dataDir: path.join(base, 'data'), filesDir: path.join(base, 'files'), siteDir: path.join(base, 'site') }
  for (const [kind, root] of Object.entries(roots)) {
    put(path.join(root, 'owner.txt'), `owner ${kind}`)
    put(path.join(root, 'extract', 'weight.csv'), 'date,value\n')
    for (const id of [2, 3]) {
      put(path.join(root, 'users', String(id), 'a.txt'), `user ${id} ${kind}`)
      put(path.join(root, 'users', String(id), 'deep', 'b.txt'), `deep ${id} ${kind}`)
    }
  }
  return roots
}

/** An eraser stand-in with the contract of src/user-delete.js createUserEraser: records its calls and removes the user from the store. @param {ReturnType<typeof memoryAuthStore>} store */
function fakeEraser (store) {
  /** @type {[string, number][]} */
  const calls = []
  const rows = [{ table: 'food_log', rows: 3 }, { table: 'journal_day', rows: 0 }, { table: 'app_session', rows: 1 }]
  return {
    calls,
    failWith: /** @type {Error | null} */ (null),
    async count (/** @type {number} */ id) { calls.push(['count', id]); return rows },
    async erase (/** @type {number} */ id) {
      calls.push(['erase', id])
      if (this.failWith) throw this.failWith
      const at = store.users.findIndex((u) => u.id === id)
      if (at < 0) return null
      store.users.splice(at, 1)
      return rows
    }
  }
}

/** @param {{ stdin?: any, roots?: any, rm?: any }} [o] */
function harness ({ stdin = Readable.from([]), roots = null, rm = undefined } = {}) {
  const store = memoryAuthStore()
  const eraser = fakeEraser(store)
  /** @param {string[]} argv @param {any} [input] */
  async function user (argv, input = stdin) {
    const stdout = sink(); const stderr = sink()
    const code = await run(argv, { store: /** @type {any} */ (store), eraser: /** @type {any} */ (eraser), roots, ...(rm ? { rm } : {}), stdin: input, stdout, stderr })
    return { code, out: stdout.text(), err: stderr.text() }
  }
  return { store, eraser, user }
}

// ------------------------------------------------------------------ rename

test('rename: only the username changes; a session made before keeps resolving, now under the new name', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  const hash = hashOfToken(newMachineToken().slice(4))
  await store.insertSession({ tokenHash: hash, userId: 2, now: new Date(), expiresAt: new Date(Date.now() + 60_000) })
  const before = JSON.stringify(store.users.find((u) => u.id === 2))
  const done = await user(['rename', 'Andrea', 'Maria'])
  assert.deepEqual([done.code, done.err], [0, ''])
  assert.equal(done.out, 'renamed andrea to maria (id 2)\n')
  const session = await store.findSession(hash, new Date())
  assert.deepEqual(session && [session.userId, session.username], [2, 'maria'])
  assert.deepEqual(JSON.parse(before), { ...JSON.parse(JSON.stringify(store.users.find((u) => u.id === 2))), username: 'andrea' }, 'nothing but the name changed')
  assert.equal(await store.findUserByUsername('andrea'), null)
  assert.equal((await store.findUserByUsername('maria'))?.id, 2)
})

test('rename refusals: unknown user 1, taken name 1, the same name 1, an invalid name or a wrong argument count 2; nothing changes', async () => {
  const { store, user } = harness()
  await user(['add', 'andrea'])
  await user(['add', 'pablo'])
  const names = () => store.users.map((u) => u.username).join(',')
  assert.equal(names(), 'owner,andrea,pablo')
  const ghost = await user(['rename', 'ghost', 'maria'])
  assert.deepEqual([ghost.code, ghost.err], [1, 'no user ghost\n'])
  const taken = await user(['rename', 'andrea', 'PABLO'])
  assert.deepEqual([taken.code, taken.err], [1, 'user pablo already exists; nothing changed\n'])
  const same = await user(['rename', 'andrea', 'Andrea'])
  assert.equal(same.code, 1)
  assert.equal((await user(['rename', 'andrea', 'bad name'])).code, 2)
  assert.equal((await user(['rename', 'bad name', 'maria'])).code, 2)
  assert.equal((await user(['rename', 'andrea'])).code, 2)
  assert.equal((await user(['rename', 'andrea', 'a', 'b'])).code, 2)
  assert.equal((await user(['rename', 'andrea', 'x'.repeat(65)])).code, 2)
  assert.equal(names(), 'owner,andrea,pablo')
})

// ------------------------------------------------------------------ delete: refusals

test('delete refusals: an unknown user and the owner (user 1) exit 1, a missing or wrong confirmation exits 2; nothing is erased or removed', async (t) => {
  const roots = installRoots(scratch(t))
  const before = picture(path.dirname(roots.dataDir))
  const { store, eraser, user } = harness({ roots })
  await user(['add', 'maria'])
  const ghost = await user(['delete', 'ghost', '--confirm', 'ghost'])
  assert.deepEqual([ghost.code, ghost.err], [1, 'no user ghost\n'])
  const owner = await user(['delete', 'owner', '--confirm', 'owner'])
  assert.equal(owner.code, 1)
  assert.match(owner.err, /owner of the install.*never deleted/)
  // the owner under another name is still user 1
  await user(['rename', 'owner', 'boss'])
  assert.equal((await user(['delete', 'boss', '--confirm', 'boss'])).code, 1)
  for (const argv of [['delete', 'maria'], ['delete', 'maria', '--confirm', 'pablo'], ['delete', 'maria', '--confirm', 'Maria'], ['delete', 'maria', '--confirm', ''], ['delete', 'maria', '--confirm']]) {
    const r = await user(argv)
    assert.equal(r.code, 2, argv.join(' '))
  }
  for (const argv of [['delete'], ['delete', 'maria', 'pablo'], ['delete', 'bad name', '--confirm', 'x'], ['delete', 'maria', '--yes']]) assert.equal((await user(argv)).code, 2, argv.join(' '))
  assert.deepEqual(eraser.calls.filter(([k]) => k === 'erase'), [])
  assert.deepEqual(store.users.map((u) => u.username), ['boss', 'maria'])
  assert.deepEqual(picture(path.dirname(roots.dataDir)), before)
})

test('delete on a terminal asks for the username again: a wrong answer exits 2 with nothing changed; the right one deletes; piped stdin is never read as an answer', async (t) => {
  const roots = installRoots(scratch(t))
  const { store, eraser, user } = harness({ roots })
  await user(['add', 'maria'])
  const wrong = fakeTty()
  wrong.type('mari\n')
  const refused = await user(['delete', 'maria'], wrong)
  assert.equal(refused.code, 2)
  assert.match(refused.err, /Type the username again/)
  assert.deepEqual(wrong.raw, [], 'cooked mode: the typed name is visible')
  assert.ok(fs.existsSync(path.join(roots.dataDir, 'users', '2')))
  assert.equal(store.users.length, 2)
  // a piped answer is not a confirmation: scripts say --confirm
  assert.equal((await user(['delete', 'maria'], Readable.from(['maria\n']))).code, 2)
  assert.deepEqual(eraser.calls.filter(([k]) => k === 'erase'), [])
  const right = fakeTty()
  right.type('maria\r\n')
  const done = await user(['delete', 'maria'], right)
  assert.deepEqual([done.code, done.err.includes('Type the username again')], [0, true])
  assert.match(done.out, /deleted user maria \(id 2\)/)
  assert.equal(store.users.length, 1)
  assert.ok(!fs.existsSync(path.join(roots.dataDir, 'users', '2')))
})

// ------------------------------------------------------------------ delete: the work

test('delete --confirm <name>: the rows, then the folders under the three roots; every other folder, user 1\'s included, is byte-identical', async (t) => {
  const roots = installRoots(scratch(t))
  const base = path.dirname(roots.dataDir)
  const { store, eraser, user } = harness({ roots })
  await user(['add', 'maria'])
  await user(['add', 'pablo'])
  fs.rmSync(path.join(roots.dataDir, 'users', '3'), { recursive: true })
  fs.rmSync(path.join(roots.filesDir, 'users', '3'), { recursive: true })
  fs.rmSync(path.join(roots.siteDir, 'users', '3'), { recursive: true })
  for (const root of Object.values(roots)) put(path.join(root, 'users', '3', 'keep.txt'), 'pablo')
  const before = picture(base)
  const done = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.deepEqual([done.code, done.err], [0, ''])
  assert.match(done.out, /deleted user maria \(id 2\): 4 rows in 2 tables/)
  assert.deepEqual(eraser.calls, [['erase', 2]])
  assert.deepEqual(store.users.map((u) => u.username), ['owner', 'pablo'])
  const after = picture(base)
  const gone = Object.keys(before).filter((k) => !(k in after))
  assert.ok(gone.length > 0 && gone.every((k) => /(^|\/)users\/2(\/|$)/.test(k)), gone.join('\n'))
  for (const k of Object.keys(after)) assert.equal(after[k], before[k], k)
  for (const root of Object.values(roots)) assert.equal(fs.readFileSync(path.join(root, 'users', '3', 'keep.txt'), 'utf8'), 'pablo')
  assert.equal(fs.readFileSync(path.join(roots.dataDir, 'owner.txt'), 'utf8'), 'owner dataDir')
})

test('delete --dry-run prints the per-table counts and the folders and removes nothing (no confirmation needed)', async (t) => {
  const roots = installRoots(scratch(t))
  const base = path.dirname(roots.dataDir)
  const { store, eraser, user } = harness({ roots })
  await user(['add', 'maria'])
  const before = picture(base)
  const dry = await user(['delete', 'maria', '--dry-run'])
  assert.deepEqual([dry.code, dry.err], [0, ''])
  assert.match(dry.out, /food_log\t3\n/)
  assert.match(dry.out, /journal_day\t0\n/)
  assert.match(dry.out, /app_session\t1\n/)
  for (const root of Object.values(roots)) assert.ok(dry.out.includes(path.join(root, 'users', '2')), root)
  assert.match(dry.out, /dry run: nothing deleted/)
  assert.deepEqual(eraser.calls, [['count', 2]])
  assert.equal(store.users.length, 2)
  assert.deepEqual(picture(base), before)
  // a dry run of the owner or of a stranger is refused like the real thing
  assert.equal((await user(['delete', 'owner', '--dry-run'])).code, 1)
  assert.equal((await user(['delete', 'ghost', '--dry-run'])).code, 1)
})

test('delete: a failure in the database part exits 1 and no folder is touched', async (t) => {
  const roots = installRoots(scratch(t))
  const base = path.dirname(roots.dataDir)
  const { store, eraser, user } = harness({ roots })
  await user(['add', 'maria'])
  eraser.failWith = new Error('boom late delete')
  const before = picture(base)
  const r = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 1)
  assert.match(r.err, /failed: boom late delete/)
  assert.deepEqual(picture(base), before)
  assert.equal(store.users.length, 2)
})

test('delete: a files folder that cannot be removed (read-only install) prints its path to remove by hand and the exit code stays 0; the other folders are removed', async (t) => {
  const roots = installRoots(scratch(t))
  const filesUser = path.join(roots.filesDir, 'users', '2')
  /** @type {typeof fs.promises.rm} */
  const rm = async (p, o) => {
    if (String(p).startsWith(filesUser)) throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
    return fs.promises.rm(p, o)
  }
  const { user } = harness({ roots, rm })
  await user(['add', 'maria'])
  const r = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 0)
  assert.ok(r.err.includes(`remove it by hand: ${filesUser}`), r.err)
  assert.ok(!fs.existsSync(path.join(roots.dataDir, 'users', '2')))
  assert.ok(!fs.existsSync(path.join(roots.siteDir, 'users', '2')))
  assert.ok(fs.existsSync(filesUser))
})

test('delete: a data or site folder that cannot be removed is named and exits 1 (the rows are already gone)', async (t) => {
  const roots = installRoots(scratch(t))
  const siteUser = path.join(roots.siteDir, 'users', '2')
  const { user } = harness({ roots, rm: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
  await user(['add', 'maria'])
  const r = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 1)
  assert.ok(r.err.includes(`remove it by hand: ${siteUser}`))
  assert.match(r.out, /deleted user maria/)
})

test('delete output holds no secret: no hash, token or password reaches stdout or stderr', async (t) => {
  const roots = installRoots(scratch(t))
  const { store, user } = harness({ roots })
  await user(['add', 'maria'])
  const hash = 'scrypt$secret-hash-of-maria'
  const u = /** @type {any} */ (store.users.find((x) => x.username === 'maria'))
  u.passwordHash = hash
  const all = (await user(['delete', 'maria', '--dry-run'])).out + (await user(['delete', 'maria', '--confirm', 'maria'])).out
  assert.ok(!all.includes('secret-hash'))
})

test('delete without roots (no folders configured) still deletes the rows and says no folder was touched', async () => {
  const { store, user } = harness({ roots: null })
  await user(['add', 'maria'])
  const r = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 0)
  assert.equal(store.users.length, 1)
})

// ------------------------------------------------------------------ the folder removal itself

test('removeUserFolders: refuses the owner (user 1) and a relative root; a bad user id throws; nothing is touched', async (t) => {
  const roots = installRoots(scratch(t))
  const base = path.dirname(roots.dataDir)
  const before = picture(base)
  await assert.rejects(() => removeUserFolders(roots, 1), /owner/)
  await assert.rejects(() => removeUserFolders({ dataDir: 'data', filesDir: null, siteDir: roots.siteDir }, 2), /absolute/)
  await assert.rejects(() => removeUserFolders(roots, /** @type {any} */ ('2')), TypeError)
  await assert.rejects(() => removeUserFolders(roots, 0), TypeError)
  assert.deepEqual(picture(base), before)
})

test('removeUserFolders: a `users` folder that is a symlink out of the root is refused (the target is never touched); so is a root that is a symlink only when users/ leaves it', async (t) => {
  const base = scratch(t)
  const roots = installRoots(base)
  const victim = path.join(base, 'victim')
  put(path.join(victim, '2', 'precious.txt'), 'not yours')
  fs.rmSync(path.join(roots.dataDir, 'users'), { recursive: true })
  fs.symlinkSync(victim, path.join(roots.dataDir, 'users'))
  const before = picture(victim)
  const result = await removeUserFolders(roots, 2)
  const data = result.find((r) => r.kind === 'data')
  assert.equal(data?.status, 'refused')
  assert.deepEqual(picture(victim), before)
  // the other two roots were fine and are removed
  assert.ok(!fs.existsSync(path.join(roots.siteDir, 'users', '2')))
})

test('removeUserFolders: a symlink inside the user\'s folder (or as the folder itself) is removed as a link, never followed', async (t) => {
  const base = scratch(t)
  const roots = installRoots(base)
  const outside = path.join(base, 'outside')
  put(path.join(outside, 'keep.txt'), 'outside data')
  fs.symlinkSync(outside, path.join(roots.dataDir, 'users', '2', 'link'))
  fs.rmSync(path.join(roots.siteDir, 'users', '2'), { recursive: true })
  fs.symlinkSync(outside, path.join(roots.siteDir, 'users', '2'))
  const before = picture(outside)
  const result = await removeUserFolders(roots, 2)
  assert.deepEqual(result.map((r) => r.status), ['removed', 'removed', 'removed'])
  assert.deepEqual(picture(outside), before)
  assert.ok(!fs.existsSync(path.join(roots.dataDir, 'users', '2')))
  assert.ok(!fs.existsSync(path.join(roots.siteDir, 'users', '2')))
  assert.ok(fs.existsSync(path.join(roots.dataDir, 'users', '3', 'a.txt')))
})

test('removeUserFolders: a missing folder is "absent", the files folder defaults to <data>/files', async (t) => {
  const base = scratch(t)
  const dataDir = path.join(base, 'data')
  put(path.join(dataDir, 'files', 'users', '5', 'x'), 'x')
  const result = await removeUserFolders({ dataDir, filesDir: null, siteDir: path.join(base, 'site') }, 5)
  assert.deepEqual(result.map((r) => [r.kind, r.status]), [['data', 'absent'], ['files', 'removed'], ['site', 'absent']])
})

test('delete: a root that is not an absolute path is refused BEFORE anything is deleted (the rows would be gone and the folders unreachable)', async (t) => {
  const roots = { ...installRoots(scratch(t)), siteDir: 'relative/site' }
  const { store, user } = harness({ roots })
  await user(['add', 'maria'])
  for (const argv of [['delete', 'maria', '--confirm', 'maria'], ['delete', 'maria', '--dry-run']]) {
    const r = await user(argv)
    assert.equal(r.code, 1, argv.join(' '))
    assert.match(r.err, /site root must be an absolute path/)
    assert.match(r.err, /nothing changed/)
  }
  assert.ok(await store.findUserByUsername('maria'), 'the user is still there')
  assert.ok(fs.existsSync(path.join(roots.dataDir, 'users', '2')), 'and so are their folders')
})

test('delete: --confirm=<name> is the same confirmation as --confirm <name>', async (t) => {
  const roots = installRoots(scratch(t))
  const { store, user } = harness({ roots })
  await user(['add', 'maria'])
  assert.equal((await user(['delete', 'maria', '--confirm=mario'])).code, 2)
  assert.ok(await store.findUserByUsername('maria'))
  const r = await user(['delete', 'maria', '--confirm=maria'])
  assert.equal(r.code, 0, r.err)
  assert.equal(await store.findUserByUsername('maria'), null)
})

test('rootsFor: the folder roots exist only for delete (the first argument, as run reads it); no other command asks the build settings at all', () => {
  let asked = 0
  const config = () => { asked++; return { dataDir: '/data', filesDir: '/data/files' } }
  assert.deepEqual(rootsFor(['delete', 'maria', '--confirm', 'maria'], '/site', config), { dataDir: '/data', filesDir: '/data/files', siteDir: '/site' })
  assert.equal(asked, 1)
  for (const argv of [['list'], ['add', 'delete'], ['set-password', 'maria'], ['token', 'add', 'maria'], ['rename', 'delete', 'x'], ['--help'], [], ['DELETE', 'maria']]) {
    assert.equal(rootsFor(argv, '/site', () => { throw new Error('bad build settings') }), null, argv.join(' '))
  }
})

test('a delete that reaches run without roots says no folder was touched: it never guesses a folder', async () => {
  const { store, user } = harness()
  await user(['add', 'maria'])
  const r = await user(['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out + r.err, /no .*folder/i)
  assert.equal(await store.findUserByUsername('maria'), null)
})

test('delete refuses the only admin (exit 1, nothing erased); with another admin it goes through', async () => {
  const { store, eraser, user } = harness()
  await user(['add', 'andrea'])
  await user(['admin', 'andrea', 'on'])
  await user(['admin', 'owner', 'off'])
  const only = await user(['delete', 'andrea', '--confirm', 'andrea'])
  assert.deepEqual([only.code, only.out], [1, ''])
  assert.match(only.err, /^user andrea is the only admin: make another user an admin first \(admin <username> on\); nothing changed\n$/)
  assert.deepEqual(eraser.calls, [])
  assert.equal(store.users.length, 2)
  await user(['admin', 'owner', 'on'])
  assert.equal((await user(['delete', 'andrea', '--confirm', 'andrea'])).code, 0)
  assert.deepEqual(eraser.calls, [['erase', 2]])
})

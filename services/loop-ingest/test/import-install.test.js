/**
 * scripts/import-install.js without a database: the usage and exit codes of run(argv, io), the explicit table list,
 * and the files copy (symlinks never followed, nothing skipped silently, never over an existing folder). The import
 * itself, over two real databases, is in test/pg/import-install.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { run, USAGE } from '../scripts/import-install.js'
import { IMPORT_TABLES, copyTree, assertEmptyTarget, Refusal } from '../src/import-install.js'

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/** @param {string[]} argv @param {Record<string, string>} [env] @param {object} [extra] */
async function exec (argv, env = {}, extra = {}) {
  const stdout = sink()
  const stderr = sink()
  const code = await run(argv, { env, stdout, stderr, ...extra })
  return { code, out: stdout.text(), err: stderr.text() }
}

/** A scratch folder removed by the test. @param {import('node:test').TestContext} t */
function scratch (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-import-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('--help prints the usage on stdout, exit 0; no arguments is a usage error, exit 2', async () => {
  const help = await exec(['--help'])
  assert.equal(help.code, 0)
  assert.equal(help.out.trim(), USAGE.trim())
  for (const word of ['SOURCE_DATABASE_URL', '--as', '--source-data', '--with-providers', '--dry-run']) assert.ok(USAGE.includes(word), word)
  const none = await exec([])
  assert.equal(none.code, 2)
  assert.ok(none.err.includes('Usage'))
})

test('neither the usage nor the script header passes the source URL as a `docker compose exec -e` argument (it would sit in the process list)', () => {
  const script = fs.readFileSync(new URL('../scripts/import-install.js', import.meta.url), 'utf8')
  for (const text of [USAGE, script]) {
    assert.ok(text.includes('sh -c'), 'the container form sets it inside sh -c')
    assert.doesNotMatch(text, /exec\s+-e\s+SOURCE_DATABASE_URL/)
  }
})

test('usage errors exit 2 and change nothing: missing --as, a missing value, an unknown option, a stray argument, a missing source URL', async () => {
  const env = { SOURCE_DATABASE_URL: 'postgres://u:pw@127.0.0.1:1/x' }
  const never = { pool: { query () { throw new Error('the database must not be touched') } }, openSource: () => { throw new Error('the source must not be opened') } }
  for (const argv of [['--dry-run'], ['--as'], ['--as', '--dry-run'], ['--as', 'andrea', '--bogus'], ['--as', 'andrea', 'extra'], ['--as', 'Not Valid'], ['--as', 'andrea', '--source-data']]) {
    const r = await exec(argv, env, never)
    assert.equal(r.code, 2, argv.join(' '))
    assert.ok(r.err.includes('Usage'), argv.join(' '))
  }
  const noUrl = await exec(['--as', 'andrea'], {}, never)
  assert.equal(noUrl.code, 2)
  assert.match(noUrl.err, /SOURCE_DATABASE_URL/)
})

test('the source URL (it holds a password) is never printed, not even when opening the source fails', async () => {
  const env = { SOURCE_DATABASE_URL: 'postgres://loop:hunter2-secret@db.example:5432/restored' }
  const r = await exec(['--as', 'andrea'], env, { pool: { query () { throw new Error('unused') } }, openSource: () => { throw new Error('connection refused') } })
  assert.equal(r.code, 1)
  assert.ok(!(r.out + r.err).includes('hunter2-secret'))
  assert.ok(!(r.out + r.err).includes('db.example'))
})

test('the table list: every mode is known, each entry explains itself, parents come before children, remapped tables are the food ones', () => {
  const names = IMPORT_TABLES.map((t) => t.table)
  assert.equal(new Set(names).size, names.length, 'no table twice')
  for (const t of IMPORT_TABLES) {
    assert.ok(['natural', 'remap', 'providers', 'skip'].includes(t.mode), `${t.table}: ${t.mode}`)
    assert.ok(t.note.length > 10, `${t.table} says how and why`)
  }
  const at = (/** @type {string} */ n) => names.indexOf(n)
  assert.ok(at('strava_activity') < at('strava_activity_hr'))
  assert.ok(at('garmin_activity') < at('garmin_activity_workout'))
  assert.ok(at('food_product') < at('food_recipe') && at('food_recipe') < at('food_log'))
  assert.deepEqual(IMPORT_TABLES.filter((t) => t.mode === 'remap').map((t) => t.table), ['raw_payload', 'food_product', 'food_recipe', 'food_log'])
  assert.deepEqual(IMPORT_TABLES.filter((t) => t.mode === 'skip').map((t) => t.table).sort(), ['app_session', 'machine_token', 'password_link', 'sync_status'])
  assert.deepEqual(IMPORT_TABLES.filter((t) => t.mode === 'providers').map((t) => t.table).sort(), ['provider_credential', 'strava_token'])
})

test('copyTree: copies files and folders, keeps mtimes, counts, and never follows a symlink out of the source', async (t) => {
  const root = scratch(t)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not yours')
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.mkdirSync(path.join(src, 'empty'))
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'date,value\n2030-01-01,70\n')
  fs.writeFileSync(path.join(src, 'import-state.json'), '{}')
  fs.utimesSync(path.join(src, 'import-state.json'), new Date('2030-01-02T03:04:05Z'), new Date('2030-01-02T03:04:05Z'))
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(src, 'link-to-file'))
  fs.symlinkSync(outside, path.join(src, 'extract', 'link-to-dir'))
  fs.writeFileSync(path.join(src, 'server.json'), '{"token":"x"}')
  fs.mkdirSync(path.join(src, 'users', '9'), { recursive: true })
  fs.writeFileSync(path.join(src, 'users', '9', 'theirs.csv'), 'someone else')

  const dry = await copyTree({ from: src, to: path.join(root, 'dry'), skipTop: ['server.json', 'users'], dryRun: true })
  assert.equal(fs.existsSync(path.join(root, 'dry')), false, 'a dry run writes nothing')

  const to = path.join(root, 'dst')
  const done = await copyTree({ from: src, to, skipTop: ['server.json', 'users'] })
  assert.deepEqual([done.files, done.bytes], [dry.files, dry.bytes])
  assert.equal(done.files, 2)
  assert.equal(fs.readFileSync(path.join(to, 'extract', 'weight.csv'), 'utf8'), 'date,value\n2030-01-01,70\n')
  assert.equal(fs.statSync(path.join(to, 'import-state.json')).mtime.toISOString(), '2030-01-02T03:04:05.000Z')
  assert.ok(fs.statSync(path.join(to, 'empty')).isDirectory(), 'an empty folder is kept')
  assert.deepEqual(fs.readdirSync(to).sort(), ['empty', 'extract', 'import-state.json'])
  assert.deepEqual(fs.readdirSync(path.join(to, 'extract')), ['weight.csv'], 'the symlinked folder was not copied')
  const skipped = Object.fromEntries(done.skipped.map((s) => [s.path, s.reason]))
  assert.deepEqual(Object.keys(skipped).sort(), ['extract/link-to-dir', 'link-to-file', 'server.json', 'users'])
  assert.match(skipped['link-to-file'], /symbolic link/)
  assert.match(skipped['extract/link-to-dir'], /symbolic link/)
  assert.match(skipped['server.json'], /connection|token|not part/i)
  assert.match(skipped.users, /reserved/)
  // nothing of the outside folder or of the reserved folder reached the copy
  assert.ok(!fs.readdirSync(to, { recursive: true }).some((p) => /secret|theirs|users/.test(String(p))))
})

test('copyTree: a missing source is a refusal, and nothing is written', async (t) => {
  const root = scratch(t)
  await assert.rejects(copyTree({ from: path.join(root, 'nope'), to: path.join(root, 'dst') }), Refusal)
  assert.equal(fs.existsSync(path.join(root, 'dst')), false)
})

test('assertEmptyTarget: a missing or empty folder is fine, anything in it is a refusal that never overwrites', (t) => {
  const root = scratch(t)
  assertEmptyTarget(path.join(root, 'missing'))
  fs.mkdirSync(path.join(root, 'empty'))
  assertEmptyTarget(path.join(root, 'empty'))
  fs.mkdirSync(path.join(root, 'full'))
  fs.writeFileSync(path.join(root, 'full', 'mine.csv'), 'mine')
  assert.throws(() => assertEmptyTarget(path.join(root, 'full')), Refusal)
  assert.equal(fs.readFileSync(path.join(root, 'full', 'mine.csv'), 'utf8'), 'mine')
  fs.writeFileSync(path.join(root, 'afile'), 'x')
  assert.throws(() => assertEmptyTarget(path.join(root, 'afile')), Refusal)
})

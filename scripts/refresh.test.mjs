/* scripts/refresh.mjs — the loop-server image's page refresh, with stubbed steps and a temp site dir (never the real
 * sync / build / data): the sequence protocol (processedSeq never goes backwards), the error codes that never touch the
 * last good publish, the sanity check, the lock, the image version as `commit`, the step timeout and the CLI checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  refresh, imageVersion, readPublished, pageIsSane, tryLock, acquireLock, runNode, main, ERROR_CODES, secondsEnv, realSteps, DEFAULTS, defaultLockFile,
  publishSignin,
} from './refresh.mjs';
import { userRoots, userBuildDir } from '../lib/user-paths.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'refresh.mjs');
const GOOD = '<!doctype html><html><body>fresh</body></html>\n';
const AT = new Date('2026-10-16T10:00:00.123Z');
/** @typedef {Parameters<typeof realSteps>[0]} StepsOpts */

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-mjs-'));
  return {
    root,
    siteDir: path.join(root, 'site'),
    buildDir: path.join(root, 'build', 'personal'),
    lockFile: path.join(root, 'refresh.lock'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Stub steps: `page` is what generate writes (null = nothing), each step's result is configurable, calls are logged.
 * @param {{ buildDir: string }} env
 * @param {{ importOk?: boolean, sync?: boolean, generate?: boolean, manuals?: boolean, page?: string | null, signin?: string | null, onManuals?: () => void, onImport?: () => Promise<void> }} [opts] */
function stubSteps(env, { importOk = true, sync = true, generate = true, manuals = true, page = GOOD, signin = null, onManuals = () => {}, onImport = async () => {} } = {}) {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    steps: {
      import: async () => { calls.push('import'); await onImport(); return importOk; },
      sync: async () => { calls.push('sync'); return sync; },
      generate: async () => {
        calls.push('generate');
        if (page != null) { fs.mkdirSync(env.buildDir, { recursive: true }); fs.writeFileSync(path.join(env.buildDir, 'index.html'), page); }
        // the page build's second output (web/pages/signin.astro): <build>/signin/index.html
        if (signin != null) { fs.mkdirSync(path.join(env.buildDir, 'signin'), { recursive: true }); fs.writeFileSync(path.join(env.buildDir, 'signin', 'index.html'), signin); }
        return generate;
      },
      manuals: async () => { calls.push('manuals'); onManuals(); return manuals; },
    },
  };
}

const status = (/** @type {{ siteDir: string }} */ env) => JSON.parse(fs.readFileSync(path.join(env.siteDir, 'status.json'), 'utf8'));
const run = (/** @type {ReturnType<typeof setup>} */ env, /** @type {import('./refresh.mjs').RefreshSteps} */ steps, /** @type {Partial<Parameters<typeof refresh>[0]>} */ opts = {}) => refresh({ siteDir: env.siteDir, buildDir: env.buildDir, lockFile: env.lockFile, steps, version: '1.2.3', now: () => AT, log: () => {}, ...opts });

test('a pass publishes the page and status.json {publishedAt, commit: <version>, processedSeq}, then the manuals', async () => {
  const env = setup();
  try {
    let statusAtManuals = null;
    const { steps, calls } = stubSteps(env, { onManuals: () => { statusAtManuals = status(env); } });
    const r = await run(env, steps, { seq: 7 });
    assert.deepEqual(r, { ok: true, processedSeq: 7 });
    assert.deepEqual(calls, ['import', 'sync', 'generate', 'manuals']);
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'index.html'), 'utf8'), GOOD);
    assert.deepEqual(status(env), { publishedAt: '2026-10-16T10:00:00Z', commit: '1.2.3', processedSeq: 7 });
    assert.deepEqual(statusAtManuals, status(env), 'status.json is written BEFORE the manuals');
    assert.deepEqual(fs.readdirSync(env.siteDir).sort(), ['index.html', 'status.json'], 'no temp file left in the site');
    assert.ok(!fs.existsSync(env.lockFile), 'the lock is released');
  } finally { env.cleanup(); }
});

test('a failed sync is not fatal: the page is rebuilt from the files on disk and published', async () => {
  const env = setup();
  try {
    const { steps } = stubSteps(env, { sync: false });
    assert.equal((await run(env, steps, { seq: 3 })).ok, true);
    assert.equal(status(env).processedSeq, 3);
    assert.equal(status(env).error, undefined);
  } finally { env.cleanup(); }
});

test('generate failing -> error build with errorSeq; the last good page and publish fields are kept', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env).steps, { seq: 4 });
    const before = status(env);
    const { steps, calls } = stubSteps(env, { generate: false, page: '<html>half' });
    const r = await run(env, steps, { seq: 5 });
    assert.deepEqual(r, { ok: false, code: 'build' });
    assert.deepEqual(status(env), { ...before, error: 'build', errorSeq: 5 });
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'index.html'), 'utf8'), GOOD, 'previous page kept');
    assert.deepEqual(calls, ['import', 'sync', 'generate'], 'no manuals after a failed build');
  } finally { env.cleanup(); }
});

test('an empty or truncated page fails the sanity check (error sanity) and is never copied into the site', async () => {
  for (const page of ['', '<html><body>cut', null]) {
    const env = setup();
    try {
      await run(env, stubSteps(env).steps, { seq: 1 });
      fs.rmSync(env.buildDir, { recursive: true, force: true });
      const r = await run(env, stubSteps(env, { page }).steps, { seq: 2 });
      assert.deepEqual(r, { ok: false, code: 'sanity' }, JSON.stringify(page));
      assert.equal(status(env).errorSeq, 2);
      assert.equal(status(env).processedSeq, 1);
      assert.equal(fs.readFileSync(path.join(env.siteDir, 'index.html'), 'utf8'), GOOD);
    } finally { env.cleanup(); }
  }
});

test('a first install that fails has no publish fields, only the error (the page fails fast)', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env, { generate: false }).steps, { seq: 1 });
    assert.deepEqual(status(env), { error: 'build', errorSeq: 1 });
    assert.ok(!fs.existsSync(path.join(env.siteDir, 'index.html')));
  } finally { env.cleanup(); }
});

test('a later success clears the error; processedSeq never goes backwards', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env).steps, { seq: 10 });
    await run(env, stubSteps(env, { generate: false }).steps, { seq: 11 });
    await run(env, stubSteps(env).steps, { seq: 4 });
    assert.deepEqual(status(env), { publishedAt: '2026-10-16T10:00:00Z', commit: '1.2.3', processedSeq: 10 });
    // no --seq: keeps the published sequence
    assert.equal((await run(env, stubSteps(env).steps, {})).processedSeq, 10);
  } finally { env.cleanup(); }
});

test('a failed manuals step is logged only: the publish stands, no error code', async () => {
  const env = setup();
  try {
    /** @type {string[]} */
    const logs = [];
    const r = await run(env, stubSteps(env, { manuals: false }).steps, { seq: 2, log: (m) => logs.push(m) });
    assert.equal(r.ok, true);
    assert.equal(status(env).error, undefined);
    assert.ok(logs.some((l) => /manuals failed/.test(l)));
  } finally { env.cleanup(); }
});

test('a busy lock skips the run without --wait-lock (exit ok, nothing touched), and fails with lock when waiting', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env).steps, { seq: 1 });
    const before = status(env);
    const held = tryLock(env.lockFile);
    assert.ok(held);
    try {
      const skip = stubSteps(env);
      assert.deepEqual(await run(env, skip.steps, { seq: 2 }), { ok: true, skipped: true });
      assert.deepEqual(skip.calls, []);
      assert.deepEqual(status(env), before);
      const wait = stubSteps(env);
      assert.deepEqual(await run(env, wait.steps, { seq: 3, waitLock: true, lockWaitMs: 50 }), { ok: false, code: 'lock' });
      assert.deepEqual(wait.calls, []);
      assert.deepEqual(status(env), { ...before, error: 'lock', errorSeq: 3 });
    } finally { held.release(); }
    assert.equal((await run(env, stubSteps(env).steps, { seq: 3, waitLock: true })).ok, true, 'free again once released');
  } finally { env.cleanup(); }
});

test('the lock is taken over from a dead holder or a holder that stopped refreshing it', async () => {
  const env = setup();
  try {
    const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    fs.writeFileSync(env.lockFile, `${dead.stdout.trim()}\n`);
    const a = tryLock(env.lockFile);
    assert.ok(a, 'dead pid -> taken over');
    a.release();
    fs.writeFileSync(env.lockFile, `${process.pid}\n`);
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(env.lockFile, old, old);
    const b = tryLock(env.lockFile);
    assert.ok(b, 'stale mtime -> taken over');
    assert.equal(tryLock(env.lockFile), null, 'a live, fresh holder keeps it');
    b.release();
    assert.ok(await acquireLock(env.lockFile, { waitMs: 0 }));
  } finally { env.cleanup(); }
});

test('the error codes are the container subset of refresh.sh (no branch / install)', () => {
  assert.deepEqual([...ERROR_CODES], ['build', 'sanity', 'lock']);
});

test('imageVersion: HC_VERSION (sanitized), else package.json version, never git', () => {
  const env = setup();
  try {
    assert.equal(imageVersion({ env: { HC_VERSION: '1.4.0' } }), '1.4.0');
    assert.equal(imageVersion({ env: { HC_VERSION: '1.4.0"<x>' } }), '1.4.0x');
    fs.writeFileSync(path.join(env.root, 'package.json'), JSON.stringify({ version: '9.8.7' }));
    assert.equal(imageVersion({ env: {}, repoRoot: env.root }), '9.8.7');
    assert.equal(imageVersion({ env: { HC_VERSION: '  ' }, repoRoot: env.root }), '9.8.7');
    assert.equal(imageVersion({ env: {}, repoRoot: path.join(env.root, 'none') }), 'unknown');
  } finally { env.cleanup(); }
});

test('readPublished ignores a garbled status.json; pageIsSane needs a whole document', () => {
  const env = setup();
  try {
    fs.mkdirSync(env.siteDir);
    fs.writeFileSync(path.join(env.siteDir, 'status.json'), '{not json');
    assert.equal(readPublished(env.siteDir), null);
    fs.writeFileSync(path.join(env.siteDir, 'status.json'), JSON.stringify({ error: 'build', errorSeq: 1 }));
    assert.equal(readPublished(env.siteDir), null);
    const f = path.join(env.root, 'p.html');
    fs.writeFileSync(f, GOOD);
    assert.equal(pageIsSane(f), true);
    assert.equal(pageIsSane(path.join(env.root, 'missing.html')), false);
  } finally { env.cleanup(); }
});

test('runNode: exit 0 -> true, non-zero -> false, a step over its timeout is killed -> false', async () => {
  assert.equal(await runNode(['-e', 'process.exit(0)'], { timeoutMs: 5000, log: () => {} }), true);
  assert.equal(await runNode(['-e', 'process.exit(3)'], { timeoutMs: 5000, log: () => {} }), false);
  const t0 = Date.now();
  assert.equal(await runNode(['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 200, log: () => {} }), false);
  assert.ok(Date.now() - t0 < 5000, 'killed at the timeout');
});

test('CLI: HC_SITE_DIR is required, --seq must be a number, bad timeouts are refused, a good run exits 0', async () => {
  const env = setup();
  try {
    /** @type {string[]} */
    const errors = [];
    const error = (/** @type {string} */ m) => errors.push(m);
    assert.equal(await main({}, { env: {}, error }), 2);
    assert.match(/** @type {string} */ (errors.pop()), /HC_SITE_DIR is not set/);
    assert.equal(await main({ seq: '1x' }, { env: { HC_SITE_DIR: env.siteDir }, error }), 2);
    assert.match(/** @type {string} */ (errors.pop()), /--seq must be a whole number/);
    assert.throws(() => secondsEnv({ X: '5m' }, 'X', 1), /invalid X="5m"/);
    let got = /** @type {StepsOpts | null} */ (null);
    const stepsFor = (/** @type {StepsOpts} */ o) => { got = o; return stubSteps({ buildDir: o.buildDir }).steps; };
    const cliEnv = { HC_SITE_DIR: env.siteDir, HC_BUILD_DIR: env.buildDir, HC_VERSION: '2.0.0', HC_REFRESH_STEP_TIMEOUT: '12' };
    assert.equal(await main({ seq: '5', 'wait-lock': true }, { env: cliEnv, stepsFor, error }), 0);
    assert.equal(/** @type {StepsOpts} */ (got).stepTimeoutMs, 12_000);
    assert.equal(/** @type {StepsOpts} */ (got).manualsTimeoutMs, 30_000);
    assert.equal(status(env).commit, '2.0.0');
    assert.equal(status(env).processedSeq, 5);
    assert.equal(await main({ seq: '6' }, { env: cliEnv, stepsFor: (o) => stubSteps({ buildDir: o.buildDir }, { generate: false }).steps, error }), 1);
  } finally { env.cleanup(); }
});

test('CLI: --help prints the usage, an unknown flag exits 2 before anything runs', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/refresh\.mjs/);
  const bad = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8', env: { ...process.env, HC_SITE_DIR: '' } });
  assert.equal(bad.status, 2);
});

test('every error code refresh.mjs writes, and the ingest build code, has a human reason in the page copy (es + en)', async () => {
  const { es, en } = await import('../web/src/i18n/sync-templates.mjs');
  for (const code of [...ERROR_CODES, 'build']) assert.ok(/** @type {Record<string, string>} */ (es.errors)[code] && /** @type {Record<string, string>} */ (en.errors)[code], code);
});

test('the Health import runs before the sync; a failed import is logged only: the page is published, status.json has no error', async () => {
  const env = setup();
  try {
    /** @type {string[]} */
    const logs = [];
    const { steps, calls } = stubSteps(env, { importOk: false });
    const r = await run(env, steps, { seq: 4, log: (m) => logs.push(m) });
    assert.deepEqual(r, { ok: true, processedSeq: 4 });
    assert.deepEqual(calls, ['import', 'sync', 'generate', 'manuals']);
    assert.deepEqual(status(env), { publishedAt: '2026-10-16T10:00:00Z', commit: '1.2.3', processedSeq: 4 }, 'no error code for an import failure');
    assert.ok(logs.some((m) => /import failed, keeping the last extract/.test(m)), logs.join('\n'));
  } finally { env.cleanup(); }
});

test('the lock stays fresh while a long import runs (a refresh older than LOCK_STALE_MS would be taken over)', async () => {
  const env = setup();
  try {
    let fresh = /** @type {number | null} */ (null);
    let takenOver = null;
    const { steps } = stubSteps(env, {
      onImport: async () => {
        await new Promise((r) => setTimeout(r, 400));
        fresh = Date.now() - fs.statSync(env.lockFile).mtimeMs;
        takenOver = tryLock(env.lockFile, { staleMs: 200 });
      },
    });
    assert.equal((await run(env, steps, { seq: 1, lockTouchMs: 50 })).ok, true);
    assert.ok(/** @type {number} */ (fresh) < 200, `lock touched while the import ran (age ${fresh} ms)`);
    assert.equal(takenOver, null, 'a second refresh cannot take the lock over during the import');
  } finally { env.cleanup(); }
});

test('CLI: HC_IMPORT_TIMEOUT (default 1800 s) is the import step\'s own timeout; a bad value is refused', async () => {
  const env = setup();
  try {
    assert.equal(DEFAULTS.importTimeoutS, 1800);
    let got = /** @type {StepsOpts | null} */ (null);
    const stepsFor = (/** @type {StepsOpts} */ o) => { got = o; return stubSteps({ buildDir: o.buildDir }).steps; };
    const cliEnv = { HC_SITE_DIR: env.siteDir, HC_BUILD_DIR: env.buildDir };
    assert.equal(await main({}, { env: cliEnv, stepsFor }), 0);
    assert.equal(/** @type {StepsOpts} */ (got).importTimeoutMs, 1_800_000);
    assert.equal(/** @type {StepsOpts} */ (got).stepTimeoutMs, 300_000);
    assert.equal(await main({}, { env: { ...cliEnv, HC_IMPORT_TIMEOUT: '60' }, stepsFor }), 0);
    assert.equal(/** @type {StepsOpts} */ (got).importTimeoutMs, 60_000);
    await assert.rejects(main({}, { env: { ...cliEnv, HC_IMPORT_TIMEOUT: '30m' }, stepsFor }), /invalid HC_IMPORT_TIMEOUT="30m"/);
  } finally { env.cleanup(); }
});

test('realSteps: the import step runs scripts/import-health.mjs (no import folder -> success, nothing written)', async () => {
  const env = setup();
  try {
    const data = path.join(env.root, 'data');
    /** @type {NodeJS.ProcessEnv} */
    const e = { ...process.env, HC_DATA_DIR: data };
    delete e.HC_FILES_DIR;
    const steps = realSteps({ buildDir: env.buildDir, siteDir: env.siteDir, stepTimeoutMs: 5000, manualsTimeoutMs: 5000, importTimeoutMs: 20_000, env: e });
    assert.equal(await /** @type {() => Promise<boolean>} */ (steps.import)(), true);
    assert.equal(fs.existsSync(data), false);
  } finally { env.cleanup(); }
});

// ---- per user (lib/user-paths.mjs): the same script, pointed at a user's own folders by its environment ----

test('per user: a pass with user 2\'s environment publishes only into users/2 of the site, under its own lock, and never touches the owner\'s page, status or lock', async () => {
  const env = setup();
  try {
    const base = { dataDir: path.join(env.root, 'data'), filesDir: null, siteDir: env.siteDir };
    const one = userRoots(base, 1);
    const two = userRoots(base, 2);
    // a distinct lock per site dir: two users never wait on each other's lock (the builder serialises them), and one user's own passes still exclude each other
    assert.notEqual(defaultLockFile(one.siteDir), defaultLockFile(two.siteDir));
    assert.equal(defaultLockFile(two.siteDir), defaultLockFile(userRoots(base, 2).siteDir));
    // the owner publishes first
    const ownerEnv = { siteDir: one.siteDir, buildDir: env.buildDir };
    assert.deepEqual(await refresh({ seq: 42, siteDir: one.siteDir, buildDir: env.buildDir, lockFile: defaultLockFile(one.siteDir), steps: stubSteps(ownerEnv, { page: '<html>owner</html>\n' }).steps, version: '1', now: () => AT, log: () => {} }), { ok: true, processedSeq: 42 });
    // user 2's CLI run: HC_SITE_DIR, HC_DATA_DIR, HC_FILES_DIR and HC_BUILD_DIR as the server gives that child
    let got = /** @type {StepsOpts | null} */ (null);
    const cliEnv = { HC_SITE_DIR: two.siteDir, HC_DATA_DIR: two.dataDir, HC_FILES_DIR: String(two.filesDir), HC_BUILD_DIR: userBuildDir(env.buildDir, 2), HC_VERSION: '3.0.0' };
    const stepsFor = (/** @type {StepsOpts} */ o) => { got = o; return stubSteps({ buildDir: o.buildDir }, { page: '<html>andrea</html>\n' }).steps; };
    assert.equal(await main({ seq: '8', 'wait-lock': true }, { env: cliEnv, stepsFor }), 0);
    const g = /** @type {StepsOpts} */ (got);
    assert.equal(g.siteDir, two.siteDir);
    assert.equal(g.buildDir, userBuildDir(env.buildDir, 2));
    assert.deepEqual([g.env?.HC_DATA_DIR, g.env?.HC_FILES_DIR], [two.dataDir, String(two.filesDir)], 'the steps (import, syncs, build, manuals) read the user\'s own folders from this environment');
    assert.equal(fs.readFileSync(path.join(two.siteDir, 'index.html'), 'utf8'), '<html>andrea</html>\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(two.siteDir, 'status.json'), 'utf8')).processedSeq, 8);
    // the owner's page and status are exactly as they were
    assert.equal(fs.readFileSync(path.join(one.siteDir, 'index.html'), 'utf8'), '<html>owner</html>\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(one.siteDir, 'status.json'), 'utf8')).processedSeq, 42);
    // user 2's failing pass keeps THEIR last good page and writes the error into THEIR status.json only
    assert.equal(await main({ seq: '9' }, { env: cliEnv, stepsFor: (o) => stubSteps({ buildDir: o.buildDir }, { generate: false }).steps, error: () => {} }), 1);
    const failed = JSON.parse(fs.readFileSync(path.join(two.siteDir, 'status.json'), 'utf8'));
    assert.deepEqual([failed.error, failed.errorSeq, failed.processedSeq], ['build', 9, 8]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(one.siteDir, 'status.json'), 'utf8')).error, undefined);
  } finally { env.cleanup(); }
});

test('an OWNER pass (page, status.json and the manuals mirror, the real manuals step) after another user\'s page exists leaves users/<id>/ of the site dir untouched', async () => {
  const env = setup();
  try {
    const base = { dataDir: path.join(env.root, 'data'), filesDir: null, siteDir: env.siteDir };
    const two = userRoots(base, 2);
    // user 2 published earlier: page, status and their own manuals folder, inside the owner's site dir
    fs.mkdirSync(path.join(two.siteDir, 'manuales'), { recursive: true });
    fs.writeFileSync(path.join(two.siteDir, 'index.html'), '<html>andrea</html>\n');
    fs.writeFileSync(path.join(two.siteDir, 'status.json'), JSON.stringify({ publishedAt: '2026-10-16T09:00:00Z', commit: '1', processedSeq: 8 }));
    fs.writeFileSync(path.join(two.siteDir, 'manuales', 'guide.pdf'), 'andrea manual');
    const snapshot = () => fs.readdirSync(two.siteDir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile()).map((d) => { const f = path.join(d.parentPath, d.name); return [path.relative(two.siteDir, f), fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs]; }).sort();
    const before = snapshot();
    assert.equal(before.length, 3);
    // the owner's data: a profile naming one manual, the manual itself, and a stale file in the owner's published manuales
    fs.mkdirSync(path.join(base.dataDir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(base.dataDir, 'cache', 'profile.json'), JSON.stringify({ devices: [{ name: 'Edge', manual: 'edge.pdf' }] }));
    fs.mkdirSync(path.join(base.dataDir, 'files', 'manuals'), { recursive: true });
    fs.writeFileSync(path.join(base.dataDir, 'files', 'manuals', 'edge.pdf'), '%PDF-1.4 owner manual');
    fs.mkdirSync(path.join(env.siteDir, 'manuales'), { recursive: true });
    fs.writeFileSync(path.join(env.siteDir, 'manuales', 'stale.pdf'), 'stale');
    /** @type {NodeJS.ProcessEnv} */
    const e = { ...process.env, HC_DATA_DIR: base.dataDir };
    delete e.HC_FILES_DIR;
    const real = realSteps({ buildDir: env.buildDir, siteDir: env.siteDir, stepTimeoutMs: 5000, manualsTimeoutMs: 20_000, env: e });
    const { steps } = stubSteps(env, { page: '<html>owner</html>\n' });
    const r = await run(env, { ...steps, manuals: real.manuals }, { seq: 43 });
    assert.deepEqual(r, { ok: true, processedSeq: 43 });
    // the owner's own publish happened (page, status, manuals mirror with its stale file removed)
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'index.html'), 'utf8'), '<html>owner</html>\n');
    assert.equal(status(env).processedSeq, 43);
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'manuales', 'edge.pdf'), 'utf8'), '%PDF-1.4 owner manual');
    assert.equal(fs.existsSync(path.join(env.siteDir, 'manuales', 'stale.pdf')), false);
    assert.ok(fs.existsSync(path.join(env.siteDir, 'users')), 'users/ still there');
    // and user 2's tree is byte- and mtime-identical
    assert.deepEqual(snapshot(), before);
  } finally { env.cleanup(); }
});

// ---- the sign-in page (T4b): the page build's second output, published as <site>/signin.html in every pass ----
const SIGNIN = '<!doctype html><html><body>sign in</body></html>\n';

test('every pass publishes the sign-in page next to the page as signin.html (atomically, no temp file left) and does not change status.json', async () => {
  const env = setup();
  try {
    const { steps } = stubSteps(env, { signin: SIGNIN });
    const r = await run(env, steps, { seq: 7 });
    assert.deepEqual(r, { ok: true, processedSeq: 7 });
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'signin.html'), 'utf8'), SIGNIN);
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'index.html'), 'utf8'), GOOD);
    assert.deepEqual(status(env), { publishedAt: '2026-10-16T10:00:00Z', commit: '1.2.3', processedSeq: 7 });
    assert.deepEqual(fs.readdirSync(env.siteDir).sort(), ['index.html', 'signin.html', 'status.json']);
    // a second pass replaces it
    await run(env, stubSteps(env, { signin: SIGNIN.replace('sign in', 'sign in again') }).steps, { seq: 8 });
    assert.match(fs.readFileSync(path.join(env.siteDir, 'signin.html'), 'utf8'), /sign in again/);
  } finally { env.cleanup(); }
});

test('a missing or broken sign-in page never fails the pass and never replaces the last good one', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env, { signin: SIGNIN }).steps, { seq: 1 });
    /** @type {string[]} */
    const logs = []
    for (const signin of [null, '', '<html>half']) {
      const r = await run(env, stubSteps(env, { signin }).steps, { seq: 2, log: (m) => logs.push(m) });
      assert.equal(r.ok, true, JSON.stringify(signin));
      assert.equal(status(env).error, undefined);
      assert.equal(fs.readFileSync(path.join(env.siteDir, 'signin.html'), 'utf8'), SIGNIN, 'the last good sign-in page stays');
    }
    assert.ok(logs.some((m) => /sign-in page/.test(m)), 'said in the log');
  } finally { env.cleanup(); }
});

test('a failed pass (build error) leaves the sign-in page and the page as they were', async () => {
  const env = setup();
  try {
    await run(env, stubSteps(env, { signin: SIGNIN }).steps, { seq: 1 });
    const r = await run(env, stubSteps(env, { generate: false, signin: '<html>new' }).steps, { seq: 2 });
    assert.equal(r.ok, false);
    assert.equal(fs.readFileSync(path.join(env.siteDir, 'signin.html'), 'utf8'), SIGNIN);
  } finally { env.cleanup(); }
});

test('publishSignin: a copy that cannot be put in place leaves no temp file in the site folder and keeps what was there', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-signin-'));
  try {
    const buildDir = path.join(dir, 'build');
    const siteDir = path.join(dir, 'site');
    fs.mkdirSync(path.join(buildDir, 'signin'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'signin', 'index.html'), '<html>sign in</html>');
    // the destination is a folder: the rename onto it fails after the copy succeeded
    fs.mkdirSync(path.join(siteDir, 'signin.html', 'kept'), { recursive: true });
    /** @type {string[]} */
    const lines = [];
    assert.equal(publishSignin(buildDir, siteDir, (m) => lines.push(m)), false);
    assert.deepEqual(fs.readdirSync(siteDir), ['signin.html']);
    assert.equal(fs.existsSync(path.join(siteDir, 'signin.html', 'kept')), true);
    assert.match(lines.join('\n'), /keeping the previous one/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

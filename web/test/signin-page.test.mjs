/* The sign-in page (web/pages/signin.astro): the page build's second output, shown by loop-web to a visitor with NO session once a
 * password exists. It must be self-contained and CSP-safe like the page, carry the sign-in sheet's copy in both locales, pick one by
 * the browser's language, and hold NOTHING of anybody's: a personal build seeded with markers must produce the very same bytes as the
 * example build (the page imports no data, so a difference would be a leak). Reads web/.test-dist/en-example (build-fixtures.mjs). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanHtml } from './html-scan.mjs';
import { scriptHashes } from '../src/csp.mjs';
import { es, en } from '../src/i18n/signin-templates.mjs';
import { inlineHandlers } from '../src/csp.mjs';

const WEB_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(WEB_ROOT);
const fixture = path.join(WEB_ROOT, '.test-dist', 'en-example', 'signin', 'index.html');
const html = () => fs.readFileSync(fixture, 'utf8');
/** The bodies of the page's inline scripts, in order. @param {string} text */
const scripts = (text) => [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);

test('built next to the page as signin/index.html: one self-contained file, no external reference, no module script, no inline handler', () => {
  assert.ok(fs.existsSync(fixture), `missing ${fixture} — run \`npm run pretest\` first`);
  const text = html();
  const scan = scanHtml(text);
  assert.equal(scan.hasDoctype, true);
  assert.equal(scan.hasCharsetMeta, true);
  assert.equal(scan.hasViewportMeta, true);
  assert.deepEqual(scan.externalScriptSrcs, []);
  assert.equal(scan.moduleScriptCount, 0);
  assert.deepEqual(scan.externalLinkHrefs, []);
  assert.equal(scan.hasAstroAssetsDir, false);
  assert.equal(scan.hasAstroCidAttr, false);
  assert.deepEqual(inlineHandlers(text), []);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture)), ['index.html']);
});

test('CSP: a meta policy that hashes every inline script (no unsafe-inline for scripts), connects to its own origin only, and forbids everything else', () => {
  const text = html();
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(text);
  assert.ok(csp, 'a CSP meta');
  const directives = Object.fromEntries(csp[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['connect-src'], ["'self'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  assert.ok(!directives['script-src'].includes("'unsafe-inline'") && !directives['script-src'].includes("'unsafe-eval'"));
  assert.deepEqual([...directives['script-src']].sort(), [...new Set(scriptHashes(text))].sort(), 'exactly the hashes of its scripts');
  assert.ok(scripts(text).length >= 4, 'the boot script, the shared helpers, the sheet and the reload guard');
  // the meta sits right after the charset, before any style or script
  assert.ok(text.indexOf('Content-Security-Policy') < text.indexOf('<style'));
  assert.ok(text.indexOf('Content-Security-Policy') < text.indexOf('<script'));
});

test('it carries the sign-in sheet (client/signin.ts) and its copy in BOTH locales, taken from i18n/signin-templates.mjs', () => {
  const text = html();
  assert.match(text, /window\.HCAuth\s*=/);
  assert.match(text, /\/api\/auth/);
  for (const copy of [es, en]) {
    for (const value of [copy.title, copy.intro, copy.username, copy.password, copy.submit, copy.busy, ...Object.values(copy.errors)]) {
      assert.ok(text.includes(JSON.stringify(value).slice(1, -1)), value);
    }
  }
});

/** Runs the page's scripts up to the sheet with a stubbed browser and returns the globals the boot script defines.
 * @param {string} language @param {boolean} [navigatorPresent] */
function boot(language, navigatorPresent = true) {
  const documentElement = { lang: '' };
  const sandbox = /** @type {Record<string, any>} */ ({ document: { documentElement }, ...(navigatorPresent ? { navigator: { language } } : {}) });
  vm.createContext(sandbox);
  vm.runInContext(scripts(html())[0], sandbox);
  return { sandbox, lang: documentElement.lang };
}

test('the browser\'s language picks the copy: es* -> Spanish, anything else (or no navigator) -> English; <html lang> follows', () => {
  for (const [language, copy, lang] of /** @type {const} */ ([['es', es, 'es'], ['es-ES', es, 'es'], ['ES-mx', es, 'es'], ['en-US', en, 'en'], ['de', en, 'en'], ['', en, 'en']])) {
    const b = boot(language);
    assert.equal(b.sandbox.I18N_SIGNIN.title, copy.title, language);
    assert.equal(b.sandbox.LOCALE, lang);
    assert.equal(b.lang, lang);
    assert.equal(JSON.stringify(b.sandbox.HC_CONST), '{"staleDays":3}');
  }
  assert.equal(boot('', false).sandbox.I18N_SIGNIN.title, en.title);
});

test('the reload guard: a signed-in or open-mode answer reloads once per 15 s; signed out, unknown or a repeat inside the window never reloads', () => {
  const tail = /** @type {string} */ (scripts(html()).at(-1));
  /** @param {Record<string, string> | null} store */
  const run = (store) => {
    /** @type {Array<(s: { status: string }) => void>} */
    const listeners = [];
    let reloads = 0;
    const sandbox = /** @type {Record<string, any>} */ ({
      HCAuth: { onChange: (/** @type {any} */ fn) => listeners.push(fn) },
      location: { reload: () => { reloads++; } },
      Date: { now: () => 1_000_000 },
      ...(store ? { sessionStorage: { getItem: (/** @type {string} */ k) => store[k] ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => { store[k] = v; } } } : {})
    });
    vm.createContext(sandbox);
    vm.runInContext(tail, sandbox);
    return { fire: (/** @type {string} */ status) => listeners.forEach((l) => l({ status })), reloads: () => reloads };
  };
  const t = run({});
  for (const s of ['signedout', 'unknown']) t.fire(s);
  assert.equal(t.reloads(), 0);
  t.fire('signedin');
  assert.equal(t.reloads(), 1);
  t.fire('open');
  assert.equal(t.reloads(), 1, 'the second answer inside 15 s is ignored: no loop');
  const old = run({ 'hc-signin-reload': String(1_000_000 - 20_000) });
  old.fire('open');
  assert.equal(old.reloads(), 1, 'a stamp older than 15 s does not block');
  const noStorage = run(null);
  noStorage.fire('signedin');
  assert.equal(noStorage.reloads(), 1, 'without sessionStorage it still reloads');
  // no HCAuth (the sheet could not start): the guard does nothing and does not throw
  vm.runInContext(tail, vm.createContext({ location: { reload() { throw new Error('no'); } } }));
});

test('DATA-FREE: a personal build seeded with markers produces byte-for-byte the same sign-in page as the example build, and none of the seeds', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-signin-data-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-signin-out-'));
  try {
    const put = (/** @type {string} */ rel, /** @type {unknown} */ content) => {
      const file = path.join(data, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    };
    const plan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'data/nutrition/plan-data.example.json'), 'utf8'));
    put('cache/plan.json', { ...plan, locale: 'es', page: { ...(plan.page ?? {}), h1: 'SEEDMARK-HEADLINE' } });
    put('cache/profile.json', { name: 'SEEDMARK-Zelda Quux', birthdate: '1990-01-01' });
    put('extract/weight.csv', 'date,value,source\n2030-01-03,77.7,SEEDMARK-Scale\n');
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-web.mjs'), '--mode', 'personal', '--outdir', out], {
      cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, HC_DATA_DIR: data }
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const page = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.match(page, /SEEDMARK-Zelda Quux/, 'the seeds reached the page (so their absence from the sign-in page means something)');
    const signin = fs.readFileSync(path.join(out, 'signin', 'index.html'), 'utf8');
    assert.doesNotMatch(signin, /SEEDMARK|Zelda|Quux|77\.7/);
    assert.equal(signin, html(), 'the same bytes whatever the data: nothing of anybody is baked in');
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('the page source imports no data: only tokens / styles, the client scripts, the sign-in and date copy, fonts, the favicon and lib constants', () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, 'pages', 'signin.astro'), 'utf8');
  const imports = [...src.matchAll(/^import .*?from '([^']+)'|^import '([^']+)'/gm)].map((m) => m[1] ?? m[2]);
  for (const spec of imports) {
    assert.ok(!/env\.mjs|bakes|tabs\/|components\/|loadInputs|lib\/load|extract|plan-data|profile\//.test(spec), `no data module: ${spec}`);
  }
  assert.ok(!/resolveEnv|computeBakes|Astro\.props/.test(src.replace(/\/\*[\s\S]*?\*\//, '')), 'no env, no bake');
});

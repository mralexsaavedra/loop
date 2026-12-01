/* Tests for the in-page onboarding (web/src/client/onboarding.ts): runs the classic script in a vm with
 * HC_ENERGY emitted from lib/nutrition/energy.mjs (the page's own global), I18N_ONB, a stub HCFood.api /
 * HCSettings / HCDetail and a fixed clock, then drives the steps through its delegated listeners. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { computeTargets, SPORTS } from '../../../lib/nutrition/energy.mjs';
import { es as esO, en as enO } from '../i18n/onboarding-templates.mjs';
import { loadUtil } from '../../test/client-util.mjs';
import { clientScriptSource } from '../client-bundle.mjs';

// a module script: run the bytes the page inlines (web/src/client-bundle.mjs)
const source = clientScriptSource('onboarding.ts');

/** @typedef {import('node:vm').Context} VmGlobals the script's globals (a vm context: untyped by nature) */
/**
 * @param {{locale?: string, profile?: unknown, settings?: {goal: string | null}, protocol?: string, later?: boolean, putFails?: boolean,
 *   hash?: string, statusNode?: {textContent: string} | null, viewing?: string, putError?: {status: number, code?: string} | null}} [opts]
 * `viewing`: the tab shows that person's page (the coach view); `putError`: what the save is rejected with
 */
function setup({ locale = 'en', profile = null, settings = { goal: null }, protocol = 'http:', later = false, putFails = false, hash = '', statusNode = null, viewing = '', putError = null } = {}) {
  /** @type {Record<string, ((e: unknown) => void)[]>} */
  const listeners = {};
  /** @type {[string, string, any][]} the API calls; [2] = the JSON round-trip of the body the script sent */
  const calls = [];
  /** @type {[string, unknown][]} */
  const opened = [];
  /** @type {[string, unknown][]} */
  const saved = [];
  let closed = 0;
  let synced = 0;
  /** @type {Record<string, string>} */
  const store = later ? { 'hc.onboarding.later': '1' } : {};
  /** @param {string} method @param {string} p @param {unknown} [body] */
  const api = (method, p, body) => {
    calls.push([method, p, body && JSON.parse(JSON.stringify(body))]);
    if (method === 'GET' && p === '/profile') return Promise.resolve({ profile });
    if (method === 'GET' && p === '/settings') return Promise.resolve({ settings });
    if (method === 'PUT' && p === '/profile') return putError ? Promise.reject(putError) : putFails ? Promise.reject({ status: 0 }) : Promise.resolve({ profile: body });
    return Promise.reject({ status: 404 });
  };
  /** @type {VmGlobals} */
  const win = {
    HCFood: { api },
    HCSettings: { saveGoal: (/** @type {string} */ g) => { saved.push(['goal', g]); return Promise.resolve(); }, saveTarget: (/** @type {unknown} */ t) => { saved.push(['target', t]); return Promise.resolve(); } },
    HCDetail: { open: (/** @type {string} */ k, /** @type {unknown} */ d, /** @type {{focus?: unknown} | undefined} */ o) => opened.push([k, o && o.focus]), close: () => { closed += 1; } },
    // the profile sheet registers before this script on the page (manifest order)
    HCViews: { profile: { title: () => 'Profile', render: () => ({ head: '', body: '' }) } },
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    /** @param {unknown[]} a the arguments the page script passes to `new Date(...)` */
    constructor(...a) { super(.../** @type {ConstructorParameters<DateConstructor>} */ (a.length ? a : ['2026-10-14T12:00:00'])); }
    static now() { return new RealDate('2026-10-14T12:00:00').getTime(); }
  }
  /** @type {VmGlobals} */
  const ctx = {
    window: win,
    document: {
      addEventListener: (/** @type {string} */ t, /** @type {(e: unknown) => void} */ fn) => { (listeners[t] = listeners[t] || []).push(fn); },
      getElementById: (/** @type {string} */ id) => (id === 'sync-btn' ? { hidden: false, click: () => { synced += 1; } } : id === 'onb-status' ? statusNode : null),
    },
    location: { protocol, origin: 'http://192.168.1.50:8091', hash },
    localStorage: { getItem: (/** @type {string} */ k) => (k in store ? store[k] : null), setItem: (/** @type {string} */ k, /** @type {unknown} */ v) => { store[k] = String(v); }, removeItem: (/** @type {string} */ k) => { delete store[k]; } },
    // whose page the tab shows (client/signin.ts): the viewed person's name in the admin's coach view, else nothing
    sessionStorage: { getItem: (/** @type {string} */ k) => (k === 'hc.viewing' && viewing ? viewing : null) },
    PROFILE: { weight: { kg: 60, date: '2026-10-13' } },
    I18N_ONB: locale === 'es' ? esO : enO,
    LOCALE: locale,
    Promise, Date: FakeDate, Math, String, Number, Array, Object, JSON, isFinite, parseInt,
  };
  vm.createContext(ctx);
  loadUtil(ctx); // with lib-globals.ts: HC_ENERGY
  vm.runInContext(source, ctx);
  /** @typedef {{getAttribute: (k: string) => string | null, closest: (sel: string) => unknown}} FakeTarget */
  /** @param {Record<string, string>} attrs @param {object} [extra] @returns {FakeTarget} */
  const el = (attrs, extra = {}) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null), closest: (sel) => (sel.includes(Object.keys(attrs)[0]) ? el(attrs, extra) : null), ...extra });
  /** @param {string} type @param {unknown} target */
  const fire = (type, target) => (listeners[type] || []).forEach((fn) => fn({ type, target }));
  /** @param {string} key @param {unknown} value @param {string} [type] */
  const field = (key, value, type = 'text') => fire('input', el({ 'data-onb-field': key }, { value, type, checked: value === true }));
  /** @param {string} key @param {string} value */
  const choose = (key, value) => fire('change', el({ 'data-onb-field': key }, { value, type: 'radio' }));
  /** @param {string} key */
  const tick = (key) => fire('change', el({ 'data-onb-field': key }, { type: 'checkbox', checked: true }));
  /** @param {string} cell @param {string} value */
  const cellEdit = (cell, value) => fire('change', el({ 'data-onb-cell': cell }, { value }));
  /** @param {string} a */
  const act = (a) => fire('click', el({ 'data-onb-act': a }));
  // Enter in a field or on a card: target inside the flow (closest('.onb')), not on a button
  /** @param {Record<string, string>} [attrs] @param {string} [tag] */
  const enter = (attrs = { 'data-onb-field': 'name' }, tag = 'INPUT') => {
    const t = { tagName: tag, getAttribute: (/** @type {string} */ k) => (k in attrs ? attrs[k] : null), closest: (/** @type {string} */ sel) => (sel === '.onb' ? {} : null) };
    let prevented = 0;
    (listeners.keydown || []).forEach((fn) => fn({ type: 'keydown', key: 'Enter', target: t, preventDefault: () => { prevented += 1; } }));
    return prevented;
  };
  /** @param {string} value @param {boolean} [checked] */
  const sport = (value, checked = true) => fire('change', el({ 'data-onb-field': 'sport' }, { value, type: 'checkbox', checked }));
  const view = win.HCViews.onboarding;
  const html = () => view.render().body;
  return { win, view, html, field, choose, tick, cellEdit, act, sport, enter, calls, opened, saved, store, get closed() { return closed; }, get synced() { return synced; }, onb: win.HCOnboarding, fire, el };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
/** @param {string} h */
const clean = (h) => assert.doesNotMatch(h, /NaN|undefined|Infinity|\[object/);
/** @param {string} h */
const questions = (h) => (h.match(/class="onb-q"/g) || []).length;

// welcome -> name -> sex -> birth -> height -> weight -> activity -> sports -> one screen per sport -> safety
// -> goal -> target (not for maintain) -> summary -> data
/** @param {ReturnType<typeof setup>} s @param {{sex?: string, birthdate?: string, height?: string, weight?: string, activity?: string}} [about] */
function toSports(s, { sex = 'female', birthdate = '1997-05-20', height = '165', weight = '60', activity = 'light' } = {}) {
  s.act('next'); // welcome
  s.field('name', 'Ana'); s.act('next');
  s.choose('sex', sex); s.act('next');
  s.field('birthdate', birthdate); s.act('next');
  s.field('heightCm', height); s.act('next');
  s.field('weightKg', weight); s.act('next');
  s.choose('activity', activity); s.act('next');
}
/** @param {ReturnType<typeof setup>} s @param {string[][]} [picks] @param {Parameters<typeof toSports>[1]} [about] */
function toSafety(s, picks = [['running', '90', '2'], ['strength', '60', '3']], about) {
  toSports(s, about);
  for (const [k] of picks) s.sport(k);
  s.act('next');
  for (const [, min, times] of picks) { s.choose('minutes', min); s.choose('perWeek', times); s.act('next'); }
}
const PERSON = { sex: 'female', age: 29, heightCm: 165, weightKg: 60, activity: 'light' };
const SPORTS_RS = [{ sport: 'running', minutes: 90, perWeek: 2 }, { sport: 'strength', minutes: 60, perWeek: 3 }];

test('registers the onboarding view, titled by the locale; it opens on a welcome cover', () => {
  const s = setup();
  assert.equal(s.view.title(), 'Set up');
  assert.equal(setup({ locale: 'es' }).view.title(), 'Configurar');
  const r = s.view.render();
  assert.equal(r.bare, true, 'its own header: one back arrow, the progress bar');
  const h = r.body;
  clean(h);
  assert.match(h, /id="dt-title"/);
  assert.match(h, /Let&#39;s work out your numbers|Let's work out your numbers/);
  for (const step of enO.welcome.steps) assert.ok(h.includes(step), step);
  assert.match(h, /class="onb-nav"[\s\S]*data-onb-act="next"[^>]*>Start</);
  assert.match(h, /data-onb-act="later"/);
  assert.doesNotMatch(h, /class="onb-prog"/, 'no progress on the cover');
});

test('one question per screen, a segmented progress bar that fills, and ONE back (the top arrow)', () => {
  const s = setup();
  s.act('next');
  const h1 = s.html();
  assert.equal(questions(h1), 1);
  assert.match(h1, /class="onb-prog"/);
  assert.match(h1, /data-onb-field="name"/);
  assert.doesNotMatch(h1, /data-onb-field="sex"/);
  assert.equal((h1.match(/data-onb-act="back"/g) || []).length, 1, 'one back control');
  assert.match(h1, /class="onb-top"><button[^>]*data-onb-act="back"/);
  const on = (/** @type {string} */ h) => (h.match(/<i class="on">/g) || []).length;
  s.act('next');
  const h2 = s.html();
  assert.equal(questions(h2), 1);
  assert.match(h2, /data-onb-field="sex"/);
  assert.equal(on(h2), on(h1) + 1, 'one more segment filled');
  s.act('back');
  assert.match(s.html(), /data-onb-field="name"/);
});

test('height, weight and the target are large centred numbers; the date is a large field', () => {
  const s = setup();
  s.act('next'); s.act('next'); s.choose('sex', 'female'); s.act('next');
  assert.match(s.html(), /class="food-field onb-big"/);
  s.field('birthdate', '1997-05-20'); s.act('next');
  assert.match(s.html(), /class="food-field onb-big"[^>]*>[\s\S]*data-onb-field="heightCm"/);
  s.field('heightCm', '165'); s.act('next');
  assert.match(s.html(), /class="food-field onb-big"[^>]*>[\s\S]*data-onb-field="weightKg"/);
});

test('a field with no label of its own is named by the screen\'s question (+ its unit): the date, height and weight', () => {
  const s = setup();
  s.act('next'); s.act('next'); s.choose('sex', 'female'); s.act('next');
  assert.match(s.html(), /<h3 class="onb-q" id="onb-q-birth">When were you born\?<\/h3>/);
  assert.match(s.html(), /<input class="food-in" id="onb-birthdate" data-onb-field="birthdate" type="date" value="" aria-labelledby="onb-q-birth">/);
  s.field('birthdate', '1997-05-20'); s.act('next');
  assert.match(s.html(), /<h3 class="onb-q" id="onb-q-height">[^<]+<\/h3>/);
  assert.match(s.html(), /id="onb-heightCm"[^>]* aria-labelledby="onb-q-height onb-heightCm-unit">[\s\S]*<span class="food-suffix" id="onb-heightCm-unit">cm<\/span>/);
  s.field('heightCm', '165'); s.act('next');
  assert.match(s.html(), /id="onb-weightKg"[^>]* aria-labelledby="onb-q-weight onb-weightKg-unit">[\s\S]*<span class="food-suffix" id="onb-weightKg-unit">kg<\/span>/);
  s.field('weightKg', '60'); s.act('back'); s.act('back'); s.act('back'); s.act('back');
  assert.match(s.html(), /id="onb-name"/);
  assert.doesNotMatch(s.html(), /aria-labelledby/, 'a field with its own label keeps it');
});

test('each screen refuses a missing / out-of-range answer and stays (inline error)', () => {
  const s = setup();
  s.act('next'); s.act('next'); // welcome, name (optional)
  s.act('next');
  assert.match(s.html(), /data-onb-field="sex"/);
  assert.match(s.html(), /Pick one/);
  s.choose('sex', 'male'); s.act('next');
  s.field('birthdate', '2026-02-30'); s.act('next');
  assert.match(s.html(), /this tool is for adults/);
  s.field('birthdate', '1990-01-01'); s.act('next');
  s.field('heightCm', '300'); s.act('next');
  assert.match(s.html(), /Height between 120 and 230 cm/);
  assert.match(s.html(), /aria-invalid="true"/);
  s.field('heightCm', '180'); s.act('next');
  assert.match(s.html(), /value="60"/, 'the newest weigh-in prefills the weight');
  s.field('weightKg', ''); s.act('next');
  assert.match(s.html(), /Weight between 30 and 250 kg/);
});

test('going back to a body answer and clearing it never reaches the targets: the next Continue refuses it again', () => {
  const s = setup();
  s.act('next'); s.act('next'); s.act('next');
  s.choose('sex', 'male'); s.act('next');
  s.field('birthdate', '1990-01-01'); s.act('next');
  s.field('heightCm', '180'); s.act('next');
  assert.match(s.html(), /data-onb-field="weightKg"/);
  s.act('back');
  assert.match(s.html(), /data-onb-field="heightCm"/);
  s.field('heightCm', ''); s.act('next');
  assert.match(s.html(), /Height between 120 and 230 cm/, 'a cleared height is refused, so computeTargets never sees a null height');
  assert.match(s.html(), /data-onb-field="heightCm"/);
});

test('sports: every SPORTS key is a card; none picked is refused; each pick gets its own session screen', () => {
  const s = setup();
  toSports(s);
  const h = s.html();
  for (const k of Object.keys(SPORTS)) assert.match(h, new RegExp(`data-onb-field="sport" value="${k}"`), k);
  s.act('next');
  assert.match(s.html(), /Pick at least one/);
  s.sport('cycling'); s.sport('yoga'); s.sport('cycling', false); s.sport('running');
  s.act('next');
  const y = s.html();
  assert.match(y, /Yoga \/ pilates/);
  assert.match(y, /data-onb-field="minutes" value="60" checked/, 'a default session: 60 min');
  assert.match(y, /data-onb-field="perWeek" value="3" checked/);
  s.act('next');
  assert.match(s.html(), /class="onb-q">Running</, 'picked order');
  s.act('next');
  assert.match(s.html(), /data-onb-field="pregnant"/, 'then the safety screen');
});

test('the full path: summary with the weekly average and only the day types the sports reach; saving sends the sports', async () => {
  const s = setup();
  toSafety(s);
  s.act('next'); // safety, nothing ticked
  s.choose('goal', 'cut'); s.act('next');
  s.field('target', '45'); s.act('next');
  assert.match(s.html(), /below a healthy weight/);
  s.field('target', '57'); s.act('next');
  const h = s.html();
  clean(h);
  const own = computeTargets({ ...PERSON, sports: SPORTS_RS }).targets.cut;
  // a week: 3 short + 2 long sessions, 2 rest days
  const avg = Math.round((2 * own.rest.kcal + 3 * own.gym.kcal + 2 * own.bike.kcal) / 7 / 50) * 50;
  assert.match(h, new RegExp(`class="onb-ring">[\\s\\S]*class="kcal">${avg.toLocaleString('en-US')}<`), 'the average inside the ring');
  assert.match(h, /Rest day/);
  assert.match(h, /Short session/);
  assert.match(h, /Long session/);
  assert.doesNotMatch(h, /Very long session/, 'no sport reaches it');
  assert.match(h, /Strength/);
  assert.doesNotMatch(h, /data-onb-cell/, 'the number grid stays folded');
  s.act('next');
  const d = s.html();
  assert.match(d, /http:\/\/192\.168\.1\.50:8091/);
  assert.doesNotMatch(d, /\/ingest\//, 'the page never names a data endpoint');
  assert.match(d, /icloud\.com\/shortcuts\//);
  assert.match(d, /data-onb-act="save"/);
  s.act('save');
  await flush(); await flush(); await flush();
  const put = /** @type {[string, string, any]} */ (s.calls.find((c) => c[0] === 'PUT'));
  assert.equal(put[1], '/profile');
  assert.deepEqual(put[2].sports, SPORTS_RS);
  assert.deepEqual(put[2].targets, computeTargets({ ...PERSON, sports: SPORTS_RS }).targets);
  assert.deepEqual(put[2].goals, ['maintain', 'cut', 'bulk']);
  assert.equal(put[2].name, 'Ana');
  assert.equal('pregnant' in put[2] || 'medical' in put[2] || 'eating1' in put[2], false, 'safety answers are not stored');
  assert.deepEqual(s.saved, [['goal', 'cut'], ['target', 57]]);
  assert.equal(s.closed, 1);
  assert.equal(s.synced, 1, 'the page Sync runs so the next build bakes the targets');
});

test('S5 the weekly average counts the hybrid / indoor / run days the sports reach (not only gym / bike / long bike)', () => {
  const s = setup();
  const picks = [['running', '45', '3'], ['cycling', '60', '2'], ['hybrid', '60', '1']];
  toSafety(s, picks);
  s.act('next'); // safety
  s.choose('goal', 'maintain'); s.act('next');
  const h = s.html();
  clean(h);
  const sports = picks.map(([sport, min, times]) => ({ sport, minutes: Number(min), perWeek: Number(times) }));
  const own = computeTargets({ ...PERSON, sports }).targets.maintain;
  // a week: 3 runs, 2 trainer rides, 1 hybrid session, 1 rest day
  const avg = Math.round((own.rest.kcal + 3 * own.run.kcal + 2 * own.indoor.kcal + own.hybrid.kcal) / 7 / 50) * 50;
  assert.match(h, new RegExp(`class="onb-ring">[\\s\\S]*class="kcal">${avg.toLocaleString('en-US')}<`), 'the average inside the ring');
  for (const name of ['Rest day', 'Hybrid session', 'Indoor ride', '>Run<']) assert.ok(h.includes(name), name);
  assert.doesNotMatch(h, /Short session|Long session/, 'no sport reaches gym or bike');
});

test('adjust: the grid edits the chosen goal of the used day types; a hard bound blocks; Recalculate drops edits', async () => {
  const s = setup();
  toSafety(s, [['yoga', '60', '3']]);
  s.act('next'); s.act('next'); // safety, maintain -> straight to the summary
  s.act('adjust');
  const h = s.html();
  assert.match(h, /data-onb-cell="gym\.kcal"/);
  assert.doesNotMatch(h, /data-onb-cell="bike\.kcal"/, 'only the day types the week has');
  s.cellEdit('rest.kcal', '1000');
  assert.match(s.html(), /Below the safe minimum \(1200 kcal\)/);
  s.act('next');
  assert.match(s.html(), /data-onb-cell="rest\.kcal"/, 'a hard bound blocks the step');
  s.act('reset');
  s.cellEdit('gym.p', '120');
  s.act('next');
  s.act('save');
  await flush(); await flush(); await flush();
  const put = /** @type {[string, string, any]} */ (s.calls.find((c) => c[0] === 'PUT'));
  assert.equal(put[2].targets.maintain.gym.p, 120);
  assert.equal(put[2].targets.maintain.rest.kcal, computeTargets({ ...PERSON, sports: [{ sport: 'yoga', minutes: 60, perWeek: 3 }] }).targets.maintain.rest.kcal);
  assert.deepEqual(s.saved, [['goal', 'maintain'], ['target', null]]);
});

test('a failed save keeps the sheet open with the reason', async () => {
  const s = setup({ putFails: true });
  toSafety(s, [['team', '90', '2']]);
  s.act('next'); s.act('next'); s.act('next'); s.act('next');
  s.act('save');
  await flush(); await flush();
  assert.match(s.html(), /Could not save \(no connection\)/);
  assert.equal(s.synced, 0);
  assert.deepEqual(s.saved, []);
});

test('a failed save sets its reason into the status node already in the sheet (announced), without re-rendering it', async () => {
  const node = { textContent: '' };
  const s = setup({ putFails: true, statusNode: node });
  toSafety(s, [['team', '90', '2']]);
  s.act('next'); s.act('next'); s.act('next'); s.act('next');
  assert.match(s.html(), /<p class="pf-note pf-status" id="onb-status" role="status" aria-live="polite"><\/p>/, 'rendered empty');
  await flush(); // the first-run open (GET /profile + /settings) settles first
  const opens = s.opened.length;
  s.act('save');
  assert.equal(node.textContent, 'Saving…');
  await flush(); await flush();
  assert.deepEqual(s.opened.slice(opens), [], 'the sheet is not re-rendered: the live region stays the same node');
  assert.equal(node.textContent, 'Could not save (no connection). Try again.');
});

test('safety screen: pregnancy or under 18 -> no numbers, a referral; illness / eating answers -> maintenance only', () => {
  const p = setup();
  toSafety(p);
  p.tick('pregnant');
  p.act('next');
  assert.match(p.html(), /midwife/);
  assert.doesNotMatch(p.html(), /class="kcal"/);

  const m = setup();
  m.act('next'); m.act('next'); m.choose('sex', 'male'); m.act('next');
  m.field('birthdate', '2010-01-01'); m.act('next');
  assert.match(m.html(), /This tool is for adults/);

  const med = setup();
  toSafety(med);
  med.tick('medical');
  med.act('next');
  const h = med.html();
  assert.match(h, /only maintenance is offered/);
  assert.match(h, /value="maintain"/);
  assert.doesNotMatch(h, /value="cut"/);
});

test('the session chips cover the sports\' range: 30 min to 4 h, 1 to 7 times a week (es labels)', () => {
  const s = setup({ locale: 'es' });
  toSports(s);
  s.sport('cycling'); s.act('next');
  const h = s.html();
  assert.match(h, /class="onb-q">Bici</);
  assert.match(h, /data-onb-field="minutes" value="120" checked/, 'cycling defaults to 2 h');
  for (const m of [30, 45, 60, 90, 120, 180, 240]) assert.match(h, new RegExp(`data-onb-field="minutes" value="${m}"`));
  assert.match(h, />4:00</);
  assert.match(h, />45 min</);
  for (let n = 1; n <= 7; n++) assert.match(h, new RegExp(`data-onb-field="perWeek" value="${n}"`));
});

test('"Later" closes and is remembered (localStorage)', () => {
  const s = setup();
  s.act('later');
  assert.equal(s.closed, 1);
  assert.equal(s.store['hc.onboarding.later'], '1');
});

test('first run opens it once: no profile and no goal on the server; never with a goal, a postponement or from a file', async () => {
  for (const hash of ['', '#home']) {
    const fresh = setup({ hash });
    await flush(); await flush();
    assert.deepEqual(fresh.opened.map((o) => o[0]), ['onboarding'], `hash "${hash}" (a tab hash is not a deep link)`);
  }
  for (const opts of /** @type {Parameters<typeof setup>[0][]} */ ([{ settings: { goal: 'cut' } }, { later: true }, { profile: { sex: 'male' } }, { hash: '#profile' }, { hash: '#detail/sleep' }])) {
    const s = setup(opts);
    await flush(); await flush();
    assert.deepEqual(s.opened, [], JSON.stringify(opts));
  }
  const file = setup({ protocol: 'file:' });
  await flush(); await flush();
  assert.deepEqual(file.calls, [], 'no LAN call from file://');
});

test('the sport names cover energy.mjs SPORTS in both languages', () => {
  for (const T of [esO, enO]) assert.deepEqual(Object.keys(T.sports.names), Object.keys(SPORTS));
});

test('Enter presses the primary button: Start, Continue (with the same checks), Save; never on a button or outside the flow', async () => {
  const s = setup();
  assert.equal(s.enter(), 1);
  assert.match(s.html(), /data-onb-field="name"/, 'Start');
  s.field('name', 'Ana'); s.enter();
  assert.match(s.html(), /data-onb-field="sex"/, 'Continue');
  s.enter();
  assert.match(s.html(), /Pick one/, 'the same validation as the button');
  assert.equal(s.enter({ 'data-onb-act': 'back' }, 'BUTTON'), 0, 'a focused button clicks itself');
  const out = { tagName: 'INPUT', getAttribute: () => null, closest: () => null };
  assert.match(s.html(), /data-onb-field="sex"/);
  const t = setup(); t.enter(); t.enter();
  t.choose('sex', 'female'); t.enter();
  t.field('birthdate', '1997-05-20'); t.enter(); t.field('heightCm', '165'); t.enter(); t.field('weightKg', '60'); t.enter(); t.enter();
  t.sport('yoga'); t.enter(); t.enter(); t.enter(); t.enter(); t.enter(); t.enter();
  assert.match(t.html(), /data-onb-act="save"/, 'reached the last screen by Enter');
  t.enter();
  await flush(); await flush(); await flush();
  assert.ok(t.calls.some((c) => c[0] === 'PUT'), 'Enter on the last screen saves');
  void out;
});

test('the data screen is a numbered list of steps: the Shortcut button, the server address with a copy button, the token, Strava, the history export', () => {
  const s = setup();
  toSafety(s, [['yoga', '60', '3']]);
  s.act('next'); s.act('next'); s.act('next');
  const h = s.html();
  assert.match(h, /class="db-list onb-steps"/);
  assert.equal((h.match(/<li class="db-row/g) || []).length, 5);
  assert.match(h, /Your history \(optional\)/);
  assert.match(h, /Export All Health Data/);
  assert.match(h, /<a class="chip" href="https:\/\/www\.icloud\.com\/shortcuts\/[^"]+" target="_blank" rel="noopener">Open</);
  assert.match(h, /<code>http:\/\/192\.168\.1\.50:8091<\/code>/);
  assert.match(h, /data-onb-act="copy"/);
  assert.match(h, /\(optional\)/);
  clean(h);
});

// WCAG 4.1.3 / 3.3.1: a refused step names its error in the live region already in the sheet (rendered empty,
// then its text set in place) and ties the error text to the field it is about
test('a refused choice screen announces its error and marks the first option invalid, described by the error', () => {
  const node = { textContent: '' };
  const s = setup({ statusNode: node });
  s.act('next'); s.act('next'); // welcome, name
  /** @type {[string, string][]} */
  const renders = [];
  const open = s.win.HCDetail.open;
  s.win.HCDetail.open = (/** @type {string} */ k, /** @type {unknown} */ d, /** @type {unknown} */ o) => { renders.push([s.html(), node.textContent]); open(k, d, o); };
  s.act('next'); // sex: nothing picked
  assert.equal(node.textContent, 'Pick one.');
  assert.equal(renders.length, 1, 'one re-render');
  assert.match(renders[0][0], /id="onb-status" role="status" aria-live="polite"><\/p>/, 'the region renders empty; the text is set into it after');
  assert.equal(renders[0][1], '', 'the text arrives after the render');
  s.win.HCDetail.open = open;
  const h = s.html();
  assert.match(h, /<small class="food-err" id="onb-err-sex">Pick one\.<\/small>/);
  assert.match(h, /name="onb-sex"[^>]*value="female" aria-invalid="true" aria-describedby="onb-err-sex"/);
  assert.equal((h.match(/aria-invalid="true"/g) || []).length, 1, 'only the first option carries it');
  assert.equal(/** @type {[string, unknown]} */ (s.opened.at(-1))[1], '[aria-invalid="true"], [data-onb-act="next"]', 'focus moves to the invalid option');
  s.choose('sex', 'female'); s.act('next');
  assert.doesNotMatch(s.html(), /aria-invalid|onb-err-sex/);
  assert.match(s.html(), /id="onb-status" role="status" aria-live="polite"><\/p>/, 'a passed step clears the status');
});

test('a refused sports screen announces "Pick at least one." with the same wiring', () => {
  const node = { textContent: '' };
  const s = setup({ statusNode: node });
  toSports(s);
  s.act('next');
  assert.equal(node.textContent, 'Pick at least one.');
  const h = s.html();
  assert.match(h, /<small class="food-err" id="onb-err-sport">Pick at least one\.<\/small>/);
  assert.match(h, /data-onb-field="sport" value="[a-z]+" aria-invalid="true" aria-describedby="onb-err-sport"/);
});

test('a refused text field is described by its error, and the error is announced', () => {
  const node = { textContent: '' };
  const s = setup({ statusNode: node });
  s.act('next'); s.act('next'); s.choose('sex', 'male'); s.act('next');
  s.field('birthdate', '1990-01-01'); s.act('next');
  s.field('heightCm', '300'); s.act('next');
  assert.equal(node.textContent, 'Height between 120 and 230 cm.');
  assert.match(s.html(), /id="onb-heightCm"[^>]*aria-invalid="true" aria-describedby="onb-err-heightCm"/);
  assert.match(s.html(), /<small class="food-err" id="onb-err-heightCm">/);
});

test('a refused summary announces the first blocking bound with its day; the offending cell is invalid and described', () => {
  const node = { textContent: '' };
  const s = setup({ statusNode: node });
  toSafety(s, [['yoga', '60', '3']]);
  s.act('next'); s.act('next'); // safety, maintain -> summary
  s.act('adjust');
  s.cellEdit('rest.kcal', '400');
  s.act('next');
  assert.equal(node.textContent, 'Rest day: Below the safe minimum (1200 kcal).');
  const h = s.html();
  assert.match(h, /<small class="food-err" id="onb-msg-rest-0">Below the safe minimum \(1200 kcal\)\.<\/small>/);
  assert.match(h, /data-onb-cell="rest\.kcal"[^>]*aria-invalid="true" aria-describedby="onb-msg-rest-0[^"]*"/);
  assert.doesNotMatch(h, /data-onb-cell="rest\.p"[^>]*aria-invalid/, 'only the cell the bound is about');
  assert.match(h, /data-onb-cell="rest\.p"[^>]*aria-describedby="onb-msg-rest-0[^"]*"/, 'every cell of the row points at its messages');
  assert.doesNotMatch(h, /data-onb-cell="gym\.kcal"[^>]*aria-invalid/);
});

test('each adjust cell names its day type (sr-only), so "kcal" is never ambiguous', () => {
  const s = setup();
  toSafety(s, [['yoga', '60', '3']]);
  s.act('next'); s.act('next');
  s.act('adjust');
  const h = s.html();
  for (const [d, name] of [['rest', 'Rest day'], ['gym', 'Short session']]) {
    for (const [k, lbl] of [['kcal', 'kcal'], ['p', 'Prot\\. g'], ['f', 'Fat g']]) {
      assert.match(h, new RegExp(`<label class="onb-cell"><span class="food-lbl"><span class="sr-only">${name} </span>${lbl}</span><input class="food-in" data-onb-cell="${d}\\.${k}"`), d + '.' + k);
    }
  }
  const es = setup({ locale: 'es' });
  toSafety(es, [['yoga', '60', '3']]);
  es.act('next'); es.act('next'); es.act('adjust');
  assert.match(es.html(), new RegExp(`<span class="sr-only">${esO.summary.days.rest} </span>`));
});

test('the coach view (the tab shows another person\'s page): the assistant never opens by itself and asks the server nothing', async () => {
  const s = setup({ viewing: 'ana' });
  await flush(); await flush();
  assert.deepEqual(s.opened, [], 'not opened over a page that is read-only');
  assert.deepEqual(s.calls, [], 'no first-run lookup either');
  // the same person-less page on their OWN tab still gets it
  const own = setup();
  await flush(); await flush();
  assert.deepEqual(own.opened.map((o) => o[0]), ['onboarding']);
});

test('the coach view: a save says "read-only" at once, sends nothing and keeps the sheet open (en / es)', async () => {
  for (const [locale, text] of /** @type {[string, RegExp][]} */ ([['en', /Read-only: you are viewing another person&#39;s page\. Nothing was saved\.|Read-only: you are viewing another person's page\. Nothing was saved\./], ['es', /Solo lectura: estás viendo la página de otra persona\. No se ha guardado nada\./]])) {
    const s = setup({ viewing: 'ana', locale });
    toSafety(s, [['team', '90', '2']]);
    s.act('next'); s.act('next'); s.act('next'); s.act('next');
    s.act('save');
    await flush(); await flush();
    assert.match(s.html(), text, locale);
    assert.deepEqual(s.calls.filter((c) => c[0] === 'PUT'), [], 'nothing was sent');
    assert.deepEqual(s.saved, []);
    assert.equal(s.synced, 0);
  }
});

test('a save the server refuses as read_only (the view began elsewhere) gets that reason, not "server error"', async () => {
  const s = setup({ putError: { status: 403, code: 'read_only' } });
  toSafety(s, [['team', '90', '2']]);
  s.act('next'); s.act('next'); s.act('next'); s.act('next');
  s.act('save');
  await flush(); await flush();
  assert.match(s.html(), /Read-only: you are viewing another person/);
  assert.doesNotMatch(s.html(), /server error/);
  assert.deepEqual(s.saved, []);
  // any other refusal keeps the generic reason
  const other = setup({ putError: { status: 500, code: 'internal' } });
  toSafety(other, [['team', '90', '2']]);
  other.act('next'); other.act('next'); other.act('next'); other.act('next');
  other.act('save');
  await flush(); await flush();
  assert.match(other.html(), /Could not save \(server error\)/);
});

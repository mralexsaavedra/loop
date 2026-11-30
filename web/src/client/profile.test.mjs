/* Tests for the profile sheet renderer (web/src/client/profile.ts): runs the classic script in a vm with
 * a baked PROFILE (lib/profile/profile.mjs, SYNTHETIC values) + I18N_PROFILE and a fixed clock, and
 * checks the view it registers for the detail sheet (window.HCViews.profile). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildProfile } from '../../../lib/profile/profile.mjs';
import { es as esP, en as enP } from '../i18n/profile-templates.mjs';
import { es as esDate, en as enDate } from '../i18n/date-templates.mjs';
import { loadUtil } from '../../test/client-util.mjs';
import { es as esO, en as enO } from '../i18n/onboarding-templates.mjs';
import { clientScriptSource } from '../client-bundle.mjs';

// a module script: run the bytes the page inlines (web/src/client-bundle.mjs)
const source = clientScriptSource('profile.ts');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 3)]);

const STRAVA = {
  fetchedAt: '2030-01-06T08:00:00.000Z',
  firstname: 'Alex', lastname: 'Example', city: 'Sampletown', country: 'Nowhere', athleteType: 'runner',
  bikes: [
    { name: 'Road bike', brand: 'Brand', model: 'Model', frameType: 'road', weightKg: 8.2, distanceM: 1234567.8, retired: false, primary: true },
    { name: 'Old bike', distanceM: 5000, retired: true },
  ],
  shoes: [
    { name: 'Trainers', distanceM: 745000, retired: false, primary: true },
    { name: 'Racers', distanceM: 120049, retired: false },
  ],
  gearScopeMissing: false,
  devices: [{ name: 'Demo Watch 2', count: 40, lastUsed: '2030-01-05' }, { name: 'Demo Phone App', count: 3, lastUsed: '2029-12-01' }],
};
const MANUAL = { birthdate: '1990-05-17', heightCm: 178, devices: [{ name: 'Demo Watch 2', type: 'watch', since: '2028-03' }, { name: 'Demo EMS suit', type: 'ems' }] };
const FULL = buildProfile({ manual: MANUAL, strava: STRAVA, weight: { kg: 71.4, date: '2030-01-04' } });

// nutri = a stand-in for client/nutri-day.ts's window.HCNutri (the goal's owner), or null
// fetch = a stand-in for window.fetch (the manual HEAD probe); links = the elements querySelectorAll returns
/** @typedef {import('node:vm').Context} VmGlobals the script's globals (a vm context: untyped by nature) */
/** @typedef {{textContent: string, attrs: Record<string, string>, setAttribute: (k: string, v: string) => void, removeAttribute: (k: string) => void}} FakeEl */
/** @typedef {{attrs: Record<string, string>, getAttribute: (k: string) => string | null, removeAttribute: (k: string) => void}} FakeLink */
/** @typedef {{url: string, init: {method?: string, cache?: string}}} FetchCall */
/**
 * @typedef {{profile?: Record<string, unknown>, locale?: string, now?: string, photo?: string | null, nutri?: unknown,
 *   settings?: unknown, progress?: unknown, els?: Record<string, unknown>, fetch?: unknown, links?: FakeLink[],
 *   location?: {protocol: string}, onb?: boolean, auth?: unknown, detail?: unknown}} SetupOpts
 */
/** @param {SetupOpts} [opts] */
function setup({ profile = FULL, locale = 'en', now = '2030-01-07', photo = null, nutri = null, settings = null, progress = null, els = {}, fetch = undefined, links = [], location, onb = false, auth = null, detail = null } = {}) {
  const img = photo ? { getAttribute: (/** @type {string} */ k) => (k === 'src' ? photo : null) } : null;
  /** @type {VmGlobals} */
  const win = nutri ? { HCNutri: nutri } : {};
  if (settings) win.HCSettings = settings;
  if (auth) win.HCAuth = auth;
  if (detail) win.HCDetail = detail;
  if (progress) win.HCProgress = progress;
  // the onboarding registers its view before this script on the page (manifest order)
  if (onb) win.HCViews = { onboarding: { title: () => 'Set up', render: () => ({ bare: true, body: '' }) } };
  /** @type {Record<string, ((e: {target: unknown}) => void)[]>} */
  const listeners = {};
  const RealDate = Date;
  class FakeDate extends RealDate {
    /** @param {unknown[]} a the arguments the page script passes to `new Date(...)` */
    constructor(...a) { super(.../** @type {ConstructorParameters<DateConstructor>} */ (a.length ? a : [now + 'T12:00:00'])); }
    static now() { return new RealDate(now + 'T12:00:00').getTime(); }
  }
  const { photo: _p, ...baked } = profile; // Avatar.astro bakes the photo once, in the button's <img>
  /** @type {VmGlobals} */
  const ctx = {
    window: win,
    document: {
      getElementById: (/** @type {string} */ id) => (id === 'avatar-img' ? img : els[id] || null),
      addEventListener: (/** @type {string} */ t, /** @type {(e: {target: unknown}) => void} */ fn) => { (listeners[t] = listeners[t] || []).push(fn); },
      querySelectorAll: (/** @type {string} */ sel) => (sel === 'a.pf-manual' ? links : []),
    },
    ...(fetch ? { fetch } : {}),
    ...(location ? { location } : {}),
    encodeURIComponent,
    PROFILE: { ...baked, photo: Boolean(profile.photo) },
    I18N_PROFILE: locale === 'es' ? esP : enP,
    I18N_DATE: locale === 'es' ? esDate : enDate,
    ...(onb ? { I18N_ONB: locale === 'es' ? esO : enO } : {}),
    LOCALE: locale,
    Date: FakeDate, Math, String, Number, Array, Object, JSON, isFinite, parseInt, setTimeout, clearTimeout,
  };
  vm.createContext(ctx);
  loadUtil(ctx);
  vm.runInContext(source, ctx);
  /** @param {string} t @param {unknown} target */
  const fire = (t, target) => (listeners[t] || []).forEach((fn) => fn({ target }));
  return { win, fire, view: win.HCViews && win.HCViews.profile, api: win.HCProfile };
}
/** @param {ReturnType<typeof setup>} s */
const html = (s) => { const r = s.view.render(); return r.head + r.body; };
/** @param {string} h */
const clean = (h) => assert.doesNotMatch(h, /NaN|undefined|null|Infinity|<script|href=/);

test('registers the profile view for the detail sheet, titled by the locale', () => {
  assert.equal(setup().view.title(), 'Profile');
  assert.equal(setup({ locale: 'es' }).view.title(), 'Perfil');
});

test('header: initials (no photo), full name, age from the birthdate on the viewer\'s clock, location', () => {
  const h = html(setup());
  assert.match(h, /class="pf-ini"[^>]*>AE</);
  assert.ok(h.includes('Alex Example'));
  assert.ok(h.includes('39 years'), 'born 1990-05-17, viewed 2030-01-07');
  assert.ok(h.includes('Sampletown, Nowhere'));
  clean(h);
});

test('age turns over on the birthday itself (client-side, nothing baked)', () => {
  const { api } = setup();
  assert.equal(api.ageOn('1990-05-17', '2030-05-16'), 39);
  assert.equal(api.ageOn('1990-05-17', '2030-05-17'), 40);
  assert.equal(api.ageOn('2000-02-29', '2030-02-28'), 29);
  assert.equal(api.ageOn('2000-02-29', '2030-03-01'), 30);
  assert.equal(api.ageOn(null, '2030-01-01'), null);
  assert.equal(api.ageOn('2031-01-01', '2030-01-01'), null, 'a birthdate after today is not an age');
});

test('header uses the photo from the avatar button when there is one (the data URI is baked once)', () => {
  const h = html(setup({ profile: { ...FULL, photo: 'data:image/jpeg;base64,' + JPEG.toString('base64') }, photo: 'data:image/jpeg;base64,' + JPEG.toString('base64') }));
  assert.match(h, /<img class="pf-photo" src="data:image\/jpeg;base64,[A-Za-z0-9+/=]+" alt=""/);
  assert.doesNotMatch(h, /class="pf-ini"/);
});

test('a non-data-URI src on the button is never copied into the sheet', () => {
  const h = html(setup({ profile: { ...FULL, photo: 'x' }, photo: 'https://tracker.example/x.jpg' }));
  assert.doesNotMatch(h, /tracker\.example/);
});

test('body: height and the latest weigh-in with its date', () => {
  const h = html(setup());
  assert.ok(h.includes('>Body<'));
  assert.match(h, /<b class="pf-val">178<\/b><small>cm<\/small>/);
  assert.match(h, /<b class="pf-val">71\.4<\/b><small>kg<\/small>/);
  assert.ok(h.includes('Latest weigh-in · Fri 4 Jan'));
});

test('es: decimal comma, Spanish copy', () => {
  const h = html(setup({ locale: 'es' }));
  assert.ok(h.includes('39 años'));
  assert.match(h, /<b class="pf-val">71,4<\/b>/);
  assert.match(h, /1\.234,6/);
  assert.ok(h.includes('>Material<') && h.includes('>Dispositivos<'));
});

test('gear: bikes and shoes with km to 1 decimal, detail line, primary badge, retired folded, shoe replace hint', () => {
  const h = html(setup());
  assert.ok(h.includes('>Gear<'));
  assert.match(h, /Road bike[\s\S]*?Brand Model · Road · 8\.2 kg[\s\S]*?<b class="pf-km">1,234\.6<\/b><small>km<\/small>/);
  assert.match(h, /pf-badge">Primary</);
  assert.match(h, /<details class="pf-retired"><summary>Retired \(1\)<\/summary>[\s\S]*Old bike[\s\S]*<\/details>/);
  assert.match(h, /Trainers[\s\S]*?class="pf-hint">Consider replacing[\s\S]*?745\.0/);
  const racers = h.slice(h.indexOf('Racers'));
  assert.doesNotMatch(racers.slice(0, racers.indexOf('</li>')), /pf-hint/, '120 km shoes: no hint');
});

test('gear scope missing: a note on how to grant it, no empty lists', () => {
  const p = buildProfile({ strava: { ...STRAVA, bikes: [], shoes: [], gearScopeMissing: true } });
  const h = html(setup({ profile: p }));
  assert.ok(h.includes('profile:read_all'));
  assert.doesNotMatch(h, />Bikes</);
});

test('devices: manual first with type + since, Strava-only ones marked, usage line', () => {
  const h = html(setup());
  assert.match(h, /Demo Watch 2[\s\S]*?Watch · Since March 2028[\s\S]*?40 activities on Strava · last Sat 5 Jan/);
  assert.match(h, /Demo EMS suit[\s\S]*?EMS/);
  assert.match(h, /Demo Phone App[\s\S]*?Other · Seen on Strava/);
});

// ---- device manuals: a link revealed only when the LAN page serves the PDF ----------------------
const WITH_MANUAL = buildProfile({
  manual: { devices: [{ name: 'Demo Edge 2', type: 'bike-computer', manual: 'demo-edge-manual.pdf' }, { name: 'Demo Scale', type: 'other' }] },
  strava: STRAVA,
});
const flush = () => new Promise((r) => setTimeout(r, 0));
const pdfFetch = (status = 200, type = 'application/pdf') => {
  /** @type {FetchCall[]} */
  const calls = [];
  /** @param {string} url @param {FetchCall['init']} init */
  const fn = (url, init) => { calls.push({ url, init }); return Promise.resolve({ status, headers: { get: (/** @type {string} */ k) => (k.toLowerCase() === 'content-type' ? type : null) } }); };
  fn.calls = calls;
  return /** @type {typeof fn & {calls: FetchCall[]}} */ (fn);
};
/** @param {string} file @returns {FakeLink} */
const fakeLink = (file) => {
  /** @type {Record<string, string>} */
  const attrs = { 'data-manual': file, hidden: '' };
  return { attrs, getAttribute: (k) => (k in attrs ? attrs[k] : null), removeAttribute: (k) => { delete attrs[k]; } };
};

test('device manual: a hidden "Manual" link to /manuales/<file> in a new tab (noopener), labelled; none without a manual', () => {
  const h = html(setup({ profile: WITH_MANUAL }));
  const a = /<a class="pf-manual"[^>]*>[^<]*<\/a>/.exec(h);
  assert.ok(a, 'a link');
  assert.match(a[0], /href="\/manuales\/demo-edge-manual\.pdf"/);
  assert.match(a[0], /target="_blank"/);
  assert.match(a[0], /rel="noopener"/);
  assert.match(a[0], /data-manual="demo-edge-manual\.pdf"/);
  assert.match(a[0], / hidden[ >]/, 'hidden until the file answers');
  assert.match(a[0], /aria-label="Manual for Demo Edge 2 \(PDF, opens in a new tab\)"/);
  assert.match(a[0], />Manual<\/a>$/);
  assert.equal((h.match(/class="pf-manual"/g) || []).length, 1, 'only the device with a manual');
  assert.match(html(setup({ profile: WITH_MANUAL, locale: 'es' })), /aria-label="Manual de Demo Edge 2 \(PDF, se abre en una pestaña nueva\)"/);
});

test('device manual: revealed when HEAD /manuales/<file> answers 200 with a PDF; a later render is not hidden', async () => {
  const fetch = pdfFetch();
  const link = fakeLink('demo-edge-manual.pdf');
  const other = fakeLink('other.pdf');
  const s = setup({ profile: WITH_MANUAL, fetch, links: [link, other] });
  html(s);
  await flush();
  assert.deepEqual(fetch.calls.map((c) => [c.url, c.init.method]), [['/manuales/demo-edge-manual.pdf', 'HEAD']]);
  assert.equal(fetch.calls[0].init.cache, 'no-store');
  assert.equal(link.getAttribute('hidden'), null, 'revealed');
  assert.equal(other.getAttribute('hidden'), '', 'another file untouched');
  assert.doesNotMatch(/** @type {RegExpExecArray} */ (/<a class="pf-manual"[^>]*>/.exec(html(s)))[0], / hidden/);
  assert.equal(fetch.calls.length, 1, 'probed once');
});

test('device manual: a file:// page never probes /manuales (the link stays hidden); http still probes', async () => {
  const fetch = pdfFetch();
  const link = fakeLink('demo-edge-manual.pdf');
  const s = setup({ profile: WITH_MANUAL, fetch, links: [link], location: { protocol: 'file:' } });
  html(s);
  await flush();
  assert.equal(fetch.calls.length, 0);
  assert.equal(link.getAttribute('hidden'), '');
  const served = pdfFetch();
  html(setup({ profile: WITH_MANUAL, fetch: served, links: [fakeLink('demo-edge-manual.pdf')], location: { protocol: 'http:' } }));
  await flush();
  assert.equal(served.calls.length, 1);
});

test('device manual: stays hidden on a 404, a non-PDF 200 (an SPA fallback page), a failed request or without fetch', async () => {
  for (const fetch of [pdfFetch(404), pdfFetch(200, 'text/html; charset=utf-8'), Object.assign(() => Promise.reject(new Error('blocked')), { calls: [] }), undefined]) {
    const link = fakeLink('demo-edge-manual.pdf');
    const s = setup({ profile: WITH_MANUAL, fetch, links: [link] });
    html(s);
    await flush();
    assert.equal(link.getAttribute('hidden'), '');
    assert.match(/** @type {RegExpExecArray} */ (/<a class="pf-manual"[^>]*>/.exec(html(s)))[0], / hidden/);
  }
});

test('device manual: a name that is not a bare PDF file name (tampered bake) renders no link and no request', async () => {
  const fetch = pdfFetch();
  const p = { ...WITH_MANUAL, devices: [{ ...WITH_MANUAL.devices[0], manual: '../status.json' }, { ...WITH_MANUAL.devices[1], manual: 'a/b.pdf' }] };
  const h = html(setup({ profile: p, fetch }));
  await flush();
  assert.doesNotMatch(h, /pf-manual/);
  assert.equal(fetch.calls.length, 0);
});

test('Strava focus + snapshot date', () => {
  const h = html(setup());
  assert.match(h, /Focus[\s\S]*?Running/);
  assert.ok(h.includes('Strava data from Sun 6 Jan'));
});

test('nothing known: a generic icon and the onboarding hint only', () => {
  const h = html(setup({ profile: buildProfile({}) }));
  assert.match(h, /<svg class="pf-icon"/);
  assert.ok(h.includes('Your coach adds your profile'), 'the hint names who fills it, never a file path or command');
  assert.doesNotMatch(h, /npm run|profile\.example\.json/);
  assert.doesNotMatch(h, />Body<|>Gear<|>Devices</);
  clean(h);
});

test('every name / label is escaped', () => {
  const p = buildProfile({ manual: { name: '<img onerror=x>', devices: [{ name: 'A&B "q"', type: 'other' }] } });
  const h = html(setup({ profile: p }));
  assert.doesNotMatch(h, /<img onerror/);
  assert.ok(h.includes('A&amp;B &quot;q&quot;'));
});

test('without PROFILE or I18N_PROFILE the script registers nothing', () => {
  /** @type {VmGlobals} */
  const win = {};
  const ctx = { window: win, document: { getElementById: () => null } };
  vm.createContext(ctx);
  loadUtil(ctx);
  vm.runInContext(source, ctx);
  assert.equal(win.HCViews, undefined);
});

test('supplements: listed with dose and meal (es/en), section omitted when there are none', () => {
  const withSupps = buildProfile({ manual: { ...MANUAL, supplements: [{ name: 'Demo Creatine', dose: '3 g', meal: 'lunch' }, { name: 'Demo Mg', meal: 'dinner' }] }, strava: STRAVA });
  const h = html(setup({ profile: withSupps }));
  assert.match(h, /<h3 class="pf-h">Supplements<\/h3>/);
  assert.ok(h.includes('Demo Creatine'));
  assert.ok(h.includes('3 g · Lunch'));
  assert.ok(h.includes('Dinner'));
  clean(h);
  const es = html(setup({ profile: withSupps, locale: 'es' }));
  assert.match(es, /<h3 class="pf-h">Suplementos<\/h3>/);
  assert.ok(es.includes('3 g · Comida'));
  assert.doesNotMatch(html(setup()), /Supplements/);
});

test('events: upcoming listed soonest first with days to go on the viewer clock, past ones folded, es/en', () => {
  const withEvents = buildProfile({ manual: { ...MANUAL, events: [
    { name: 'Demo Sportive', date: '2030-02-16', type: 'sportive', location: 'Hilltown' },
    { name: 'Demo Hyrox', date: '2030-01-08', type: 'hyrox' },
    { name: 'Demo Today Run', date: '2030-01-07', type: 'race' },
    { name: 'Demo Old Race', date: '2029-12-01', type: 'race' },
  ] }, strava: STRAVA });
  const h = html(setup({ profile: withEvents })); // viewer today = 2030-01-07
  assert.match(h, /<h3 class="pf-h">Upcoming events<\/h3>/);
  const order = ['Demo Today Run', 'Demo Hyrox', 'Demo Sportive'].map((n) => h.indexOf(n));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), 'soonest first');
  assert.ok(h.includes('>Today<'));
  assert.ok(h.includes('>Tomorrow<'));
  assert.ok(h.includes('>In 40 days<'));
  assert.ok(h.includes('Sportive · Sat 16 Feb · Hilltown'));
  assert.match(h, /<details class="pf-retired pf-ev-past"><summary>Past \(1\)<\/summary>.*Demo Old Race/s);
  clean(h);
  const es = html(setup({ profile: withEvents, locale: 'es' }));
  assert.match(es, /<h3 class="pf-h">Próximas pruebas<\/h3>/);
  assert.ok(es.includes('>Dentro de 40 días<'));
  assert.ok(es.includes('>Mañana<'));
  assert.ok(es.includes('Pasadas (1)'));
  // a later clock moves everything to the past fold: nothing upcoming is said in words
  const later = html(setup({ profile: withEvents, now: '2030-03-01' }));
  assert.ok(later.includes('No upcoming events.'));
  assert.ok(later.includes('Past (4)'));
  assert.doesNotMatch(html(setup()), /Upcoming events/);
});

/* ---------- Goal setting: the plan's goal, owned by client/nutri-day.ts (hc.nutri.goal) ---------- */
const GOALS = [{ goal: 'maintain', kcal: 0, bikeKept: false }, { goal: 'cut', kcal: -320, bikeKept: true }, { goal: 'bulk', kcal: 300, bikeKept: false }];
function nutriStub(goal = 'maintain') {
  /** @type {{set: string[], state: () => {goal: string}, setGoal: (g: string) => boolean}} */
  const n = { set: [], state: () => ({ goal }), setGoal: (g) => { n.set.push(g); goal = g; return true; } };
  return n;
}

test('goal setting: first section under the header, three labelled radios with one-line descriptions, the current goal checked', () => {
  const s = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub('cut') });
  const r = s.view.render();
  assert.ok(r.body.startsWith('<section class="pf-sec pf-goal-sec">'), 'Goal comes first in the body');
  assert.match(r.body, /<fieldset class="pf-goal" id="pf-goal"><legend class="pf-h">Goal<\/legend>/);
  assert.equal((r.body.match(/<input type="radio" name="pf-goal"/g) || []).length, 3);
  assert.match(r.body, /<input type="radio" name="pf-goal" value="cut" checked>/);
  assert.doesNotMatch(r.body, /value="maintain" checked/);
  assert.ok(r.body.includes('Maintain your weight'));
  assert.ok(r.body.includes('Gentle deficit (~−320 kcal/day, bike days untouched)'));
  assert.ok(r.body.includes('Gentle surplus (~+300 kcal/day)'));
  clean(r.body);
});

test('goal setting (es): Objetivo, Mantener / Bajar / Ganar with their descriptions, thousands-free kcal', () => {
  const b = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), locale: 'es' }).view.render().body;
  assert.match(b, /<legend class="pf-h">Objetivo<\/legend>/);
  for (const w of ['Mantener', 'Bajar', 'Ganar', 'Mantener tu peso', 'Déficit suave (~−320 kcal/día, sin tocar los días de bici)', 'Superávit suave (~+300 kcal/día)']) assert.ok(b.includes(w), w);
});

test('goal setting: changing a radio hands the goal to Nutrición (HCNutri.setGoal); other inputs and unknown goals are ignored', () => {
  const n = nutriStub();
  const s = setup({ profile: { ...FULL, goals: GOALS }, nutri: n });
  s.fire('change', { name: 'pf-goal', value: 'bulk' });
  s.fire('change', { name: 'pf-goal', value: 'shred' });
  s.fire('change', { name: 'nutri-day', value: 'cut' });
  assert.deepEqual(n.set, ['bulk']);
  assert.match(s.view.render().body, /value="bulk" checked>/, 'a re-render shows the new goal');
});

test('goal setting is omitted without Nutrición (no HCNutri) or without options; the onboarding sheet still carries it', () => {
  assert.doesNotMatch(html(setup({ profile: { ...FULL, goals: GOALS } })), /pf-goal/);
  assert.doesNotMatch(html(setup({ profile: { ...FULL, goals: [] }, nutri: nutriStub() })), /pf-goal/);
  const empty = buildProfile({});
  const b = setup({ profile: { ...empty, goals: GOALS }, nutri: nutriStub() }).view.render().body;
  assert.match(b, /id="pf-goal"/);
  assert.match(b, /pf-onboard/);
});

// a stand-in for client/settings.ts (the LAN settings API answered)
/**
 * @typedef {{saved: (number | null)[], fns: ((e: {last: unknown, pending?: string}) => void)[], target: number | null, locale: unknown,
 *   langs: string[], lang?: string | null, saveLocale?: (l: string) => Promise<void>, ready?: () => boolean, targetWeight?: () => number | null,
 *   limits?: () => {min: number, max: number}, parseTarget?: (v: unknown) => {value?: number | null, error?: string},
 *   saveTarget?: (kg: number | null) => Promise<void>, onChange?: (fn: (e: {last: unknown, pending?: string}) => void) => number}} SettingsStub
 */
/** @param {{ready?: boolean, target?: number | null, locale?: string | null, saveLocale?: (l: string) => Promise<void>}} [opts] */
function settingsStub({ ready = true, target = null, locale = null, saveLocale } = {}) {
  /** @type {SettingsStub} */
  const st = { saved: [], fns: [], target, locale, langs: [] };
  st.locale = () => st.lang;
  st.lang = locale;
  st.saveLocale = saveLocale || ((l) => { st.langs.push(l); st.lang = l; return Promise.resolve(); });
  st.ready = () => ready;
  st.targetWeight = () => st.target;
  st.limits = () => ({ min: 35, max: 250 });
  st.parseTarget = (v) => {
    const t = String(v).trim().replace(',', '.').replace(/\s*kg$/, '');
    if (t === '') return { value: null };
    const n = Number(t);
    if (!Number.isFinite(n)) return { error: 'number' };
    return n < 35 || n > 250 ? { error: 'range' } : { value: n };
  };
  st.saveTarget = (kg) => { st.saved.push(kg); return Promise.resolve(); };
  st.onChange = (fn) => st.fns.push(fn);
  return st;
}
/** @returns {FakeEl} */
const fakeEl = () => {
  const el = /** @type {FakeEl} */ ({ textContent: '', attrs: {} });
  el.setAttribute = (k, v) => { el.attrs[k] = v; };
  el.removeAttribute = (k) => { delete el.attrs[k]; };
  return el;
};

test('target weight (LAN page): a labelled kg field with its range hint, the current value, a status line; none without the settings API', () => {
  const b = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub('cut'), settings: settingsStub({ target: 72.5 }) }).view.render().body;
  assert.match(b, /<label class="food-lbl" for="pf-target">Target weight<\/label>/);
  assert.match(b, /<input class="food-in" id="pf-target" type="text" inputmode="decimal" autocomplete="off" value="72.5" aria-describedby="pf-target-hint pf-target-err">/);
  assert.match(b, /<span class="food-suffix" aria-hidden="true">kg<\/span>/);
  assert.ok(b.includes('Between 35 and 250 kg. Empty = no target.'));
  assert.match(b, /id="pf-goal-msg" role="status"/);
  assert.ok(b.indexOf('id="pf-target"') > b.indexOf('</fieldset>'), 'after the three radios');
  clean(b);
  for (const st of [null, settingsStub({ ready: false })]) {
    const off = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: st }).view.render().body;
    assert.doesNotMatch(off, /pf-target|pf-goal-msg/, 'artifact / example build: exactly as before');
  }
  const es = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: settingsStub({ target: 72.5 }), locale: 'es' }).view.render().body;
  assert.match(es, /Peso objetivo/);
  assert.match(es, /value="72,5"/);
});

test('target weight: a valid change saves it (empty clears it); a bad one shows an inline error and saves nothing', () => {
  const st = settingsStub({ target: 70 });
  const els = { 'pf-target': fakeEl(), 'pf-target-err': fakeEl(), 'pf-goal-msg': fakeEl() };
  const s = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: st, els });
  s.fire('change', { id: 'pf-target', value: 'abc' });
  assert.equal(els['pf-target-err'].textContent, 'Type a number, e.g. 72.5');
  assert.equal(els['pf-target'].attrs['aria-invalid'], 'true');
  s.fire('change', { id: 'pf-target', value: '20' });
  assert.equal(els['pf-target-err'].textContent, 'Between 35 and 250 kg');
  assert.deepEqual(st.saved, []);
  s.fire('change', { id: 'pf-target', value: '68,5 kg' });
  assert.deepEqual(st.saved, [68.5]);
  assert.equal(els['pf-target-err'].textContent, '');
  assert.equal('aria-invalid' in els['pf-target'].attrs, false);
  s.fire('change', { id: 'pf-target', value: '70' });
  assert.deepEqual(st.saved, [68.5], 'the unchanged value is not re-saved');
  s.fire('change', { id: 'pf-target', value: '' });
  assert.deepEqual(st.saved, [68.5, null]);
});

test('the status line follows the settings saves (saving, saved, a coarse reason); the Progreso line refreshes', () => {
  const st = settingsStub();
  const els = { 'pf-goal-msg': fakeEl(), 'pf-progress-txt': fakeEl() };
  let line = '78.0 kg average · -0.35 kg/wk · On pace';
  setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: st, progress: { line: () => line }, els });
  const emit = (/** @type {unknown} */ last) => st.fns.forEach((fn) => fn({ last }));
  emit({ what: 'target', status: 'saving' });
  assert.equal(els['pf-goal-msg'].textContent, 'Saving…');
  line = '78.0 kg average · -0.35 kg/wk · Target reached';
  emit({ what: 'target', status: 'saved' });
  assert.equal(els['pf-goal-msg'].textContent, 'Saved');
  assert.equal(els['pf-progress-txt'].textContent, line);
  emit({ what: 'goal', status: 'saved' });
  assert.equal(els['pf-goal-msg'].textContent, 'Goal saved on this server');
  emit({ what: 'goal', status: 'error', code: 'rate_limited' });
  assert.equal(els['pf-goal-msg'].textContent, 'Not saved: too many changes, try again in a minute');
  emit({ what: 'goal', status: 'error', code: 'weird' });
  assert.equal(els['pf-goal-msg'].textContent, 'Not saved: unknown error');
  // a goal not yet confirmed by the server says so (es: "pendiente de guardar")
  st.fns.forEach((fn) => fn({ last: { what: 'goal', status: 'error', code: 'offline' }, pending: 'cut' }));
  assert.equal(els['pf-goal-msg'].textContent, 'Not saved: the server did not answer Goal pending save: it will be retried.');
  st.fns.forEach((fn) => fn({ last: null, pending: 'cut' }));
  assert.equal(els['pf-goal-msg'].textContent, 'Goal pending save: it will be retried.');
});

test('the Progreso line (client/progress.ts) sits in the goal section when there is one; nothing without weight data', () => {
  const b = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), progress: { line: () => '78.0 kg average · Too few data' } }).view.render().body;
  assert.match(b, /<p class="pf-note pf-progress" id="pf-progress"><span class="pf-lbl">Progress<\/span> <span id="pf-progress-txt">78.0 kg average · Too few data<\/span><\/p><\/section>/);
  assert.doesNotMatch(setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), progress: { line: () => '' } }).view.render().body, /pf-progress/);
  assert.doesNotMatch(setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), progress: { line: () => { throw new Error('x'); } } }).view.render().body, /pf-progress/);
});

test('the onboarding opens from a short "Edit" chip in the header row, not a loose button (LAN page only)', () => {
  const h = html(setup({ onb: true, location: { protocol: 'http:' } }));
  assert.match(h, /<div class="pf-id">[\s\S]*<button type="button" class="chip pf-edit" data-onb-open="">Edit<\/button><\/div>/);
  assert.equal((h.match(/data-onb-open/g) || []).length, 1, 'one opener');
  assert.match(html(setup({ onb: true, locale: 'es', location: { protocol: 'http:' } })), /data-onb-open="">Editar</);
  assert.doesNotMatch(html(setup({ onb: true, location: { protocol: 'file:' } })), /data-onb-open/, 'a file:// copy cannot save it');
  assert.doesNotMatch(html(setup({ location: { protocol: 'http:' } })), /data-onb-open/, 'no onboarding view, no chip');
});

/* ---------- the page language (LAN page: settings.locale, the next build uses it) ---------- */
test('language (LAN page): Español / English radios, the stored one checked (else the page\'s own), a hint and a status line', () => {
  const b = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: settingsStub({ locale: 'es' }) }).view.render().body;
  assert.match(b, /<section class="pf-sec pf-lang-sec"><fieldset class="pf-goal" id="pf-lang"><legend class="pf-h">Language<\/legend>/);
  assert.match(b, /<label class="pf-goal-opt"><input type="radio" name="pf-lang" value="es" checked><span class="pf-goal-txt"><b class="pf-goal-name" lang="es">Español<\/b><\/span><\/label>/);
  assert.match(b, /<input type="radio" name="pf-lang" value="en"><span class="pf-goal-txt"><b class="pf-goal-name" lang="en">English<\/b>/);
  assert.ok(b.includes('The language of this page. Changing it rebuilds the page.'));
  assert.match(b, /<p class="pf-note pf-status" id="pf-lang-msg" role="status" aria-live="polite"><\/p><\/section>/);
  assert.ok(b.indexOf('id="pf-lang"') > b.indexOf('id="pf-goal"'), 'after the goal');
  clean(b);
  const unset = setup({ settings: settingsStub(), locale: 'es' }).view.render().body;
  assert.match(unset, /<legend class="pf-h">Idioma<\/legend>/);
  assert.match(unset, /value="es" checked>/, 'not chosen yet: the language the page was built in');
  assert.ok(unset.includes('El idioma de esta página. Al cambiarlo, la página se regenera.'));
  for (const st of [null, settingsStub({ ready: false })]) {
    const off = setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: st }).view.render().body;
    assert.doesNotMatch(off, /pf-lang/, 'artifact / example build: exactly as before');
  }
});

test('language: a change saves it, then presses the Sync button (the page rebuilds); the same language or a bad value does nothing', async () => {
  const st = settingsStub({ locale: null });
  /** @type {number[]} */
  const clicks = [];
  const els = { 'pf-lang-msg': fakeEl(), 'sync-btn': { hidden: false, click: () => clicks.push(1) } };
  const s = setup({ settings: st, els, locale: 'en' });
  s.fire('change', { name: 'pf-lang', value: 'en' });
  s.fire('change', { name: 'pf-lang', value: 'fr' });
  assert.deepEqual(st.langs, [], 'already built in en, nothing stored: no save, no rebuild');
  s.fire('change', { name: 'pf-lang', value: 'es' });
  assert.deepEqual(st.langs, ['es']);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(clicks, [1], 'the normal refresh');
  s.fire('change', { name: 'pf-lang', value: 'es' });
  assert.deepEqual(st.langs, ['es'], 'unchanged: not saved again');
  s.fire('change', { name: 'pf-lang', value: 'en' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([st.langs, clicks.length], [['es', 'en'], 2], 'back to the page\'s own language: stored, rebuilt');
  const failing = settingsStub({ saveLocale: () => Promise.reject({ code: 'offline' }) });
  /** @type {number[]} */
  const c2 = [];
  const s2 = setup({ settings: failing, els: { 'sync-btn': { hidden: false, click: () => c2.push(1) } }, locale: 'en' });
  s2.fire('change', { name: 'pf-lang', value: 'es' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c2, [], 'a failed save never rebuilds');
});

test('language: its own status line (saving, the rebuild note, a coarse reason); the goal line ignores language saves', () => {
  const st = settingsStub();
  const els = { 'pf-lang-msg': fakeEl(), 'pf-goal-msg': fakeEl() };
  setup({ profile: { ...FULL, goals: GOALS }, nutri: nutriStub(), settings: st, els });
  const emit = (/** @type {unknown} */ last) => st.fns.forEach((fn) => fn({ last }));
  emit({ what: 'locale', status: 'saving' });
  assert.equal(els['pf-lang-msg'].textContent, 'Saving…');
  emit({ what: 'locale', status: 'saved' });
  assert.equal(els['pf-lang-msg'].textContent, 'Saved. The page is rebuilding in the new language: reload it in a minute or two.');
  assert.equal(els['pf-goal-msg'].textContent, '', 'not the goal\'s save');
  emit({ what: 'locale', status: 'error', code: 'offline' });
  assert.equal(els['pf-lang-msg'].textContent, 'Not saved: the server did not answer');
  emit({ what: 'goal', status: 'saved' });
  assert.equal(els['pf-goal-msg'].textContent, 'Goal saved on this server');
  assert.equal(els['pf-lang-msg'].textContent, 'Not saved: the server did not answer', 'a goal save leaves the language line');
  const es = settingsStub();
  const ee = { 'pf-lang-msg': fakeEl() };
  setup({ settings: es, els: ee, locale: 'es' });
  es.fns.forEach((fn) => fn({ last: { what: 'locale', status: 'saved' } }));
  assert.equal(ee['pf-lang-msg'].textContent, 'Guardado. La página se está regenerando en el nuevo idioma: recárgala en un par de minutos.');
});

// ---- a server user without Strava, without devices (the server writes an empty Strava placeholder) ----
const NO_STRAVA = buildProfile({
  manual: { birthdate: '1990-05-17', heightCm: 170 },
  strava: { fetchedAt: null, firstname: null, bikes: [], shoes: [], gearScopeMissing: false, devices: [] },
  weight: { kg: 60.2, date: '2030-01-04' },
});

test('Strava never connected (empty placeholder snapshot): no gear block, no Strava wording anywhere, viewer-worded devices hint (en/es)', () => {
  for (const [locale, T] of /** @type {[string, typeof enP][]} */ ([['en', enP], ['es', esP]])) {
    const h = html(setup({ profile: NO_STRAVA, locale }));
    assert.doesNotMatch(h, /Strava/, `${locale}: Strava is not connected`);
    assert.ok(!h.includes('>' + T.gear.heading + '<'), `${locale}: no gear section`);
    assert.ok(h.includes('>' + T.devices.heading + '<') && h.includes(T.devices.none), `${locale}: devices hint`);
    assert.ok(h.includes(T.noteNoStrava), `${locale}: footnote without the Strava clause`);
    assert.doesNotMatch(h, /loop-data|\.json/);
    clean(h);
  }
  assert.match(enP.devices.none, /coach/);
  assert.match(esP.devices.none, /coach/);
});

test('owner unchanged: with a real Strava snapshot the gear block, the Strava devices and the Strava footnote stay', () => {
  const h = html(setup());
  assert.ok(h.includes('>Gear<') && h.includes('Seen on Strava'));
  assert.ok(h.includes(enP.note) && enP.note.includes('Strava'));
  const empty = html(setup({ profile: buildProfile({ manual: MANUAL, strava: { ...STRAVA, bikes: [], shoes: [] } }) }));
  assert.ok(empty.includes('>Gear<') && empty.includes('No bikes or shoes on Strava.'), 'a connected Strava without gear still says so');
});

test('no profile copy names a file path, a repo folder or a JSON file (a server user has no clone)', () => {
  /** @param {object} o @param {string} [p] @returns {[string, unknown][]} */
  const leaves = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? leaves(v, p + k + '.') : [[p + k, v]]));
  for (const [locale, dict] of /** @type {[string, typeof enP][]} */ ([['es', esP], ['en', enP]])) {
    for (const [k, v] of leaves(dict)) {
      assert.doesNotMatch(String(v), /loop-data\/|services\/|[\w-]+\.(json|md|mjs|js)\b|README/, `${locale}.${k}: ${v}`);
    }
  }
});

/* The account section (T2b): "Signed in as" + Sign out, drawn only while window.HCAuth says a session is open. */
/** @param {string} status @param {(() => Promise<void>) | null} [signOut] @param {{fns: Function[]}} [hear] */
const authStub = (status, signOut = null, hear = { fns: [] }) => ({
  state: () => ({ status, username: status === 'signedin' ? 'ana' : null }),
  signOut: signOut || (() => Promise.resolve()),
  onChange: (/** @type {Function} */ fn) => { hear.fns.push(fn); },
});

test('account: open mode, no login server, signed-out and unknown states draw nothing: the sheet is exactly as without HCAuth', () => {
  const base = html(setup());
  for (const status of ['open', 'unknown', 'signedout']) assert.equal(html(setup({ auth: authStub(status) })), base, status);
  assert.doesNotMatch(base, /pf-signout|Sign out|Account/);
});

test('account: a signed-in session shows who and a Sign out button (en / es)', () => {
  const h = html(setup({ auth: authStub('signedin') }));
  assert.ok(h.includes('>Account<'));
  assert.ok(h.includes('Signed in as ana'));
  assert.match(h, /<button type="button" class="[^"]*pf-signout[^"]*" id="pf-signout" data-pf-signout="">Sign out<\/button>/);
  clean(h);
  const es = html(setup({ auth: authStub('signedin'), locale: 'es' }));
  assert.ok(es.includes('Sesión iniciada como ana'));
  assert.ok(es.includes('>Cerrar sesión<'));
  const empty = html(setup({ auth: authStub('signedin'), profile: { ...FULL, hasData: false } }));
  assert.ok(empty.includes('Sign out'), 'also on a profile with no data yet');
});

test('account: the username is escaped', () => {
  const a = { ...authStub('signedin'), state: () => ({ status: 'signedin', username: '<b>x</b>' }) };
  const h = html(setup({ auth: a }));
  assert.ok(h.includes('Signed in as &lt;b&gt;x&lt;/b&gt;'));
});

test('account: a tap on Sign out calls HCAuth.signOut once; a failure says so and frees the button', async () => {
  let calls = 0;
  /** @type {Record<string, any>} */
  const els = { 'pf-signout': { disabled: false }, 'pf-signout-msg': { textContent: '' } };
  const s = setup({ auth: authStub('signedin', () => { calls++; return Promise.reject(new Error('offline')); }), els });
  const btn = { closest: (/** @type {string} */ sel) => (sel === '[data-pf-signout]' ? {} : null) };
  s.fire('click', btn);
  assert.equal(calls, 1);
  assert.equal(els['pf-signout'].disabled, true);
  assert.equal(els['pf-signout-msg'].textContent, 'Signing out…');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(els['pf-signout'].disabled, false);
  assert.equal(els['pf-signout-msg'].textContent, 'Could not sign out. Try again.');
  s.fire('click', { closest: () => null });
  assert.equal(calls, 1, 'any other tap is ignored');
});

test('account: the session answer arriving after the sheet was drawn (a #profile link) draws it again', () => {
  const hear = { fns: /** @type {Function[]} */ ([]) };
  /** @type {unknown[][]} */
  const opened = [];
  setup({ auth: authStub('unknown', null, hear), detail: { state: () => ({ key: 'profile' }), open: (/** @type {unknown[]} */ ...a) => opened.push(a) } });
  assert.equal(hear.fns.length, 1);
  hear.fns[0]({ status: 'signedin', username: 'ana' });
  assert.equal(JSON.stringify(opened), '[["profile",null,{}]]');
  const other = { fns: /** @type {Function[]} */ ([]) };
  /** @type {unknown[][]} */
  const none = [];
  setup({ auth: authStub('unknown', null, other), detail: { state: () => ({ key: 'sleep' }), open: (/** @type {unknown[]} */ ...a) => none.push(a) } });
  other.fns[0]({ status: 'signedin', username: 'ana' });
  assert.equal(none.length, 0, 'another sheet is left alone');
});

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
 *   location?: {protocol: string, origin?: string}, onb?: boolean, auth?: unknown, detail?: unknown, extra?: Record<string, unknown>}} SetupOpts
 */
/** @param {SetupOpts} [opts] */
function setup({ profile = FULL, locale = 'en', now = '2030-01-07', photo = null, nutri = null, settings = null, progress = null, els = {}, fetch = undefined, links = [], location, onb = false, auth = null, detail = null, extra = {} } = {}) {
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
    ...extra,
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

/* ---------- the sharing switch (any signed-in person) and the admin's People area ---------- */
/** @typedef {{status: string, username: string | null, admin: boolean, sharing: boolean, viewing: string | null}} AuthState */
/** A HCAuth stand-in with the full state shape and recorded calls.
 * @param {Partial<AuthState>} [state] @param {{setSharing?: (on: boolean) => Promise<boolean>, view?: (n: string) => Promise<void>, hear?: {fns: Function[]}}} [o] */
function authFull(state = {}, o = {}) {
  /** @type {AuthState} */
  const st = { status: 'signedin', username: 'alex', admin: false, sharing: false, viewing: null, ...state };
  /** @type {{sharing: boolean[], view: string[], check: number}} */
  const calls = { sharing: [], view: [], check: 0 };
  const hear = o.hear || { fns: [] };
  return {
    calls,
    state: () => ({ ...st }),
    signOut: () => Promise.resolve(),
    check: () => { calls.check++; return Promise.resolve(st); },
    setSharing: o.setSharing ? (/** @type {boolean} */ on) => { calls.sharing.push(on); return /** @type {NonNullable<typeof o.setSharing>} */ (o.setSharing)(on); } : (/** @type {boolean} */ on) => { calls.sharing.push(on); return Promise.resolve(on); },
    view: o.view ? (/** @type {string} */ n) => { calls.view.push(n); return /** @type {NonNullable<typeof o.view>} */ (o.view)(n); } : (/** @type {string} */ n) => { calls.view.push(n); return Promise.resolve(); },
    onChange: (/** @type {Function} */ fn) => { hear.fns.push(fn); },
  };
}
const SW = /<button type="button" class="sw" role="switch" aria-checked="(true|false)" aria-label="[^"]*" data-pf-share="">/;

test('sharing switch: every signed-in person has "Share with my coach" with its hint, reflecting their consent (en / es)', () => {
  const off = html(setup({ auth: authFull() }));
  assert.match(off, SW);
  assert.equal(/** @type {RegExpMatchArray} */ (off.match(SW))[1], 'false');
  assert.ok(off.includes('Share with my coach'));
  assert.match(off, /<div class="pf-row pf-row-mid"><span class="pf-lbl">Share with my coach<\/span><button type="button" class="sw"/, 'the switch is centred on its label (a row whose control has no text)');
  assert.ok(off.includes('Lets the admin see your page, read-only. You can turn it off any time.'));
  assert.match(off, /id="pf-share-msg"[^>]*role="status"/);
  const on = html(setup({ auth: authFull({ sharing: true }) }));
  assert.equal(/** @type {RegExpMatchArray} */ (on.match(SW))[1], 'true');
  const es = html(setup({ auth: authFull(), locale: 'es' }));
  assert.ok(es.includes('Compartir con mi entrenador'));
  assert.ok(es.includes('Permite que el administrador vea tu página, solo en lectura. Puedes desactivarlo cuando quieras.'));
  clean(on);
});

test('sharing switch: not drawn in open mode, signed out, or while viewing somebody (the consent is the signed-in person\'s own)', () => {
  const base = html(setup());
  for (const status of ['open', 'unknown', 'signedout']) assert.doesNotMatch(html(setup({ auth: authFull({ status, username: null }) })), /data-pf-share/, status);
  assert.equal(html(setup({ auth: authFull({ status: 'open', username: null }) })), base);
  const viewing = html(setup({ auth: authFull({ admin: true, viewing: 'ana' }) }));
  assert.doesNotMatch(viewing, /data-pf-share|data-pp-sheet|Share with my coach|People/);
  assert.match(viewing, /id="pf-signout"/, 'sign out stays');
});

test('sharing switch: a tap calls HCAuth.setSharing with the opposite, shows saving then saved and flips the switch in place', async () => {
  /** @type {Record<string, any>} */
  const els = { 'pf-share-msg': { textContent: '' } };
  const a = authFull({ sharing: false });
  const s = setup({ auth: a, els });
  const btn = { disabled: false, attrs: /** @type {Record<string, string>} */ ({ 'aria-checked': 'false' }), getAttribute(/** @type {string} */ k) { return this.attrs[k] ?? null; }, setAttribute(/** @type {string} */ k, /** @type {string} */ v) { this.attrs[k] = v; }, closest: (/** @type {string} */ sel) => (sel === '[data-pf-share]' ? btn : null) };
  s.fire('click', btn);
  assert.deepEqual(a.calls.sharing, [true]);
  assert.equal(btn.disabled, true, 'busy while it saves');
  assert.equal(els['pf-share-msg'].textContent, 'Saving…');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(btn.attrs['aria-checked'], 'true');
  assert.equal(btn.disabled, false);
  assert.equal(els['pf-share-msg'].textContent, 'Saved');
  s.fire('click', btn);
  assert.deepEqual(a.calls.sharing, [true, false], 'the next tap turns it off');
});

test('sharing switch: a failed save says why in the goal section\'s words and leaves the switch where it was', async () => {
  /** @type {Record<string, any>} */
  const els = { 'pf-share-msg': { textContent: '' } };
  const a = authFull({}, { setSharing: () => Promise.reject({ code: 'offline', status: 0 }) });
  const s = setup({ auth: a, els });
  const btn = { disabled: false, attrs: /** @type {Record<string, string>} */ ({ 'aria-checked': 'false' }), getAttribute(/** @type {string} */ k) { return this.attrs[k] ?? null; }, setAttribute(/** @type {string} */ k, /** @type {string} */ v) { this.attrs[k] = v; }, closest: (/** @type {string} */ sel) => (sel === '[data-pf-share]' ? btn : null) };
  s.fire('click', btn);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(els['pf-share-msg'].textContent, 'Not saved: the server did not answer');
  assert.equal(btn.attrs['aria-checked'], 'false');
  assert.equal(btn.disabled, false);
  const other = authFull({}, { setSharing: () => Promise.reject({ code: 'weird' }) });
  const s2 = setup({ auth: other, els });
  s2.fire('click', btn);
  await new Promise((r) => setTimeout(r, 5));
  assert.match(els['pf-share-msg'].textContent, /^Not saved: /);
});

test('account: only a change of who / admin / viewing redraws an open profile sheet; a sharing change is saved in place', () => {
  const hear = { fns: /** @type {Function[]} */ ([]) };
  /** @type {unknown[][]} */
  const opened = [];
  setup({ auth: authFull({}, { hear }), detail: { state: () => ({ key: 'profile' }), open: (/** @type {unknown[]} */ ...a) => opened.push(a) } });
  const same = { status: 'signedin', username: 'alex', admin: false, viewing: null };
  hear.fns[0]({ ...same, sharing: true });
  assert.equal(opened.length, 0, 'sharing only');
  hear.fns[0]({ ...same, admin: true, sharing: true });
  assert.equal(opened.length, 1, 'the admin role arrived');
  hear.fns[0]({ ...same, admin: true, sharing: true });
  assert.equal(opened.length, 1, 'nothing changed since the last draw');
});

test('account: the People entry is for an admin only (and not while viewing)', () => {
  assert.doesNotMatch(html(setup({ auth: authFull() })), /data-pp-sheet/);
  const h = html(setup({ auth: authFull({ admin: true }) }));
  assert.match(h, /<button type="button" class="food-btn food-btn-ghost" data-pp-sheet="">Manage<\/button>/);
  assert.ok(h.includes('>People<'));
  assert.ok(html(setup({ auth: authFull({ admin: true }), locale: 'es' })).includes('>Personas<'));
});

test('account: the Manage button opens the people sheet; a non-admin tap (stale markup) opens nothing', () => {
  /** @type {unknown[][]} */
  const opened = [];
  const detail = { state: () => null, open: (/** @type {unknown[]} */ ...a) => opened.push(a) };
  const target = { closest: (/** @type {string} */ sel) => (sel === '[data-pp-sheet]' ? {} : null) };
  setup({ auth: authFull({ admin: true }), detail }).fire('click', target);
  assert.equal(JSON.stringify(opened), '[["people",null,{}]]');
  opened.length = 0;
  setup({ auth: authFull({ admin: false }), detail }).fire('click', target);
  assert.equal(opened.length, 0);
});

/* ---------- the People sheet (docs/lan-services.md -> Admin routes) ---------- */
const people = {
  users: [
    { username: 'alex', hasPassword: true, admin: true, sharing: false, owner: true, self: true },
    { username: 'ana b', hasPassword: true, admin: false, sharing: true, owner: false, self: false },
    { username: 'ben', hasPassword: false, admin: false, sharing: false, owner: false, self: false },
  ],
};
/** @param {number} status @param {unknown} [body] */
const aRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: () => (body === undefined ? Promise.reject(new Error('no json')) : Promise.resolve(body)), clone() { return aRes(status, body); } });
const pause = () => new Promise((r) => setTimeout(r, 5));

/** The People sheet in a vm with a fake admin API and a tiny fake DOM: the containers hold markup, the fields hold values.
 * @param {{auth?: unknown, locale?: string, answers?: (method: string, url: string, body: any) => unknown, clipboard?: unknown}} [o] */
function peopleSetup({ auth = authFull({ admin: true }), locale = 'en', answers = () => aRes(500, { error: 'unexpected' }), clipboard } = {}) {
  /** @type {{method: string, url: string, headers: Record<string, string>, body: any}[]} */
  const calls = [];
  const fetch = (/** @type {string} */ url, /** @type {{method?: string, headers?: Record<string, string>, body?: string}} */ init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || 'GET', url, headers: init.headers || {}, body });
    return Promise.resolve(answers(init.method || 'GET', url, body));
  };
  /** @type {Record<string, any>} */
  const els = {};
  for (const id of ['pp-list', 'pp-panel', 'pp-msg', 'pp-secret-box', 'pp-tokens', 'pp-prov']) els[id] = { innerHTML: '', textContent: '' };
  for (const id of ['pp-new', 'pp-rename', 'pp-confirm', 'pp-tlabel', 'pp-sid', 'pp-ssec', 'pp-scode', 'pp-gkey', 'pp-gexp']) els[id] = { value: '' };
  els['pp-secret'] = { value: '', focus() {}, select() { this.selected = true; }, selected: false };
  const storage = { touched: 0, getItem() { this.touched++; return null; }, setItem() { this.touched++; }, removeItem() { this.touched++; } };
  const nav = clipboard === undefined ? {} : { navigator: { clipboard } };
  const s = setup({
    auth, locale, els, fetch, location: { protocol: 'https:', origin: 'https://loop.example' },
    extra: { ...nav, localStorage: storage, sessionStorage: storage },
  });
  return { ...s, calls, els, storage, people: () => /** @type {{title: () => string, render: () => {head: string, body: string}}} */ (s.win.HCViews.people) };
}
/** a click on a [data-pp-act] button
 * @param {string} act @param {Record<string, string>} [attrs] */
const ppClick = (act, attrs = {}) => {
  const hit = { getAttribute: (/** @type {string} */ k) => (k === 'data-pp-act' ? act : k === 'data-name' ? attrs.name ?? null : k === 'data-id' ? attrs.id ?? null : null) };
  return { closest: (/** @type {string} */ sel) => (sel === '[data-pp-act]' ? hit : null) };
};
/** a submit of a [data-pp-form] form
 * @param {string} name */
const ppSubmit = (name) => ({ closest: (/** @type {string} */ sel) => (sel === '[data-pp-form]' ? { getAttribute: (/** @type {string} */ k) => (k === 'data-pp-form' ? name : null) } : null) });
const listAnswer = (/** @type {string} */ method, /** @type {string} */ url) => (method === 'GET' && url === '/api/admin/users' ? aRes(200, people) : null);
/** the answers: the list, then whatever the test adds
 * @param {(method: string, url: string, body: any) => unknown} more */
const withList = (more) => (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ body) => listAnswer(method, url) || more(method, url, body) || aRes(500, { error: 'unexpected' });
/** open the sheet and the panel of a person
 * @param {ReturnType<typeof peopleSetup>} p @param {string} name */
async function openPanel(p, name) {
  p.people().render();
  await pause();
  p.fire('click', ppClick('manage', { name }));
  await pause();
}

test('people sheet: a registered view titled by the locale; it is not drawn for a non-admin, who makes no request', () => {
  const p = peopleSetup({ auth: authFull() });
  assert.equal(p.people().title(), 'People');
  const r = p.people().render();
  assert.match(r.body, /Only an admin can manage people\./);
  assert.equal(p.calls.length, 0);
  assert.equal(peopleSetup({ locale: 'es' }).people().title(), 'Personas');
  // while viewing somebody the admin tools are not available either
  const v = peopleSetup({ auth: authFull({ admin: true, viewing: 'ana' }) });
  assert.match(v.people().render().body, /Only an admin can manage people\./);
  assert.equal(v.calls.length, 0);
});

test('people sheet: lists everybody with small badges, asking GET /api/admin/users with the X-HC-Admin header', async () => {
  const p = peopleSetup({ answers: withList(() => null) });
  const r = p.people().render();
  assert.match(r.body, /id="pp-list"/);
  assert.match(r.body, /Loading…/);
  await pause();
  assert.equal(p.calls[0].method, 'GET');
  assert.equal(p.calls[0].url, '/api/admin/users');
  assert.equal(p.calls[0].headers['X-HC-Admin'], '1');
  const h = p.els['pp-list'].innerHTML;
  assert.ok(h.includes('>alex<') && h.includes('>ana b<') && h.includes('>ben<'));
  const row = (/** @type {string} */ n) => /** @type {string} */ (h.split('<li ').find((/** @type {string} */ x) => x.includes('>' + n + '<')));
  assert.deepEqual([...row('alex').matchAll(/pf-badge">([^<]*)</g)].map((m) => m[1]), ['Owner', 'You', 'Admin']);
  assert.deepEqual([...row('ana b').matchAll(/pf-badge">([^<]*)</g)].map((m) => m[1]), ['Shares']);
  assert.deepEqual([...row('ben').matchAll(/pf-badge">([^<]*)</g)].map((m) => m[1]), ['No password yet']);
  assert.match(h, /data-pp-act="manage" data-name="ana b"/);
  assert.equal(p.storage.touched, 0, 'nothing is stored');
});

test('people sheet: a list that cannot be read says why and offers to try again', async () => {
  const p = peopleSetup({ answers: () => aRes(403, { error: 'forbidden' }) });
  p.people().render();
  await pause();
  assert.match(p.els['pp-list'].innerHTML, /Only an admin can do this\./);
  assert.match(p.els['pp-list'].innerHTML, /data-pp-act="reload"[^>]*>Try again</);
});

test('people sheet: a user name is escaped everywhere', async () => {
  const bad = { users: [{ username: '<img src=x onerror=1>', hasPassword: true, admin: false, sharing: true, owner: false, self: false }] };
  const p = peopleSetup({ answers: (m, u) => (u === '/api/admin/users' ? aRes(200, bad) : aRes(200, { tokens: [] })) });
  p.people().render();
  await pause();
  p.fire('click', ppClick('manage', { name: '<img src=x onerror=1>' }));
  await pause();
  assert.doesNotMatch(p.els['pp-list'].innerHTML + p.els['pp-panel'].innerHTML, /<img/);
  assert.match(p.els['pp-panel'].innerHTML, /&lt;img src=x onerror=1&gt;/);
});

test('add a person: POST /users {username}, the field is emptied and the new person\'s panel opens', async () => {
  const p = peopleSetup({ answers: withList((m, u, b) => (m === 'POST' && u === '/api/admin/users' ? aRes(201, { username: b.username }) : m === 'GET' ? aRes(200, { tokens: [], strava: false, garmin: false, garminExpires: null }) : null)) });
  p.people().render();
  await pause();
  p.els['pp-new'].value = '  ben  ';
  p.fire('submit', ppSubmit('add'));
  await pause();
  const post = p.calls.find((c) => c.method === 'POST');
  assert.ok(post);
  assert.equal(post.url, '/api/admin/users');
  assert.equal(post.headers['X-HC-Admin'], '1');
  assert.deepEqual(post.body, { username: 'ben' });
  assert.equal(p.els['pp-new'].value, '');
  assert.equal(p.els['pp-msg'].textContent, 'ben added. Create a password link for them.');
  p.fire('submit', ppSubmit('add'));
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1, 'an empty name sends nothing');
});

test('every error code of the admin routes has a readable line in both locales, never the raw code', async () => {
  const codes = ['bad_request', 'invalid_username', 'username_taken', 'not_found', 'invalid_label', 'invalid_client_id', 'invalid_client_secret', 'invalid_api_key', 'invalid_expires', 'no_code',
    'strava_refused', 'strava_no_refresh_token', 'strava_unreachable', 'confirmation_mismatch', 'owner_never_deleted', 'cannot_delete_self', 'not_shared', 'forbidden', 'login_required', 'unauthenticated',
    'read_only', 'rate_limited', 'offline', 'generic'];
  for (const locale of ['en', 'es']) {
    const seen = new Set();
    for (const code of codes) {
      const p = peopleSetup({ locale, answers: (m, u) => (m === 'POST' && u === '/api/admin/users' ? aRes(400, { error: code }) : listAnswer(m, u) || aRes(500, {})) });
      p.people().render();
      await pause();
      p.els['pp-new'].value = 'zed';
      p.fire('submit', ppSubmit('add'));
      await pause();
      const text = p.els['pp-msg'].textContent;
      assert.ok(text && !text.includes(code) && !/\{|undefined/.test(text), `${locale} ${code}: ${text}`);
      seen.add(text);
    }
    assert.ok(seen.size >= 20, 'distinct lines, not one generic text');
  }
  const unknown = peopleSetup({ answers: (m, u) => (m === 'POST' ? aRes(500, { error: 'something_new' }) : listAnswer(m, u)) });
  unknown.people().render();
  await pause();
  unknown.els['pp-new'].value = 'zed';
  unknown.fire('submit', ppSubmit('add'));
  await pause();
  assert.equal(unknown.els['pp-msg'].textContent, 'That did not work. Try again in a moment.');
});

test('a person\'s panel: View only for a person who shares and is not you; Delete never for the owner or yourself', async () => {
  const p = peopleSetup({ answers: withList(() => aRes(200, { tokens: [], strava: false, garmin: false })) });
  await openPanel(p, 'ana b');
  let h = p.els['pp-panel'].innerHTML;
  assert.match(h, /data-pp-act="view" data-name="ana b"/);
  assert.match(h, /Delete ana b/);
  assert.match(h, /data-pp-form="delete"/);
  p.fire('click', ppClick('manage', { name: 'ben' }));
  await pause();
  h = p.els['pp-panel'].innerHTML;
  assert.doesNotMatch(h, /data-pp-act="view"/, 'ben does not share');
  assert.match(h, /data-pp-form="delete"/);
  p.fire('click', ppClick('manage', { name: 'alex' }));
  await pause();
  h = p.els['pp-panel'].innerHTML;
  assert.doesNotMatch(h, /data-pp-act="view"|data-pp-form="delete"|Delete alex/, 'the owner (and yourself) cannot be viewed or deleted');
  p.fire('click', ppClick('manage', { name: 'alex' }));
  assert.equal(p.els['pp-panel'].innerHTML, '', 'a second tap closes the panel');
});

test('a person who is you but not the owner is not deletable or viewable; the owner is viewable when they share, never deletable', async () => {
  const me = { users: [{ username: 'alex', admin: true, sharing: true, owner: true, self: false, hasPassword: true }, { username: 'ana', admin: true, sharing: true, owner: false, self: true, hasPassword: true }] };
  const p = peopleSetup({ answers: (m, u) => (u === '/api/admin/users' ? aRes(200, me) : aRes(200, { tokens: [] })) });
  await openPanel(p, 'ana');
  assert.doesNotMatch(p.els['pp-panel'].innerHTML, /data-pp-form="delete"|data-pp-act="view"/);
  p.fire('click', ppClick('manage', { name: 'alex' }));
  await pause();
  assert.doesNotMatch(p.els['pp-panel'].innerHTML, /data-pp-form="delete"/, 'the owner');
  assert.match(p.els['pp-panel'].innerHTML, /data-pp-act="view"/);
});

const LINK_TOKEN = `hcp_${'Ab3_-'.repeat(8)}xyz`;
const empty = () => aRes(200, { tokens: [], strava: false, garmin: false, garminExpires: null });

test('password link: POST /users/<name>/password-link, shown ONCE as the page address + #set-password=<token> in a read-only field with its expiry', async () => {
  const p = peopleSetup({ answers: withList((m, u) => (m === 'POST' && u.endsWith('/password-link') ? aRes(201, { token: LINK_TOKEN, expires: '2030-01-09T12:00:00.000Z' }) : empty())) });
  await openPanel(p, 'ana b');
  p.fire('click', ppClick('link', { name: 'ana b' }));
  await pause();
  const post = p.calls.find((c) => c.method === 'POST');
  assert.ok(post);
  assert.equal(post.url, '/api/admin/users/ana%20b/password-link', 'the name is encoded in the path');
  assert.equal(post.headers['X-HC-Admin'], '1');
  assert.equal(post.body, undefined);
  const box = p.els['pp-secret-box'].innerHTML;
  assert.match(box, /<input class="food-in pp-secret" id="pp-secret" type="text" readonly autocomplete="off" spellcheck="false" value="https:\/\/loop\.example\/#set-password=hcp_/);
  assert.ok(box.includes(`https://loop.example/#set-password=${LINK_TOKEN}`));
  assert.ok(box.includes('Password link: send it to ana b (shown once)'));
  assert.match(box, /data-pp-act="copy"[^>]*>Copy</);
  assert.match(box, /Valid until \w{3} 9 Jan\. A new link cancels this one\./);
  assert.equal(p.storage.touched, 0, 'never stored');
  // the next action drops it from the page: it cannot be shown again
  p.els['pp-rename'].value = 'ana c';
  p.fire('submit', ppSubmit('rename'));
  assert.equal(p.els['pp-secret-box'].innerHTML, '');
  await pause();
  // and a fresh draw of the sheet starts without it
  p.people().render();
  assert.doesNotMatch(p.els['pp-panel'].innerHTML + p.els['pp-secret-box'].innerHTML, /set-password/);
});

test('copy: the clipboard gets the link and the line says so; without a clipboard the field is selected and the person told to copy it', async () => {
  /** @type {string[]} */ const copied = [];
  const p = peopleSetup({ clipboard: { writeText: (/** @type {string} */ t) => { copied.push(t); return Promise.resolve(); } }, answers: withList((m, u) => (m === 'POST' ? aRes(201, { token: LINK_TOKEN, expires: '2030-01-09T00:00:00Z' }) : empty())) });
  await openPanel(p, 'ben');
  p.fire('click', ppClick('link', { name: 'ben' }));
  await pause();
  p.els['pp-secret'].value = `https://loop.example/#set-password=${LINK_TOKEN}`;
  p.fire('click', ppClick('copy'));
  await pause();
  assert.deepEqual(copied, [`https://loop.example/#set-password=${LINK_TOKEN}`]);
  assert.equal(p.els['pp-msg'].textContent, 'Copied.');
  const none = peopleSetup({ answers: withList((m) => (m === 'POST' ? aRes(201, { token: LINK_TOKEN, expires: '2030-01-09T00:00:00Z' }) : empty())) });
  await openPanel(none, 'ben');
  none.fire('click', ppClick('link', { name: 'ben' }));
  await pause();
  none.fire('click', ppClick('copy'));
  assert.equal(none.els['pp-msg'].textContent, 'Select the text and copy it.');
  assert.equal(none.els['pp-secret'].selected, true);
});

test('password link that fails (404 / 403): a readable line and no secret box', async () => {
  const p = peopleSetup({ answers: withList((m, u) => (u.endsWith('/password-link') ? aRes(404, { error: 'not_found' }) : empty())) });
  await openPanel(p, 'ben');
  p.fire('click', ppClick('link', { name: 'ben' }));
  await pause();
  assert.equal(p.els['pp-msg'].textContent, 'That person or item no longer exists.');
  assert.equal(p.els['pp-secret-box'].innerHTML, '');
});

test('rename: PUT /users/<name> {username}; the panel follows the new name and the session name is asked again', async () => {
  const a = authFull({ admin: true });
  const p = peopleSetup({ auth: a, answers: withList((m, u, b) => (m === 'PUT' ? aRes(200, { username: b.username }) : empty())) });
  await openPanel(p, 'ana b');
  p.els['pp-rename'].value = ' ana ';
  p.fire('submit', ppSubmit('rename'));
  await pause();
  const put = p.calls.find((c) => c.method === 'PUT');
  assert.ok(put);
  assert.equal(put.url, '/api/admin/users/ana%20b');
  assert.deepEqual(put.body, { username: 'ana' });
  assert.equal(p.els['pp-msg'].textContent, 'Renamed to ana.');
  assert.equal(a.calls.check, 1);
  p.els['pp-rename'].value = 'ana';
  const before = p.calls.length;
  p.fire('submit', ppSubmit('rename'));
  assert.equal(p.calls.length, before, 'the same name sends nothing');
});

test('rename refused (409 username_taken)', async () => {
  const p = peopleSetup({ answers: withList((m) => (m === 'PUT' ? aRes(409, { error: 'username_taken' }) : empty())) });
  await openPanel(p, 'ben');
  p.els['pp-rename'].value = 'ana b';
  p.fire('submit', ppSubmit('rename'));
  await pause();
  assert.equal(p.els['pp-msg'].textContent, 'That username is already taken.');
});

test('delete: the admin types the username again; DELETE /users/<name> {confirm}; folders left to remove by hand are listed; refusals are readable', async () => {
  let reply = () => aRes(200, { deleted: 'ben', manual: ['/data/users/3/files', '/data/users/3/x'] });
  const p = peopleSetup({ answers: withList((m) => (m === 'DELETE' ? reply() : empty())) });
  await openPanel(p, 'ben');
  assert.match(p.els['pp-panel'].innerHTML, /Deletes all their data\. It cannot be undone\. Type the username to confirm\./);
  p.els['pp-confirm'].value = 'bn';
  reply = () => aRes(400, { error: 'confirmation_mismatch' });
  p.fire('submit', ppSubmit('delete'));
  await pause();
  assert.equal(p.els['pp-msg'].textContent, 'The username does not match.');
  assert.match(p.els['pp-panel'].innerHTML, /data-pp-form="delete"/, 'the panel stays after a refusal');
  p.els['pp-confirm'].value = 'ben';
  reply = () => aRes(200, { deleted: 'ben', manual: ['/data/users/3/files', '/data/users/3/x'] });
  p.fire('submit', ppSubmit('delete'));
  await pause();
  const dels = p.calls.filter((c) => c.method === 'DELETE');
  assert.equal(dels[1].url, '/api/admin/users/ben');
  assert.deepEqual(dels[1].body, { confirm: 'ben' });
  assert.equal(p.els['pp-msg'].textContent, 'ben deleted. Remove these folders by hand: /data/users/3/files, /data/users/3/x');
  assert.equal(p.els['pp-panel'].innerHTML, '', 'the panel closes');
});

test('tokens: listed without any secret; a new one is shown ONCE with Copy; revoking is DELETE /tokens/<id>', async () => {
  const rows = [{ id: 7, label: 'phone', created: '2030-01-02T10:00:00Z', lastUsed: '2030-01-05T10:00:00Z', revoked: null }, { id: 8, label: 'old', created: '2029-12-01T10:00:00Z', lastUsed: null, revoked: '2029-12-30T10:00:00Z' }];
  const p = peopleSetup({ answers: withList((m, u, b) => {
    if (u === '/api/admin/users/ben/tokens' && m === 'GET') return aRes(200, { tokens: rows });
    if (u === '/api/admin/users/ben/tokens' && m === 'POST') return aRes(201, { id: 9, token: 'hct_secrettoken' + (b && b.label ? '' : '') });
    if (u === '/api/admin/tokens/7' && m === 'DELETE') return aRes(204);
    if (u.endsWith('/providers')) return aRes(200, { strava: false, garmin: false, garminExpires: null });
    return null;
  }) });
  await openPanel(p, 'ben');
  const t = p.els['pp-tokens'].innerHTML;
  assert.match(t, />phone</);
  assert.match(t, /Created \w{3} 2 Jan · last used \w{3} 5 Jan/);
  assert.match(t, /data-pp-act="token-revoke" data-id="7"/);
  assert.doesNotMatch(t, /data-id="8"/, 'a revoked one has no Revoke');
  assert.match(t, /Revoked/);
  assert.doesNotMatch(t, /hct_|token":/);
  p.els['pp-tlabel'].value = ' laptop ';
  p.fire('submit', ppSubmit('token-add'));
  await pause();
  const post = p.calls.find((c) => c.method === 'POST');
  assert.ok(post);
  assert.deepEqual(post.body, { label: 'laptop' });
  const box = p.els['pp-secret-box'].innerHTML;
  assert.ok(box.includes('value="hct_secrettoken"'));
  assert.ok(box.includes('Access token (shown once)'));
  assert.ok(box.includes('Copy it now'));
  p.fire('click', ppClick('token-revoke', { id: '7' }));
  assert.equal(p.els['pp-secret-box'].innerHTML, '', 'the token is gone from the page at the next action');
  await pause();
  assert.ok(p.calls.some((c) => c.method === 'DELETE' && c.url === '/api/admin/tokens/7'));
  assert.equal(p.els['pp-msg'].textContent, 'Token revoked.');
  const before = p.calls.length;
  p.fire('click', ppClick('token-revoke', { id: '7/../9' }));
  assert.equal(p.calls.length, before, 'an id that is not a plain number is never sent');
  assert.equal(p.storage.touched, 0);
});

test('Strava: client id, then the authorisation link, then secret + code; the secret never comes back and the fields are cleared', async () => {
  const p = peopleSetup({ answers: withList((m, u, b) => {
    if (u === '/api/admin/strava/authorize-url') return aRes(200, { url: 'https://www.strava.com/oauth/authorize?client_id=' + b.clientId });
    if (u === '/api/admin/users/ben/strava' && m === 'PUT') return aRes(200, { athlete: 'A', scope: 'read' });
    if (u.endsWith('/providers')) return aRes(200, { strava: true, garmin: false, garminExpires: null });
    if (u.endsWith('/tokens')) return aRes(200, { tokens: [] });
    return null;
  }) });
  await openPanel(p, 'ben');
  assert.doesNotMatch(p.els['pp-prov'].innerHTML, /pp-ssec/, 'no secret field before the link');
  p.els['pp-sid'].value = '12345';
  p.fire('submit', ppSubmit('strava-url'));
  await pause();
  const au = p.calls.find((c) => c.url === '/api/admin/strava/authorize-url');
  assert.ok(au);
  assert.equal(au.method, 'POST');
  assert.deepEqual(au.body, { clientId: '12345' });
  const prov = p.els['pp-prov'].innerHTML;
  assert.match(prov, /<a class="cta" href="https:\/\/www\.strava\.com\/oauth\/authorize\?client_id=12345" target="_blank" rel="noopener noreferrer">Open Strava<\/a>/);
  assert.match(prov, /id="pp-ssec"[^>]*type="password"|type="password"[^>]*id="pp-ssec"/);
  assert.match(prov, /type="password"[^>]*autocomplete="off"|autocomplete="off"[^>]*type="password"/);
  p.els['pp-ssec'].value = 'the-client-secret';
  p.els['pp-scode'].value = ' http://localhost/exchange_token?code=abc ';
  p.fire('submit', ppSubmit('strava-save'));
  assert.deepEqual([p.els['pp-ssec'].value, p.els['pp-scode'].value], ['', ''], 'cleared at once');
  await pause();
  const put = p.calls.find((c) => c.method === 'PUT');
  assert.ok(put);
  assert.equal(put.url, '/api/admin/users/ben/strava');
  assert.deepEqual(put.body, { clientId: '12345', clientSecret: 'the-client-secret', code: 'http://localhost/exchange_token?code=abc' });
  assert.equal(p.els['pp-msg'].textContent, 'Strava connected.');
  assert.doesNotMatch(p.els['pp-prov'].innerHTML + p.els['pp-panel'].innerHTML + p.els['pp-msg'].textContent, /the-client-secret/);
  assert.match(p.els['pp-prov'].innerHTML, /Connected/);
  assert.match(p.els['pp-prov'].innerHTML, /data-pp-act="strava-remove"/);
});

test('Strava failure (502 strava_refused): readable, nothing echoed, the secret fields cleared; a non-https link is never drawn', async () => {
  const p = peopleSetup({ answers: withList((m, u) => (u === '/api/admin/strava/authorize-url' ? aRes(200, { url: 'javascript:alert(1)' }) : m === 'PUT' ? aRes(502, { error: 'strava_refused' }) : empty())) });
  await openPanel(p, 'ben');
  p.els['pp-sid'].value = '1';
  p.fire('submit', ppSubmit('strava-url'));
  await pause();
  assert.doesNotMatch(p.els['pp-prov'].innerHTML, /javascript:|href=/);
  assert.equal(p.els['pp-msg'].textContent, 'That did not work. Try again in a moment.');
  // with a good link the connection can fail
  const q = peopleSetup({ answers: withList((m, u) => (u === '/api/admin/strava/authorize-url' ? aRes(200, { url: 'https://www.strava.com/oauth/authorize?x=1' }) : m === 'PUT' ? aRes(502, { error: 'strava_refused' }) : empty())) });
  await openPanel(q, 'ben');
  q.els['pp-sid'].value = '1';
  q.fire('submit', ppSubmit('strava-url'));
  await pause();
  q.els['pp-ssec'].value = 'sss';
  q.els['pp-scode'].value = 'ccc';
  q.fire('submit', ppSubmit('strava-save'));
  await pause();
  assert.equal(q.els['pp-msg'].textContent, 'Strava refused the connection. Check the id, the secret and the code.');
  assert.deepEqual([q.els['pp-ssec'].value, q.els['pp-scode'].value], ['', '']);
});

test('Garmin: PUT /users/<name>/garmin {apiKey, expires}, the key field cleared; an empty date is sent as \'\'; Remove is DELETE', async () => {
  const p = peopleSetup({ answers: withList((m, u) => (m === 'PUT' || m === 'DELETE' ? aRes(204) : u.endsWith('/providers') ? aRes(200, { strava: true, garmin: true, garminExpires: '2031-02-03' }) : aRes(200, { tokens: [] }))) });
  await openPanel(p, 'ben');
  assert.match(p.els['pp-prov'].innerHTML, /Key valid until \w{3} 3 Feb/);
  p.els['pp-gkey'].value = 'garmin-key-1';
  p.els['pp-gexp'].value = '2031-02-03';
  p.fire('submit', ppSubmit('garmin-save'));
  assert.equal(p.els['pp-gkey'].value, '');
  await pause();
  const put = p.calls.find((c) => c.method === 'PUT');
  assert.ok(put);
  assert.equal(put.url, '/api/admin/users/ben/garmin');
  assert.deepEqual(put.body, { apiKey: 'garmin-key-1', expires: '2031-02-03' });
  assert.equal(p.els['pp-msg'].textContent, 'Garmin saved.');
  p.els['pp-gkey'].value = 'k2';
  p.els['pp-gexp'].value = '';
  p.fire('submit', ppSubmit('garmin-save'));
  await pause();
  assert.deepEqual(p.calls.filter((c) => c.method === 'PUT')[1].body, { apiKey: 'k2', expires: '' });
  p.fire('click', ppClick('garmin-remove', { name: 'ben' }));
  await pause();
  assert.ok(p.calls.some((c) => c.method === 'DELETE' && c.url === '/api/admin/users/ben/garmin'));
  p.fire('click', ppClick('strava-remove', { name: 'ben' }));
  await pause();
  assert.ok(p.calls.some((c) => c.method === 'DELETE' && c.url === '/api/admin/users/ben/strava'));
  assert.equal(p.els['pp-msg'].textContent, 'Removed.');
});

test('Garmin invalid key / date: readable lines', async () => {
  for (const [code, text] of [['invalid_api_key', 'The API key is not valid.'], ['invalid_expires', 'The date is not valid.']]) {
    const p = peopleSetup({ answers: withList((m) => (m === 'PUT' ? aRes(400, { error: code }) : empty())) });
    await openPanel(p, 'ben');
    p.els['pp-gkey'].value = 'x';
    p.fire('submit', ppSubmit('garmin-save'));
    await pause();
    assert.equal(p.els['pp-msg'].textContent, text);
  }
});

test('View: HCAuth.view(name) for a person who shares (the reload follows); a refusal is readable', async () => {
  const a = authFull({ admin: true }, { view: () => Promise.reject({ code: 'not_shared', status: 403 }) });
  const p = peopleSetup({ auth: a, answers: withList(() => empty()) });
  await openPanel(p, 'ana b');
  p.fire('click', ppClick('view', { name: 'ana b' }));
  await pause();
  assert.deepEqual(a.calls.view, ['ana b']);
  assert.equal(p.els['pp-msg'].textContent, 'This person does not share their page.');
  const ok = authFull({ admin: true });
  const q = peopleSetup({ auth: ok, answers: withList(() => empty()) });
  await openPanel(q, 'ana b');
  q.fire('click', ppClick('view', { name: 'ana b' }));
  await pause();
  assert.deepEqual(ok.calls.view, ['ana b']);
});

test('one request at a time: a second submit while one is running is ignored', async () => {
  /** @type {(v: unknown) => void} */ let release = () => {};
  const p = peopleSetup({ answers: withList((m) => (m === 'POST' ? new Promise((r) => { release = r; }) : empty())) });
  p.people().render();
  await pause();
  p.els['pp-new'].value = 'zed';
  p.fire('submit', ppSubmit('add'));
  p.fire('submit', ppSubmit('add'));
  await pause();
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1);
  release(aRes(201, { username: 'zed' }));
  await pause();
});

test('people sheet in es: the copy is Spanish', async () => {
  const p = peopleSetup({ locale: 'es', answers: withList(() => empty()) });
  const r = p.people().render();
  assert.match(r.body, /Todas las cuentas/);
  assert.match(r.body, /Añadir una persona/);
  await pause();
  p.fire('click', ppClick('manage', { name: 'ana b' }));
  await pause();
  assert.match(p.els['pp-panel'].innerHTML, /Gestionar a ana b/);
  assert.match(p.els['pp-panel'].innerHTML, /Enlace de contraseña/);
  assert.match(p.els['pp-panel'].innerHTML, /Eliminar a ana b/);
});

test('people sheet layout: two cards; the open person\'s panel sits under THEIR row, whose button becomes Close; the rest waits in folds', async () => {
  const p = peopleSetup({ answers: withList(() => aRes(200, { tokens: [], strava: false, garmin: false })) });
  const body = p.people().render().body;
  assert.equal((body.match(/<section class="pf-sec">/g) || []).length, 2, 'the list card and the add card');
  assert.ok(body.indexOf('id="pp-msg"') < body.indexOf('id="pp-list"'), 'the status line is at the top, above the list');
  assert.match(body, /<h3 class="pf-h">Add a person<\/h3><form data-pp-form="add"[^>]*><div class="food-field"><label class="food-lbl" for="pp-new">Username<\/label>/);
  await pause();
  let list = p.els['pp-list'].innerHTML;
  assert.match(list, /<li class="pp-slot"><div id="pp-panel"><\/div><\/li><\/ul>$/, 'nobody open: one empty slot at the end');
  assert.doesNotMatch(list, /pp-on|aria-expanded="true"/);

  await openPanel(p, 'ben');
  list = p.els['pp-list'].innerHTML;
  assert.equal((list.match(/id="pp-panel"/g) || []).length, 1, 'one slot only');
  const row = list.indexOf('<li class="pf-item pp-on">');
  const slot = list.indexOf('<li class="pp-slot">');
  const next = list.indexOf('<li class="pf-item">', row);
  assert.ok(row >= 0 && slot > row && (next < 0 || slot < next), 'the slot follows the open row, before the next person');
  assert.match(list.slice(row, slot), /data-pp-act="manage" data-name="ben" aria-expanded="true" aria-label="Close ben">Close<\/button>/);
  assert.match(list.slice(slot), /^<li class="pp-slot"><div id="pp-panel"><div class="pp-panel"/);

  const panel = p.els['pp-panel'].innerHTML;
  assert.match(panel, /^<div class="pp-panel"[^>]*><div class="food-btns"><button[^>]*data-pp-act="link"/, 'the everyday action first');
  const folds = [...panel.matchAll(/<details class="pf-retired pp-fold([^"]*)"><summary>([^<]*)<\/summary>/g)].map((m) => [m[2], m[1].trim()]);
  assert.deepEqual(folds, [['Rename', ''], ['Machine tokens', ''], ['Strava and Garmin', ''], ['Delete ben', 'pp-danger']]);
  assert.doesNotMatch(panel, /<details[^>]* open/, 'every fold starts closed');
  for (const [id, label] of [['pp-rename', 'Rename'], ['pp-tokens', 'Machine tokens'], ['pp-prov', 'Strava and Garmin'], ['pp-confirm', 'Delete ben']]) {
    const at = panel.indexOf(`<summary>${label}</summary>`);
    const end = panel.indexOf('</details>', at);
    assert.ok(panel.indexOf(`id="${id}"`) > at && panel.indexOf(`id="${id}"`) < end, `${id} is inside its fold`);
    assert.equal(panel.slice(at, at + `<summary>${label}</summary>`.length + 22), `<summary>${label}</summary><div class="acc-body">`, `${label}: its content sits in the padded fold body`);
  }
});

test('people in Spanish: the Strava fields carry Strava\'s own Spanish names, not the English ones', async () => {
  const p = peopleSetup({ locale: 'es', answers: withList(() => aRes(200, { tokens: [], strava: false, garmin: false })) });
  await openPanel(p, 'ben');
  p.fire('submit', ppSubmit('strava-url'));
  const h = p.els['pp-panel'].innerHTML + p.els['pp-prov'].innerHTML;
  assert.match(h, /for="pp-sid">ID de cliente</);
  assert.doesNotMatch(h, /Client id|Client secret/);
});

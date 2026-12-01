/* web/src/client/nutri-day.ts — Nutrición Resumen de hoy / Plan de hoy / Avituallamiento + Inicio's
 * "today you eat" card. Runs the real classic script in node:vm against web/test/dom-stub.mjs with a
 * fixed clock and a NUTRI baked from the tracked example plan (lib/nutrition/today.mjs). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StubDocument } from '../../test/dom-stub.mjs';
import { loadUtil } from '../../test/client-util.mjs';
import { es as esN, en as enN } from '../i18n/nutri-templates.mjs';
import { es as esDate, en as enDate } from '../i18n/date-templates.mjs';
import { buildNutrition } from '../../../lib/nutrition/macros.mjs';
import { buildNutriToday } from '../../../lib/nutrition/today.mjs';
import { DETECT } from '../../../lib/nutrition/daytype.mjs';
import { DAY_TYPES } from '../../../lib/nutrition/targets.mjs';
import { DAYTYPE_CASES, DAYINPUT_CASES } from '../../../lib/nutrition/daytype.mjs';
import { fuelPlan, FUEL_CASES } from '../../../lib/nutrition/fuel.mjs';
import { planFor, solveScale } from '../../../lib/nutrition/scale.mjs';
import { lineCap } from '../../../lib/nutrition/amounts.mjs';
import { waterFill, FILL_CASES } from '../../../lib/nutrition/fill.mjs';
import { LINE, floorToStep, GRID_EPS } from '../../../lib/nutrition/amounts.mjs';
import { MAIN_SLOTS } from '../../../lib/nutrition/slots.mjs';
import { buildBasics } from '../../../lib/nutrition/basics.mjs';
import { guideBudgets, exampleAmount, remaining, mealState, isCovered, dayRemaining, DAYCAP_CASES, roleOptions, GUIDE_CASES, GUIDE_GRID } from '../../../lib/nutrition/guide.mjs';
import { clientScriptSource } from '../client-bundle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..');
// a module script: run the bytes the page inlines (web/src/client-bundle.mjs)
const source = clientScriptSource('nutri-day.ts');
const ING = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/nutrition/ingredients.json'), 'utf8')).ingredients;
const PLAN = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/nutrition/plan-data.example.json'), 'utf8'));
const SUPPS = [
  { name: 'Demo Creatine', dose: '3 g', meal: 'lunch' },
  { name: 'Demo Electrolytes', dose: null, meal: 'preworkout' },
];
/** @typedef {import('../../test/dom-stub.mjs').StubElementOpts} StubElementOpts */
/** A stub element plus the DOM surface these tests use or stub onto it (innerHTML / textContent are defined in the
 * StubElement constructor).
 * @typedef {import('../../test/dom-stub.mjs').StubElement & { innerHTML: string, textContent: string, checked?: boolean,
 *   querySelector?: () => unknown }} El */
/** The stub document as these tests use it (el() hands back the El surface; a test may stub querySelector).
 * @typedef {Omit<StubDocument, 'el'> & { el: (id: string | null | undefined, opts?: StubElementOpts) => El,
 *   querySelector?: (sel: string) => unknown }} Doc */
/** The vm window the script reads and writes: a bag of page globals (untyped boundary).
 * @typedef {Record<string, any>} Win */
/** A localStorage stand-in (memStorage, or one whose methods throw).
 * @typedef {{ getItem: (k: string) => string | null, setItem: (k: string, v: string) => void, removeItem: (k: string) => void }} Store */
/** @typedef {Store & { data: Record<string, string> }} MemStore */
/** run() options. nutri is the NUTRI bake (JSON, untyped here), or null.
 * @typedef {{ nutri?: unknown, items?: object[], programmed?: object | null, locale?: string, storage?: Store, today?: string,
 *   hooks?: boolean | Record<string, unknown>, extra?: Record<string, unknown>, intake?: unknown,
 *   query?: (sel: string) => unknown, basics?: unknown }} RunOpts */

/** @param {Record<string, unknown>} [opts] */
const bake = (opts = {}) => JSON.parse(JSON.stringify(buildNutriToday(buildNutrition(ING, PLAN), PLAN, { supplements: SUPPS, weight: { kg: 70, date: '2030-01-08' }, ...opts })));
const TODAY = '2030-01-10';

/** @param {string} iso */
function fixedDate(iso) {
  const RealDate = Date;
  return class extends RealDate {
    /** @param {unknown[]} a the arguments the page script passes to `new Date(...)` */
    constructor(...a) { if (a.length) super(.../** @type {ConstructorParameters<DateConstructor>} */ (a)); else super(iso + 'T12:00:00'); }
    static now() { return new RealDate(iso + 'T12:00:00').getTime(); }
  };
}
/** @param {Record<string, string>} [init] @returns {MemStore} */
function memStorage(init = {}) {
  const m = { ...init };
  return { data: m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}

// the Inicio full ring (view/dial.mjs arcPath(0, 1)), baked as NUTRI_ARC
const ARC = 'M60 6A54 54 0 0 1 60 114A54 54 0 0 1 60 6';
const BASICS = { en: buildBasics(ING, 'en'), es: buildBasics(ING, 'es') };
/** @param {RunOpts} [opts] */
function run({ nutri = bake(), items = [], programmed = null, locale = 'en', storage = memStorage(), today = TODAY, hooks = true, extra = {}, intake, query, basics } = {}) {
  const doc = /** @type {Doc} */ (new StubDocument());
  if (query) doc.querySelector = query;
  /** @type {Record<string, El>} */
  const els = {};
  for (const id of ['nutri-daytype', 'nutri-daytype-src', 'nutri-why', 'nutri-target', 'nutri-sum-info', 'nutri-plan', 'nutri-fuel-block', 'nutri-ride-wrap', 'nutri-fuel-body', 'eat-body', 'intake']) els[id] = doc.el(id);
  els['nutri-auto'] = doc.el('nutri-auto', { tag: 'button', hidden: true });
  els['nutri-plan-fold'] = doc.el('nutri-plan-fold', { tag: 'details' });
  els['nutri-plan-kcal'] = doc.el('nutri-plan-kcal');
  els['nutri-note'] = doc.el('nutri-note', { hidden: true });
  els['nutri-fuel-block'].hidden = true;
  /** @type {Record<string, El>} */
  const radios = {};
  /** @type {Record<string, El>} */
  const labels = {};
  for (const d of DAY_TYPES) {
    labels[d] = doc.el(null, { tag: 'label', classes: ['seg-opt'] });
    radios['d-' + d] = doc.el(null, { tag: 'input', attrs: { name: 'nutri-day', value: d }, parent: labels[d] });
  }
  /** @type {unknown[][]} */
  const calls = [];
  /** @type {Win} */
  const window = { localStorage: storage };
  // the intake rings read window.nutriTarget() when refreshed
  if (hooks === true) {
    window.intakeRefresh = () => calls.push(['intake', window.nutriTarget().k]);
  } else if (hooks) Object.assign(window, hooks);
  const ctx = {
    document: doc, window, NUTRI: nutri, I18N_NUTRI: locale === 'es' ? esN : enN, I18N_DATE: locale === 'es' ? esDate : enDate, LOCALE: locale,
    SCORES: { timeline: { asOf: today, days: [{ date: today, sleep: 7.5, items }] } },
    TRAINING: programmed ? { [today]: programmed } : {},
    NUTRI_ARC: ARC,
    FOOD_BASICS: basics !== undefined ? basics : BASICS[locale === 'es' ? 'es' : 'en'],
    ...(intake !== undefined ? { INTAKE: intake } : {}),
    Math, String, Number, JSON, Array, Object, isFinite, Date: fixedDate(today), ...extra,
  };
  vm.createContext(ctx);
  loadUtil(ctx);
  vm.runInContext(source, ctx);
  const fire = (/** @type {string} */ id, /** @type {string} */ evt, /** @type {unknown} */ target) => els[id]._listeners[evt].forEach((fn) => fn({ target }));
  // the tests read .data only off the memStorage() they passed (the default)
  return { els, radios, labels, window, calls, storage: /** @type {MemStore} */ (storage), fire, api: window.HCNutri };
}
const plain = (/** @type {unknown} */ v) => JSON.parse(JSON.stringify(v));
const checkedOf = (/** @type {Record<string, El>} */ radios, /** @type {string} */ prefix) => Object.entries(radios).filter(([k, r]) => k.startsWith(prefix) && r.checked).map(([k]) => k.slice(prefix.length));

test('detectDayType port agrees with lib/nutrition/daytype.mjs on every shared case', () => {
  const { api } = run();
  for (const c of DAYTYPE_CASES) assert.deepEqual(JSON.parse(JSON.stringify(api.detectDayType(c.input))), c.expect, JSON.stringify(c.input));
});

test('fuelPlan port agrees with lib/nutrition/fuel.mjs', () => {
  const { api } = run();
  for (const dayType of ['bike', 'bikeLong', 'gym']) for (const minutes of [45, 60, 120, 135, 210, 330]) for (const weightKg of [null, 58.4, 70, 91.2]) {
    assert.deepEqual(JSON.parse(JSON.stringify(api.fuelPlan({ dayType, minutes, weightKg }))), JSON.parse(JSON.stringify(fuelPlan({ dayType, minutes, weightKg }))), `${dayType} ${minutes} ${weightKg}`);
  }
});

test('fuelPlan port agrees with lib/nutrition/fuel.mjs on the own-items mix (FUEL_CASES)', () => {
  const { api } = run();
  for (const c of FUEL_CASES) assert.deepEqual(plain(api.fuelPlan(c)), plain(fuelPlan(c)), JSON.stringify(c));
});

test('Avituallamiento with own fuel items: the piece mix, the gap, a fast item in the last hour, the bottle as alternative', () => {
  const nutri = bake();
  nutri.fuel.items = [{ n: 'Demo paste', c: 21, f: 0.3, k: 'fast' }, { n: 'Demo bar', c: 20, f: 2.7, k: 'slow' }];
  const storage = memStorage({ 'hc.nutri.rideMin': JSON.stringify({ date: TODAY, type: 'bike', min: 90 }) });
  const h = run({ nutri, storage, programmed: { kind: 'bike' } }).els['nutri-fuel-body'].innerHTML;
  assert.match(h, /1 × Demo bar at min 30, then 2 × Demo paste from min 50, every ~20 min → 62 g/);
  assert.match(h, /~30 g more/);
  assert.match(h, /Last hour: 30–60 g of easy carbs, e\.g\. 2 × Demo paste \(42 g\)/);
  assert.match(h, /Alternative: 3 bottles of 500 ml at 6–8%/);
  assert.doesNotMatch(h, /gels \(~25 g\)/, 'the generic gel / bar equivalents give way to the own items');
  assert.match(h, /Not medical advice/);
});

test('Avituallamiento without own items keeps the generic gels / bars lines', () => {
  const h = run({ programmed: { kind: 'bike' } }).els['nutri-fuel-body'].innerHTML;
  assert.match(h, /gels \(~25 g\)/);
  assert.doesNotMatch(h, /Alternative:/);
});

// a synthetic plan with whole-unit (ud) and manual flex parts, so the parity covers every branch
const SYN_ING = {
  arroz: { per: 100, k: 360, p: 7, c: 79, g: 1, unit: 'g' },
  pollo: { per: 100, k: 100, p: 20, c: 0, g: 2, unit: 'g' },
  bollo: { per: 100, k: 200, p: 6, c: 40, g: 2, unit: 'ud' },
  zumo: { per: 100, k: 45, p: 0.5, c: 10, g: 0, unit: 'ml' },
};
const SYN_PLAN = {
  data: { legume: [{ n: 'Lentils', q: '1 bowl', manual: { k: 300, p: 20, c: 50, g: 2 } }] },
  extras: {},
  dayPlan: {
    train: { meals: [{ name: 'Breakfast', parts: [{ ing: 'bollo', amt: 200, flex: 'carb' }, { ing: 'zumo', amt: 250, flex: 'carb' }] }, { name: 'Lunch', parts: [{ ing: 'pollo', amt: 300 }, { use: 'legume', match: 'Lentils', flex: 'carb' }, { ing: 'arroz', amt: 120, flex: 'carb' }] }] },
    rest: { meals: [{ name: 'Lunch', parts: [{ ing: 'pollo', amt: 300 }, { ing: 'bollo', amt: 100, flex: 'carb' }] }] },
  },
};

// the same plan with portion caps (a capped unit food, a capped ml line, a written amount above its cap)
// and a category-flex part, so the parity covers water-filling, held lines and the ud re-solve with caps
const CAP_ING = {
  ...SYN_ING,
  arroz: { ...SYN_ING.arroz, maxAmt: 150, cat: 'carb' },
  bollo: { ...SYN_ING.bollo, maxAmt: 300 },
  zumo: { ...SYN_ING.zumo, maxAmt: 300 },
  patata: { per: 100, k: 86, p: 2, c: 19, g: 0.1, unit: 'g', cat: 'carb', maxAmt: 400 },
};
const CAP_PLAN = JSON.parse(JSON.stringify(SYN_PLAN));
CAP_PLAN.dayPlan.rest.meals.push({ name: 'Dinner', parts: [{ ing: 'patata', amt: 450 }, { ing: 'arroz', amt: 60, flex: null }] });
CAP_PLAN.dayPlan.train.meals.push({ name: 'Dinner', parts: [{ ing: 'patata', amt: 250 }] });

test('planFor / solveScale ports agree with lib/nutrition/scale.mjs (example plan + units, manual and ml parts, portion caps)', () => {
  const syn = plain(buildNutriToday(buildNutrition(SYN_ING, SYN_PLAN), SYN_PLAN, { units: { g: 'g', ml: 'ml', ud: 'pc' }, dec: ',' }));
  const cap = plain(buildNutriToday(buildNutrition(CAP_ING, CAP_PLAN), CAP_PLAN, { units: { g: 'g', ml: 'ml', ud: 'pc' }, dec: ',' }));
  assert.ok(cap.base.rest.flex.some((/** @type {{ ln?: Parameters<typeof lineCap>[0][] }} */ x) => x.ln && x.ln.some((l) => lineCap(l))), 'the capped fixture bakes caps on its lines');
  let held = 0;
  for (const nutri of [bake(), syn, cap]) {
    const { api } = run({ nutri });
    for (const g of ['maintain', 'cut', 'bulk']) for (const d of DAY_TYPES) for (const min of [null, 60, 120, 185, 240, 360]) {
      assert.deepEqual(plain(api.planFor(nutri, g, d, min)), plain(planFor(nutri, g, d, min)), `${g}/${d}/${min}`);
    }
    for (const day of ['train', 'rest']) for (let target = 300; target < 5000; target += 173) {
      const lib = solveScale(nutri.base[day], target, nutri.fmt);
      if (lib.capped) held++;
      assert.deepEqual(plain(api.solveScale(nutri.base[day], target, nutri.fmt)), plain(lib), `${day}/${target}`);
    }
  }
  assert.ok(held > 20, `the parity sweep exercises held (capped) lines (${held} cases)`);
});

test('no workout, nothing programmed: rest (auto), the default goal, rest target and plan; no fuelling block', () => {
  const { els, radios, calls } = run();
  assert.equal(checkedOf(radios, 'g-').length, 0, 'no goal radios in Nutrición (the goal lives in the profile sheet)');
  assert.deepEqual(checkedOf(radios, 'd-'), ['rest']);
  assert.equal(els['nutri-daytype-src'].textContent, '(auto)');
  assert.equal(els['nutri-auto'].hidden, true);
  assert.match(els['nutri-why'].textContent, /No workout recorded or programmed today/);
  assert.match(els['nutri-target'].innerHTML, /<span class="nt-of">\/ 2,300 kcal<\/span>/);
  assert.match(els['nutri-target'].innerHTML, /<span class="nt-mac-lbl">Protein<\/span><span class="nt-mac-val"><b>—<\/b><small> \/ 125 g<\/small><\/span>/);
  assert.match(els['nutri-target'].innerHTML, /<span class="nt-mac-lbl">Carbs<\/span><span class="nt-mac-val"><b>—<\/b><small> \/ 304 g<\/small><\/span>/);
  assert.match(els['nutri-plan'].innerHTML, /class="meal-name">Breakfast</);
  assert.match(els['nutri-plan'].innerHTML, /<select class="gd-pick sel" data-guide="lunch\.p" aria-label="Protein example for Lunch" style="--pick:(\d+)">[^]*?<\/select><span class="chev sel-chev" aria-hidden="true">›<\/span>/);
  // --pick = the chosen food's name length (characters): the CSS sizes the select to it, so a long amount
  // wraps under the select instead of cutting the name (docs/nutrition.md)
  const picks = [...els['nutri-plan'].innerHTML.matchAll(/<select class="gd-pick sel"[^>]* style="--pick:(\d+)">[^]*?<option value="[^"]*" selected>([^<]*)<\/option>/g)];
  assert.ok(picks.length >= 6, 'every example select carries --pick');
  for (const [, n, name] of picks) assert.equal(+n, name.replace(/&[a-z#0-9]+;/g, 'x').length, `--pick of ${name}`);
  assert.doesNotMatch(els['nutri-plan'].innerHTML, /mp-pick|data-block|meal-addons/, 'no menu: no block selects, no add-ons card');
  assert.equal(els['nutri-fuel-block'].hidden, true);
  assert.deepEqual(calls, [['intake', 2300]], 'the rings are refreshed with today\'s target');
});

test('a long ride recorded today: bikeLong (auto) with its real minutes, the ride fuel block, the plan counts the fuel', () => {
  const { els, radios, api, calls } = run({ items: [{ modality: 'gym', dur: 50 }, { modality: 'bike', dur: 185 }] });
  assert.deepEqual(checkedOf(radios, 'd-'), ['bikeLong']);
  assert.match(els['nutri-why'].textContent, /Ride recorded today: 3:05/);
  assert.equal(els['nutri-fuel-block'].hidden, false);
  assert.match(els['nutri-ride-wrap'].innerHTML, /Ride duration: 3:05 \(recorded\)/);
  assert.doesNotMatch(els['nutri-ride-wrap'].innerHTML, /<select/, 'a recorded ride is not re-picked');
  assert.match(els['nutri-fuel-body'].innerHTML, /60–90 g\/h/);
  assert.match(els['nutri-fuel-body'].innerHTML, /Not medical advice/);
  assert.match(els['nutri-fuel-body'].innerHTML, /70\.0 kg/);
  assert.match(els['nutri-fuel-body'].innerHTML, /185–280 g \(~230 g\) in total/);
  assert.match(els['nutri-target'].innerHTML, /Meals [\d,]+ kcal \+ ride fuel [\d,]+ kcal = [\d,]+ kcal/);
  assert.equal(api.state().rideMin, 185);
  const x = planFor(bake(), 'maintain', 'bikeLong', 185);
  assert.deepEqual(calls, [['intake', x.mt.k]], 'the rings get the meals target');
});

test('a programmed bike session: bike (auto), picker defaults to 2 h; picking 3 h re-scales the meals, fuel, rings', () => {
  const { els, fire, api, calls, storage } = run({ programmed: { kind: 'bike', focus: 'Ride', blocks: [] } });
  assert.equal(api.state().dayType, 'bike');
  assert.match(els['nutri-ride-wrap'].innerHTML, /<option value="120" selected>2:00<\/option>/);
  assert.match(els['nutri-ride-wrap'].innerHTML, /<select id="nutri-ride" class="fuel-select sel">[^]*?<\/select><span class="chev sel-chev" aria-hidden="true">›<\/span>$/, 'the shared select with the system chevron');
  assert.match(els['nutri-fuel-body'].innerHTML, /120 g in total/);
  const two = planFor(bake(), 'maintain', 'bike', 120);
  const three = planFor(bake(), 'maintain', 'bike', 180);
  assert.match(els['nutri-target'].innerHTML, new RegExp('Meals ' + two.mt.k.toLocaleString('en') + ' kcal'));
  const targetBefore = els['nutri-target'].innerHTML;
  calls.length = 0;
  fire('nutri-ride-wrap', 'change', { id: 'nutri-ride', value: '180' });
  assert.equal(api.state().rideMin, 180);
  assert.match(els['nutri-fuel-body'].innerHTML, /180 g in total/);
  assert.match(els['nutri-target'].innerHTML, /ride fuel 720 kcal/);
  assert.match(els['nutri-target'].innerHTML, new RegExp('Meals ' + three.mt.k.toLocaleString('en') + ' kcal'));
  assert.ok(three.mt.k < two.mt.k, 'a longer ride leaves less for the meals');
  assert.ok(three.tot.k <= two.tot.k, 'the meals never grow (here every carb portion is already at its cap)');
  assert.notEqual(els['nutri-target'].innerHTML, targetBefore, 'the summary re-rendered for the new duration');
  assert.deepEqual(calls, [['intake', three.mt.k]]);
  assert.deepEqual(JSON.parse(storage.data['hc.nutri.rideMin']), { date: TODAY, type: 'bike', min: 180 });
});

test('the picked ride duration is kept for the day (and that day type) only; a recorded ride wins over it', () => {
  const programmed = { kind: 'bike' };
  const kept = run({ programmed, storage: memStorage({ 'hc.nutri.rideMin': JSON.stringify({ date: TODAY, type: 'bike', min: 240 }) }) });
  assert.equal(kept.api.state().rideMin, 240);
  assert.match(kept.els['nutri-ride-wrap'].innerHTML, /<option value="240" selected>4:00<\/option>/);
  const expired = run({ programmed, storage: memStorage({ 'hc.nutri.rideMin': JSON.stringify({ date: '2030-01-09', type: 'bike', min: 240 }) }) });
  assert.equal(expired.api.state().rideMin, 120, 'yesterday\'s pick expired at midnight');
  const otherType = run({ programmed, storage: memStorage({ 'hc.nutri.rideMin': JSON.stringify({ date: TODAY, type: 'bikeLong', min: 300 }) }) });
  assert.equal(otherType.api.state().rideMin, 120);
  const rec = run({ items: [{ modality: 'bike', dur: 100 }], storage: memStorage({ 'hc.nutri.rideMin': JSON.stringify({ date: TODAY, type: 'bike', min: 240 }) }) });
  assert.equal(rec.api.state().rideMin, 100, 'the recorded ride\'s real minutes');
  assert.equal(run({ programmed, storage: memStorage({ 'hc.nutri.rideMin': '{broken' }) }).api.state().rideMin, 120);
});

test('manual override: stored with its date, "(chosen)", back-to-auto button; picking the detected type clears it', () => {
  const s = run();
  s.fire('nutri-daytype', 'change', { name: 'nutri-day', value: 'gym' });
  assert.equal(s.api.state().dayType, 'gym');
  assert.equal(s.els['nutri-daytype-src'].textContent, '(chosen)');
  assert.equal(s.els['nutri-auto'].hidden, false);
  assert.match(s.els['nutri-auto'].textContent, /Use the detected one: Rest/);
  assert.deepEqual(JSON.parse(s.storage.data['hc.nutri.dayType']), { date: TODAY, type: 'gym', auto: 'rest' });
  assert.match(s.els['nutri-target'].innerHTML, /<span class="nt-of">\/ 2,700 kcal<\/span>/);
  assert.deepEqual(s.calls.map((c) => c[1]), [2300, 2700], 'the rings follow every day type change');
  s.els['nutri-auto']._listeners.click[0]();
  assert.equal(s.api.state().dayType, 'rest');
  assert.equal(s.storage.data['hc.nutri.dayType'], undefined);
  s.fire('nutri-daytype', 'change', { value: 'rest' });
  assert.equal(s.api.state().override, null);
});

test('a stored override from another day has expired; today\'s is honoured', () => {
  const old = run({ storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: '2030-01-09', type: 'bike' }) }) });
  assert.equal(old.api.state().dayType, 'rest');
  const fresh = run({ storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'bike', auto: 'rest' }) }) });
  assert.equal(fresh.api.state().dayType, 'bike');
  assert.equal(fresh.els['nutri-daytype-src'].textContent, '(chosen)');
  assert.equal(fresh.els['nutri-note'].hidden, true);
});

test('override vs detection: a LESS demanding override is dropped when a harder day is detected later, with a note', () => {
  const storage = memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'gym', auto: 'rest' }) });
  const s = run({ items: [{ modality: 'bike', dur: 190 }], storage });
  assert.equal(s.api.state().dayType, 'bikeLong');
  assert.equal(s.api.state().override, null);
  assert.equal(s.storage.data['hc.nutri.dayType'], undefined, 'the stale override is cleared');
  assert.equal(s.els['nutri-note'].hidden, false);
  assert.equal(s.els['nutri-note'].textContent, 'Long ride detected: switched to Long ride.');
  assert.equal(s.els['nutri-daytype-src'].textContent, '(auto)');
  const es = run({ locale: 'es', items: [{ modality: 'bike', dur: 190 }], storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'gym' }) }) });
  assert.equal(es.els['nutri-note'].textContent, 'Detectada salida larga: cambiado a Bici larga.', 'an override stored without the detected type is treated the same');
  // picking a type again hides the note
  s.fire('nutri-daytype', 'change', { value: 'bike' });
  assert.equal(s.els['nutri-note'].hidden, true);
});

test('override vs detection: a MORE demanding override (planning a ride) stays; so does a deliberate downgrade', () => {
  const plan = run({ items: [{ modality: 'gym', dur: 60 }], storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'bikeLong', auto: 'rest' }) }) });
  assert.equal(plan.api.state().dayType, 'bikeLong');
  assert.equal(plan.els['nutri-note'].hidden, true);
  // picked rest although gym was already detected at the time: nothing new detected since, keep it
  const down = run({ items: [{ modality: 'gym', dur: 60 }], storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'rest', auto: 'gym' }) }) });
  assert.equal(down.api.state().dayType, 'rest');
  assert.equal(down.els['nutri-note'].hidden, true);
});

test('override vs detection: yesterday\'s override has expired at midnight (no note)', () => {
  const s = run({ items: [{ modality: 'bike', dur: 190 }], storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: '2030-01-09', type: 'gym', auto: 'rest' }) }) });
  assert.equal(s.api.state().dayType, 'bikeLong');
  assert.equal(s.els['nutri-note'].hidden, true);
});

test('goal choice (HCNutri.setGoal, from the profile sheet) persists; an unknown stored goal or broken storage falls back to the plan default', () => {
  const s = run();
  assert.equal(s.api.setGoal('cut'), true);
  assert.equal(s.api.setGoal('shred'), false, 'an unknown goal is refused');
  assert.equal(s.storage.data['hc.nutri.goal'], 'cut');
  assert.match(s.els['nutri-target'].innerHTML, /<span class="nt-of">\/ 1,950 kcal<\/span>/);
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'bulk' }) }).api.state().goal, 'bulk');
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'shred', 'hc.nutri.dayType': '{broken' }) }).api.state().goal, 'maintain');
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const t = run({ storage: throwing });
  t.api.setGoal('bulk');
  assert.equal(t.api.state().goal, 'bulk', 'works without storage');
});

test('while the tab shows another person\'s page (sessionStorage hc.viewing) the viewer\'s own stored goal is neither read nor overwritten', () => {
  const viewing = { sessionStorage: { getItem: (/** @type {string} */ k) => (k === 'hc.viewing' ? 'ana' : null) } };
  const storage = memStorage({ 'hc.nutri.goal': 'bulk' });
  const s = run({ storage, extra: viewing });
  assert.equal(s.api.state().goal, 'maintain', 'the page\'s own default, not the viewer\'s stored goal');
  s.api.setGoal('cut');
  assert.equal(s.api.state().goal, 'cut', 'it still works, in memory');
  assert.deepEqual(storage.data, { 'hc.nutri.goal': 'bulk' }, 'the viewer\'s storage is untouched');
  // an own page (no flag, or a sessionStorage that throws): storage as always
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'bulk' }), extra: { sessionStorage: { getItem: () => null } } }).api.state().goal, 'bulk');
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'bulk' }) }).api.state().goal, 'bulk');
});

test('the orphaned hc.nutri.picks key (the removed choosable blocks) is cleared once on load; other keys stay', () => {
  const storage = memStorage({ 'hc.nutri.picks': '{"lunch":"x"}', 'hc.nutri.goal': 'cut', 'hc.nutri.guide': '{"picks":{}}' });
  const s = run({ storage });
  assert.equal('hc.nutri.picks' in storage.data, false);
  assert.equal(storage.data['hc.nutri.goal'], 'cut');
  assert.equal(storage.data['hc.nutri.guide'], '{"picks":{}}');
  assert.equal(s.api.state().goal, 'cut');
  // a storage whose removeItem throws: the page still renders
  const denied = { ...memStorage(), removeItem() { throw new Error('denied'); } };
  assert.match(run({ storage: denied }).els['nutri-plan'].innerHTML, /gd-meal/);
});

test('every goal x day type renders a target and a plan (every cell)', () => {
  const s = run();
  for (const g of ['maintain', 'cut', 'bulk']) for (const d of DAY_TYPES) {
    s.api.setGoal(g);
    s.fire('nutri-daytype', 'change', { value: d });
    const t = s.els['nutri-target'].innerHTML + s.els['nutri-plan'].innerHTML;
    assert.doesNotMatch(t, /NaN|undefined|null|could not be shown/, `${g}/${d}`);
    assert.equal((s.els['nutri-plan'].innerHTML.match(/class="meal gd-meal"/g) || []).length, 3, `${g}/${d}: three main meals`);
    assert.match(s.els['nutri-plan'].innerHTML, /class="meal gd-extras"/);
  }
});

test('Inicio card: day type + goal and today\'s target kcal / macros', () => {
  const { els } = run({ items: [{ modality: 'strength', dur: 45 }] });
  const h = els['eat-body'].innerHTML;
  assert.match(h, /Strength \(auto\) · Maintain/);
  assert.match(h, /~2,700<span>kcal/);
  assert.match(h, /<b>125 g<\/b><span>Protein/);
  const r = run({ items: [{ modality: 'run', dur: 45 }] }).els['eat-body'].innerHTML;
  assert.match(r, /Run \(auto\) · Maintain/, 'a run is its own day type now');
  assert.match(r, /~3,000<span>kcal/);
});

test('S7 the new day types on the page: an indoor ride is indoor (auto) with no ride fuel; overrides and the raise rule use them', () => {
  const s = run({ items: [{ modality: 'bike', dur: 60, indoor: true }] });
  assert.equal(s.api.state().dayType, 'indoor');
  assert.equal(s.api.state().rideMin, null, 'no ride minutes off a bike day');
  assert.equal(s.els['nutri-fuel-block'].hidden, true, 'no during-ride fuelling on a trainer day');
  assert.equal(s.els['nutri-why'].textContent, 'Workout recorded today.');
  assert.equal(s.labels.indoor.classes.has('seg-auto'), true);
  assert.match(s.els['eat-body'].innerHTML, /Indoor ride \(auto\) · Maintain/);
  // a picked hybrid day is stored and drives the target
  s.fire('nutri-daytype', 'change', { value: 'hybrid' });
  assert.equal(s.api.state().dayType, 'hybrid');
  assert.deepEqual(JSON.parse(s.storage.data['hc.nutri.dayType']), { date: TODAY, type: 'hybrid', auto: 'indoor' });
  assert.match(s.els['nutri-target'].innerHTML, /<span class="nt-of">\/ 2,950 kcal<\/span>/);
  // picked strength this morning, a run synced later (more demanding): the run wins, with its own note
  const raised = run({ items: [{ modality: 'run', dur: 40 }], storage: memStorage({ 'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'gym', auto: 'rest' }) }) });
  assert.equal(raised.api.state().dayType, 'run');
  assert.equal(raised.els['nutri-note'].textContent, 'Run detected: switched to Run.');
});

test('window.nutriTarget: today\'s target (goal x day type) for the rings; on bike days the MEALS target', () => {
  const { window } = run();
  const t = window.nutriTarget();
  assert.deepEqual([t.k, t.p, t.c, t.g, t.fatMax, t.fuelK, t.day, t.dayType], [2300, 125, 304, 65, 80, 0, 'rest', 'rest']);
  assert.match(t.label, /Today's target · Rest · Maintain/);
  const bike = run({ programmed: { kind: 'bike' } }).window.nutriTarget();
  const x = planFor(bake(), 'maintain', 'bike', 120);
  assert.deepEqual([bike.k, bike.c, bike.fuelK, bike.day], [x.t.kcal - x.fuelK, x.t.c - x.fuelC, x.fuelK, 'train']);
  assert.equal(bike.fuelK, 480);
  assert.match(bike.label, /Today's meals · Ride ~2 h · Maintain/);
});

// a past day for HCNutri.targetFor: the timeline bakes the last 3 data days
const YDAY = '2030-01-09';
/** @param {unknown[]} days @param {Record<string, unknown>} [training] */
const pastCtx = (days, training = {}) => ({ SCORES: { timeline: { asOf: TODAY, days } }, TRAINING: training });

test('HCNutri.targetFor(past day): THAT day\'s detected day type (its recorded ride minutes) with the current goal, not today\'s', () => {
  const s = run({ extra: pastCtx([{ date: YDAY, sleep: 7, items: [{ modality: 'bike', dur: 160 }] }, { date: TODAY, sleep: 7.5, items: [] }]) });
  assert.equal(s.window.nutriTarget().dayType, 'rest', 'today is a rest day');
  const t = s.api.targetFor(YDAY);
  const x = planFor(bake(), 'maintain', 'bikeLong', 160);
  assert.deepEqual([t.k, t.p, t.c, t.g, t.fatMax, t.fuelK, t.day, t.dayType], [x.t.kcal - x.fuelK, x.t.p, x.t.c - x.fuelC, x.t.f, x.t.f + 15, x.fuelK, 'train', 'bikeLong']);
  assert.match(t.label, /That day's meals · Long ride · Maintain/);
  s.api.setGoal('cut');
  assert.equal(s.api.targetFor(YDAY).k, planFor(bake(), 'cut', 'bikeLong', 160).mt.k, 'the goal is the current one');
  const es = run({ locale: 'es', extra: pastCtx([{ date: YDAY, sleep: 7, items: [{ modality: 'gym', dur: 50 }] }]) }).api.targetFor(YDAY);
  assert.equal(es.dayType, 'gym');
  assert.match(es.label, /^Objetivo de ese día · /);
});

test('the onboarding sports reach the page: a runner\'s 90-min run is a long day; without sports it stays a run day', () => {
  const RUNS = [{ sport: 'running', minutes: 90, perWeek: 2 }];
  assert.deepEqual(bake().detect, { ...DETECT }, 'no sports: the bake is unchanged');
  assert.deepEqual(bake({ sports: RUNS }).detect, { ...DETECT, endurance: ['run'] });
  const ctx = pastCtx([{ date: YDAY, sleep: 7, items: [{ modality: 'run', dur: 90 }] }]);
  assert.equal(run({ nutri: bake({ sports: RUNS }), extra: ctx }).api.targetFor(YDAY).dayType, 'bike');
  assert.equal(run({ extra: ctx }).api.targetFor(YDAY).dayType, 'run');
  assert.equal(run({ nutri: bake({ sports: RUNS }), items: [{ modality: 'run', dur: 160 }] }).window.nutriTarget().dayType, 'bikeLong');
});

test('HCNutri.targetFor: a day with only sleep is rest, a programmed-only day uses the program, today = nutriTarget()', () => {
  const s = run({ extra: pastCtx([{ date: YDAY, sleep: 7, items: [] }], { '2030-01-08': { kind: 'gym' } }) });
  assert.equal(s.api.targetFor(YDAY).dayType, 'rest');
  assert.equal(s.api.targetFor(YDAY).k, 2300);
  assert.equal(s.api.targetFor('2030-01-08').dayType, 'gym', 'no timeline row, but a programmed session');
  assert.deepEqual(plain(s.api.targetFor(TODAY)), plain(s.window.nutriTarget()));
});

test('dayInputFor port agrees with lib/nutrition/daytype.mjs on every shared case', () => {
  const { api } = run();
  for (const c of DAYINPUT_CASES) assert.deepEqual(plain(api.dayInputFor(c.date, c.data)), c.expect, c.date);
});

test('HCNutri.targetFor beyond the 3 timeline days: DETAIL.sessions give the day type, a sleep reading makes it a known rest day', () => {
  const DETAIL = {
    asOf: TODAY,
    metrics: { sleep: { kind: 'sleep', start: '2030-01-01', v: [7, 7, 7, null, 7, 7, 7, 7, 7, 7] } },
    sessions: [{ d: '2030-01-02', m: 'bike', min: 170, km: 62 }, { d: '2030-01-03', m: 'gym', min: 55 }, { d: '2030-01-04', m: 'other', min: 25 }],
  };
  const s = run({ extra: { ...pastCtx([{ date: TODAY, sleep: 7.5, items: [] }]), DETAIL } });
  const ride = s.api.targetFor('2030-01-02');
  assert.equal(ride.dayType, 'bikeLong');
  assert.equal(ride.k, planFor(bake(), 'maintain', 'bikeLong', 170).mt.k, 'its recorded minutes');
  assert.equal(s.api.targetFor('2030-01-03').dayType, 'gym');
  assert.equal(s.api.targetFor('2030-01-04').dayType, 'rest', 'no sleep reading, but a short walk was recorded: the Watch was worn, a rest day');
  assert.equal(run({ extra: { ...pastCtx([]), DETAIL: { ...DETAIL, sessions: [] } } }).api.targetFor('2030-01-04'), null, 'nothing recorded that day: unknown');
  assert.equal(s.api.targetFor('2030-01-05').dayType, 'rest', 'slept with the Watch, no session');
  assert.equal(s.api.targetFor('2030-01-05').inferred, true, 'an ASSUMED rest day');
  assert.equal(s.api.targetFor('2030-01-02').inferred, false);
  assert.equal(s.api.targetFor('2029-12-20'), null, 'before every series');
});

test('applyGoal (the server goal) is applied and cached without calling the settings API; setGoal also saves it there when the API answered', () => {
  /** @type {string[]} */
  const saved = [];
  const settings = { ready: () => true, saveGoal: (/** @type {string} */ g) => { saved.push(g); return Promise.resolve(); } };
  const s = run({ hooks: { HCSettings: settings, intakeRefresh: () => {} } });
  assert.equal(s.api.applyGoal('cut'), true);
  assert.equal(s.api.state().goal, 'cut');
  assert.equal(s.storage.data['hc.nutri.goal'], 'cut', 'the local copy is the offline cache');
  assert.deepEqual(saved, /** @type {string[]} */ ([]), 'a server goal is never sent back');
  assert.equal(s.api.applyGoal('shred'), false);
  s.api.setGoal('bulk');
  assert.deepEqual(saved, ['bulk']);
  // the API not ready (artifact, example build): local only, exactly as before
  const off = run({ hooks: { HCSettings: { ready: () => false, saveGoal: () => saved.push('x') }, intakeRefresh: () => {} } });
  off.api.setGoal('cut');
  assert.deepEqual(saved, ['bulk']);
  assert.equal(off.storage.data['hc.nutri.goal'], 'cut');
  // a throwing settings client never breaks the local goal
  const bad = run({ hooks: { HCSettings: { ready: () => true, saveGoal: () => { throw new Error('x'); } }, intakeRefresh: () => {} } });
  assert.equal(bad.api.setGoal('cut'), true);
  assert.equal(bad.api.state().goal, 'cut');
});

test('setGoal marks the goal pending until the server confirms it; a rejected save is caught (no unhandled rejection)', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const s = run({ hooks: { HCSettings: { ready: () => true, saveGoal: () => Promise.reject({ code: 'offline' }) }, intakeRefresh: () => {} } });
    s.api.setGoal('cut');
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled, 0);
    assert.equal(s.storage.data['hc.nutri.goalPending'], 'cut');
    assert.equal(s.api.pendingGoal(), 'cut');
    s.api.clearPending('bulk');
    assert.equal(s.api.pendingGoal(), 'cut', 'only the confirmed goal clears it');
    s.api.clearPending('cut');
    assert.equal(s.api.pendingGoal(), null);
    assert.equal('hc.nutri.goalPending' in s.storage.data, false);
  } finally { process.off('unhandledRejection', onUnhandled); }
});

test('storedGoal: the goal this viewer stored, else null (the plan default is not "stored")', () => {
  assert.equal(run().api.storedGoal(), null);
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'bulk' }) }).api.storedGoal(), 'bulk');
  assert.equal(run({ storage: memStorage({ 'hc.nutri.goal': 'shred' }) }).api.storedGoal(), null);
});

test('a refresh (goal / day type change) re-renders Progreso and Constancia when they are loaded', () => {
  /** @type {string[]} */
  const renders = [];
  const s = run({ hooks: { intakeRefresh: () => {}, HCProgress: { render: () => renders.push('p') }, HCAdherence: { render: () => { renders.push('a'); throw new Error('boom'); } } } });
  renders.length = 0;
  s.api.setGoal('cut');
  assert.deepEqual(renders, ['p', 'a']);
  assert.equal(s.api.state().goal, 'cut', 'a throwing block never stops the refresh');
});

test('HCNutri.targetFor: unknown day type -> null (no timeline row, no programme), never a guess; a future or bad date -> null', () => {
  const s = run({ extra: pastCtx([{ date: TODAY, sleep: 7.5, items: [] }]) });
  assert.equal(s.api.targetFor(YDAY), null);
  assert.equal(s.api.targetFor('2030-01-11'), null, 'future');
  assert.equal(s.api.targetFor('2030-02-31'), null);
  assert.equal(s.api.targetFor(null), null);
});

test('HCNutri.targetFor: today\'s manual override and picked ride minutes never leak into a past day', () => {
  const storage = memStorage({
    'hc.nutri.dayType': JSON.stringify({ date: TODAY, type: 'bike', auto: 'rest' }),
    'hc.nutri.rideMin': JSON.stringify({ date: TODAY, type: 'bike', min: 300 }),
  });
  const s = run({ storage, extra: pastCtx([{ date: YDAY, sleep: 7, items: [] }, { date: TODAY, sleep: 7.5, items: [] }]) });
  assert.equal(s.window.nutriTarget().dayType, 'bike');
  assert.equal(s.api.targetFor(YDAY).dayType, 'rest');
  const r = run({ storage, extra: pastCtx([{ date: YDAY, sleep: 7, items: [{ modality: 'bike', dur: 90 }] }, { date: TODAY, sleep: 7.5, items: [] }]) });
  assert.equal(r.api.targetFor(YDAY).fuelK, planFor(bake(), 'maintain', 'bike', 90).fuelK, 'the recorded 90 min, not today\'s picked 300');
});

test('the removed day builder\'s hook is never called (a stale window.bldRefresh is ignored); a failing ring refresh says so', () => {
  /** @type {string[]} */
  const calls = [];
  const s = run({ hooks: { bldRefresh: () => calls.push('bld'), intakeRefresh: () => calls.push('intake') } });
  s.api.setGoal('cut');
  assert.deepEqual(calls, ['intake', 'intake']);
  assert.doesNotMatch(source, /bldRefresh|r-verdict/);
  const t = run({ hooks: { intakeRefresh: () => { throw new Error('x'); } } });
  assert.match(t.els.intake.innerHTML, /could not be shown/);
});

test('Spanish: labels, thousands with a dot, the guide localized', () => {
  const { els } = run({ locale: 'es', nutri: bake({ units: { g: 'g', ml: 'ml', ud: 'ud' }, dec: ',' }) });
  assert.match(els['nutri-target'].innerHTML, /<span class="nt-of">\/ 2\.300 kcal<\/span>/);
  assert.match(els['nutri-target'].innerHTML, /Proteína/);
  assert.match(els['nutri-plan'].innerHTML, /class="meal-name">Desayuno</);
  assert.match(els['nutri-plan'].innerHTML, /<span class="gd-l">Verdura<\/span><span class="gd-free">libre<\/span>/);
  assert.match(els['nutri-plan'].innerHTML, /aria-label="Ejemplo de Proteína para Comida"/);
  assert.match(els['nutri-plan'].innerHTML, /para extras hoy/);
  assert.match(els['nutri-plan'].innerHTML, /Incluye café, tentempiés y pre\/post-entreno\./);
  assert.equal(els['nutri-daytype-src'].textContent, '(auto)');
});

test('per-block isolation: a broken plan shows a one-line message there, the summary still renders', () => {
  const nutri = bake();
  nutri.base.rest = null;
  const { els } = run({ nutri });
  assert.match(els['nutri-plan'].innerHTML, /could not be shown|no meals/);
  assert.match(els['nutri-target'].innerHTML, /2,300/);
});

test('no rings script and no NUTRI: nothing throws', () => {
  assert.doesNotThrow(() => run({ hooks: false }));
  assert.doesNotThrow(() => run({ nutri: null }));
});

test('setGoal refreshes everything that reads the target at once: summary, chip, plan, Inicio card and rings (nutriTarget)', () => {
  const s = run();
  const plan0 = s.els['nutri-plan'].innerHTML;
  s.calls.length = 0;
  s.api.setGoal('cut');
  assert.equal(s.window.nutriTarget().k, 1950);
  assert.deepEqual(s.calls, [['intake', 1950]]);
  assert.match(s.els['nutri-target'].innerHTML, /<span class="nt-of">\/ 1,950 kcal<\/span>/);
  assert.match(s.els['nutri-target'].innerHTML, /id="nutri-goal-chip"[^>]*>Lose<\/button>/);
  assert.notEqual(s.els['nutri-plan'].innerHTML, plan0);
  assert.match(s.els['eat-body'].innerHTML, /· Lose/);
});

test('goal chip: low-emphasis button next to today\'s kcal, labelled for screen readers; the day line no longer repeats the goal', () => {
  const h = run().els['nutri-target'].innerHTML;
  assert.match(h, /<\/figure><button type="button" class="nt-goal" id="nutri-goal-chip" aria-haspopup="dialog" aria-label="Goal: Maintain. Change it in your profile">Maintain<\/button>/, 'the chip sits right under the kcal dial');
  assert.doesNotMatch(h, /nt-day|😴/, 'the day type is the segmented control, not repeated with an emoji');
  const es = run({ locale: 'es', nutri: bake({ units: { g: 'g', ml: 'ml', ud: 'ud' }, dec: ',' }) }).els['nutri-target'].innerHTML;
  assert.match(es, /<span class="nt-of">\/ 2\.300 kcal<\/span>[\s\S]*<button[^>]*aria-label="Objetivo: Mantener\. Cámbialo en tu perfil">Mantener<\/button>/);
});

test('goal chip: a tap opens the profile sheet focused on the goal setting; without the sheet it does nothing', () => {
  /** @type {unknown[][]} */
  const opened = [];
  const s = run({ hooks: { HCDetail: { open: (/** @type {unknown[]} */ ...a) => opened.push(a) } } });
  /** @type {{ id: string, closest: (sel: string) => unknown }} */
  const chip = { id: 'nutri-goal-chip', closest: (sel) => (sel === '#nutri-goal-chip' ? chip : null) };
  s.fire('nutri-target', 'click', chip);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [['profile', null, { focus: '#pf-goal input:checked' }]]);
  s.fire('nutri-target', 'click', { closest: () => null });
  assert.equal(opened.length, 1, 'a tap elsewhere in the summary opens nothing');
  assert.doesNotThrow(() => run().fire('nutri-target', 'click', chip));
});

/* ---- visual summary: kcal ring + macro rows, fill only from intake logged TODAY ---- */
const ringOf = (/** @type {string} */ h) => (h.match(/<figure class="nt-ring[\s\S]*?<\/figure>/) || [''])[0];
const macrosOf = (/** @type {string} */ h) => [...h.matchAll(/<li class="(nt-mac[^"]*)"><span class="nt-mac-lbl">([^<]+)<\/span><span class="nt-mac-val">([\s\S]*?)<\/span><span class="nt-mac-track">([\s\S]*?)<\/span><\/li>/g)]
  .map((m) => ({ cls: m[1], lbl: m[2], val: m[3], fill: m[4] }));
test('kcal ring, no intake today: the full ring track only (state none), "—" inside over "/ target kcal"', () => {
  const h = run().els['nutri-target'].innerHTML;
  const ring = ringOf(h);
  assert.match(ring, /^<figure class="nt-ring nt-ring-none" role="img" aria-label="Today's target: 2,300 kcal">/);
  assert.match(ring, new RegExp('<svg class="dial-svg" viewBox="0 0 120 120" aria-hidden="true"><path class="dial-track" d="' + ARC + '"/></svg>'), 'the Inicio ring geometry, no fill');
  assert.match(ring, /<div class="dial-centre" aria-hidden="true"><b class="dial-num nt-kcal">—<\/b><span class="nt-of">\/ 2,300 kcal<\/span><\/div>/);
  assert.doesNotMatch(h, /dial-fill|<i style/, 'nothing fills from the target');
  // yesterday's log does not fill today's ring
  const y = run({ intake: { latest: { date: '2030-01-09', k: 1800, p: 100, c: 200, g: 50 }, freshDays: 3 } }).els['nutri-target'].innerHTML;
  assert.match(ringOf(y), /nt-ring-none/);
  assert.doesNotMatch(y, /dial-fill|<i style/);
});

test('kcal ring states: on track (<= 110%) fills to eaten / target; over (> 110%) is a full ring in the over state', () => {
  const ok = ringOf(run({ intake: { latest: { date: TODAY, k: 1150, p: 75, c: 200, g: 40 }, freshDays: 3 } }).els['nutri-target'].innerHTML);
  assert.match(ok, /^<figure class="nt-ring nt-ring-ok" role="img" aria-label="Logged today: 1,150 of 2,300 kcal">/);
  assert.match(ok, new RegExp('<path class="dial-fill" pathLength="100" style="stroke-dasharray:50 100" d="' + ARC + '"/>'));
  assert.match(ok, /<b class="dial-num nt-kcal">1,150<\/b><span class="nt-of">\/ 2,300 kcal<\/span>/, 'the value inside is the kcal EATEN');
  const edge = ringOf(run({ intake: { latest: { date: TODAY, k: 2530, p: 75, c: 200, g: 40 }, freshDays: 3 } }).els['nutri-target'].innerHTML);
  assert.match(edge, /nt-ring-ok/, 'exactly 110% is still on track');
  const over = ringOf(run({ intake: { latest: { date: TODAY, k: 2600, p: 75, c: 200, g: 40 }, freshDays: 3 } }).els['nutri-target'].innerHTML);
  assert.match(over, /^<figure class="nt-ring nt-ring-over"/);
  assert.match(over, /style="stroke-dasharray:100 100"/, 'the fill is capped at the full ring');
  assert.match(over, /<b class="dial-num nt-kcal">2,600<\/b>/);
});

test('macro rows: protein / carbs / fat, eaten / target in --num, a bar each; > 110% flagged; a missing macro is a dash', () => {
  const none = macrosOf(run().els['nutri-target'].innerHTML);
  assert.deepEqual(none.map((m) => m.lbl), ['Protein', 'Carbs', 'Fat'], 'order: protein, carbs, fat');
  assert.deepEqual(none.map((m) => m.val), ['<b>—</b><small> / 125 g</small>', '<b>—</b><small> / 304 g</small>', '<b>—</b><small> / 65 g</small>']);
  assert.ok(none.every((m) => m.cls === 'nt-mac' && m.fill === ''), 'no intake: empty tracks');
  const h = run({ intake: { latest: { date: TODAY, k: 1150, p: 75, c: 400, g: null }, freshDays: 3 } }).els['nutri-target'].innerHTML;
  const [p, c, f] = macrosOf(h);
  assert.deepEqual(p, { cls: 'nt-mac', lbl: 'Protein', val: '<b>75</b><small> / 125 g</small>', fill: '<i style="width:60%"></i>' });
  assert.deepEqual(c, { cls: 'nt-mac nt-mac-over', lbl: 'Carbs', val: '<b>400</b><small> / 304 g</small>', fill: '<i style="width:100%"></i>' }, 'carbs 400 / 304 is over 110%: capped bar, flagged');
  assert.deepEqual(f, { cls: 'nt-mac', lbl: 'Fat', val: '<b>—</b><small> / 65 g</small>', fill: '' }, 'no fat logged: an empty bar with a dash');
});

test('Resumen de hoy notes live behind the section ⓘ (#nutri-sum-info), not on the card', () => {
  const s = run({ intake: { latest: { date: TODAY, k: 1150, p: 75, c: 400, g: null }, freshDays: 3 } });
  assert.match(s.els['nutri-sum-info'].innerHTML, /Logged today so far/);
  assert.ok(s.els['nutri-sum-info'].innerHTML.includes(enN.target.cNote));
  assert.doesNotMatch(s.els['nutri-target'].innerHTML, /nt-cnote|Logged today so far/);
  assert.ok(run().els['nutri-sum-info'].innerHTML.includes(enN.target.cNote), 'the carbs note is always there');
});

test('the page food log (window.foodTotals) fills the ring + rows first, labelled as logged here; an Apple Health day is the fallback', () => {
  const food = { date: TODAY, k: 920, p: 60, c: 120, g: 30, n: 3, missing: { protein: false, carbs: false, fat: false }, src: 'log' };
  const intake = { latest: { date: TODAY, k: 1800, p: 100, c: 200, g: 50 }, freshDays: 3 };
  const s = run({ intake, hooks: { foodTotals: () => food } });
  const h = s.els['nutri-target'].innerHTML;
  assert.match(h, /aria-label="Logged today: 920 of 2,300 kcal"/);
  assert.match(h, /stroke-dasharray:40 100/);
  assert.ok(s.els['nutri-sum-info'].innerHTML.includes(enN.target.loggedFoodNote));
  assert.doesNotMatch(s.els['nutri-sum-info'].innerHTML, /what your food app wrote/);
  const miss = run({ hooks: { foodTotals: () => ({ ...food, missing: { protein: true, carbs: false, fat: true } }) } }).els['nutri-sum-info'].innerHTML;
  assert.ok(miss.includes(enN.target.loggedFoodMissing));
  // no entries today (null) or a throwing hook: the Apple Health intake as before (foodTotals already
  // returns null for any day but today, so nutri-day.ts does not re-check the date)
  for (const foodTotals of [() => null, () => { throw new Error('x'); }]) {
    const f = run({ intake, hooks: { foodTotals } });
    assert.match(f.els['nutri-target'].innerHTML, /aria-label="Logged today: 1,800 of 2,300 kcal"/);
    assert.match(f.els['nutri-sum-info'].innerHTML, /what your food app wrote/);
  }
});

test('food log macros: none stated -> a dash, never "0 / 125 g"; some entries lack one -> the logged sum marked as a minimum', () => {
  const base = { date: TODAY, k: 350, n: 2, src: 'log' };
  const none = macrosOf(run({ hooks: { foodTotals: () => ({ ...base, p: null, c: null, g: null, missing: { protein: true, carbs: true, fat: true } }) } }).els['nutri-target'].innerHTML);
  assert.deepEqual(none[0], { cls: 'nt-mac', lbl: 'Protein', val: '<b>—</b><small> / 125 g</small>', fill: '' });
  const some = macrosOf(run({ hooks: { foodTotals: () => ({ ...base, p: 40, c: 30, g: 10, missing: { protein: true, carbs: false, fat: false } }) } }).els['nutri-target'].innerHTML);
  assert.equal(some[0].val, '<b>≥ 40</b><small> / 125 g</small>');
  assert.equal(some[1].val, '<b>30</b><small> / 304 g</small>', 'a complete macro has no marker');
});
/* The food API boot (client/food-*.js) decides the dial's source like the rings' (client/intake.ts):
 * while window.intakeWaiting() is true (boot in flight, grace not over) no Apple Health day; once the
 * API answered (HCFood.ready()) the food log only; failure / grace over -> the Apple Health day. */
test('food API boot: the dial + bars wait for it, then use the food log only (LAN) or the Apple Health day (failure, grace over)', () => {
  const intake = { latest: { date: TODAY, k: 1800, p: 100, c: 200, g: 50 }, freshDays: 3 };
  const food = { date: TODAY, k: 920, p: 60, c: 120, g: 30, n: 3, missing: { protein: false, carbs: false, fat: false }, src: 'log' };
  /** @type {{ boot: string, grace: boolean, log: object | null }} */
  const st = { boot: 'pending', grace: false, log: null };
  const hooks = {
    foodTotals: () => (st.boot === 'ok' ? st.log : null),
    HCFood: { pending: () => st.boot === 'pending', ready: () => st.boot === 'ok' },
    intakeWaiting: () => st.boot === 'pending' && !st.grace,
    intakeRefresh: () => {},
  };
  const s = run({ intake, hooks });
  const dial = () => s.els['nutri-target'].innerHTML;
  // boot in flight + an Apple Health day dated today: empty track + target, no Apple Health fill
  assert.doesNotMatch(dial(), /dial-fill/);
  assert.doesNotMatch(dial(), /1,800/);
  // answered, no entry today: still empty (never the Apple Health day on the LAN page)
  st.boot = 'ok';
  s.api.refresh();
  assert.doesNotMatch(dial(), /dial-fill/);
  assert.doesNotMatch(dial(), /1,800/);
  // answered with today's log: the dial from the log
  st.log = food;
  s.api.refresh();
  assert.match(dial(), /aria-label="Logged today: 920 of 2,300 kcal"/);
  // failure: the Apple Health day
  st.boot = 'fail'; st.log = null;
  s.api.refresh();
  assert.match(dial(), /aria-label="Logged today: 1,800 of 2,300 kcal"/);
});

test('food API boot: past the grace the Apple Health day, then a late answer switches the dial to the food log', () => {
  const intake = { latest: { date: TODAY, k: 1800, p: 100, c: 200, g: 50 }, freshDays: 3 };
  const food = { date: TODAY, k: 920, p: 60, c: 120, g: 30, n: 3, missing: { protein: false, carbs: false, fat: false }, src: 'log' };
  /** @type {{ boot: string, grace: boolean, log: object | null }} */
  const st = { boot: 'pending', grace: false, log: null };
  const s = run({ intake, hooks: {
    foodTotals: () => (st.boot === 'ok' ? st.log : null),
    HCFood: { pending: () => st.boot === 'pending', ready: () => st.boot === 'ok' },
    intakeWaiting: () => st.boot === 'pending' && !st.grace,
    intakeRefresh: () => {},
  } });
  assert.doesNotMatch(s.els['nutri-target'].innerHTML, /dial-fill/);
  st.grace = true;
  s.api.refresh();
  assert.match(s.els['nutri-target'].innerHTML, /aria-label="Logged today: 1,800 of 2,300 kcal"/);
  st.boot = 'ok'; st.log = food;
  s.api.refresh();
  assert.match(s.els['nutri-target'].innerHTML, /aria-label="Logged today: 920 of 2,300 kcal"/);
});

test('static page (no food API, no wait hook): the Apple Health day at once', () => {
  const intake = { latest: { date: TODAY, k: 1800, p: 100, c: 200, g: 50 }, freshDays: 3 };
  assert.match(run({ intake, hooks: {} }).els['nutri-target'].innerHTML, /aria-label="Logged today: 1,800 of 2,300 kcal"/);
});

test('HCNutri.refresh re-renders Resumen de hoy (the food log calls it after every add / delete)', () => {
  /** @type {object | null} */
  let food = null;
  /** @type {string[]} */
  const calls = [];
  const s = run({ hooks: { foodTotals: () => food, intakeRefresh: () => calls.push('intake') } });
  assert.doesNotMatch(s.els['nutri-target'].innerHTML, /dial-fill/);
  food = { date: TODAY, k: 500, p: 10, c: 10, g: 10, n: 1, missing: { protein: false, carbs: false, fat: false }, src: 'log' };
  calls.length = 0;
  s.api.refresh();
  assert.match(s.els['nutri-target'].innerHTML, /dial-fill/);
  assert.deepEqual(calls, ['intake'], 'the rings follow');
});

test('day type segments: the detected type carries the subtle "auto" mark', () => {
  const s = run({ items: [{ modality: 'gym', dur: 60 }] });
  assert.equal(s.labels.gym.classes.has('seg-auto'), true);
  assert.equal(s.labels.rest.classes.has('seg-auto'), false);
  s.fire('nutri-daytype', 'change', { value: 'bike' });
  assert.equal(s.labels.gym.classes.has('seg-auto'), true, 'the mark stays on the DETECTED type after an override');
});

test('Plan de hoy: meal header = caps name + big kcal, P / C / F mini line with localised letters', () => {
  const h = run().els['nutri-plan'].innerHTML;
  assert.match(h, /<div class="meal-top"><div class="meal-name">Breakfast<\/div><div class="meal-kcal"><b>[\d,]+<\/b> kcal<\/div><\/div>/);
  assert.match(h, /<div class="meal-pcf"><span><b>\d+<\/b> P<\/span><span><b>\d+<\/b> C<\/span><span><b>\d+<\/b> F<\/span><\/div>/);
  const es = run({ locale: 'es', nutri: bake({ units: { g: 'g', ml: 'ml', ud: 'ud' }, dec: ',' }) }).els['nutri-plan'].innerHTML;
  assert.match(es, /<span><b>\d+<\/b> G<\/span><\/div>/, 'G = grasa in Spanish');
});

test('Avituallamiento: a 3-step timeline (before, during, after) with one key number each', () => {
  const h = run({ programmed: { kind: 'bike' } }).els['nutri-fuel-body'].innerHTML;
  const steps = [...h.matchAll(/<li class="fuel-step[^"]*"><div class="fuel-step-head"><h3>([^<]+)<\/h3><b class="fuel-key">([^<]+)<\/b>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(steps.map((x) => x[0]), ['Before', 'During', 'After']);
  assert.deepEqual(steps.map((x) => x[1]), ['70–140 g', '60 g/h', '70–85 g'], 'carbs before (70 kg), carbs per hour, carbs after');
  assert.match(h, /<ol class="fuel-steps">/);
});

test('waterFill port agrees with lib/nutrition/fill.mjs over FILL_CASES (with and without the clamp)', () => {
  const { api } = run();
  for (const c of FILL_CASES) assert.deepEqual(plain(api.waterFill(c.items, c.need, c.opts)), plain(waterFill(c.items, c.need, c.opts)), JSON.stringify(c));
});

/* ---------- Plan de hoy collapsed by default (native <details>), open state per viewer ---------- */
test('Plan de hoy is collapsed by default; its summary shows the plan total kcal; the open state is remembered', () => {
  const nutri = bake();
  const storage = memStorage();
  const s = run({ nutri, storage });
  const fold = s.els['nutri-plan-fold'];
  assert.equal(fold.open, false, 'collapsed by default');
  const x = planFor(nutri, 'maintain', 'rest', null);
  assert.equal(s.els['nutri-plan-kcal'].textContent, x.mt.k.toLocaleString('en') + ' kcal', 'the guide adds up to the meals target');
  assert.match(s.els['nutri-plan'].innerHTML, /class="meal-name">Breakfast/, 'rendered even while collapsed');
  fold.open = true;
  fold._listeners.toggle.forEach((fn) => fn({ target: fold }));
  assert.equal(storage.data['hc.nutri.planOpen'], '1');
  const again = run({ nutri, storage });
  assert.equal(again.els['nutri-plan-fold'].open, true, 'reopened for this viewer');
  fold.open = false;
  fold._listeners.toggle.forEach((fn) => fn({ target: fold }));
  assert.equal(storage.data['hc.nutri.planOpen'], '0');
  assert.equal(run({ nutri, storage }).els['nutri-plan-fold'].open, false);
  // the summary follows the day type
  s.fire('nutri-daytype', 'change', { value: 'gym' });
  assert.equal(s.els['nutri-plan-kcal'].textContent, planFor(nutri, 'maintain', 'gym', null).mt.k.toLocaleString('en') + ' kcal');
  // storage that throws: still collapsed, toggling never throws
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const t = run({ nutri, storage: throwing });
  assert.equal(t.els['nutri-plan-fold'].open, false);
  t.els['nutri-plan-fold'].open = true;
  assert.doesNotThrow(() => t.els['nutri-plan-fold']._listeners.toggle.forEach((fn) => fn({ target: t.els['nutri-plan-fold'] })));
});

/* ---------- Plan de hoy = the portion guide (lib/nutrition/guide.mjs, ported) ---------- */
// planFor totals of the example plan [kcal, P, C, F, factor, remainder], re-pinned DELIBERATELY when the
// portion guide replaced the menu: the automatic snack is gone, so a capped day's remainder is no longer
// filled by a snack — the guide hands it to Extras (the guide's four meal groups add up to the meals target);
// re-pinned when olive oil moved to ml (train day: 16 ml ≈ 132 kcal vs 15 g = 135 kcal), and again
// when the example plan's targets.byGoal moved to the generic 70 kg seed (lib/nutrition/targets.mjs)
const PINNED_TOTALS = {
  'maintain/rest': [2301, 138, 345, 44, 1.43, -1], 'maintain/gym': [2602, 150, 388, 52, 1.67, 98], 'maintain/bike': [2602, 150, 388, 52, 1.67, 18], 'maintain/bikeLong': [2549, 150, 375, 52, 1.63, -9],
  'cut/rest': [1959, 132, 266, 43, 0.87, -9], 'cut/gym': [2354, 146, 334, 49, 1.23, -4], 'cut/bike': [2602, 150, 388, 52, 1.67, 18], 'cut/bikeLong': [2549, 150, 375, 52, 1.63, -9],
  'bulk/rest': [2401, 139, 369, 44, 1.67, 199], 'bulk/gym': [2602, 150, 388, 52, 1.67, 398], 'bulk/bike': [2602, 150, 388, 52, 1.67, 318], 'bulk/bikeLong': [2602, 150, 388, 52, 1.67, 238],
};
const cardsOf = (/** @type {string} */ html) => [...html.matchAll(/<div class="meal (gd-meal|gd-extras)"[^>]*><div class="meal-top"><div class="meal-name">([^<]+)<\/div><div class="meal-kcal"><b>([\d,.]+)<\/b> kcal<\/div><\/div>/g)]
  .map((m) => ({ kind: m[1], name: m[2], kcal: Number(m[3].replace(/[,.]/g, '')) }));
const sectionOf = (/** @type {string} */ html, /** @type {string} */ name) => html.split('<div class="meal-name">' + name + '<')[1].split('<div class="meal ')[0];
const selectedOf = (/** @type {string} */ html, /** @type {string} */ key) => {
  const sel = html.split('data-guide="' + key + '"')[1].split('</select>')[0];
  return (sel.match(/<option value="([^"]+)" selected>/) || [])[1];
};
const GRID = { ud: 100, grid: 0.5, step: 5 };

test('planFor totals (lib and the page port) equal the pinned ones; the guide\'s four meal groups add up to the meals target', () => {
  const nutri = bake();
  const s = run({ nutri });
  for (const [key, want] of Object.entries(PINNED_TOTALS)) {
    const [g, d] = key.split('/');
    for (const x of [planFor(nutri, g, d, null), s.api.planFor(nutri, g, d, null)]) assert.deepEqual([x.tot.k, x.tot.p, x.tot.c, x.tot.g, x.factor, x.rem], want, key);
    s.api.setGoal(g);
    s.fire('nutri-daytype', 'change', { value: d });
    const x = planFor(nutri, g, d, s.api.state().rideMin);
    const cards = cardsOf(s.els['nutri-plan'].innerHTML);
    assert.deepEqual(cards.map((c) => c.name), ['Breakfast', 'Lunch', 'Dinner', 'Extras'], `${key}: always the same four meal groups`);
    const b = guideBudgets(x, nutri.base[x.base].sl, MAIN_SLOTS, nutri.guide.oil[x.base]);
    if (!b.clamped || b.extras.k > 0) assert.equal(cards.reduce((a, c) => a + c.kcal, 0), x.mt.k, `${key}: the guide = the meals target`);
  }
});

test('guide ports agree with lib: guideBudgets (every goal x day type x ride), remaining / mealState / isCovered', () => {
  const nutri = bake();
  const { api } = run({ nutri });
  for (const g of ['maintain', 'cut', 'bulk']) for (const d of DAY_TYPES) for (const min of [null, 60, 185, 360]) {
    const x = planFor(nutri, g, d, min);
    const sl = nutri.base[x.base].sl;
    const oil = nutri.guide.oil[x.base];
    assert.deepEqual(plain(api.guideBudgets(x, sl, MAIN_SLOTS, oil)), plain(guideBudgets(x, sl, MAIN_SLOTS, oil)), `${g}/${d}/${min}`);
  }
  // the cooking-oil split: both of lunch / dinner, only one, neither, no oil list
  const mt = { k: 2500, p: 150, c: 280, f: 65 };
  for (const [rows, slots, oil] of /** @type {[number[][], (string | null)[], number[] | undefined][]} */ ([
    [[[500, 30, 60, 12], [800, 50, 90, 20], [700, 45, 80, 18], [91, 0, 0, 11], [20, 1, 2, 1]], ['breakfast', 'lunch', 'dinner', null, null], [3]],
    [[[800, 50, 90, 20], [90, 0, 0, 10]], ['lunch', null], [1]],
    [[[700, 50, 90, 20], [90, 0, 0, 10]], ['dinner', null], [1]],
    [[[500, 30, 60, 12], [90, 0, 0, 10]], ['breakfast', null], [1]],
    [[[500, 30, 60, 12], [90, 0, 0, 10]], ['lunch', null], undefined],
  ])) assert.deepEqual(plain(api.guideBudgets({ meals: rows, mt }, slots, MAIN_SLOTS, oil)), plain(guideBudgets({ meals: rows, mt }, slots, MAIN_SLOTS, oil)), JSON.stringify(slots));
  const b = { k: 800, p: 50, c: 90, f: 20 };
  for (const k of [0, 50, 300, 719, 720, 900]) for (const p of [null, 0, 20, 46, 60]) {
    const logged = { k, p, c: 40, f: null };
    assert.deepEqual(plain(api.remaining(b, logged)), plain(remaining(b, logged)));
    assert.equal(api.mealState(b, logged), mealState(b, logged));
    assert.equal(api.isCovered(50 - (p || 0), 50), isCovered(50 - (p || 0), 50));
  }
  assert.equal(api.mealState(b, null), null);
  assert.deepEqual(plain(api.remaining(b, null)), plain(remaining(b, null)));
});

test('floorToStep / GRID_EPS port agrees with lib/nutrition/amounts.mjs; no inline epsilon left in the page', () => {
  const { api } = run();
  assert.equal(api.GRID_EPS, GRID_EPS);
  for (const [cap, st] of [[152, 5], [150, 5], [250, 60], [0.9, 0.3], [3, 5], [300, 100], [135, 22.5]]) assert.equal(api.floorToStep(cap, st), floorToStep(cap, st), `${cap}/${st}`);
  assert.doesNotMatch(source, /Math\.floor\(cap \/ st \+ 1e-9\)/);
});

test('exampleAmount port agrees with lib over GUIDE_CASES and every basic x role x grams (both locales)', () => {
  const { api } = run();
  assert.deepEqual(GUIDE_GRID, GRID);
  for (const c of GUIDE_CASES) assert.deepEqual(plain(api.exampleAmount(c.food, c.role, c.g, GRID)), plain(exampleAmount(c.food, c.role, c.g, GRID)), JSON.stringify(c));
  let capped = 0;
  for (const lang of ['en', 'es']) for (const food of buildBasics(ING, lang)) for (const role of ['p', 'c', 'f']) for (const g of [0, 1, 7.5, 12, 30, 45, 80, 161, 400]) {
    const lib = exampleAmount(food, role, g, GRID);
    if (lib && lib.capped) capped++;
    assert.deepEqual(plain(api.exampleAmount(food, role, g, GRID)), plain(lib), `${food.k}/${role}/${g}`);
  }
  assert.ok(capped > 20, `the sweep reaches portion caps (${capped})`);
});

test('roleOptions port agrees with lib (basics + the user\'s products, both locales)', () => {
  const { api } = run();
  // partial products on purpose (only the fields roleOptions reads; an unsupported unit, a missing kcal)
  const prods = [
    { id: 3, name: 'Ñoquis frescos', unit: 'g', per100: { kcal: 160, protein: 4, carbs: 33, fat: 1 } },
    { id: 12, name: 'Atún claro', unit: 'g', per100: { kcal: 110, protein: 25, carbs: 0, fat: 1 } },
    { id: 4, name: 'Aceite', unit: 'ml', per100: { kcal: 820, protein: 0, carbs: 0, fat: 91 } },
    { id: 5, name: 'Raro', unit: 'serving', per100: { kcal: 100, protein: 5, carbs: 5, fat: 5 } },
    { id: 6, name: 'Sin kcal', unit: 'g', per100: { kcal: null, protein: 5, carbs: 5, fat: 5 } },
  ];
  for (const lang of /** @type {const} */ (['en', 'es'])) for (const role of ['p', 'c', 'f']) for (const p of [null, [], prods]) {
    assert.deepEqual(plain(api.roleOptions(BASICS[lang], p, role)), plain(roleOptions(BASICS[lang], /** @type {any} */ (p), role)), `${lang}/${role}`);
  }
});

test('rest day: Breakfast, Lunch, Dinner as plates by parts (protein / carbs / vegetables free / fat) with the plan\'s own example foods, then Extras', () => {
  const nutri = bake();
  const h = run({ nutri }).els['nutri-plan'].innerHTML;
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const lunch = sectionOf(h, 'Lunch');
  assert.deepEqual([...lunch.matchAll(/<span class="gd-l">([^<]+)<\/span>/g)].map((m) => m[1]), ['Protein', 'Carbs', 'Vegetables', 'Fat']);
  assert.match(lunch, new RegExp('<span class="gd-l">Protein</span><span class="gd-g"><b>~' + b.meals.lunch.p + '</b> g</span>'));
  assert.match(lunch, /<span class="gd-l">Vegetables<\/span><span class="gd-free">free<\/span>/);
  assert.equal(selectedOf(h, 'lunch.p'), 'b:pollo', 'the plan\'s lunch protein');
  assert.equal(selectedOf(h, 'lunch.c'), 'b:arroz');
  assert.equal(selectedOf(h, 'lunch.f'), 'b:aceiteoliva', 'no fat food at lunch: the fallback');
  assert.equal(selectedOf(h, 'dinner.f'), 'b:avellanas', 'the hazelnuts of the dinner dessert');
  const pollo = BASICS.en.find((f) => f.k === 'pollo');
  const a = /** @type {{ amt: number }} */ (exampleAmount(pollo, 'p', b.meals.lunch.p, GRID));
  assert.match(lunch, new RegExp('<span class="gd-amt">~' + a.amt + ' g</span>'));
  // the rice for the lunch carbs is past its 150 g maximum: said so, and where the rest comes from
  assert.match(lunch, /<span class="gd-amt">~150 g <span class="gd-max">\(max\.\)<\/span><\/span>/);
  assert.match(lunch, /<p class="gd-more">\+ top up with another source<\/p>/);
  // a countable example shows pieces with the grams reference; oil per tablespoon
  assert.match(sectionOf(h, 'Breakfast'), /<span class="gd-amt">\d½? bread rolls \(~[\d.]+ g\)<\/span>/);
  const extras = sectionOf(h, 'Extras');
  assert.match(extras, new RegExp('<p class="gd-budget">~' + b.extras.k + ' kcal for extras today</p>'));
  assert.match(extras, /For example: a banana ~106 kcal · a yogurt ~79 kcal · a protein shake \(30 g\) ~114 kcal\./);
  assert.match(extras, /<p class="gd-hint">Covers coffee, snacks and pre \/ post-workout\.<\/p>/, 'what Extras holds');
  // the plan's cooking oil counts in lunch and dinner, not in Extras
  // called without the oil list on purpose (lib/nutrition/guide.mjs treats a missing one as none)
  const noOil = /** @type {(x: Parameters<typeof guideBudgets>[0], slots: Parameters<typeof guideBudgets>[1], mains: Parameters<typeof guideBudgets>[2], oil?: Parameters<typeof guideBudgets>[3]) => ReturnType<typeof guideBudgets>} */ (guideBudgets)(x, nutri.base.rest.sl, MAIN_SLOTS);
  assert.ok(b.meals.lunch.f > noOil.meals.lunch.f && b.meals.dinner.f > noOil.meals.dinner.f, 'half the oil in each');
  assert.equal(b.meals.lunch.f + b.meals.dinner.f + b.extras.f, noOil.meals.lunch.f + noOil.meals.dinner.f + noOil.extras.f);
  assert.doesNotMatch(extras, /Split it before and after training/, 'rest day: nothing to split around');
  assert.doesNotMatch(h, /<select[^>]*class="gd-pick sel"[^>]*>[^]*?<\/select>[^]*?gd-add/, 'no "+" without the food log');
  assert.doesNotMatch(h, /gd-left|Left today/);
  assert.match(h, /Orientative: each example covers its macro only/);
});

test('gym day: the same four meal groups, bigger amounts where the plan grows, and Extras says to split it around training', () => {
  const s = run({ items: [{ modality: 'gym', dur: 60 }] });
  const h = s.els['nutri-plan'].innerHTML;
  assert.deepEqual(cardsOf(h).map((c) => c.name), ['Breakfast', 'Lunch', 'Dinner', 'Extras']);
  assert.match(sectionOf(h, 'Extras'), /Split it before and after training\./);
  assert.equal(selectedOf(h, 'breakfast.f'), 'b:aceiteoliva', 'no fat food at the gym-day breakfast: the fallback');
  assert.match(sectionOf(h, 'Breakfast'), /<span class="gd-amt">~\d+ ml<\/span>/, 'olive oil in ml, no tablespoons');
  assert.doesNotMatch(h, /Post-workout<\/div>|Cooking oil/, 'no add-on rows: their kcal are in the Extras budget');
});

test('supplements: under the main meal of their slot; any other slot under Extras with its slot name', () => {
  const h = run().els['nutri-plan'].innerHTML;
  assert.match(sectionOf(h, 'Lunch'), /<div class="meal-supp"><svg class="supp-ico"[^>]*aria-hidden="true">.*?<\/svg><span>Demo Creatine 3 g<\/span><\/div>/);
  assert.match(sectionOf(h, 'Extras'), /<span>Demo Electrolytes \(Pre-workout\)<\/span>/);
  assert.doesNotMatch(h, /💊/, 'no emoji');
});

test('a macro the main meals already pass leaves no Extras margin and says so (never a negative budget)', () => {
  const s = run();
  s.api.setGoal('cut');
  const h = s.els['nutri-plan'].innerHTML;
  assert.match(sectionOf(h, 'Extras'), /The main meals already cover some macro/);
  assert.doesNotMatch(h, />-\d/);
});

test('picking an example: a native select per macro row; the pick persists per viewer (not daily) and recomputes the amount', () => {
  const storage = memStorage();
  /** @type {string | null} */
  let focused = null;
  const s = run({ storage, query: (sel) => ({ focus: () => { focused = sel; } }) });
  s.fire('nutri-plan', 'change', { getAttribute: (/** @type {string} */ n) => (n === 'data-guide' ? 'lunch.p' : null), value: 'b:huevo' });
  assert.deepEqual(JSON.parse(storage.data['hc.nutri.guide']), { picks: { 'lunch.p': 'b:huevo' } });
  assert.equal(focused, 'select[data-guide="lunch.p"]', 'focus back on that select');
  const h = s.els['nutri-plan'].innerHTML;
  assert.equal(selectedOf(h, 'lunch.p'), 'b:huevo');
  assert.match(sectionOf(h, 'Lunch'), /<span class="gd-amt">\d+ eggs \(~\d+ g\)<\/span>/, 'eggs in pieces with the grams reference');
  // kept on another day (a preference), ignored when unknown; storage failures never break the page
  assert.equal(selectedOf(run({ storage }).els['nutri-plan'].innerHTML, 'lunch.p'), 'b:huevo');
  assert.equal(s.api.setGuidePick('lunch.x', 'b:pollo'), false);
  assert.equal(s.api.setGuidePick('snack.p', 'b:pollo'), false);
  assert.equal(s.api.setGuidePick('lunch.p', 'pollo'), false);
  const stale = run({ storage: memStorage({ 'hc.nutri.guide': JSON.stringify({ picks: { 'lunch.p': 'b:gone', 'dinner.c': 7 } }) }) });
  assert.equal(selectedOf(stale.els['nutri-plan'].innerHTML, 'lunch.p'), 'b:pollo', 'an unknown pick falls back to the default');
  assert.equal(selectedOf(run({ storage: memStorage({ 'hc.nutri.guide': '{broken' }) }).els['nutri-plan'].innerHTML, 'lunch.p'), 'b:pollo');
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const t = run({ storage: throwing });
  assert.equal(t.api.setGuidePick('lunch.p', 'b:atun'), true);
  assert.equal(selectedOf(t.els['nutri-plan'].innerHTML, 'lunch.p'), 'b:atun');
  // every option of the role: log-only basics too, sorted by name
  const opts = [...h.split('data-guide="lunch.p"')[1].split('</select>')[0].matchAll(/value="b:([^"]+)"/g)].map((m) => m[1]);
  assert.ok(opts.includes('jamoncocido') && opts.includes('pollo') && !opts.includes('arroz'));
});

// the food log's hooks (client/food-*.js) as the guide reads them
/** @param {{ groups?: unknown, products?: unknown[], adds?: unknown[] }} [opts] */
function foodHooks({ groups, products = [], adds = [] } = {}) {
  return {
    HCFood: {
      groupTotals: () => groups,
      products: () => products,
      addGuide: (/** @type {{ fail?: boolean }} */ o) => { adds.push(o); return { then: (/** @type {(() => void) | undefined} */ ok, /** @type {((e: Error) => void) | undefined} */ fail) => (o.fail ? fail && fail(new Error('x')) : ok && ok()) }; },
    },
    intakeRefresh: () => {},
  };
}
const Z = { k: 0, p: 0, c: 0, f: 0 };

test('with the food log: each meal shows what is left (done / so far), covered rows, Extras left and "Left today"', () => {
  const nutri = bake();
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const groups = {
    meals: { breakfast: { k: Math.ceil(b.meals.breakfast.k * 0.95), p: b.meals.breakfast.p, c: 10, f: 2 }, lunch: { k: 300, p: 20, c: 30, f: 1 }, dinner: Z },
    addon: { k: 100, p: 5, c: 10, f: 3 },
  };
  const h = run({ nutri, hooks: foodHooks({ groups }) }).els['nutri-plan'].innerHTML;
  const bf = sectionOf(h, 'Breakfast');
  assert.match(bf, new RegExp('<p class="gd-state gd-state-done">✓ ' + groups.meals.breakfast.k + ' kcal logged</p>'));
  assert.match(bf, /<li class="gd-row gd-done"><div class="gd-top"><span class="gd-l">Protein<\/span><span class="gd-ok">✓ covered<\/span>/);
  const lunch = sectionOf(h, 'Lunch');
  assert.match(lunch, /<p class="gd-state">so far: 300 kcal<\/p>/);
  assert.match(lunch, new RegExp('<b>~' + (b.meals.lunch.p - 20) + '</b> g <span class="gd-of">of ' + b.meals.lunch.p + ' g</span>'));
  const pollo = BASICS.en.find((f) => f.k === 'pollo');
  const a = /** @type {{ amt: number }} */ (exampleAmount(pollo, 'p', b.meals.lunch.p - 20, GRID));
  assert.match(lunch, new RegExp('<button type="button" class="gd-add" data-guide-add="lunch.p" data-food="b:pollo" data-amt="' + a.amt + '" data-meal="lunch" aria-label="Log ' + a.amt + ' g of Chicken breast in Lunch">\\+</button>'));
  assert.doesNotMatch(sectionOf(h, 'Dinner'), /gd-state|gd-of/, 'nothing logged there: no state line, what is left is the budget');
  assert.match(sectionOf(h, 'Dinner'), /class="gd-add"/, 'but its examples can be logged');
  assert.match(sectionOf(h, 'Extras'), new RegExp('~' + (b.extras.k - 100) + ' kcal for extras today \\(of ' + b.extras.k + '\\)'));
  const all = groups.meals.breakfast.k + 300 + 100;
  assert.match(h, new RegExp('<p class="gd-left"><span class="gd-left-lbl">Left today</span> <b>' + (x.mt.k - all).toLocaleString('en') + '</b> kcal'));
});

test('guide ports agree with lib: dayRemaining / capByDay', () => {
  const { api } = run();
  const total = { k: 2500, p: 150, c: 280, f: 65 };
  for (const groups of [null, { meals: {}, addon: null }, { meals: { breakfast: { k: 600, p: 30, c: null, f: 20.6 }, lunch: { k: 2000, p: 140, c: 100, f: 52 } }, addon: { k: 150, p: 5, c: 20, f: 12 } }]) {
    assert.deepEqual(plain(api.dayRemaining(total, groups, MAIN_SLOTS)), plain(dayRemaining(total, groups, MAIN_SLOTS)));
  }
  for (const c of DAYCAP_CASES) assert.deepEqual(plain(api.capByDay(c.meal, c.day, c.total)), c.expect, JSON.stringify(c));
});

/** @param {string} h @param {string} slot @param {string} role */
function rowOf(h, slot, role) { // the <li> of one macro row: the li that holds data-guide="<slot>.<role>", or the covered li by position
  const card = sectionOf(h, /** @type {Record<string, string>} */ ({ breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner' })[slot]);
  const rows = card.split('<li class="gd-row').slice(1);
  const label = /** @type {Record<string, string>} */ ({ p: 'Protein', c: 'Carbs', f: 'Fat' })[role];
  return rows.find((r) => r.includes('<span class="gd-l">' + label + '</span>')) || '';
}

test('day cap (2026-10-06): fat over the day target -> the dinner fat row is "covered (day)", no "+"', () => {
  const nutri = bake();
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const over = b.total.f + 7.6; // 72.6 g vs 65 g
  const groups = { meals: { breakfast: { k: 600, p: 30, c: 60, f: over - 20 }, lunch: { k: 500, p: 30, c: 40, f: 20 }, dinner: Z }, addon: Z };
  const h = run({ nutri, hooks: foodHooks({ groups }) }).els['nutri-plan'].innerHTML;
  const fat = rowOf(h, 'dinner', 'f');
  assert.match(fat, /<span class="gd-ok">✓ covered \(day\)<\/span>/);
  assert.doesNotMatch(fat, /gd-add|gd-pick/);
  assert.doesNotMatch(sectionOf(h, 'Dinner'), /data-guide-add="dinner\.f"/);
  assert.match(rowOf(h, 'dinner', 'p'), /gd-add/, 'the other macros of that meal stay open');
  const es = run({ nutri, locale: 'es', hooks: foodHooks({ groups }) }).els['nutri-plan'].innerHTML;
  assert.match(es, /✓ cubierto \(día\)/);
});

test('day cap: the day has fewer carbs left than the lunch row -> the row is capped to the day (30 g on 2026-10-06), example and "+" from it', () => {
  const nutri = bake();
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const D = Math.max(30, Math.ceil(0.1 * b.total.c) + 5); // still open for the day (> 10% of its carbs)
  assert.ok(b.meals.lunch.c > D, 'fixture: lunch has more carbs left than the day');
  const groups = { meals: { breakfast: { k: 900, p: 20, c: b.total.c - D, f: 5 }, lunch: Z, dinner: Z }, addon: Z };
  const h = run({ nutri, hooks: foodHooks({ groups }) }).els['nutri-plan'].innerHTML;
  const row = rowOf(h, 'lunch', 'c');
  assert.match(row, new RegExp('<b>~' + D + '</b> g'));
  const id = selectedOf(h, 'lunch.c');
  const food = BASICS.en.find((f) => 'b:' + f.k === id);
  const a = /** @type {{ amt: number }} */ (exampleAmount(food, 'c', D, GRID));
  assert.match(row, new RegExp('data-guide-add="lunch\\.c" data-food="' + id + '" data-amt="' + a.amt + '"'));
  assert.match(h, new RegExp('<span class="gd-left-lbl">Left today</span>[^]*?C <b>' + D + '</b>'), 'the same number as "Left today"');
});

test('day cap: the day allows more than the meal -> the meal\'s own left is unchanged; no food API -> budgets only', () => {
  const nutri = bake();
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const groups = { meals: { breakfast: Z, lunch: { k: 300, p: 20, c: 30, f: 1 }, dinner: Z }, addon: Z };
  const h = run({ nutri, hooks: foodHooks({ groups }) }).els['nutri-plan'].innerHTML;
  assert.match(rowOf(h, 'lunch', 'p'), new RegExp('<b>~' + (b.meals.lunch.p - 20) + '</b> g'));
  assert.doesNotMatch(h, /covered \(day\)/);
  const off = run({ nutri }).els['nutri-plan'].innerHTML;
  assert.match(rowOf(off, 'lunch', 'c'), new RegExp('<b>~' + b.meals.lunch.c + '</b> g'));
  assert.doesNotMatch(off, /covered \(day\)|gd-add|gd-left/);
});

test('day cap: Extras kcal capped at the day remainder; covered by the day when <= 10% of the day kcal is left', () => {
  const nutri = bake();
  const x = planFor(nutri, 'maintain', 'rest', null);
  const b = guideBudgets(x, nutri.base.rest.sl, MAIN_SLOTS, nutri.guide.oil.rest);
  const dayLeftK = Math.min(b.extras.k - 1, Math.round(0.1 * b.total.k) + 50);
  assert.ok(dayLeftK > 0.1 * b.total.k && dayLeftK < b.extras.k, 'fixture');
  const partial = { meals: { breakfast: { k: b.total.k - dayLeftK, p: 0, c: 0, f: 0 }, lunch: Z, dinner: Z }, addon: Z };
  const h = run({ nutri, hooks: foodHooks({ groups: partial }) }).els['nutri-plan'].innerHTML;
  assert.match(sectionOf(h, 'Extras'), new RegExp('~' + dayLeftK.toLocaleString('en') + ' kcal for extras today \\(of ' + b.extras.k.toLocaleString('en') + '\\)'));
  const full = { meals: { breakfast: { k: b.total.k + 100, p: 0, c: 0, f: 0 }, lunch: Z, dinner: Z }, addon: Z };
  const e = sectionOf(run({ nutri, hooks: foodHooks({ groups: full }) }).els['nutri-plan'].innerHTML, 'Extras');
  assert.match(e, /<p class="gd-budget">✓ covered \(day\)<\/p>/);
  assert.doesNotMatch(e, />-\d/);
});

test('"+" logs the example amount into that meal through the food log (HCFood.addGuide); a failure re-enables it', () => {
  /** @type {unknown[]} */
  const adds = [];
  const s = run({ hooks: foodHooks({ groups: { meals: { breakfast: Z, lunch: Z, dinner: Z }, addon: Z }, adds }) });
  /** @type {Record<string, string>} */
  const attrs = { 'data-guide-add': 'lunch.p', 'data-food': 'b:pollo', 'data-amt': '195', 'data-meal': 'lunch' };
  const btn = { disabled: false, getAttribute: (/** @type {string} */ n) => attrs[n] };
  s.fire('nutri-plan', 'click', { closest: (/** @type {string} */ sel) => (sel === '[data-guide-add]' ? btn : null) });
  assert.deepEqual(plain(adds), [{ group: 'lunch', food: 'b:pollo', amt: 195 }]);
  assert.equal(btn.disabled, true, 'busy until the food log re-renders the guide');
  attrs['data-food'] = 'b:arroz';
  const btn2 = { disabled: false, getAttribute: (/** @type {string} */ n) => (n === 'data-food' ? 'b:arroz' : attrs[n]) };
  const failing = run({ hooks: { ...foodHooks({ groups: { meals: { breakfast: Z, lunch: Z, dinner: Z }, addon: Z } }), HCFood: { groupTotals: () => null, products: () => null, addGuide: () => ({ then: (/** @type {unknown} */ ok, /** @type {(e: Error) => void} */ fail) => fail(new Error('offline')) }) } } });
  failing.fire('nutri-plan', 'click', { closest: () => btn2 });
  assert.equal(btn2.disabled, false);
  // a tap elsewhere or with no food log: nothing
  assert.doesNotThrow(() => run().fire('nutri-plan', 'click', { closest: () => btn2 }));
});

test('the user\'s products (food API, view time) join the selects as "My products"; a product pick falls back when they are not there', () => {
  const products = [{ id: 12, name: 'Atún claro Demo', unit: 'g', per100: { kcal: 110, protein: 25, carbs: 0, fat: 1 } }];
  const groups = { meals: { breakfast: Z, lunch: Z, dinner: Z }, addon: Z };
  const storage = memStorage({ 'hc.nutri.guide': JSON.stringify({ picks: { 'lunch.p': 'p:12' } }) });
  const h = run({ storage, hooks: foodHooks({ groups, products }) }).els['nutri-plan'].innerHTML;
  const sel = h.split('data-guide="lunch.p"')[1].split('</select>')[0];
  assert.match(sel, /<optgroup label="Basics">[^]*<\/optgroup><optgroup label="My products"><option value="p:12" selected>Atún claro Demo<\/option><\/optgroup>/);
  assert.match(sectionOf(h, 'Lunch'), /data-food="p:12"/);
  const off = run({ storage }).els['nutri-plan'].innerHTML;
  assert.equal(selectedOf(off, 'lunch.p'), 'b:pollo', 'no food API: the default example, the pick is kept for later');
  assert.equal(JSON.parse(storage.data['hc.nutri.guide']).picks['lunch.p'], 'p:12');
});

test('the guide re-renders on HCNutri.refresh (the food log calls it after every add / delete)', () => {
  /** @type {unknown} */
  let groups = null;
  const s = run({ hooks: { HCFood: { groupTotals: () => groups, products: () => [], addGuide: () => null }, intakeRefresh: () => {} } });
  assert.doesNotMatch(s.els['nutri-plan'].innerHTML, /gd-add/);
  groups = { meals: { breakfast: Z, lunch: { k: 200, p: 10, c: 10, f: 1 }, dinner: Z }, addon: Z };
  s.api.refresh();
  assert.match(s.els['nutri-plan'].innerHTML, /so far: 200 kcal/);
  assert.match(s.els['nutri-plan'].innerHTML, /gd-add/);
});

test('the page mirrors lib: the model line layout (LINE) and the main slots the guide budgets', () => {
  const { api } = run();
  assert.deepEqual(plain(api.LINE), { ...LINE }, 'the page mirrors the line layout');
  assert.deepEqual(bake().mainSlots, MAIN_SLOTS);
});

test('no food table baked (FOOD_BASICS absent): the budgets still show, no example select', () => {
  const h = run({ basics: null }).els['nutri-plan'].innerHTML;
  assert.deepEqual(cardsOf(h).map((c) => c.name), ['Breakfast', 'Lunch', 'Dinner', 'Extras']);
  assert.doesNotMatch(h, /could not be shown|gd-pick/);
});

test('Inicio card on a PAST day (the top bar\'s day stepping): that day\'s detected day type and targets under its date; an unknown day hides the card', () => {
  const DETAIL = {
    asOf: TODAY,
    metrics: { sleep: { kind: 'sleep', start: '2030-01-01', v: [7, 7, 7, null, 7, 7, 7, 7, 7, 7] } },
    sessions: [{ d: '2030-01-02', m: 'bike', min: 170, km: 62 }, { d: '2030-01-03', m: 'gym', min: 55 }],
  };
  /** @type {string | null} */
  let sel = '2030-01-03';
  /** @type {((d: string | null) => void)[]} */
  const subs = [];
  const HCDay = { sel: () => sel, on: (/** @type {(d: string | null) => void} */ fn) => subs.push(fn) };
  const doc = /** @type {Doc} */ (new StubDocument());
  const card = doc.el(null, { classes: ['eat-card'] });
  const h3 = doc.el(null, { tag: 'h3', parent: card, textContent: enN.eat.heading });
  card.querySelector = () => h3;
  const today = run({ extra: { ...pastCtx([{ date: TODAY, sleep: 7.5, items: [] }]), DETAIL } });
  const s = run({ extra: { ...pastCtx([{ date: TODAY, sleep: 7.5, items: [] }]), DETAIL, HCDay } });
  s.els['eat-body'].parent = card;
  subs.forEach((fn) => fn(sel));
  const plan = (/** @type {string} */ d) => bake().plans.maintain[d].t;
  assert.match(s.els['eat-body'].innerHTML, /Strength \(auto\) · Maintain/);
  assert.ok(s.els['eat-body'].innerHTML.includes(`<b>${plan('gym').p} g</b>`));
  assert.match(h3.textContent, /^Target for \w{3} \d+ \w{3}$/);
  sel = '2030-01-04'; // nothing recorded that day: the day type cannot be told
  subs.forEach((fn) => fn(sel));
  assert.equal(card.hidden, true);
  sel = null;
  subs.forEach((fn) => fn(sel));
  assert.equal(card.hidden, false);
  assert.equal(h3.textContent, enN.eat.heading);
  assert.equal(s.els['eat-body'].innerHTML, today.els['eat-body'].innerHTML, 'back to today: today\'s card');
});

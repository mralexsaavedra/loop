/* es/en key-tree parity — see design's Testing Strategy: "i18n | es/en
 * identical key trees, no empty strings". `strings` is walked recursively.
 * The day builder's copy (strings.registro, the verdict functions and the
 * verdict / log client templates) went away with the builder. */
import { es as esOnb, en as enOnb } from '../src/i18n/onboarding-templates.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { es, en } from '../src/i18n/index.mjs';
import { es as esHoy, en as enHoy } from '../src/i18n/hoy-templates.mjs';
import { es as esDash, en as enDash } from '../src/i18n/dash-templates.mjs';
import { es as esHealth, en as enHealth } from '../src/i18n/health-templates.mjs';
import { es as esScore, en as enScore } from '../src/i18n/score-templates.mjs';
import { es as esIntake, en as enIntake } from '../src/i18n/intake-templates.mjs';
import { es as esNutri, en as enNutri } from '../src/i18n/nutri-templates.mjs';
import { es as esFood, en as enFood } from '../src/i18n/food-templates.mjs';
import { FOOD_MEALS, FOOD_STORES, FOOD_UNITS } from '../../lib/nutrition/foodlog.mjs';
import { GOALS, DAY_TYPES } from '../../lib/nutrition/targets.mjs';
import { MEAL_SLOTS } from '../../lib/nutrition/slots.mjs';
import { es as esAct, en as enAct } from '../src/i18n/activity-templates.mjs';
import { es as esSync, en as enSync } from '../src/i18n/sync-templates.mjs';
import { es as esSignin, en as enSignin } from '../src/i18n/signin-templates.mjs';
import { es as esProfileT, en as enProfileT } from '../src/i18n/profile-templates.mjs';
import { es as esDate, en as enDate } from '../src/i18n/date-templates.mjs';
import { es as esDetail, en as enDetail } from '../src/i18n/detail-templates.mjs';
import { DETAIL_KEYS } from '../../lib/detail/detail.mjs';
import { ADVICE_COPY } from '../../lib/score/advice-copy.mjs';

/** Every leaf path of a nested dictionary, sorted.
 * @param {object} obj @param {string} [prefix] @returns {string[]} */
function keyTree(obj, prefix = '') {
  /** @type {string[]} */
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !(v instanceof RegExp) && typeof v !== 'function') {
      keys.push(...keyTree(v, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

/** Every [path, value] leaf of a nested dictionary.
 * @param {object} obj @param {string} [prefix] @returns {[string, unknown][]} */
function leaves(obj, prefix = '') {
  /** @type {[string, unknown][]} */
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !(v instanceof RegExp) && typeof v !== 'function') {
      out.push(...leaves(v, path));
    } else {
      out.push([path, v]);
    }
  }
  return out;
}

test('es and en `strings` dictionaries have identical key trees', () => {
  assert.deepEqual(keyTree(es.strings), keyTree(en.strings));
});

test('no day-builder copy is left: no strings.registro, no verdict dictionary', () => {
  for (const dict of [es, en]) {
    assert.equal(/** @type {Record<string, unknown>} */ (dict.strings).registro, undefined);
    assert.equal(/** @type {Record<string, unknown>} */ (dict).verdict, undefined);
  }
});

test('no empty string leaves in either strings dictionary', () => {
  for (const [locale, dict] of /** @type {[string, typeof es][]} */ ([['es', es], ['en', en]])) {
    for (const [path, value] of leaves(dict.strings)) {
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale}.strings.${path} must not be empty`);
    }
  }
});

test('hoy-templates.mjs (Hoy tab client format strings) has identical keys in es/en, all non-empty', () => {
  assert.deepEqual(Object.keys(esHoy).sort(), Object.keys(enHoy).sort());
  for (const [locale, tpl] of /** @type {[string, typeof esHoy][]} */ ([['es', esHoy], ['en', enHoy]])) {
    for (const [key, str] of Object.entries(tpl)) {
      assert.equal(typeof str, 'string');
      assert.notEqual(str.trim(), '', `${locale} hoy-templates.${key} must not be empty`);
    }
  }
});

test('hoy-templates.mjs goalLineRe is a valid, locale-specific regex source (compilable with `new RegExp`)', () => {
  assert.doesNotThrow(() => new RegExp(esHoy.goalLineRe, 'i'));
  assert.doesNotThrow(() => new RegExp(enHoy.goalLineRe, 'i'));
  assert.notEqual(esHoy.goalLineRe, enHoy.goalLineRe, 'the goal-line marker word differs by locale ("Objetivo" vs "Target/Goal")');
});

test('dash-templates.mjs (Entrenos tab client format strings) has identical keys in es/en, all non-empty (nested modalityLabels checked separately)', () => {
  assert.deepEqual(Object.keys(esDash).sort(), Object.keys(enDash).sort());
  for (const [locale, tpl] of /** @type {[string, typeof esDash][]} */ ([['es', esDash], ['en', enDash]])) {
    for (const [key, val] of Object.entries(tpl)) {
      if (key === 'modalityLabels') continue;
      assert.equal(typeof val, 'string');
      assert.notEqual(/** @type {string} */ (val).trim(), '', `${locale} dash-templates.${key} must not be empty`);
    }
  }
});

test('dash-templates.mjs modalityLabels covers the same modality keys (strength/hybrid/run/bike/other) in es/en, all non-empty', () => {
  assert.deepEqual(Object.keys(esDash.modalityLabels).sort(), ['bike', 'hybrid', 'other', 'run', 'strength']);
  assert.deepEqual(Object.keys(esDash.modalityLabels).sort(), Object.keys(enDash.modalityLabels).sort());
  for (const [locale, labels] of /** @type {[string, typeof esDash.modalityLabels][]} */ ([['es', esDash.modalityLabels], ['en', enDash.modalityLabels]])) {
    for (const [key, str] of Object.entries(labels)) assert.notEqual(str.trim(), '', `${locale} dash-templates.modalityLabels.${key} must not be empty`);
  }
});

test('dash-templates.mjs asOfLine credits both Apple Health and Strava as data sources', () => {
  assert.match(esDash.asOfLine, /Apple Health/);
  assert.match(esDash.asOfLine, /Strava/);
  assert.match(enDash.asOfLine, /Apple Health/);
  assert.match(enDash.asOfLine, /Strava/);
});

test('health-templates.mjs (Salud tab client format strings) has identical key trees in es/en, all string leaves non-empty (deltaUnit legitimately empty for unit-less deltas, matches legacy delta(d,\'\',goodDir) call sites)', () => {
  assert.deepEqual(keyTree(esHealth), keyTree(enHealth));
  for (const [locale, dict] of /** @type {[string, typeof esHealth][]} */ ([['es', esHealth], ['en', enHealth]])) {
    for (const [path, value] of leaves(dict)) {
      if (path.endsWith('.deltaUnit')) continue;
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale} health-templates.${path} must not be empty`);
    }
  }
});

test('health-templates.mjs note/card sub-dictionaries have the placeholders health.ts relies on', () => {
  for (const [locale, dict] of /** @type {[string, typeof esHealth][]} */ ([['es', esHealth], ['en', enHealth]])) {
    assert.match(dict.bodyNote.main, /\{sourcesClause\}/, `${locale} bodyNote.main must contain {sourcesClause}`);
    assert.match(dict.bodyNote.main, /\{sourceClause\}/, `${locale} bodyNote.main must contain {sourceClause}`);
    assert.match(dict.bodyNote.main, /\{bfSourceClause\}/, `${locale} bodyNote.main must contain {bfSourceClause}`);
    assert.match(dict.energyBalanceNote.main, /\{from\}/);
    assert.match(dict.energyBalanceNote.main, /\{to\}/);
    assert.match(dict.energyBalanceNote.main, /\{days\}/);
    assert.match(dict.energyBalanceNote.main, /\{macroClause\}/);
    assert.match(dict.energyTdeeNote, /\{tdeeDays\}/);
    assert.match(dict.balanceNoIntakeNote.main, /\{lastIntakeClause\}/);
    assert.match(dict.balanceNoIntakeNote.lastIntakeClause, /\{date\}.*\{ago\}/);
    for (const k of ['from', 'to', 'days']) assert.match(dict.balance.winTpl, new RegExp(`\\{${k}\\}`), `${locale} balance.winTpl {${k}}`);
    for (const k of ['name', 'g', 'pct']) assert.match(dict.balance.splitItem, new RegExp(`\\{${k}\\}`), `${locale} balance.splitItem {${k}}`);
    assert.match(dict.runningNote, /\{count\}/, `${locale} runningNote must contain {count}`);
    assert.match(dict.loadSec.hint, /\{weeks\}/);
    assert.match(dict.loadSec.barTitleTpl, /\{date\}/);
    assert.match(dict.loadSec.barTitleTpl, /\{load\}/);
  }
});

test('score-templates.mjs (Home tab) has identical key trees in es/en and no empty leaves', () => {
  assert.deepEqual(keyTree(esScore), keyTree(enScore));
  for (const [locale, dict] of /** @type {[string, typeof esScore][]} */ ([['es', esScore], ['en', enScore]])) {
    for (const [p, v] of leaves(dict)) {
      assert.equal(typeof v, 'string', `${locale}.${p} must be a string`);
      assert.notEqual(/** @type {string} */ (v).trim(), '', `${locale}.${p} must not be empty`);
    }
  }
});

test('score-templates.mjs reuses the advice copy from lib/score/advice-copy.mjs (single source)', () => {
  assert.deepEqual(esScore.advice, ADVICE_COPY.es);
  assert.deepEqual(enScore.advice, ADVICE_COPY.en);
});

test('score-templates.mjs carries the four accurate caveats, SDNN and the not-medical note; never the false strength claim', () => {
  for (const [locale, dict] of /** @type {[string, typeof esScore][]} */ ([['es', esScore], ['en', enScore]])) {
    for (const k of ['re', 'notComparable', 'modLabel', 'noEpoch', 'residual', 'sdnn', 'notMedical']) {
      assert.ok(/** @type {Record<string, string>} */ (dict.caveats)[k], `${locale}.caveats.${k}`);
    }
    assert.match(dict.caveats.sdnn, /SDNN/);
    const all = JSON.stringify(dict);
    assert.doesNotMatch(all, /under-?weights? strength|infrarrepresenta/i, `${locale} must not repeat the retired strength caveat`);
  }
  assert.match(enScore.caveats.re, /HR-derived/);
  assert.match(enScore.caveats.re, /metcon/);
  assert.match(enScore.caveats.notComparable, /not comparable/i);
  assert.match(enScore.caveats.modLabel, /how each session was recorded/i);
  assert.match(enScore.caveats.notMedical, /not medical advice/i);
});

test('score-templates.mjs placeholders that score.ts fills are present', () => {
  for (const dict of [esScore, enScore]) {
    assert.match(dict.asOfLbl, /\{date\}/);
    assert.match(dict.staleNote, /\{days\}/);
    assert.match(dict.load.relLbl, /\{modality\}/);
    assert.match(dict.load.preEpochNote, /\{date\}/);
    assert.match(dict.load.otherLine, /\{minutes\}/);
    assert.match(dict.recovery.trendLbl, /\{value\}/);
  }
});

test('Salud copy no longer claims HR under-reads/under-represents strength, and says the index counts only sessions with heart rate', () => {
  for (const [locale, dict] of /** @type {[string, typeof esHealth][]} */ ([['es', esHealth], ['en', enHealth]])) {
    assert.doesNotMatch(dict.loadNoteHtml, /under-reads strength|infrarrepresenta/i, locale);
  }
  assert.match(esHealth.loadSec.hint, /solo sesiones con pulso/);
  assert.match(enHealth.loadSec.hint, /only sessions with heart rate/);
  assert.match(esHealth.loadNoteHtml, /metcon/);
  assert.match(enHealth.loadNoteHtml, /metcon/);
});

test('Entreno labels strength and hybrid by name (the same buckets as Inicio); no Watch-over-tags-HIIT caveat', () => {
  assert.equal(esDash.modalityLabels.hybrid, 'Híbrido');
  assert.equal(enDash.modalityLabels.hybrid, 'Hybrid');
  assert.equal(esDash.modalityLabels.strength, 'Fuerza');
  assert.equal(enDash.modalityLabels.strength, 'Strength');
  // the note (behind the Activity card's ⓘ) names the bars by their visible labels
  assert.equal(esAct.modalityLabels.hybrid, 'Híbrido');
  assert.equal(enAct.modalityLabels.hybrid, 'Hybrid');
  assert.match(esAct.labelsNote, /«Fuerza».*«Híbrido»/);
  assert.match(enAct.labelsNote, /“Strength”.*“Hybrid”/);
  for (const d of [esAct, enAct, esDash, enDash, esScore, enScore]) assert.doesNotMatch(JSON.stringify(d), /Gimnasio|"Gym"|“Gym”|auto-label/);
});

test('intake-templates.mjs (Mi día intake rings) has identical key trees in es/en, no empty leaves, and the placeholders intake.ts relies on', () => {
  assert.deepEqual(keyTree(esIntake), keyTree(enIntake));
  for (const [locale, dict] of /** @type {[string, typeof esIntake][]} */ ([['es', esIntake], ['en', enIntake]])) {
    for (const [p, value] of leaves(dict)) {
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale} intake-templates.${p} must not be empty`);
    }
    assert.match(dict.ofTpl, /\{target\}/);
    assert.match(dict.ofTpl, /\{unit\}/);
    assert.equal(/** @type {Record<string, unknown>} */ (dict).emptyHtml, undefined, `${locale}: no stale-intake help text (the block renders nothing)`);
  }
});

test('nutri-templates.mjs (Resumen de hoy / Plan de hoy / Avituallamiento) has identical key trees in es/en, every goal / day type / meal slot, and the placeholders nutri-day.ts relies on', () => {
  assert.deepEqual(keyTree(esNutri), keyTree(enNutri));
  for (const [locale, dict] of /** @type {[string, typeof esNutri][]} */ ([['es', esNutri], ['en', enNutri]])) {
    for (const [p, value] of leaves(dict)) {
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale} nutri-templates.${p} must not be empty`);
    }
    assert.deepEqual(Object.keys(dict.goals), GOALS);
    assert.deepEqual(Object.keys(dict.dayTypes), DAY_TYPES);
    assert.deepEqual(Object.keys(dict.dayShort), DAY_TYPES);
    // S7: a detected type above the picked one names itself; every type but rest can be the detected one
    assert.deepEqual(Object.keys(dict.autoRaised), DAY_TYPES.filter((d) => d !== 'rest'));
    for (const v of Object.values(dict.autoRaised)) assert.match(v, /\{type\}/);
    assert.equal(/** @type {Record<string, unknown>} */ (dict).dayIcons, undefined, 'no emoji: the segments draw inline SVG icons');
    for (const v of Object.values(dict.dayShort)) assert.ok(v.length <= 10, `${locale} short day label "${v}" fits a quarter of 360 px`);
    assert.deepEqual(Object.keys(dict.plan.meals), MEAL_SLOTS);
    assert.match(dict.backToAuto, /\{type\}/);
    assert.match(dict.why.ride, /\{dur\}/);
    for (const k of ['k', 'fuel', 'total']) assert.match(dict.planLineBike, new RegExp('\\{' + k + '\\}'));
    const G = dict.guide;
    assert.deepEqual(Object.keys(G.roles), ['p', 'c', 'v', 'f']);
    assert.deepEqual(Object.keys(G.extrasItems), ['fruit', 'yogurt', 'shake']);
    assert.match(G.addAria, /\{amount\}[\s\S]*\{food\}[\s\S]*\{meal\}/);
    assert.match(G.pickAria, /\{role\}[\s\S]*\{meal\}/);
    assert.match(G.extrasLeft, /\{k\}[\s\S]*\{total\}/);
    for (const k of /** @type {const} */ (['done', 'partial', 'extrasBudget'])) assert.match(G[k], /\{k\}/);
    for (const gone of ['remShort', 'macroOff', 'planLine']) assert.equal(/** @type {Record<string, unknown>} */ (dict)[gone], undefined, `${gone}: the guide's Extras absorbs the remainder`);
    assert.match(dict.fuel.duringCarbs, /\{rate\}[\s\S]*\{total\}/);
    assert.match(dict.fuel.disclaimer, locale === 'es' ? /no es consejo médico/i : /not medical advice/i);
  }
});

test('activity-templates.mjs (Entreno header + Activity card) has identical key trees in es/en, no empty strings, 5 levels and 7 weekdays, a label per W / M / 6M window', () => {
  assert.deepEqual(keyTree(esAct), keyTree(enAct));
  for (const [locale, dict] of /** @type {[string, typeof esAct][]} */ ([['es', esAct], ['en', enAct]])) {
    for (const [path, value] of leaves(dict)) {
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale} activity-templates.${path} must not be empty`);
    }
    assert.equal(dict.levels.length, 5, `${locale} levels`);
    assert.equal(dict.weekdays.length, 7, `${locale} weekdays`);
    assert.match(dict.calHint, /\{days\}/);
    assert.match(dict.calHintOne, /^1 /);
    assert.match(dict.staleNote, /\{days\}/);
    for (const k of /** @type {const} */ (['w', 'm', 'm6'])) for (const g of /** @type {const} */ (['ranges', 'rangesLong', 'vs', 'prevNone'])) assert.ok(dict[g][k], `${locale} ${g}.${k}`);
  }
});

test('score-templates.mjs timeline copy has the placeholders timeline.ts relies on', () => {
  for (const dict of [esScore, enScore]) {
    assert.match(dict.timeline.dateHeading, /\{date\}/);
    assert.match(dict.timeline.re, /\{n\}/);
    assert.deepEqual(Object.keys(dict.timeline.modalities), ['strength', 'hybrid', 'run', 'bike', 'other']);
  }
});

test('sync-templates.mjs (freshness line + Sync button) has identical key trees in es/en, no empty leaves, {n} where freshness.ts substitutes it', () => {
  assert.deepEqual(keyTree(esSync), keyTree(enSync));
  for (const [locale, dict] of /** @type {[string, typeof esSync][]} */ ([['es', esSync], ['en', enSync]])) {
    for (const [path, value] of leaves(dict)) {
      assert.equal(typeof value, 'string', `${locale} sync-templates.${path}`);
      assert.notEqual(/** @type {string} */ (value).trim(), '', `${locale} sync-templates.${path} must not be empty`);
    }
    for (const k of /** @type {const} */ (['minAgo', 'hAgo', 'dAgo'])) assert.match(dict[k], /\{n\}/, `${locale}.${k}`);
    assert.deepEqual(Object.keys(dict.labels), ['shortcut', 'strava', 'garmin', 'page']);
    assert.deepEqual(Object.keys(dict.hints), ['shortcut', 'strava', 'garmin', 'page']);
    // the Garmin key copy names what to change on the server, and the expiry lines the date
    for (const k of /** @type {const} */ (['refused', 'expires', 'expired'])) assert.match(dict.garminKey[k], /GARMIN_API_KEY\b.*GARMIN_API_KEY_EXPIRES/, `${locale}.garminKey.${k}`);
    for (const k of /** @type {const} */ (['expires', 'expired'])) assert.match(dict.garminKey[k], /\{date\}/, `${locale}.garminKey.${k}`);
    assert.match(dict.failedCode, /\{reason\}/, `${locale}.failedCode`);
    // every coarse code refresh.sh (status.json error) or ingest (lastTriggerError) can report, + a fallback
    assert.deepEqual(Object.keys(dict.errors), ['branch', 'install', 'build', 'sanity', 'lock', 'trigger_write', 'unknown']);
    assert.equal(/** @type {Record<string, unknown>} */ (dict).wait, undefined, 'no 429 copy: POST /sync never refuses, it coalesces');
  }
  assert.equal(esSync.button, 'Sincronizar');
  assert.equal(enSync.button, 'Sync');
});

test('detail-templates.mjs (detail sheet) has identical key trees in es/en, no empty leaves, a title + unit for every DETAIL key (+ stress, energy-bank)', () => {
  assert.deepEqual(keyTree(esDetail), keyTree(enDetail));
  for (const [locale, dict] of /** @type {[string, typeof esDetail][]} */ ([['es', esDetail], ['en', enDetail]])) {
    for (const [path, value] of leaves(dict)) assert.notEqual(String(value).trim(), '', `${locale} detail-templates.${path} must not be empty`);
    // + 'stress' / 'energy': their series are baked in SCORES.stress / SCORES.energy (lib/score), not DETAIL
    assert.deepEqual(Object.keys(dict.metrics), [...DETAIL_KEYS, 'stress', 'energy-bank', 'nutrition'], `${locale}: one entry per DETAIL key, in order, then stress, energy-bank, nutrition`);
    for (const k of [...DETAIL_KEYS, 'stress', 'energy-bank', 'nutrition']) assert.ok(/** @type {Record<string, {title: string, unit: string}>} */ (dict.metrics)[k].title && /** @type {Record<string, {title: string, unit: string}>} */ (dict.metrics)[k].unit, `${locale}.metrics.${k}`);
    assert.deepEqual(Object.keys(dict.modalities), ['strength', 'hybrid', 'run', 'bike', 'other']);
    for (const [k, ph] of /** @type {const} */ ([['latestLbl', 'date'], ['staleNote', 'date'], ['chartAria', 'from'], ['calAria', 'month']])) assert.match(dict[k], new RegExp(`\\{${ph}\\}`), `${locale}.${k}`);
    for (const k of /** @type {const} */ (['monitor', 'iqr'])) for (const ph of ['lo', 'hi', 'median', 'unit']) assert.match(dict.bands[k], new RegExp(`\\{${ph}\\}`), `${locale}.bands.${k}`);
  }
  assert.deepEqual(Object.keys(enDetail.ranges), ['w', 'm', 'm6', 'y'], 'the W / M / 6M / 1Y trend toggle');
  assert.equal(esDetail.ranges.w, 'S');
  assert.equal(esDetail.rangesLong.y, '1 año');
  for (const d of [esDetail, enDetail]) assert.match(d.trend.since, /\{date\}/);
});

test('date-templates.mjs (HC.fmtDate names) has identical key trees in es/en, 7 Monday-first weekdays and 12 months', () => {
  assert.deepEqual(keyTree(esDate), keyTree(enDate));
  for (const [locale, dict] of /** @type {[string, typeof esDate][]} */ ([['es', esDate], ['en', enDate]])) {
    for (const [path, value] of leaves(dict)) assert.notEqual(String(value).trim(), '', `${locale} date-templates.${path} must not be empty`);
    for (const k of /** @type {const} */ (['weekdays', 'weekdaysMin'])) assert.equal(dict[k].length, 7, `${locale}.${k}`);
    for (const k of /** @type {const} */ (['months', 'monthsLong'])) assert.equal(dict[k].length, 12, `${locale}.${k}`);
    assert.match(dict.dayTpl, /\{weekday\}.*\{day\}.*\{month\}/);
    assert.match(dict.monthTpl, /\{month\}.*\{year\}/);
  }
  assert.equal(esDate.weekdays[0], 'lun');
  assert.equal(enDate.weekdays[0], 'Mon');
});

test('food-templates.mjs (Registrar / add sheet / Mis productos / Mis recetas) has identical key trees in es/en, every meal slot, store and unit, a line per server error code, and the placeholders food-*.js relies on', () => {
  assert.deepEqual(keyTree(esFood), keyTree(enFood));
  for (const [locale, dict] of /** @type {[string, typeof esFood][]} */ ([['es', esFood], ['en', enFood]])) {
    for (const [p, value] of leaves(dict)) {
      if (typeof value === 'string') assert.notEqual(value.trim(), '', `${locale} food-templates.${p} must not be empty`);
    }
    assert.deepEqual(Object.keys(dict.meals), [...FOOD_MEALS]);
    assert.deepEqual(Object.keys(dict.stores), [...FOOD_STORES]);
    for (const u of [...FOOD_UNITS, 'serving', 'servings']) assert.ok(/** @type {Record<string, string>} */ (dict.units)[u], `${locale} unit ${u}`);
    for (const code of ['invalid', 'atwater', 'barcode_exists', 'unknown_product', 'unknown_recipe', 'recipe_incomplete', 'unit', 'not_found',
      'rate_limited', 'off_not_found', 'off_rate_limited', 'off_unavailable', 'payload_too_large', 'offline', 'generic']) {
      assert.ok(/** @type {Record<string, string>} */ (dict.errors)[code], `${locale} errors.${code}`);
    }
    assert.match(dict.errors.invalid, /\{field\}/);
    assert.match(dict.addAria, /\{meal\}/);
    assert.match(dict.delAria, /\{label\}/);
    assert.match(dict.added, /\{label\}[\s\S]*\{k\}/);
    assert.match(dict.sheet.per100, /\{unit\}/);
    for (const k of /** @type {const} */ (['editAria', 'archiveAria', 'confirmAria'])) {
      assert.match(dict.products[k], /\{name\}/);
      assert.match(dict.recipes[k], /\{name\}/);
    }
    assert.match(dict.recipes.removeAria, /\{n\}/);
  }
  assert.equal(esFood.macroAbbr.f, 'G', 'es: grasa');
});

test('one label per meal slot across food / nutri / profile copy (es: snack = "Tentempié")', async () => {
  const { es: esProfile, en: enProfile } = await import('../src/i18n/profile-templates.mjs');
  // three differently shaped template modules, read through one duck-typed lookup
  for (const [lang, dicts] of /** @type {[string, any[]][]} */ ([['es', [esFood, esNutri, esProfile]], ['en', [enFood, enNutri, enProfile]]])) {
    const meals = dicts.map((d) => d.meals || (d.plan && d.plan.meals) || d.supplements.meals);
    for (const slot of MEAL_SLOTS) assert.equal(new Set(meals.map((m) => m[slot])).size, 1, `${lang}/${slot}: ${meals.map((m) => m[slot]).join(' | ')}`);
  }
  assert.equal(esFood.meals.snack, 'Tentempié');
  assert.equal(esFood.groupOption.addon, 'Añadido', 'the Registrar group keeps its own name');
});

test('S7 onboarding-templates.mjs: a summary row name for every day type', () => {
  for (const dict of [esOnb, enOnb]) assert.deepEqual(Object.keys(dict.summary.days), DAY_TYPES);
});

test('S1 day-type names: gym is the strength day; hybrid / indoor / run named in both languages', () => {
  assert.deepEqual([esNutri.dayTypes.gym, esNutri.dayTypes.hybrid, esNutri.dayTypes.indoor, esNutri.dayTypes.run], ['Fuerza', 'Híbrido', 'Rodillo', 'Carrera']);
  assert.deepEqual([enNutri.dayTypes.gym, enNutri.dayTypes.hybrid, enNutri.dayTypes.indoor, enNutri.dayTypes.run], ['Strength', 'Hybrid', 'Indoor ride', 'Run']);
});

test('onboarding-templates.mjs (the in-page onboarding) has identical key trees in es/en, all non-empty', () => {
  const tree = (/** @type {object} */ o) => leaves(o).map(([p]) => p).sort();
  assert.deepEqual(tree(esOnb), tree(enOnb));
  for (const [locale, dict] of /** @type {[string, typeof esOnb][]} */ ([['es', esOnb], ['en', enOnb]])) {
    for (const [p, v] of leaves(dict)) {
      assert.equal(typeof v, 'string', `${locale}.${p}`);
      assert.notEqual(/** @type {string} */ (v).trim(), '', `${locale} onboarding-templates.${p} must not be empty`);
    }
  }
});

test('no page text tells the viewer to run a developer command (a server user has no clone)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../src/i18n/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.includes('.test.'));
  const hits = files.flatMap((f) => (readFileSync(new URL(f, dir), 'utf8').match(/.{0,40}npm run.{0,20}/g) || []).map((m) => `${f}: ${m}`));
  const plan = JSON.parse(readFileSync(new URL('../../data/nutrition/plan-data.example.json', import.meta.url), 'utf8'));
  for (const [k, v] of Object.entries(plan.page.notes)) if (/npm run/.test(v)) hits.push(`plan-data.example.json notes.${k}`);
  assert.deepEqual(hits, []);
});

test('every journal behaviour has its question and short name in both languages', async () => {
  const { JOURNAL_BEHAVIORS } = await import('../../lib/journal/journal.mjs');
  const S = await import('../src/i18n/score-templates.mjs');
  for (const T of [S.en, S.es]) {
    for (const b of JOURNAL_BEHAVIORS) {
      assert.equal(typeof /** @type {Record<string, string>} */ (T.home.journal.q)[b.key], 'string', `q.${b.key}`);
      assert.equal(typeof /** @type {Record<string, string>} */ (T.home.journal.names)[b.key], 'string', `names.${b.key}`);
    }
  }
});

test('signin-templates.mjs (sign-in sheet) and the profile account section: identical key trees, no empty leaves, the codes signin.ts maps', () => {
  assert.deepEqual(keyTree(esSignin), keyTree(enSignin));
  assert.deepEqual(keyTree(esProfileT.account), keyTree(enProfileT.account));
  for (const [locale, dict] of /** @type {[string, object][]} */ ([['es', esSignin], ['en', enSignin], ['es', esProfileT.account], ['en', enProfileT.account]])) {
    for (const [path, value] of leaves(dict)) {
      assert.equal(typeof value, 'string', `${locale} ${path}`);
      assert.notEqual(/** @type {string} */ (value).trim(), '', `${locale} ${path} must not be empty`);
    }
  }
  for (const dict of [esSignin, enSignin]) assert.deepEqual(Object.keys(dict.errors), ['invalid_credentials', 'rate_limited', 'offline', 'generic']);
  for (const dict of [esProfileT.account, enProfileT.account]) assert.match(dict.signedInAs, /\{name\}/);
});

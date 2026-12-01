/* The in-page onboarding (LAN page only): a full-screen flow, one question per screen with a progress bar,
 * for a user without an AI coach — welcome, name, sex, birth date, height, weight, activity outside training,
 * the sports they do (big cards) and one screen per sport (session length + times a week), the safety
 * questions, the goal and target weight, a summary (the week's average kcal as the hero number, the day types
 * their sports reach, numbers editable within the bounds under "Adjust") and how the data gets in (Shortcut,
 * Strava). Saving PUTs the document with its `sports` to /api/food/profile (the ingest service,
 * sql/011_profile.sql), sets the goal / target weight through HCSettings, then presses the page's Sync button:
 * the next build bakes the accepted targets and the person's day names (lib/load/inputs.mjs).
 * The numbers, screen and bounds are HC_ENERGY = lib/nutrition/energy.mjs (one formula for the page and the
 * build). Opened from the profile sheet ([data-onb-open]) and, once, on its own when the server has neither a
 * profile nor a goal yet ("Later" is remembered in localStorage, a convenience only). Registers the
 * `onboarding` view of the detail sheet (client/detail.ts: ASYNC_VIEWS, deep link #onboarding).
 * Module script (bundled into the page, docs/plan-page.md → Module scripts). */
import type { PageGlobals } from './page-globals';

// the page globals this script reads (baked by the build or provided by an earlier script; manifest.mjs)
declare const HC: PageGlobals['HC'];
declare const HC_ENERGY: PageGlobals['HC_ENERGY'];
declare const I18N_ONB: PageGlobals['I18N_ONB'];
declare const PROFILE: PageGlobals['PROFILE'];

/** One sport's sessions: their length (minutes) and how many a week. */
type Session = { minutes: number; perWeek: number };
/** A picked sport with its sessions (the document's `sports`, HC_ENERGY's person.sports). */
type Sport = { sport: string; minutes: number; perWeek: number };
/** The wizard's answers, as typed (strings) or ticked (the safety booleans); indexed by data-onb-field. */
type Answers = {
  name: string; sex: string; birthdate: string; heightCm: string; weightKg: string; activity: string;
  pregnant: boolean; medical: boolean; eating1: boolean; eating2: boolean;
  [key: string]: string | boolean;
};
/** HC_ENERGY.screenPerson's verdict (lib/nutrition/energy.mjs): numbers shown or not, the goals offered, why. */
type Screening = { numbers: boolean; goals: string[]; flags: string[] };
/** The wizard's state. errors: a field / cell key → its message (a summary cell → true when not a number). */
type State = {
  at: string; a: Answers; picks: string[]; sess: Record<string, Session>; goal: string; target: string;
  edits: Record<string, number>; adjust: boolean; errors: Record<string, string | boolean>; screen: Screening | null; status: string;
};
/** The person HC_ENERGY computes for. */
type Person = { sex: string; age: number | null; heightCm: number | null; weightKg: number | null; activity: string; sports: Sport[] };
/** The targets: goal → day type → { kcal, p, f }. */
type Targets = ReturnType<typeof HC_ENERGY.computeTargets>['targets'];
/** A bound check (HC_ENERGY.checkTargets): its code, goal and day type. */
type Check = { code: string; goal: string; day: string };
/** A big option card. */
type Card = { value: string; name: string; desc?: string; on: boolean };
/** input()'s options. */
type InputOpts = { label?: string; type?: string; mode?: string; suffix?: string; big?: boolean; q?: string; err?: string };
/** The onboarding document PUT to /api/food/profile. */
type OnbDoc = {
  sex: string; birthdate: string; heightCm: number | null; weightKg: number | null; activity: string; sports: Sport[];
  goals: string[]; targets: Targets; name?: string;
};

(function () {
  var T = (typeof I18N_ONB !== 'undefined' ? I18N_ONB : null)!, E = (typeof HC_ENERGY !== 'undefined' ? HC_ENERGY : null)!;
  if (!T || !E) return;
  var esc = HC.esc, format = HC.format;
  var LATER_KEY = 'hc.onboarding.later';
  var SHORTCUT_URL = 'https://www.icloud.com/shortcuts/ceb66eea36fc434a9d2f910421dd18aa';
  var DAYS = E.DAY_TYPES; // lib/nutrition/targets.mjs DAY_TYPES, emitted with HC_ENERGY
  var MINUTES = [30, 45, 60, 90, 120, 180, 240];
  var TIMES = [1, 2, 3, 4, 5, 6, 7];
  // a new pick's session: an hour three times a week, a ride two hours twice
  var SESSION: Record<string, Session> = { cycling: { minutes: 120, perWeek: 2 } };
  var P: Partial<typeof PROFILE> = (typeof PROFILE !== 'undefined' && PROFILE) || {};
  var S = fresh();

  function fresh(): State {
    return {
      at: 'welcome',
      a: {
        name: P.name || '', sex: P.sex || '', birthdate: P.birthdate || '', heightCm: P.heightCm != null ? String(P.heightCm) : '',
        weightKg: P.weight && P.weight.kg != null ? String(P.weight.kg) : '', activity: 'light',
        pregnant: false, medical: false, eating1: false, eating2: false,
      },
      picks: [], sess: {}, goal: 'maintain', target: '', edits: {}, adjust: false, errors: {}, screen: null, status: '',
    };
  }
  function api() {
    var F = window.HCFood;
    return F && typeof F.api === 'function' ? F.api : null;
  }
  function num(v: unknown): number | null {
    var s = String(v == null ? '' : v).trim().replace(',', '.');
    return s === '' || !/^\d+(\.\d+)?$/.test(s) ? null : Number(s);
  }
  function sports(): Sport[] {
    return S.picks.map(function (k) { return { sport: k, minutes: S.sess[k].minutes, perWeek: S.sess[k].perWeek }; });
  }
  function person(): Person {
    var a = S.a;
    return {
      sex: a.sex, age: realDate(a.birthdate) ? E.ageOn(a.birthdate, HC.todayIso()) : null, heightCm: num(a.heightCm), weightKg: num(a.weightKg),
      activity: a.activity, sports: sports(),
    };
  }
  function realDate(s: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var p = s.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return d.getUTCFullYear() === p[0] && d.getUTCMonth() === p[1] - 1 && d.getUTCDate() === p[2];
  }
  // the 12 cells: computed for this person, the chosen goal's cells overridden by what was typed
  function targets(): Targets {
    var t: Targets = E.computeTargets(person()).targets;
    DAYS.forEach(function (d: string) {
      (['kcal', 'p', 'f'] as const).forEach(function (k) {
        var v = S.edits[d + '.' + k];
        if (v != null) t[S.goal][d][k] = v;
      });
    });
    return t;
  }
  // the screens in order (they follow the sports picked and the goal)
  function screens() {
    var out = ['welcome', 'name', 'sex', 'birth', 'height', 'weight', 'activity', 'sports'];
    S.picks.forEach(function (k) { out.push('sport:' + k); });
    out.push('safety', 'goal');
    if (S.goal !== 'maintain') out.push('target');
    out.push('summary', 'data');
    return out;
  }

  /* ---------- screens ---------- */
  // id: the question names the field under it (an input without a visible label of its own, input() opts.q)
  function q(text: string, hint?: string, id?: string) {
    return '<h3 class="onb-q"' + (id ? ' id="' + id + '"' : '') + '>' + esc(text) + '</h3>' + (hint ? '<p class="pf-note">' + esc(hint) + '</p>' : '');
  }
  // an inline error, with the id its field's aria-describedby points at
  function err(key: string) {
    return S.errors[key] ? '<small class="food-err" id="onb-err-' + key + '">' + esc(S.errors[key]) + '</small>' : '';
  }
  function invalid(key: string) {
    return S.errors[key] ? ' aria-invalid="true" aria-describedby="onb-err-' + key + '"' : '';
  }
  // opts.q: the id of the screen's question, which names a field with no label of its own (+ its unit), so the
  // field always has a programmatic label (WCAG 1.3.1 / 4.1.2: "When were you born?" for the date field)
  function input(key: string, value: string, opts?: InputOpts) {
    opts = opts || {};
    var id = 'onb-' + key;
    var named = opts.q && !opts.label ? ' aria-labelledby="' + opts.q + (opts.suffix ? ' ' + id + '-unit' : '') + '"' : '';
    return '<label class="food-field' + (opts.big ? ' onb-big' : '') + '" for="' + id + '"><span class="food-lbl">' + esc(opts.label || '') + '</span><span class="food-in-wrap"><input class="food-in" id="' + id +
      '" data-onb-field="' + key + '" type="' + (opts.type || 'text') + '"' + (opts.mode ? ' inputmode="' + opts.mode + '"' : '') + ' value="' + esc(value) + '"' + named +
      invalid(opts.err || key) + '>' + (opts.suffix ? '<span class="food-suffix"' + (named ? ' id="' + id + '-unit"' : '') + '>' + esc(opts.suffix) + '</span>' : '') +
      '</span>' + err(opts.err || key) + '</label>';
  }
  // big option cards: radios (one) or checkboxes (several); `o` = [{value, name, desc?, on}]. A refused
  // choice marks the first option invalid and describes it by the error (the group's error text)
  function cards(key: string, type: string, o: Card[], label: string) {
    return '<fieldset class="seg"><legend class="sr-only">' + esc(label) + '</legend>' + o.map(function (x, i) {
      return '<label class="seg-opt onb-card"><input type="' + type + '" name="onb-' + key + '" data-onb-field="' + key + '" value="' + esc(x.value) + '"' + (i === 0 ? invalid(key) : '') + (x.on ? ' checked' : '') +
        '><span class="chip seg-in onb-in"><b>' + esc(x.name) + '</b>' + (x.desc ? '<small>' + esc(x.desc) + '</small>' : '') + '</span></label>';
    }).join('') + '</fieldset>' + err(key);
  }
  // compact pills (the session length and times a week)
  function pills(key: string, values: number[], current: number, label: string, text: (v: number) => string) {
    return '<fieldset class="seg"><legend class="seg-lbl">' + esc(label) + '</legend><div class="seg-opts">' + values.map(function (v) {
      return '<label class="seg-opt"><input type="radio" name="onb-' + key + '" data-onb-field="' + key + '" value="' + v + '"' + (v === current ? ' checked' : '') +
        '><span class="chip seg-in"><span class="seg-txt">' + esc(text(v)) + '</span></span></label>';
    }).join('') + '</div></fieldset>';
  }
  function minutesText(m: number) {
    return m < 60 ? format(T.session.min, { n: m }) : HC.hours(m / 60);
  }
  // the day type a picked sport's sessions fill (HC_ENERGY.dayTypeOfSport: by sport, by length from 75 min)
  function dayOf(k: string) { return E.dayTypeOfSport(k, S.sess[k].minutes); }
  function sportsOf(d: string) {
    return S.picks.filter(function (k) { return dayOf(k) === d; }).map(function (k) { return T.sports.names[k]; });
  }
  // the week's average kcal for the chosen goal: each sport's sessions on its day type, the other days rest
  // (more than 7 sessions a week are scaled to 7)
  function weekAverage(t: Targets) {
    var n: Record<string, number> = {}, total = 0;
    S.picks.forEach(function (k) { var d = dayOf(k); n[d] = (n[d] || 0) + S.sess[k].perWeek; total += S.sess[k].perWeek; });
    var f = total > 7 ? 7 / total : 1, sum = 0;
    Object.keys(n).forEach(function (d) { sum += n[d] * f * t[S.goal][d].kcal; });
    sum += (7 - Math.min(7, total)) * t[S.goal].rest.kcal;
    return E.round50(sum / 7);
  }
  // the summary's bounds for the chosen goal on the day types the week has (errors first, then warnings)
  function summaryChecks(t: Targets, p: Person): Check[] {
    var res = E.checkTargets(t, p), used = E.usedDayTypes(p.sports);
    return res.errors.concat(res.warnings).filter(function (x: Check) { return x.goal === S.goal && used.indexOf(x.day) >= 0; });
  }
  function checkText(x: Check, p: Person) {
    return T.errors[x.code] ? format(T.errors[x.code], { min: p.sex === 'male' ? 1500 : 1200 }) : T.warnings[x.code];
  }
  // the adjust cell a hard bound is about
  var CELL_OF: Record<string, string> = { kcalFloor: 'kcal', deficitMax: 'kcal', surplusMax: 'kcal', rateMax: 'kcal', proteinMin: 'p', proteinMax: 'p', fatMin: 'f' };
  function summaryHtml() {
    var N = T.summary, t = targets(), p = person(), used = E.usedDayTypes(p.sports);
    var mine = summaryChecks(t, p);
    var floor = E.computeTargets(p).flags.indexOf('floor') >= 0;
    var rows = used.map(function (d: string) {
      var c = t[S.goal][d], names = sportsOf(d), own = mine.filter(function (x) { return x.day === d; });
      // each message has an id; every cell of the row is described by them, the cell a bound is about is invalid
      var ids = own.map(function (x, i) { return 'onb-msg-' + d + '-' + i; });
      var msgs = own.map(function (x, i) {
        return '<small class="' + (T.errors[x.code] ? 'food-err' : 'pf-note') + '" id="' + ids[i] + '">' + esc(checkText(x, p)) + '</small>';
      }).join('');
      function cell(k: 'kcal' | 'p' | 'f', lbl: string) {
        var bad = S.errors[d + '.' + k] || own.some(function (x) { return T.errors[x.code] && CELL_OF[x.code] === k; });
        return '<label class="onb-cell"><span class="food-lbl"><span class="sr-only">' + esc(N.days[d]) + ' </span>' + esc(lbl) + '</span><input class="food-in" data-onb-cell="' + d + '.' + k +
          '" inputmode="numeric" value="' + esc(String(c[k])) + '"' + (bad ? ' aria-invalid="true"' : '') + (ids.length ? ' aria-describedby="' + ids.join(' ') + '"' : '') + '></label>';
      }
      return '<li class="db-row"><span class="db-name">' + esc(N.days[d]) + (names.length ? '<br><small class="pf-goal-desc">' + esc(names.join(' · ')) + '</small>' : '') + '</span>' +
        '<span class="db-val"><b>' + esc(HC.int(c.kcal)) + '</b>' + esc(N.kcal) + '</span>' +
        (S.adjust ? '<div class="onb-cells">' + cell('kcal', N.kcal) + cell('p', N.p) + cell('f', N.f) +
          '<label class="onb-cell"><span class="food-lbl"><span class="sr-only">' + esc(N.days[d]) + ' </span>' + esc(N.c) + '</span><input class="food-in" value="' + esc(String(E.carbsOf(c))) + '" disabled></label></div>' : '') + msgs + '</li>';
    }).join('');
    return q(N.q) + '<div class="onb-ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="57"/></svg><b class="kcal">' + esc(HC.int(weekAverage(t))) +
      '</b><span class="pf-note">' + esc(N.hero) + '</span></div><p class="pf-note">' + esc(format(N.protein, { p: t[S.goal].rest.p })) + '</p>' +
      (floor ? '<p class="pf-note">' + esc(N.floor) + '</p>' : '') + '<ul class="db-list">' + rows + '</ul><div class="food-btns">' +
      (S.adjust ? '<button type="button" class="food-btn food-btn-ghost" data-onb-act="reset">' + esc(N.reset) + '</button>'
        : '<button type="button" class="food-btn food-btn-ghost" data-onb-act="adjust">' + esc(N.adjust) + '</button>') +
      '</div><p class="pf-note">' + esc(N.disclaimer) + '</p>';
  }
  // the data screen: numbered steps (the Shortcut, the server address with a copy button, the token, Strava,
  // the one-off Apple Health export for the history)
  function dataHtml() {
    var D = T.data, origin = typeof location !== 'undefined' && location && location.origin ? location.origin : '';
    function step(n: number, x: { t: string; d: string }, extra?: string, action?: string) {
      return '<li class="db-row"><b class="db-val">' + n + '</b><span class="db-name">' + esc(x.t) + '<br><small>' + esc(x.d) + '</small>' + (extra || '') + '</span>' + (action || '') + '</li>';
    }
    return q(D.q, D.intro) + '<ol class="db-list onb-steps">' +
      step(1, D.shortcut, '', '<a class="chip" href="' + esc(SHORTCUT_URL) + '" target="_blank" rel="noopener">' + esc(D.shortcut.btn) + '</a>') +
      step(2, D.server, '<br><code>' + esc(origin) + '</code>', '<button type="button" class="chip" data-onb-act="copy">' + esc(D.server.copy) + '</button>') +
      step(3, D.token) + step(4, D.strava) + step(5, D.history) + '</ol><p class="pf-note">' + esc(D.after) + '</p>';
  }
  function copy() {
    var origin = typeof location !== 'undefined' && location && location.origin ? location.origin : '';
    var c = typeof navigator !== 'undefined' && navigator && navigator.clipboard;
    if (!c || typeof c.writeText !== 'function') return;
    c.writeText(origin).then(function () { S.status = T.data.server.copied; reopen('[data-onb-act="copy"]'); }, function () { /* no clipboard: the address stays on screen */ });
  }
  function screenHtml(id: string) {
    var a = S.a;
    if (id === 'welcome') {
      return q(T.welcome.q, T.welcome.intro) + '<ol class="db-list onb-steps">' + T.welcome.steps.map(function (x: string, n: number) {
        return '<li class="db-row"><b class="db-val">' + (n + 1) + '</b><span class="db-name">' + esc(x) + '</span></li>';
      }).join('') + '</ol><p class="pf-note">' + esc(T.welcome.time) + '</p>';
    }
    if (id === 'name') return q(T.name.q) + input('name', a.name, { label: T.optional });
    if (id === 'sex') return q(T.sex.q, T.sex.hint) + cards('sex', 'radio', ['female', 'male'].map(function (v) { return { value: v, name: T.sex[v], on: a.sex === v }; }), T.sex.q);
    if (id === 'birth') return q(T.birth.q, '', 'onb-q-birth') + input('birthdate', a.birthdate, { type: 'date', err: 'age', big: true, q: 'onb-q-birth' });
    if (id === 'height') return q(T.height.q, '', 'onb-q-height') + input('heightCm', a.heightCm, { mode: 'decimal', suffix: 'cm', big: true, q: 'onb-q-height' });
    if (id === 'weight') return q(T.weight.q, P.weight && P.weight.kg != null ? T.weight.hint : '', 'onb-q-weight') + input('weightKg', a.weightKg, { mode: 'decimal', suffix: 'kg', big: true, q: 'onb-q-weight' });
    if (id === 'activity') {
      var A = T.activity.options;
      return q(T.activity.q) + cards('activity', 'radio', Object.keys(E.NEAT).map(function (v) { return { value: v, name: A[v].name, desc: A[v].desc, on: a.activity === v }; }), T.activity.q);
    }
    if (id === 'sports') {
      return q(T.sports.q, T.sports.hint) + cards('sport', 'checkbox', Object.keys(T.sports.names).map(function (k) { return { value: k, name: T.sports.names[k], on: S.picks.indexOf(k) >= 0 }; }), T.sports.q);
    }
    if (id.indexOf('sport:') === 0) {
      var k = id.slice(6), s = S.sess[k];
      return q(T.sports.names[k]) + pills('minutes', MINUTES, s.minutes, T.session.minutes, minutesText) + pills('perWeek', TIMES, s.perWeek, T.session.perWeek, String);
    }
    if (id === 'safety') {
      var Y = T.safety, keys = (a.sex === 'female' ? ['pregnant'] : []).concat(['medical', 'eating1', 'eating2']);
      return q(Y.q, Y.hint) + keys.map(function (k) {
        return '<label class="seg-opt onb-card"><input type="checkbox" data-onb-field="' + k + '"' + (a[k] ? ' checked' : '') + '><span class="chip seg-in onb-in"><small>' + esc(Y[k]) + '</small></span></label>';
      }).join('');
    }
    if (id === 'goal') {
      var G = T.goal, sc = S.screen as Screening; // set by the safety screen before the goal one
      var notes = sc.flags.filter(function (f) { return G[f]; }).map(function (f) { return '<p class="pf-note">' + esc(G[f]) + '</p>'; }).join('');
      return q(G.q) + notes + cards('goal', 'radio', sc.goals.map(function (g) { return { value: g, name: G.options[g].name, desc: G.options[g].desc, on: S.goal === g }; }), G.q);
    }
    if (id === 'target') return q(T.target.q, T.target.hint) + input('target', S.target, { mode: 'decimal', suffix: 'kg', big: true });
    if (id === 'summary') return summaryHtml();
    return dataHtml();
  }
  function stopHtml() {
    var X = T.stop, why = (S.screen as Screening).flags[0]; // a stop is always screened
    return q(X.heading) + '<p class="pf-note">' + esc(X[why] || X.minor) + '</p>' +
      '<div class="onb-nav"><button type="button" class="food-btn" data-onb-act="later">' + esc(X.close) + '</button></div>';
  }
  // the flow's own header (a `bare` view): ONE back arrow (on the cover it closes, like "Later"), the
  // segmented progress (one segment per screen after the cover) and "Later"
  function topHtml(i: number, n: number) {
    var back = i > 0 ? 'back' : 'later', segs = '';
    for (var k = 1; k <= n; k++) segs += '<i' + (k <= i ? ' class="on"' : '') + '></i>';
    return '<div class="onb-top"><button type="button" class="sh-back" data-onb-act="' + back + '" aria-label="' + esc(i > 0 ? T.back : T.later) + '">‹</button>' +
      (i > 0 ? '<span class="onb-prog" role="img" aria-label="' + esc(format(T.step, { n: i, total: n })) + '">' + segs + '</span>' : '') +
      (i > 0 ? '<button type="button" class="lnk" data-onb-act="later">' + esc(T.later) + '</button>' : '') + '</div><h2 class="sr-only" id="dt-title">' + esc(T.title) + '</h2>';
  }
  function navHtml(list: string[], i: number) {
    var first = i === 0, last = i === list.length - 1;
    return '<div class="onb-nav"><p class="pf-note pf-status" id="onb-status" role="status" aria-live="polite">' + esc(S.status) + '</p>' +
      '<button type="button" class="food-btn" data-onb-act="' + (last ? 'save' : 'next') + '">' + esc(last ? T.save : first ? T.start : T.next) + '</button></div>';
  }
  function render() {
    if (S.at === 'stop') return { bare: true, body: '<section class="onb">' + topHtml(0, 0) + stopHtml() + '</section>' };
    var list = screens(), i = list.indexOf(S.at), n = list.length - 1;
    return { bare: true, body: '<section class="onb">' + topHtml(i, n) + screenHtml(S.at) + navHtml(list, i) + '</section>' };
  }

  /* ---------- validation per screen ---------- */
  var FIELD: Record<string, string> = { birth: 'age', height: 'heightCm', weight: 'weightKg' };
  function valid(id: string) {
    S.errors = {};
    if (id === 'sex' && !S.a.sex) S.errors.sex = T.errors.sex;
    if (FIELD[id] && E.validatePerson(person()).indexOf(FIELD[id]) >= 0) S.errors[FIELD[id]] = T.errors[FIELD[id]];
    if (id === 'sports' && !S.picks.length) S.errors.sport = T.errors.sports;
    if (id === 'target') validTarget();
    if (id === 'summary') {
      var p = person(), bad = summaryChecks(targets(), p).filter(function (x) { return T.errors[x.code]; })[0];
      if (bad) S.errors.summary = T.summary.days[bad.day] + ': ' + checkText(bad, p);
    }
    return !Object.keys(S.errors).length;
  }
  function validTarget() {
    if (S.goal === 'maintain' || String(S.target).trim() === '') return;
    var t = num(S.target);
    if (t == null) { S.errors.target = T.errors.target; return; }
    var p = person(), probs = E.checkTargetWeight({ heightCm: p.heightCm, weightKg: p.weightKg, goal: S.goal, targetWeightKg: t });
    if (probs.length) S.errors.target = T.errors[probs[0]];
  }
  function screen(): Screening {
    var a = S.a, p = person();
    return E.screenPerson({ age: p.age, heightCm: p.heightCm, weightKg: p.weightKg, pregnant: a.sex === 'female' && a.pregnant, medical: a.medical, eatingRisk: a.eating1 || a.eating2 });
  }

  /* ---------- actions ---------- */
  function reopen(focus?: string) {
    var H = window.HCDetail;
    if (H && typeof H.open === 'function') H.open('onboarding', null, focus ? { focus: focus } : undefined);
  }
  // a status set into the live region already in the sheet, so it is announced (a region re-rendered
  // together with its text is not); without the node, render first, then set the text
  function setStatus(text: string, focus?: string) {
    var get = function () { return document.getElementById ? document.getElementById('onb-status') : null; };
    if (!get()) {
      S.status = '';
      reopen(focus || '[data-onb-act="save"]');
    }
    S.status = text;
    var el = get();
    if (el) el.textContent = text;
  }
  function close() {
    var H = window.HCDetail;
    if (H && typeof H.close === 'function') H.close();
  }
  function later() {
    try { localStorage.setItem(LATER_KEY, '1'); } catch (e) { /* convenience only */ }
    close();
  }
  function stop() {
    S.at = 'stop';
    reopen('[data-onb-act="later"]');
  }
  function next() {
    var id = S.at;
    // under 18 with a real date is the safety screen's stop, not an input error
    var age = person().age;
    if (id === 'birth' && age != null && age >= 0 && age < 18) { S.screen = { numbers: false, goals: [], flags: ['minor'] }; return stop(); }
    if (!valid(id)) return refuse();
    if (id === 'safety') {
      S.screen = screen();
      if (!S.screen.numbers) return stop();
      if (S.screen.goals.indexOf(S.goal) < 0) S.goal = S.screen.goals[0];
    }
    if (id === 'goal' || id === 'target') { S.edits = {}; S.adjust = false; }
    S.status = '';
    var list = screens();
    S.at = list[Math.min(list.length - 1, list.indexOf(id) + 1)];
    reopen('[data-onb-act="' + (S.at === 'data' ? 'save' : 'next') + '"]');
  }
  // a refused step: re-render with the errors and an EMPTY live region, then set the first error into it, so a
  // screen reader announces it (WCAG 4.1.3); focus goes to the first invalid field
  function refuse() {
    var focus = '[aria-invalid="true"], [data-onb-act="next"]';
    var first = Object.keys(S.errors).map(function (k) { return S.errors[k]; }).filter(function (v) { return typeof v === 'string'; })[0] || '';
    S.status = '';
    reopen(focus);
    setStatus(first, focus);
  }
  function back() {
    var list = screens();
    S.at = list[Math.max(0, list.indexOf(S.at) - 1)];
    S.errors = {};
    S.status = '';
    reopen('[data-onb-act="next"]');
  }
  function doc() {
    var a = S.a, p = person(), out: OnbDoc = {
      sex: a.sex, birthdate: a.birthdate, heightCm: p.heightCm, weightKg: p.weightKg, activity: a.activity, sports: sports(),
      goals: (S.screen as Screening).goals.slice(), targets: targets(), // save is on the last screen, after safety
    };
    if (String(a.name).trim()) out.name = String(a.name).trim();
    return out;
  }
  function save() {
    var call = api();
    if (!call) return;
    if (viewing()) { setStatus(T.errors.readOnly); return; }
    setStatus(T.saving);
    var st = window.HCSettings;
    call('PUT', '/profile', doc()).then(function () {
      var t = S.goal === 'maintain' ? null : num(S.target);
      return st && typeof st.saveGoal === 'function'
        ? Promise.resolve(st.saveGoal(S.goal)).then(function () { return st.saveTarget(t); })
        : null;
    }).then(function () {
      S.status = T.saved;
      try { localStorage.removeItem(LATER_KEY); } catch (e) { /* convenience only */ }
      close();
      var b = document.getElementById ? document.getElementById('sync-btn') : null;
      if (b && !b.hidden && typeof b.click === 'function') b.click();
    }).catch(function (err: { status?: number; code?: string } | null | undefined) {
      // the server refuses every write of a session that is viewing somebody (403 read_only): not a server error
      if (err && err.code === 'read_only') { setStatus(T.errors.readOnly); return; }
      setStatus(format(T.errors.save, { reason: err && err.status === 0 ? T.reasons.offline : T.reasons.generic }));
    });
  }

  function onInput(e: Event) {
    var t = (e && e.target) as HTMLInputElement | null;
    if (!t || !t.getAttribute) return;
    var cell = t.getAttribute('data-onb-cell');
    if (cell) {
      var v = String(t.value).trim();
      var n = /^\d+$/.test(v) ? Number(v) : null;
      S.errors[cell] = n == null;
      if (n != null) S.edits[cell] = n;
      if (e.type === 'change') S.status = ''; // the edit re-renders the region: a stale refusal must not linger
      return e.type === 'change' ? reopen('[data-onb-cell="' + cell + '"]') : undefined;
    }
    var key = t.getAttribute('data-onb-field');
    if (!key) return;
    if (key === 'sport') {
      var i = S.picks.indexOf(t.value);
      if (t.checked && i < 0 && Object.prototype.hasOwnProperty.call(T.sports.names, t.value)) {
        S.picks.push(t.value);
        if (!S.sess[t.value]) S.sess[t.value] = Object.assign({ minutes: 60, perWeek: 3 }, SESSION[t.value]);
      } else if (!t.checked && i >= 0) S.picks.splice(i, 1);
      return;
    }
    if (key === 'minutes' || key === 'perWeek') { S.sess[S.at.slice(6)][key] = Number(t.value); return; }
    if (key === 'goal') { S.goal = t.value; return; }
    if (key === 'target') { S.target = t.value; return; }
    if (t.type === 'checkbox') S.a[key] = Boolean(t.checked);
    else S.a[key] = t.value;
  }

  if (document.addEventListener) {
    document.addEventListener('click', function (e) {
      var t = e && e.target && (e.target as Element).closest ? (e.target as Element) : null;
      if (!t) return;
      var open = t.closest('[data-onb-open]');
      if (open) { S = fresh(); return reopen(); }
      var b = t.closest('[data-onb-act]');
      if (!b) return;
      var act = b.getAttribute('data-onb-act');
      if (act === 'next') next();
      else if (act === 'back') back();
      else if (act === 'later') later();
      else if (act === 'save') save();
      else if (act === 'copy') copy();
      else if (act === 'adjust') { S.adjust = true; reopen('[data-onb-cell]'); }
      else if (act === 'reset') { S.edits = {}; S.errors = {}; reopen('[data-onb-act="reset"]'); }
    });
    // Enter in a field or on a card = the primary button (Start / Continue / Save; Close on a stop); a focused
    // button or link clicks itself
    document.addEventListener('keydown', function (e) {
      var t = (e && e.target) as Element | null;
      if (!e || e.key !== 'Enter' || !t || typeof t.closest !== 'function' || !t.closest('.onb')) return;
      var tag = String(t.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || tag === 'A' || tag === 'TEXTAREA') return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (S.at === 'stop') later();
      else if (S.at === 'data') save();
      else next();
    });
    document.addEventListener('input', onInput);
    document.addEventListener('change', onInput);
  }

  HC.registerView('onboarding', { title: function () { return T.title; }, render: render });

  // While this tab shows ANOTHER person's page (the admin's coach view, read-only; client/signin.ts keeps sessionStorage
  // `hc.viewing`) the assistant is nobody's to fill in: it never opens by itself, and a save says so without asking the server.
  function viewing() {
    try { return typeof sessionStorage !== 'undefined' && !!sessionStorage.getItem('hc.viewing'); } catch (e) { return false; }
  }
  // first run (LAN only): neither an onboarding document nor a goal on the server, and not postponed here
  function laterSet() {
    try { return localStorage.getItem(LATER_KEY) === '1'; } catch (e) { return false; }
  }
  function firstRun() {
    var call = api();
    if (!call || laterSet() || viewing()) return;
    Promise.all([call('GET', '/profile'), call('GET', '/settings')]).then(function (r) {
      var prof = r[0] && r[0].profile, set = r[1] && r[1].settings;
      if (prof || (set && set.goal)) return;
      // a sheet deep link (#detail/…, #profile …) wins; a tab hash (#home, written at load) does not
      var h = location && location.hash ? location.hash.slice(1) : '';
      if (/^detail\//.test(h) || (window.HCViews && Object.prototype.hasOwnProperty.call(window.HCViews, h))) return;
      reopen();
    }).catch(function () { /* an old or unreachable service: no wizard, nothing else changes */ });
  }
  if (HC.lan()) firstRun();

  window.HCOnboarding = { render: render, state: function () { return S; }, targets: targets };
})();

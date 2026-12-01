/* Shared client helpers for the classic (is:inline) scripts: escaping, templates, the viewer's local
 * calendar and locale-aware number / duration formatting. layouts/Plan.astro inlines this FIRST, right
 * after `var HC_CONST` (baked from lib/stale.mjs), so every later script reads the global `HC`
 * (window.HC) instead of redefining these. Constants come from HC_CONST, never client literals.
 *
 * Dates: every "today" is the VIEWER's local calendar day from Date.now() (never baked), so
 * consecutive builds stay byte-identical. Numbers: LOCALE is read at call time ("es" = decimal comma).
 * Display dates: fmtDate / fmtMonth are the ONE date formatter ("lun 29 sept" / "Mon 29 Sep"), names
 * from I18N_DATE (web/src/i18n/date-templates.mjs, baked next to HC_CONST), read at call time.
 * Module script (bundled into the page, docs/plan-page.md → Module scripts).
 */
import type { PageGlobals } from './page-globals';

// the page globals this script reads by bare name (baked by components/Bake.astro or an earlier script; manifest.mjs)
declare const HC_CONST: any; // not in page-globals.d.ts: the frozen lib/stale.mjs constants
declare const LOCALE: PageGlobals['LOCALE'];
declare const HC_FMT: PageGlobals['HC_FMT'];
declare const I18N_DATE: PageGlobals['I18N_DATE'];
declare const DETAIL: PageGlobals['DETAIL'];

type DateOpts = { weekday?: boolean } | null;
type View = { title: () => string; render: () => unknown };
type MetricRowOpts = {
  key: string; cls?: string; attrs?: string; sr?: string | null; name: string; value: string | number; unit?: string;
  numCls?: string; arrow?: string | null; tone?: string | null; base?: string | null; base2?: string;
};
type ContribRowOpts = {
  row?: string; icon: string; label: string; sub?: string; value: string | number;
  mark?: { glyph: string; tone: string; said: string } | null;
};
type StressHour = { t: string; v: number | null; hr?: number | null };
type StressCopy = { ptTitle: string; curveSr: string };
type SheetHeadOpts = { back: string; title: string; sr?: string; info?: { controls: string; label: string } | null };
type OrderRow = { icon: string; name: string; full: string };
type OrderListOpts = {
  view: string; attr: string; key: string; catalog: string[]; defaultOn: string[]; available: () => string[];
  title: () => string; row: (key: string) => OrderRow; aria: { show: string; up: string; down: string }; changed: () => void;
};
type Pref = { key: string; on: boolean };
type StoredPrefs = { order?: unknown; hidden?: unknown };
// the global HC the last line sets (every other script reads it by bare name)
declare global {
  var HC: PageGlobals['HC'];
}

type Drag = { id: number; grip: Element; li: HTMLLIElement; ul: ParentNode; key: string | null; from: number; to: number };

var HC = (function () {
  var MS_PER_DAY = 86400000;
  var C = typeof HC_CONST !== 'undefined' && HC_CONST ? HC_CONST : {};
  var ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isEs() {
    return typeof LOCALE !== 'undefined' && LOCALE === 'es';
  }
  // the LAN services (food / journal / sync APIs, status.json, device manuals) answer only when the page is
  // served over http(s); opened from a file (file://) every LAN fetch is skipped, so the page degrades
  // exactly as when they are down, with no console errors. Read at call time; no location = served.
  function lan() {
    var loc = typeof location !== 'undefined' && location ? location
      : typeof window !== 'undefined' && window && window.location ? window.location : null;
    return !loc || loc.protocol !== 'file:';
  }
  // markup-safe text AND attribute value (quotes too); an absent value (null / undefined) is ''
  /** A finite number (not NaN / Infinity, not a numeric string): the client scripts' one copy. */
  function fin(v: unknown): v is number {
    return typeof v === 'number' && isFinite(v);
  }
  function esc(s: unknown): string {
    return (s == null ? '' : String(s)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  // "{key}" placeholders; a missing value renders as empty, never "undefined"
  function format(tpl: string, vars?: { [k: string]: any } | null): string {
    return tpl.replace(/\{(\w+)\}/g, function (_, k) {
      return vars && vars[k] != null ? vars[k] : '';
    });
  }
  // The ONE fetch wrapper of the LAN JSON APIs (food-core.ts: /api/food + X-HC-Food, journal.ts:
  // /api/journal + X-HC-Journal — each API requires its own header, the CSRF guard of services/loop-ingest).
  // Returns api(method, path, body?) -> a promise of the JSON body of a 2xx ({} when it has none); it
  // rejects {code, field, status}: the server's coarse error code (else 'generic'), or 'offline' with
  // status 0 when there is no answer, it timed out (timeoutMs) or the page runs from a file (lan()).
  function jsonApi(base: string, header: string, timeoutMs: number) {
    return function (method: string, path: string, body?: unknown) {
      var headers: Record<string, string> = {};
      headers[header] = '1';
      var init: RequestInit = { method: method, headers: headers, cache: 'no-store', credentials: 'same-origin' };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      if (!lan()) return Promise.reject({ code: 'offline', status: 0 });
      // the body is read inside the timeout: a service that sends its headers and then stalls is offline too
      return fetchTimeout(base + path, init, timeoutMs, function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          return { ok: res.ok, status: res.status, data: data };
        });
      }).then(function (r) {
        if (r.ok) return r.data || {};
        throw { code: (r.data && typeof r.data.error === 'string' && r.data.error) || 'generic', field: r.data && r.data.field, status: r.status };
      }, function () {
        throw { code: 'offline', status: 0 };
      });
    };
  }
  // The session ended (client/signin.ts): any /api/ answer 401 {error: 'unauthenticated'} tells the listeners
  // (the sign-in sheet) once per answer. Open mode and every other answer never notify. /api/auth/* is the login
  // itself (its 401 is a wrong password), not an expired session. The caller still gets the answer unchanged.
  var unauthListeners: Array<() => void> = [];
  function onUnauthenticated(fn: () => void): void {
    unauthListeners.push(fn);
  }
  // The coach view (docs/lan-services.md -> Coach view): while a session views another person's page the server
  // answers every write 403 {error: 'read_only'}. Same mechanism and exclusions as above: any /api/ answer (not
  // /api/auth/*) tells the HC.onReadOnly listeners once (client/signin.ts shows the notice).
  var readOnlyListeners: Array<() => void> = [];
  function onReadOnly(fn: () => void): void {
    readOnlyListeners.push(fn);
  }
  function tell(listeners: Array<() => void>): void {
    listeners.slice().forEach(function (fn) {
      try { fn(); } catch (e) { /* a listener never breaks the request */ }
    });
  }
  function watchAnswers(url: string, r: Response | null): void {
    if (!r || (r.status !== 401 && r.status !== 403) || typeof url !== 'string' || url.indexOf('/api/') !== 0 || url.indexOf('/api/auth/') === 0) return;
    var unauth = r.status === 401;
    if (typeof r.clone !== 'function') { if (unauth) tell(unauthListeners); return; }
    try {
      r.clone().json().then(function (d: { error?: unknown } | null) {
        if (unauth && d && d.error === 'unauthenticated') tell(unauthListeners);
        else if (!unauth && d && d.error === 'read_only') tell(readOnlyListeners);
      }, function () { /* no JSON body: not one of the server's answers */ });
    } catch (e) { /* ditto */ }
  }
  // The ONE timed fetch (jsonApi above, client/freshness.ts, client/profile.ts): fetch(url, init) that rejects
  // with {name: 'TimeoutError'} once `ms` pass without an answer, aborting the request (AbortController,
  // when the browser has it). `read(res)` (optional) reads the body INSIDE the same timeout and its result
  // is what resolves, so a stalled body is covered too. The caller's init is copied, never mutated; a
  // caller's init.signal is combined with the timeout's (AbortSignal.any, else relayed by hand), and its
  // abort rejects at once with an AbortError. A hung LAN service never leaves a control busy.
  function fetchTimeout<T = Response>(url: string, init: RequestInit | null | undefined, ms: number, read?: (res: Response) => T | PromiseLike<T>): Promise<T> {
    var opts: RequestInit = {}, k: string, src: RequestInit = init || {};
    for (k in src) if (Object.prototype.hasOwnProperty.call(src, k)) (opts as Record<string, unknown>)[k] = (src as Record<string, unknown>)[k];
    var caller = src.signal || null;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    if (ctl) {
      var hasAny = typeof AbortSignal !== 'undefined' && AbortSignal && typeof AbortSignal.any === 'function';
      opts.signal = caller && hasAny ? AbortSignal.any([caller, ctl.signal]) : ctl.signal;
    }
    return new Promise<T>(function (resolve, reject) {
      var settled = false, timer = null as ReturnType<typeof setTimeout> | null;
      var onAbort = function () {
        if (ctl) ctl.abort();
        finish(reject, { name: 'AbortError' });
      };
      var finish = function (fn: (v: any) => void, v: unknown) {
        if (settled) return;
        settled = true;
        if (typeof clearTimeout === 'function') clearTimeout(timer!);
        if (caller && typeof caller.removeEventListener === 'function') caller.removeEventListener('abort', onAbort);
        fn(v);
      };
      timer = setTimeout(function () {
        if (ctl) ctl.abort();
        finish(reject, { name: 'TimeoutError' });
      }, ms);
      if (caller) {
        if (caller.aborted) onAbort();
        else if (typeof caller.addEventListener === 'function') caller.addEventListener('abort', onAbort);
      }
      if (settled) return;
      try {
        fetch(url, opts).then(function (r) { watchAnswers(url, r); return read ? read(r) : r; })
          .then(function (v) { finish(resolve, v); }, function (e) { finish(reject, e); });
      } catch (e) {
        finish(reject, e);
      }
    });
  }
  // fetchTimeout + the JSON body of a 2xx answer (null for any other answer), the body read inside the
  // timeout (client/freshness.ts: the status and sync replies)
  function fetchJson(url: string, init: RequestInit | null | undefined, ms: number) {
    return fetchTimeout(url, init, ms, function (r) { return r && r.ok ? r.json() : null; });
  }
  // baked dates are interpolated into markup: accept only a real ISO date (the shape AND a calendar
  // round trip, so 2026-02-31 is rejected), anything else is absent
  function isoDate(s: unknown): string | null {
    return typeof s === 'string' && ISO_RE.test(s) && isoOf(parseIso(s)) === s ? s : null;
  }
  function isoOf(d: Date): string {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function parseIso(s: string): Date {
    var p = s.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]);
  }
  /** Whole days from ISO date a to ISO date b on the local calendar (the client twin of lib/date.mjs dayDiff,
   * which counts UTC days): one copy for every client script. */
  function dayDiff(a: string, b: string): number {
    return Math.round(((parseIso(b) as unknown as number) - (parseIso(a) as unknown as number)) / MS_PER_DAY);
  }
  function todayIso() {
    return isoOf(new Date(Date.now()));
  }
  function shiftIso(s: string, n: number): string {
    var d = parseIso(s);
    d.setDate(d.getDate() + n);
    return isoOf(d);
  }
  // whole years between an ISO birthdate and an ISO day; null when either is not a date or birth > day
  // (the profile sheet's age and Salud's chronological age next to the fitness age)
  function ageOn(birth: string | null | undefined, day: string | null | undefined): number | null {
    birth = isoDate(birth);
    day = isoDate(day);
    if (!birth || !day || birth > day) return null;
    var age = +day.slice(0, 4) - +birth.slice(0, 4);
    if (day.slice(5) < birth.slice(5)) age--;
    return age;
  }
  // whole days between an ISO date and the viewer's today (negative = ahead of the clock); null if not ISO
  function daysOld(iso: string | null | undefined): number | null {
    iso = isoDate(iso);
    if (!iso) return null;
    return dayDiff(iso, todayIso());
  }
  // Numbers: the ONE formatter is HC_FMT (lib/format/numbers.mjs, inlined before this script); these
  // wrappers only add the page LOCALE. Grouping for every value >= 1000 ("2.500" / "2,500"), percent
  // without a space ("97%"), durations as h:mm ("7:01"), absent values as "—".
  function loc() {
    return isEs() ? 'es' : 'en';
  }
  // the decimals the value carries ("1,25"), grouped
  function nf(n: number | null | undefined): string {
    return HC_FMT.fmtRaw(n, loc());
  }
  // fixed decimals, optional leading "+"; a value that rounds to zero carries no sign
  function num(x: number | null | undefined, dec?: number, signed?: boolean): string {
    return HC_FMT.fmtNumber(x, dec, loc(), signed);
  }
  // a whole number, grouped ("13.463")
  function int(x: number | null | undefined, signed?: boolean): string {
    return HC_FMT.fmtInt(x, loc(), signed);
  }
  // "97%"
  function pct(x: number | null | undefined, signed?: boolean, dec?: number): string {
    return HC_FMT.fmtPercent(x, loc(), signed, dec);
  }
  // decimal hours -> "7:30"
  function hours(h: number | null | undefined, signed?: boolean): string {
    return HC_FMT.fmtHours(h, signed);
  }
  // an input field's value: decimal comma in es, NEVER grouped (the field parses it back); `dec`
  // fixed decimals or (omitted) the decimals the value carries
  function numInput(x: number | null | undefined, dec?: number): string {
    return HC_FMT.fmtPlain(x, dec, loc());
  }
  function dateNames() {
    return typeof I18N_DATE !== 'undefined' && I18N_DATE ? I18N_DATE : null;
  }
  // Monday = 0 … Sunday = 6
  function weekdayIndex(iso: string): number {
    return (parseIso(iso).getDay() + 6) % 7;
  }
  // "lun 29 sept" / "Mon 29 Sep" (opts.weekday === false drops the weekday); '' for a non-ISO value,
  // the ISO date itself when the names are not baked
  function fmtDate(iso: string | null | undefined, opts?: DateOpts): string {
    iso = isoDate(iso);
    if (!iso) return '';
    var N = dateNames();
    if (!N) return iso;
    var d = parseIso(iso);
    var tpl = opts && opts.weekday === false ? N.dayNoWeekdayTpl : N.dayTpl;
    return format(tpl, { weekday: N.weekdays[weekdayIndex(iso)], day: d.getDate(), month: N.months[d.getMonth()] });
  }
  // THE carried-value rule (docs/design-system.md → Carried values): a display that stands for a day
  // (the viewer's today, or the stepped-to day `shownDay`) but shows a value dated EARLIER (`asOf`) is
  // "carried": it names that date (`label`, fmtDate; opts.weekday === false for a 360 px ring) and is
  // dimmed (`cls` = ' carried'). A value of the shown day itself is normal. `opts.stale` (the stronger
  // > STALE_DAYS grey, which the caller already applies) keeps the date but drops the dim class.
  function carried(asOf: string | null | undefined, shownDay?: string | null, opts?: { weekday?: boolean; stale?: boolean } | null) {
    var a = isoDate(asOf), day = isoDate(shownDay) || todayIso();
    var c = !!a && a < day;
    return {
      carried: c,
      label: c ? fmtDate(a, opts && opts.weekday === false ? { weekday: false } : null) : '',
      cls: c && !(opts && opts.stale) ? ' carried' : '',
    };
  }
  // "septiembre 2026" / "September 2026"; "YYYY-MM" when the names are not baked
  function fmtMonth(iso: string | null | undefined): string {
    iso = isoDate(iso);
    if (!iso) return '';
    var N = dateNames();
    if (!N) return iso.slice(0, 7);
    var d = parseIso(iso);
    return format(N.monthTpl, { month: N.monthsLong[d.getMonth()], year: d.getFullYear() });
  }
  // The ONE opener markup of the detail sheet (client/detail.ts listens for [data-detail] clicks and
  // Enter / Space): data-detail="<metric>" [data-date="<iso>"] plus a button role and a tab stop;
  // opts.plain = only the data attributes (a real <button>, or a mouse-only target such as an SVG
  // calendar cell or a table row whose keyboard path is another opener). '' when the sheet is not baked.
  function detailAttrs(key: string, date?: string | null, opts?: { plain?: boolean } | null): string {
    if (typeof DETAIL === 'undefined') return '';
    var d = isoDate(date);
    var out = ' data-detail="' + esc(key) + '"' + (d ? ' data-date="' + d + '"' : '');
    return opts && opts.plain ? out : out + ' role="button" tabindex="0" aria-haspopup="dialog"';
  }
  // midnight rollover: a page left open (a phone tab woken the next morning) shows the day it loaded on
  // (dials, top-bar date, timeline, day type, rings are computed once). 'reload' when the viewer's day
  // differs from the load day and the page is visible; 'defer' while the page is busy (the caller
  // decides: an open detail sheet, an open product / recipe editor, a focused field — anything a reload
  // would lose); 'none' otherwise (same day, hidden page, no usable dates).
  function rolloverAction(loadDay: string | null | undefined, today: string | null | undefined, busy: boolean, hidden: boolean): string {
    if (hidden || !isoDate(loadDay) || !isoDate(today) || loadDay === today) return 'none';
    return busy ? 'defer' : 'reload';
  }
  // new publish: a page kept open (a home-screen web app comes back as it was left, never reloaded) shows the
  // publish it loaded. 'reload' when the server's status.json publishedAt is later than the baseline read at load
  // and the page is visible; 'defer' while busy (same rule as rolloverAction); 'none' otherwise (same or older
  // publish, hidden page, no baseline yet, an unreadable stamp).
  function publishAction(loadAt: unknown, latestAt: unknown, busy: boolean, hidden: boolean): string {
    var a = typeof loadAt === 'string' ? Date.parse(loadAt) : NaN;
    var b = typeof latestAt === 'string' ? Date.parse(latestAt) : NaN;
    if (hidden || !isFinite(a) || !isFinite(b) || b <= a) return 'none';
    return busy ? 'defer' : 'reload';
  }
  // minutes -> "1:45" / "0:45" (h:mm, the one duration format; the old `units` argument is ignored)
  function duration(min: number | null | undefined): string {
    return HC_FMT.fmtMinutes(min);
  }

  // The ONE metric-row markup (Inicio "My dashboard", the Salud monitor and metric rows, Entreno's run /
  // ride rows, Nutrición's Balance):
  // icon · UPPERCASE name · value (+ small unit) and a ▲ / ▼ / • marker on the right, a small line
  // (the baseline, a range or a status word) under the value. Styles: .db-* in styles/score.css.
  // Line icons on a 24-unit grid, stroke only (currentColor via .db-ico); unknown key -> the HRV line.
  var ICONS: Record<string, string> = {
    rhr: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
    hrv: '<path d="M3 12h4l2-5 4 10 2-5h6"/>',
    sleep: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    weight: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 9.5a4 4 0 0 1 6 0L12.5 12"/>',
    steps: '<path d="M8 3c2 0 3 2 3 5s-1 5-3 5-3-2-3-5 1-5 3-5zM6 15h4v2a2 2 0 0 1-4 0zM16 7c2 0 3 2 3 5s-1 5-3 5-3-2-3-5 1-5 3-5z"/>',
    vo2max: '<path d="M4 16a8 8 0 0 1 16 0M12 16l4-5"/>',
    fitnessAge: '<path d="M7 3h10M7 21h10M8 3c0 4 4 5 4 9s-4 5-4 9M16 3c0 4-4 5-4 9s4 5 4 9"/>',
    walkingHr: '<circle cx="13" cy="4.5" r="1.8"/><path d="M10 21l2-6 3 3v3M8 11l2-3h3l2 4 3 1"/>',
    exercise: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    respiratory: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3"/>',
    wristTemp: '<path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z"/>',
    bodyfat: '<circle cx="7.5" cy="7.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/><path d="M18 6L6 18"/>',
    lean: '<path d="M6 8v8M18 8v8M3 10v4M21 10v4M6 12h12"/>',
    waist: '<path d="M4 8h16v8H4zM8 8v3M12 8v4M16 8v3"/>',
    distance: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7"/>',
    flights: '<path d="M4 20h5v-5h5v-5h5V5"/>',
    strain: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    zones13: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/><path d="M8 12h2l1-2 2 4 1-2h2"/>',
    zones45: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/><path d="M8 13l2-4 2 5 2-6 2 5"/>',
    gymTime: '<path d="M6.5 7v10M17.5 7v10M3.5 9.5v5M20.5 9.5v5M6.5 12h11"/>',
    energy: '<path d="M12 21a6 6 0 0 0 6-6c0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-3-2 2-3 4-3 7a6 6 0 0 0 6 6z"/>',
    gym: '<path d="M6.5 7v10M17.5 7v10M3.5 9.5v5M20.5 9.5v5M6.5 12h11"/>',
    run: '<circle cx="14" cy="4.5" r="1.8"/><path d="M6 21l3.5-5 3 2 1-5 3 3h3M8 10l3-3h3l-1.5 6"/>',
    bike: '<circle cx="6" cy="16" r="4"/><circle cx="18" cy="16" r="4"/><path d="M6 16l4-7h5l3 7M10 9l2 7h-6M13 5h3"/>',
    food: '<path d="M7 3v18M4.5 3v5a2.5 2.5 0 0 0 5 0V3M17 21V3c-2 1.5-3 4-3 8h3"/>',
    balance: '<path d="M12 4v16M8 20h8M5 7h14M5 7l-3 6a3 3 0 0 0 6 0zM19 7l-3 6a3 3 0 0 0 6 0z"/>',
  };
  // one icon set: a key missing here falls back to the contributor rows' paths (CONTRIB_ICONS: bed, wake,
  // vsTarget, cons, eff, stages …), then to the HRV line
  function metricIcon(key: string): string {
    var own = Object.prototype.hasOwnProperty;
    return '<svg class="db-ico" viewBox="0 0 24 24" aria-hidden="true">' + (own.call(ICONS, key) ? ICONS[key]
      : own.call(CONTRIB_ICONS, key) ? '<path d="' + CONTRIB_ICONS[key] + '"/>' : ICONS.hrv) + '</svg>';
  }
  // the ONE trend glyph (docs/design-system.md → Components → Trend glyph): ▲ / ▼ for a change, • for
  // typical / steady; the tone class colours it — good / bad / watch by the metric's direction,
  // `neutral` (--ink) for a change with no good direction, `flat` (grey) ONLY for the • (no grey arrow)
  var ARROWS: Record<string, string> = { up: '▲', down: '▼', flat: '•' };
  function trendTone(arrow?: string | null, tone?: string | null): string {
    if (arrow === 'flat') return 'flat';
    return !tone || tone === 'flat' || tone === 'normal' ? 'neutral' : tone;
  }
  // o = {key, cls?, attrs?, sr?, name, value, unit?, numCls?, arrow? ('up' | 'down' | 'flat'),
  //      tone? ('good' | 'bad' | 'watch' | 'flat'), base?, base2?} — every text is escaped here; the
  //      secondary lines sit under the value: `base`, then an optional second one `base2` (a ride's
  //      HR · effort · kJ; docs/design-system.md → Metric row)
  //      An opener row (attrs with role="button", detailAttrs) keeps its <li> a list item: the button
  //      role sits on an inner <div class="db-row"> (`<li><div role="button">`), styled as the row itself
  //      The row is named by its own content, never by an aria-label (WCAG 2.5.3 Label in Name: the name
  //      holds the visible name and value). `sr`: the secondary lines said in words (the date, what a bare
  //      number is, the trend the ▲ / ▼ shows), read after the value; the visible `base` lines are then
  //      hidden from assistive tech, since `sr` already says them.
  function metricRow(o: MetricRowOpts): string {
    var arrow = o.arrow && Object.prototype.hasOwnProperty.call(ARROWS, o.arrow) ? ARROWS[o.arrow] : '';
    var tag = /\brole="button"/.test(o.attrs || '') ? 'div' : 'li';
    var sr = o.sr != null && o.sr !== '';
    var hide = sr ? ' aria-hidden="true"' : '';
    return (tag === 'div' ? '<li>' : '') + '<' + tag + ' class="db-row' + (o.cls ? ' ' + o.cls : '') + '"' + (o.attrs || '') + '>' + metricIcon(o.key) +
      '<span class="db-name">' + esc(o.name) + '</span>' +
      '<span class="db-vals"><span class="db-val"><b' + (o.numCls ? ' class="' + o.numCls + '"' : '') + '>' + esc(o.value) + '</b>' + (o.unit ? '<small>' + esc(o.unit) + '</small>' : '') +
      (arrow ? '<span class="db-arr db-' + esc(trendTone(o.arrow, o.tone)) + '" aria-hidden="true">' + arrow + '</span>' : '') + '</span>' +
      (sr ? '<span class="sr-only">' + esc(o.sr) + '</span>' : '') +
      (o.base != null && o.base !== '' ? '<span class="db-base"' + hide + '>' + esc(o.base) + '</span>' : '') +
      (o.base2 ? '<span class="db-base"' + hide + '>' + esc(o.base2) + '</span>' : '') + '</span>' + (tag === 'div' ? '</div></li>' : '</li>');
  }

  // THE contributor row (docs/design-system.md → Components → Contributor row): the deep-dive sheets'
  // inputs and Salud's Recovery card — icon · caps label (+ a small sub line) · value · ▲ / ▼ / •.
  // Styles: .dd-row / .dd-ico / .dd-mk in styles/detail.css. 24-unit stroked paths, one per row key.
  var CONTRIB_ICONS: Record<string, string> = {
    hrv: 'M2 12h4l2-5 4 10 2-5h8',
    rhr: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
    sleep: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
    need: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
    perf: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
    resp: 'M12 3v8M12 11l-3 3M12 11l3 3M9 7c-3 0-6 4-6 10 0 2 1 3 3 3s3-1 3-3zM15 7c3 0 6 4 6 10 0 2-1 3-3 3s-3-1-3-3z',
    vsTarget: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8',
    bed: 'M3 18v-8M3 14h18v4M21 14a3 3 0 0 0-3-3h-7v3M7 12.5a1.5 1.5 0 1 0 0-.01',
    wake: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
    re: 'M13 2 4 14h7l-1 8 9-12h-7z',
    acute: 'M3 17l6-6 4 4 8-8M15 7h6v6',
    sessions: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
    typical: 'M3 12h4M17 12h4M12 3v4M12 17v4M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8',
    eff: 'M3 19h18M6 19v-5M10 19V9M14 19v-7M18 19V5',
    cons: 'M4 7h16M4 12h16M4 17h16M8 5v4M15 10v4M11 15v4',
    restor: 'M3 15c3-6 6-6 9 0s6 6 9 0',
    clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2',
    stages: 'M3 6h5v6h6v6h7',
  };
  function contribIcon(k: string): string {
    return '<svg class="dd-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="' + CONTRIB_ICONS[k] + '"/></svg>';
  }
  // o = {row? (data-row key), icon (CONTRIB_ICONS key), label, sub?, value, mark? {glyph, tone
  // ('better' | 'worse' | 'neutral' | 'typical'), said (screen-reader words)}} — texts escaped here
  function contribRow(o: ContribRowOpts): string {
    var m = o.mark;
    return '<li class="dd-row"' + (o.row ? ' data-row="' + esc(o.row) + '"' : '') + '>' + contribIcon(o.icon) +
      '<span class="dd-row-lbl">' + esc(o.label) + (o.sub ? ' <small class="dd-row-sub">' + esc(o.sub) + '</small>' : '') + '</span>' +
      '<b class="dd-row-val">' + esc(o.value) + '</b>' +
      (m ? '<span class="dd-mk dd-' + esc(m.tone) + '" aria-hidden="true">' + m.glyph + '</span><span class="sr-only">' + esc(m.said) + '</span>' : '') + '</li>';
  }

  // THE switch (docs/design-system.md → Components → Switch): show / hide one item; attrs = its own
  // data-* hooks; label = what it shows / hides (the state is aria-checked, so no visible word)
  function switchBtn(on: unknown, label: string, attrs?: string): string {
    return '<button type="button" class="sw" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" aria-label="' + esc(label) + '"' + (attrs || '') + '>' +
      '<span class="sw-knob" aria-hidden="true"></span></button>';
  }

  // ⓘ button of a Salud header: toggles the hidden block #<id> (client/health.ts listens for
  // [data-hs-info]); drawn as an SVG, the page fonts carry no ⓘ glyph
  var INFO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>';
  function infoBtn(id: string, label: string): string {
    return '<button type="button" class="hs-i" data-hs-info="' + esc(id) + '" aria-expanded="false" aria-controls="' + esc(id) + '" aria-label="' + esc(label) + '">' +
      INFO_SVG + '</button>';
  }
  // THE stress chart (lib/score/stress.mjs hours: [{t: 'HH', v: 0-3, hr}]): 24 h across, 0-3 up, the three
  // bands shaded, one point per scored hour (its middle), joined while the hours are consecutive. Drawn by
  // the stress sheet (client/deepdive.ts) and Mi panel's stress card (client/home-dash.ts); P = the
  // I18N_DETAIL.deep.stress copy, fmt(v, dec) = the page's number format; decorative = aria-hidden
  var STRESS_BANDS = ['low', 'medium', 'high'];
  var SCV = { w: 320, h: 150, l: 22, r: 6, t: 8, b: 20 };
  function stressBand(v: number): string {
    return v >= 2 ? 'high' : v >= 1 ? 'medium' : 'low';
  }
  function stressChart(hours: StressHour[] | null | undefined, P: StressCopy, fmt: (v: number | null | undefined, dec: number) => string, decorative?: boolean): string {
    var iw = SCV.w - SCV.l - SCV.r, ih = SCV.h - SCV.t - SCV.b;
    var x = function (h: number) { return SCV.l + (iw * h) / 24; };
    var y = function (v: number) { return SCV.t + ih * (1 - v / 3); };
    var hh = function (t: string) { return String(t).slice(0, 2) + ':00'; };
    var ok = function (v: unknown): v is number { return typeof v === 'number' && isFinite(v); };
    var out = STRESS_BANDS.map(function (b, i) {
      return '<rect class="ds-zone ds-' + b + '" x="' + SCV.l + '" y="' + y(i + 1).toFixed(1) + '" width="' + iw + '" height="' + (ih / 3).toFixed(1) + '"/>';
    }).join('');
    for (var k = 0; k <= 3; k++) {
      out += '<text class="ds-ylbl" x="' + (SCV.l - 5) + '" y="' + (y(k) + 3).toFixed(1) + '" text-anchor="end">' + esc(fmt(k, 0)) + '</text>';
    }
    for (var h = 0; h <= 24; h += 6) {
      out += '<text class="ds-xlbl" x="' + x(h).toFixed(1) + '" y="' + (SCV.h - 5) + '" text-anchor="' + (h === 0 ? 'start' : h === 24 ? 'end' : 'middle') + '">' + (h < 10 ? '0' : '') + h + ':00</text>';
    }
    hours = hours || [];
    var path = '', prev = null as number | null;
    hours.forEach(function (p) {
      var n = parseInt(p.t, 10);
      if (!isFinite(n) || !ok(p.v)) return;
      path += (prev != null && n === prev + 1 ? ' L' : (path ? ' M' : 'M')) + x(n + 0.5).toFixed(1) + ' ' + y(p.v).toFixed(1);
      prev = n;
    });
    if (path) out += '<path class="ds-line" d="' + path + '"/>';
    hours.forEach(function (p) {
      var n = parseInt(p.t, 10);
      if (!isFinite(n) || !ok(p.v)) return;
      out += '<circle class="ds-pt ds-' + stressBand(p.v) + '" cx="' + x(n + 0.5).toFixed(1) + '" cy="' + y(p.v).toFixed(1) + '" r="2.6"><title>' +
        esc(format(P.ptTitle, { time: hh(p.t), value: fmt(p.v, 1), hr: fmt(p.hr, 0) })) + '</title></circle>';
    });
    return '<svg class="ds-chart" viewBox="0 0 ' + SCV.w + ' ' + SCV.h + '"' +
      (decorative ? ' aria-hidden="true"' : ' role="img" aria-label="' + esc(format(P.curveSr, { n: hours.length })) + '"') + '>' + out + '</svg>';
  }
  // THE stale-data marker: a short line ("Data 5 d old" + ⓘ) whose full sentence is one tap away. A
  // native <details>, so it needs no listener (works on any tab, also with Salud hidden); cls = the owner
  function staleMark(cls: string | null | undefined, short: string, sentence: string): string {
    return '<details class="stale-mk' + (cls ? ' ' + esc(cls) : '') + '"><summary>' + esc(short) + INFO_SVG + '</summary><p>' +
      esc(sentence) + '</p></details>';
  }
  // the ONE CTA link (docs/design-system.md → Components → CTA link): a standalone "go there" link —
  // caps, link blue (.cta, base.css), the arrow drawn here; attrs = the button's own attributes
  function cta(label: string, attrs?: string): string {
    return '<button type="button" class="cta"' + (attrs || '') + '>' + esc(label) + '<span aria-hidden="true"> →</span></button>';
  }
  // the ONE detail-sheet header (dial deep-dives and metric details, client/detail.ts): "‹" back =
  // the sheet's close button, the title centred (the dialog's label, #dt-title), and on the right
  // either the ⓘ (the same SVG as infoBtn; toggles o.info.controls via data-dt-act="info") or an
  // equal-width spacer so the title stays centred
  // o.sr: words read before the visible title (screen readers only), e.g. the metric of a dial page
  // whose visible title is its date, so the dialog's label still names what it shows
  function sheetHead(o: SheetHeadOpts): string {
    return '<div class="dt-head sh-head"><button type="button" class="sh-back" data-dt-act="close" aria-label="' + esc(o.back) + '">‹</button>' +
      '<h2 class="sh-title" id="dt-title">' + (o.sr ? '<span class="sr-only">' + esc(o.sr) + ' · </span>' : '') + esc(o.title) + '</h2>' +
      (o.info ? '<button type="button" class="sh-info" data-dt-act="info" aria-expanded="false" aria-controls="' + esc(o.info.controls) + '" aria-label="' + esc(o.info.label) + '">' + INFO_SVG + '</button>'
        : '<span class="sh-pad" aria-hidden="true"></span>') + '</div>';
  }
  // the detail sheet's registered views (window.HCViews: {<key>: {title(), render()}}, opened by
  // client/detail.ts, deep link #<key>). The ONE writer; the registry appears with the first view. A
  // script registering its key again (a re-render, a reload of its API) replaces its view and never
  // throws on the live page; two scripts claiming one key is caught statically (util.test.mjs scan).
  function registerView(name: string, view: View): void {
    var all = window.HCViews = window.HCViews || {};
    all[name] = view;
  }
  // a registered view by key (own keys only: never "constructor" / "toString"), or null
  function view(name: string) {
    var all = typeof window !== 'undefined' && window.HCViews && typeof window.HCViews === 'object' ? window.HCViews : null;
    return all && Object.prototype.hasOwnProperty.call(all, name) ? all[name] : null;
  }

  /* A user-ordered list with show / hide, kept in localStorage, and its customize sheet: Inicio's
   * "My dashboard" rows (client/home-dash.ts, attr 'dash') and Inicio's blocks (client/home-order.ts,
   * attr 'home'). o = {view (the registered sheet key), attr (data-<attr>-act / data-<attr>-grip),
   * key (the storage key), catalog, defaultOn, available() (the catalogue keys present now), title()
   * (the sheet title), row(key) -> {icon (html), name (short, shown), full (for the button labels)},
   * aria: {show, up, down} ('{metric}' templates), changed() (re-render after a save)}.
   * The caller registers the returned `sheet` under o.view: HC.registerView('<key>', list.sheet).
   * Preferences = {order, hidden}: every read and write is wrapped in try/catch, unknown, duplicate or
   * unavailable keys are ignored and a catalogue key missing from the saved order appends with its
   * default, so the page works the same without storage (kept in memory for the visit).
   * The sheet: one row per available key — the switch, ↑ / ↓ (keyboard, screen readers) and a ≡ handle
   * to drag (Pointer Events: mouse, touch, pen); a click or a drop saves, calls changed() and re-opens
   * the sheet with the focus kept. A drag moves the DOM row live; only the primary pointer starts one
   * (a mouse only with its main button) and never while one is active; a lost capture is re-taken while
   * the row is on the page, else it cancels like pointercancel (the saved order re-renders); a drag
   * whose row left the page is stale and never blocks the next one. */
  function orderList(o: OrderListOpts) {
    var memory = null as string | null; // the prefs when storage is unavailable
    var hasOwn = function (x: object, k: string) { return Object.prototype.hasOwnProperty.call(x, k); };
    // raw: the stored JSON string (or null); avail: the catalogue keys present -> [{key, on}] in display order
    function prefsFrom(raw: unknown, avail: string[]): Pref[] {
      var keys = o.catalog.filter(function (k) { return avail.indexOf(k) !== -1; });
      var p: StoredPrefs | null;
      try { p = typeof raw === 'string' ? JSON.parse(raw) : raw as StoredPrefs | null; } catch (e) { p = null; }
      var order = p && Array.isArray(p.order) ? p.order : [];
      var hidden = p && Array.isArray(p.hidden) ? p.hidden : null;
      var out: Pref[] = [], seen: Record<string, boolean> = {};
      order.concat(keys).forEach(function (k) {
        if (typeof k !== 'string' || keys.indexOf(k) === -1 || hasOwn(seen, k)) return;
        seen[k] = true;
        var stored = order.indexOf(k) !== -1 && hidden;
        out.push({ key: k, on: stored ? hidden!.indexOf(k) === -1 : o.defaultOn.indexOf(k) !== -1 });
      });
      return out;
    }
    function serialize(list: Pref[]): string {
      return JSON.stringify({ order: list.map(function (x) { return x.key; }), hidden: list.filter(function (x) { return !x.on; }).map(function (x) { return x.key; }) });
    }
    function readPrefs(): string | null {
      if (memory != null) return memory;
      try { return window.localStorage ? window.localStorage.getItem(o.key) : null; } catch (e) { return null; }
    }
    function writePrefs(list: Pref[]): void {
      var str = serialize(list);
      try {
        if (!window.localStorage) throw new Error('no storage');
        window.localStorage.setItem(o.key, str);
        memory = null;
      } catch (e) {
        memory = str; // keeps working for this visit
      }
    }
    function copy(list: Pref[]): Pref[] {
      return list.map(function (x) { return { key: x.key, on: x.on }; });
    }
    function indexOf(list: Pref[], key: string | null): number {
      for (var j = 0; j < list.length; j++) if (list[j].key === key) return j;
      return -1;
    }
    // one item from index `from` to index `to` (pure): a new list; an out-of-range or equal index
    // returns an unchanged copy. The ↑ / ↓ buttons and the ≡ drag both reorder through it.
    function move(list: Pref[], from: number, to: number): Pref[] {
      var out = copy(list), n = out.length;
      var ok = function (i: number) { return typeof i === 'number' && i % 1 === 0 && i >= 0 && i < n; };
      if (!ok(from) || !ok(to) || from === to) return out;
      out.splice(to, 0, out.splice(from, 1)[0]);
      return out;
    }
    // up / down / toggle on the list (pure): returns a new list
    function edit(list: Pref[], key: string | null, act: string | null): Pref[] {
      var i = indexOf(list, key);
      if (i === -1) return copy(list);
      if (act === 'up') return move(list, i, i - 1);
      if (act === 'down') return move(list, i, i + 1);
      var out = copy(list);
      if (act === 'toggle') out[i].on = !out[i].on;
      return out;
    }
    function current(): Pref[] {
      return prefsFrom(readPrefs(), o.available());
    }
    var A = 'data-' + o.attr + '-act', G = 'data-' + o.attr + '-grip';
    function editHtml(list: Pref[]): string {
      return '<ul class="db-edit">' + list.map(function (p, i) {
        var r = o.row(p.key), k = esc(p.key);
        return '<li class="db-erow' + (p.on ? '' : ' db-off') + '">' + r.icon + '<span class="db-name">' + esc(r.name) + '</span>' +
          switchBtn(p.on, format(o.aria.show, { metric: r.full }), ' ' + A + '="toggle" data-key="' + k + '"') +
          '<button type="button" class="db-btn" ' + A + '="up" data-key="' + k + '" aria-label="' + esc(format(o.aria.up, { metric: r.full })) + '"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button type="button" class="db-btn" ' + A + '="down" data-key="' + k + '" aria-label="' + esc(format(o.aria.down, { metric: r.full })) + '"' + (i === list.length - 1 ? ' disabled' : '') + '>↓</button>' +
          // the ≡ handle: pointer drag (mouse, touch, pen); the ↑ / ↓ buttons are its keyboard / screen-reader twin
          '<span class="db-grip" ' + G + '="" data-key="' + k + '" aria-hidden="true"><svg class="db-grip-ico" viewBox="0 0 20 20"><path d="M3 6h14M3 10h14M3 14h14"/></svg></span></li>';
      }).join('') + '</ul>';
    }
    // the sheet's view: the caller registers it under its own literal key, the same as o.view
    // (HC.registerView('<key>', list.sheet): the one-owner-per-key scan in util.test.mjs reads literals)
    var sheet = {
      title: function () { return o.title(); },
      // a re-render replaces the rows: any drag still in flight is dropped (nothing saved)
      render: function () { clearDrag(); return { head: '', body: editHtml(current()) }; },
    };
    // save a new list, re-render the owner and the open sheet (focus: a selector to keep, or none)
    function commit(list: Pref[], focus?: string): void {
      writePrefs(list);
      o.changed();
      reopen(focus);
    }
    function reopen(focus?: string): void {
      var H = window.HCDetail;
      if (H && typeof H.open === 'function') H.open(o.view, null, focus ? { focus: focus } : undefined);
    }
    document.addEventListener('click', function (e) {
      var b = e && e.target && (e.target as Partial<Element>).closest ? (e.target as Element).closest('[' + A + ']') : null;
      if (!b) return;
      var key = b.getAttribute('data-key'), act = b.getAttribute(A);
      // keep focus on the control just used (or its row's toggle when the move disabled it)
      commit(edit(current(), key, act), '[' + A + '="' + act + '"][data-key="' + key + '"]');
    });
    var drag = null as Drag | null;
    function clearDrag() {
      if (drag) drag.li.classList.remove('db-drag');
      drag = null;
    }
    function rowsBut(d: Drag): Element[] {
      return ([].slice.call(d.ul.children) as Element[]).filter(function (r) { return r !== d.li; });
    }
    document.addEventListener('pointerdown', function (e) {
      if (drag && !drag.li.isConnected) clearDrag();
      if (drag || !e || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
      var g = e && e.target && (e.target as Partial<Element>).closest ? (e.target as Element).closest('[' + G + ']') : null;
      var li = g && g.closest('li');
      if (!li || !li.parentNode) return;
      var from = ([].slice.call(li.parentNode.children) as Element[]).indexOf(li);
      drag = { id: e.pointerId, grip: g!, li: li, ul: li.parentNode, key: li.getAttribute('data-key') || g!.getAttribute('data-key'), from: from, to: from };
      try { g!.setPointerCapture(e.pointerId); } catch (err) { /* capture is a nicety: document listeners still see the moves */ }
      li.classList.add('db-drag');
      e.preventDefault();
    });
    document.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      var others = rowsBut(drag), to = 0;
      others.forEach(function (r) {
        var b = r.getBoundingClientRect();
        if (b.top + b.height / 2 < e.clientY) to++;
      });
      if (to !== drag.to) {
        drag.ul.insertBefore(drag.li, others[to] || null);
        drag.to = to;
      }
      e.preventDefault();
    });
    function endDrag(e: PointerEvent, save: boolean): void {
      if (!drag || e.pointerId !== drag.id) return;
      var d = drag;
      drag = null;
      d.li.classList.remove('db-drag');
      try { d.grip.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
      if (save && d.to !== d.from) {
        var list = current();
        commit(move(list, indexOf(list, d.key), d.to));
      } else if (d.to !== d.from) reopen();
    }
    document.addEventListener('pointerup', function (e) { endDrag(e, true); });
    document.addEventListener('pointercancel', function (e) { endDrag(e, false); });
    // moving the row in the DOM drops the capture (Chromium fires lostpointercapture on every live
    // reorder): while the row is on the page, take it back; only when that fails (the pointer is gone)
    // or the row left the page does the lost capture cancel like pointercancel
    document.addEventListener('lostpointercapture', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      if (drag.li.isConnected) {
        try { drag.grip.setPointerCapture(e.pointerId); return; } catch (err) { /* the pointer is no longer active */ }
      }
      endDrag(e, false);
    });
    return { prefsFrom: prefsFrom, serialize: serialize, edit: edit, move: move, current: current, sheet: sheet };
  }
  return {
    MS_PER_DAY: MS_PER_DAY,
    STALE_DAYS: C.staleDays,
    isEs: isEs,
    lan: lan,
    jsonApi: jsonApi,
    fetchTimeout: fetchTimeout,
    onUnauthenticated: onUnauthenticated,
    onReadOnly: onReadOnly,
    fetchJson: fetchJson,
    DASH: HC_FMT.DASH,
    int: int,
    pct: pct,
    hours: hours,
    numInput: numInput,
    esc: esc,
    fin: fin,
    format: format,
    isoDate: isoDate,
    isoOf: isoOf,
    parseIso: parseIso,
    dayDiff: dayDiff,
    todayIso: todayIso,
    shiftIso: shiftIso,
    daysOld: daysOld,
    ageOn: ageOn,
    nf: nf,
    num: num,
    duration: duration,
    weekdayIndex: weekdayIndex,
    fmtDate: fmtDate,
    fmtMonth: fmtMonth,
    carried: carried,
    detailAttrs: detailAttrs,
    cta: cta,
    trendTone: trendTone,
    metricIcon: metricIcon,
    metricRow: metricRow,
    contribIcon: contribIcon,
    contribRow: contribRow,
    switchBtn: switchBtn,
    infoBtn: infoBtn,
    infoSvg: INFO_SVG,
    staleMark: staleMark,
    stressBand: stressBand,
    stressChart: stressChart,
    sheetHead: sheetHead,
    rolloverAction: rolloverAction,
    publishAction: publishAction,
    registerView: registerView,
    orderList: orderList,
    view: view,
  };
})();

// Every other script reads HC by bare name. A classic script's top-level `var HC` was a page global; this module is
// bundled into an IIFE (web/src/client-bundle.mjs), where it is local, so the global is set explicitly. globalThis is
// window in the page and the context's global in the tests' vm.
globalThis.HC = HC;

/** HC's public API, as the other client scripts read it (web/src/client/page-globals.d.ts types the global with it). */
export type HCApi = typeof HC;

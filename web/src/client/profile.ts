/* Profile sheet: registers the `profile` view of the detail sheet (window.HCViews.profile, rendered by
 * client/detail.ts in its modal, deep link #profile), opened by the avatar button in the top bar
 * (components/Avatar.astro, data-detail="profile"). Strava-style card, honest data only:
 *   header  — photo (or initials, or a generic icon), full name, age, location;
 *   Goal    — Mantener / Bajar / Ganar radios, each with its kcal/day change vs maintain (PROFILE.goals,
 *             lib/profile/goal.mjs). The goal itself belongs to Nutrición (client/nutri-day.ts, inlined
 *             earlier): the checked radio is window.HCNutri.state().goal and a change calls
 *             HCNutri.setGoal, which stores it (hc.nutri.goal) and refreshes the summary, plan, fuelling,
 *             rings, builder and the kcal chip. No HCNutri or no options -> the section is omitted.
 *             On the LAN page (window.HCSettings ready, client/settings.ts) the goal is also stored on
 *             the server and the section adds a "Target weight" field (kg, HCSettings.parseTarget = the
 *             food forms' parser; an inline error; saved on change, which fires on blur), one status
 *             line for both saves, and the Progreso line (window.HCProgress.line, client/progress.ts);
 *   Language — LAN page only (HCSettings ready): Español / English radios, the stored settings.locale checked
 *             (none stored = the language this page was built in, LOCALE); a change saves it
 *             (HCSettings.saveLocale) and then presses the page's Sync button, so the next build is in that
 *             language (web/src/env.mjs); its own status line says the page is rebuilding;
 *   Events  — profile.json events: upcoming soonest first with the days left (viewer's clock), past
 *             ones folded; omitted when there are none;
 *   Body    — height (manual) + the latest weigh-in with its date (never Strava's weight);
 *   Gear    — bikes and shoes from Strava with km (1 decimal), retired ones folded, a gentle hint on
 *             shoes past SHOE_REPLACE_KM, or a note when the token lacks the profile:read_all scope;
 *   Devices — manual devices + those seen on Strava activities (deduped at build time, hiddenDevices
 *             left out), a "Manual" link per device with a manual PDF (revealed on the LAN page only);
 *   Supplements — profile.json supplements with dose + meal (also shown in Nutrición's Plan de hoy);
 *   Strava  — focus + the snapshot date.
 * Nothing known at all -> the onboarding hint.
 *
 * Module script (bundled into the page, docs/plan-page.md → Module scripts), inlined BEFORE detail.ts. Reads PROFILE (lib/profile/read.mjs
 * loadProfile -> profile.mjs buildProfile, baked by Avatar.astro with `photo` as a flag: the data URI
 * is baked ONCE, in the button's <img id="avatar-img">, and copied from there) + I18N_PROFILE, and
 * window.HC (util.ts). The age is computed here on the viewer's clock, so builds stay byte-identical.
 */
import type { PageGlobals } from './page-globals';

// the page globals this script reads (baked by the build or provided by an earlier script; manifest.mjs)
declare const HC: PageGlobals['HC'];
declare const I18N_PROFILE: PageGlobals['I18N_PROFILE'];
declare const LOCALE: PageGlobals['LOCALE'];
declare const PROFILE: PageGlobals['PROFILE'];
// the onboarding copy (baked for client/onboarding.ts; not in PageGlobals): only its `edit` label is read here
declare const I18N_ONB: { edit: string } | undefined;

/** A Strava bike or shoe (PROFILE.bikes / PROFILE.shoes, lib/profile/profile.mjs). */
type Gear = { name: string; detail?: string; frame?: string; weightKg?: number; primary?: boolean; retired?: boolean; replace?: boolean; km?: number };
/** A device (PROFILE.devices): manual or seen on Strava, with an optional manual PDF file name. */
type Device = { name: string; type: string; since?: string; source?: string; count: number; lastUsed?: string; manual?: unknown };
/** An event (PROFILE.events). */
type ProfileEvent = { name: string; type: string; date: string; location?: string };
/** A goal option (PROFILE.goals, lib/profile/goal.mjs): its kcal/day change vs maintain. */
type GoalOption = { goal: string; kcal: number; bikeKept?: boolean };
/** The last settings save (window.HCSettings, client/settings.ts). */
type SaveStatus = { status: string; what?: string; code: string };
/** The settings state handed to the onChange listeners. */
type SettingsState = { pending?: boolean; last?: SaveStatus | null } | null | undefined;

(function () {
  var P = (typeof PROFILE === 'undefined' || !PROFILE ? null : PROFILE)!;
  var T = (typeof I18N_PROFILE === 'undefined' || !I18N_PROFILE ? null : I18N_PROFILE)!;
  if (!P || !T || typeof window === 'undefined') return;
  var esc = HC.esc, format = HC.format;
  var PHOTO_RE = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/;
  var ICON = '<svg class="pf-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="4"/><path d="M4 20.5c1.4-4 4.4-6 8-6s6.6 2 8 6"/></svg>';

  function list(v: unknown): any[] {
    return Array.isArray(v) ? v : [];
  }
  var fin = HC.fin;
  // whole years between an ISO birthdate and an ISO day (the shared HC.ageOn, client/util.ts)
  var ageOn = HC.ageOn;
  function photoSrc() {
    if (!P.photo) return null;
    var img = document.getElementById ? document.getElementById('avatar-img') : null;
    var src = img && img.getAttribute ? img.getAttribute('src') : null;
    return typeof src === 'string' && PHOTO_RE.test(src) ? src : null;
  }
  function avatarHtml() {
    var src = photoSrc();
    if (src) return '<img class="pf-photo" src="' + src + '" alt="" width="72" height="72">';
    if (P.initials) return '<span class="pf-ini" aria-hidden="true">' + esc(P.initials) + '</span>';
    return ICON;
  }
  function section(heading: string, inner: string) {
    return '<section class="pf-sec"><h3 class="pf-h">' + esc(heading) + '</h3>' + inner + '</section>';
  }
  function note(text: string, cls?: string) {
    return '<p class="pf-note' + (cls ? ' ' + cls : '') + '">' + esc(text) + '</p>';
  }
  function stat(label: string, value: string, unit?: string, sub?: string) {
    return '<div class="pf-stat"><span class="pf-lbl">' + esc(label) + '</span><span class="pf-num"><b class="pf-val">' + esc(value) + '</b>' +
      (unit ? '<small>' + esc(unit) + '</small>' : '') + '</span>' + (sub ? '<small class="pf-sub">' + esc(sub) + '</small>' : '') + '</div>';
  }

  function headHtml() {
    var meta = [];
    var age = ageOn(P.birthdate, HC.todayIso());
    if (age != null) meta.push(format(T.age, { n: age }));
    if (P.location) meta.push(P.location);
    return '<div class="pf-id"><span class="pf-avatar">' + avatarHtml() + '</span><div class="pf-who">' +
      (P.name ? '<div class="pf-name">' + esc(P.name) + '</div>' : '') +
      (meta.length ? '<div class="pf-meta">' + esc(meta.join(' · ')) + '</div>' : '') + '</div>' + onbHtml() + '</div>';
  }

  function bodyHtml() {
    var B = T.body, out = [];
    if (fin(P.heightCm)) out.push(stat(B.height, HC.num(P.heightCm, 0), 'cm'));
    if (P.weight && fin(P.weight.kg)) out.push(stat(B.weight, HC.num(P.weight.kg, 1), 'kg', format(B.weighIn, { date: HC.fmtDate(P.weight.date) })));
    return section(B.heading, out.length ? '<div class="pf-stats">' + out.join('') + '</div>' : note(B.empty));
  }

  function gearItem(g: Gear, kind: string) {
    var G = T.gear, bits = [];
    if (g.detail) bits.push(g.detail);
    if (kind === 'bike' && g.frame && G.frames[g.frame]) bits.push(G.frames[g.frame]);
    if (kind === 'bike' && fin(g.weightKg)) bits.push(format(G.weightKg, { value: HC.num(g.weightKg, 1) }));
    return '<li class="pf-item"><div class="pf-item-main"><span class="pf-item-name">' + esc(g.name) + '</span>' +
      (g.primary && !g.retired ? '<span class="pf-badge">' + esc(G.primary) + '</span>' : '') +
      (bits.length ? '<small class="pf-item-sub">' + esc(bits.join(' · ')) + '</small>' : '') +
      (g.replace ? '<small class="pf-hint">' + esc(G.replace) + '</small>' : '') + '</div>' +
      (fin(g.km) ? '<span class="pf-num"><b class="pf-km">' + esc(HC.num(g.km, 1)) + '</b><small>km</small></span>' : '') + '</li>';
  }
  function gearGroup(title: string, items: Gear[], kind: string) {
    if (!items.length) return '';
    var active = items.filter(function (g) { return !g.retired; });
    var retired = items.filter(function (g) { return g.retired; });
    var li = function (arr: Gear[]) { return arr.map(function (g) { return gearItem(g, kind); }).join(''); };
    return '<h4 class="pf-sub-h">' + esc(title) + '</h4>' +
      (active.length ? '<ul class="pf-list">' + li(active) + '</ul>' : '') +
      (retired.length ? '<details class="pf-retired"><summary>' + esc(format(T.gear.retired, { n: retired.length })) + '</summary><ul class="pf-list">' + li(retired) + '</ul></details>' : '');
  }
  // Strava connected = a snapshot that was really fetched (a LOOP server writes an empty placeholder with
  // fetchedAt null before Strava is ever set up) or one that carries gear: without it no copy names Strava
  function stravaOn() {
    return Boolean(P.strava && (P.stravaAsOf || list(P.bikes).length || list(P.shoes).length || P.gearScopeMissing));
  }
  function gearHtml() {
    var G = T.gear, bikes = list(P.bikes), shoes = list(P.shoes);
    if (!stravaOn() && !bikes.length && !shoes.length) return '';
    var inner = gearGroup(G.bikes, bikes, 'bike') + gearGroup(G.shoes, shoes, 'shoe');
    if (P.gearScopeMissing) inner += note(G.scopeMissing, 'pf-note-warn');
    else if (!inner) inner = note(G.none);
    return section(G.heading, inner);
  }

  // Device manuals (profile.json devices[].manual): the LAN page serves them as /manuales/<file>.pdf
  // (loop-web, refresh.sh publishes them). The link ships `hidden` and is revealed only once a HEAD of
  // the file answers 200 with a PDF, so the claude.ai artifact, file:// and the example build (no such
  // file, or an HTML fallback page) never show it. One probe per file per page load.
  var MANUAL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf$/;
  // kept apart from the markup so the built page holds no literal root-relative href (output guard)
  var MANUAL_BASE = '/manuales/';
  var PROBE_MS = 10000; // the manual HEAD probe: a hung server counts as no manual
  var manualState: Record<string, string> = {};
  function manualFile(d: Device | null | undefined) {
    var f = d && d.manual;
    return typeof f === 'string' && MANUAL_RE.test(f) && f.indexOf('..') < 0 ? f : null;
  }
  function revealManual(file: string) {
    var links = document.querySelectorAll ? document.querySelectorAll('a.pf-manual') : [];
    for (var i = 0; i < links.length; i++) {
      if (links[i].getAttribute('data-manual') === file) links[i].removeAttribute('hidden');
    }
  }
  function probeManuals(devs: Device[]) {
    if (typeof fetch !== 'function' || !HC.lan()) return;
    devs.forEach(function (d) {
      const file = manualFile(d);
      if (!file || manualState[file]) return;
      manualState[file] = 'pending';
      try {
        HC.fetchTimeout(MANUAL_BASE + encodeURIComponent(file), { method: 'HEAD', cache: 'no-store' }, PROBE_MS).then(function (res: Response | null) {
          var type = res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
          manualState[file] = res && res.status === 200 && /^application\/pdf\b/i.test(type) ? 'ok' : 'no';
          if (manualState[file] === 'ok') revealManual(file);
        }, function () { manualState[file] = 'no'; });
      } catch (e) {
        manualState[file] = 'no';
      }
    });
  }
  function manualHtml(d: Device) {
    var file = manualFile(d);
    if (!file) return '';
    return '<a class="pf-manual" href="' + MANUAL_BASE + esc(encodeURIComponent(file)) + '" target="_blank" rel="noopener" data-manual="' + esc(file) + '"' +
      ' aria-label="' + esc(format(T.devices.manualLabel, { name: d.name })) + '"' + (manualState[file] === 'ok' ? '' : ' hidden') + '>' + esc(T.devices.manual) + '</a>';
  }
  function deviceHtml(d: Device) {
    var D = T.devices, bits = [D.types[d.type] || D.types.other];
    if (d.since) bits.push(format(D.since, { month: HC.fmtMonth(d.since + '-01') }));
    if (d.source === 'strava') bits.push(D.fromStrava);
    var usage = fin(d.count) && d.count > 0 ? format(HC.isoDate(d.lastUsed) ? D.usage : D.usageNoDate, { n: d.count, date: HC.fmtDate(d.lastUsed) }) : '';
    return '<li class="pf-item"><div class="pf-item-main"><span class="pf-item-name">' + esc(d.name) + '</span>' +
      '<small class="pf-item-sub">' + esc(bits.join(' · ')) + '</small>' +
      (usage ? '<small class="pf-item-sub">' + esc(usage) + '</small>' : '') + '</div>' + manualHtml(d) + '</li>';
  }
  function devicesHtml() {
    var devs = list(P.devices);
    probeManuals(devs);
    return section(T.devices.heading, devs.length ? '<ul class="pf-list">' + devs.map(deviceHtml).join('') + '</ul>' : note(T.devices.none));
  }

  // supplements (profile.json): name, dose and the meal they go with; no macros, no advice
  function supplementsHtml() {
    var S = T.supplements, items = list(P.supplements);
    if (!items.length) return '';
    return section(S.heading, '<ul class="pf-list">' + items.map(function (s) {
      var bits = [];
      if (s.dose) bits.push(s.dose);
      if (S.meals[s.meal]) bits.push(S.meals[s.meal]);
      return '<li class="pf-item"><div class="pf-item-main"><span class="pf-item-name">' + esc(s.name) + '</span>' +
        (bits.length ? '<small class="pf-item-sub">' + esc(bits.join(' · ')) + '</small>' : '') + '</div></li>';
    }).join('') + '</ul>');
  }

  // events (profile.json): upcoming soonest first with the days left on the viewer's clock (nothing
  // time-based is baked); past ones folded, newest first
  function eventItem(e: ProfileEvent, when: string) {
    var E = T.events, bits = [E.types[e.type] || E.types.other, HC.fmtDate(e.date)];
    if (e.location) bits.push(e.location);
    return '<li class="pf-item"><div class="pf-item-main"><span class="pf-item-name">' + esc(e.name) + '</span>' +
      '<small class="pf-item-sub">' + esc(bits.join(' · ')) + '</small></div>' +
      (when ? '<span class="pf-ev-left">' + esc(when) + '</span>' : '') + '</li>';
  }
  function eventsHtml() {
    var E = T.events, items = list(P.events), up: { e: ProfileEvent; left: number }[] = [], past: ProfileEvent[] = [];
    if (!items.length) return '';
    items.forEach(function (e: ProfileEvent) {
      var ago = HC.daysOld(e.date);
      if (ago == null) return;
      if (ago <= 0) up.push({ e: e, left: -ago });
      else past.push(e);
    });
    var when = function (n: number) { return n === 0 ? E.today : n === 1 ? E.tomorrow : format(E.inDays, { n: n }); };
    var inner = up.length
      ? '<ul class="pf-list">' + up.map(function (x) { return eventItem(x.e, when(x.left)); }).join('') + '</ul>'
      : note(E.none);
    if (past.length) {
      inner += '<details class="pf-retired pf-ev-past"><summary>' + esc(format(E.past, { n: past.length })) + '</summary><ul class="pf-list">' +
        past.reverse().map(function (e) { return eventItem(e, ''); }).join('') + '</ul></details>';
    }
    return section(E.heading, inner);
  }

  // the account (only with a login on the server and a session open: client/signin.ts, window.HCAuth). Open mode,
  // an older server, a file:// page and the example build have no HCAuth session, so nothing is drawn there.
  function auth() {
    var a = window.HCAuth;
    return a && typeof a.state === 'function' ? a : null;
  }
  function accountHtml() {
    var a = auth(), A = T.account, s = a ? a.state() : null;
    if (!a || !A || !s || s.status !== 'signedin' || !s.username) return '';
    lastAuth = authKey(s);
    // viewing somebody (the coach view): the consent and the admin's tools belong to the signed-in person, not to this page
    var own = !s.viewing;
    return section(A.heading, '<div class="pf-row"><span class="pf-lbl">' + esc(format(A.signedInAs, { name: s.username })) + '</span>' +
      '<button type="button" class="food-btn food-btn-ghost pf-signout" id="pf-signout" data-pf-signout="">' + esc(A.signOut) + '</button></div>' +
      '<p class="pf-note pf-status" id="pf-signout-msg" role="status" aria-live="polite"></p>' +
      (own ? '<div class="pf-row pf-row-mid"><span class="pf-lbl">' + esc(A.share) + '</span>' + HC.switchBtn(s.sharing, A.share, ' data-pf-share=""') + '</div>' +
        '<p class="pf-note">' + esc(A.shareHint) + '</p><p class="pf-note pf-status" id="pf-share-msg" role="status" aria-live="polite"></p>' : '') +
      (own && s.admin ? '<div class="pf-row"><span class="pf-lbl">' + esc(A.people) + '</span>' +
        '<button type="button" class="food-btn food-btn-ghost" data-pp-sheet="">' + esc(A.peopleOpen) + '</button></div>' : ''));
  }
  // what a drawn Account section depends on: a change of any of it redraws an open profile sheet (the sharing
  // switch is not in it: it updates itself in place)
  var lastAuth = '';
  function authKey(s: { status?: string; username?: string | null; admin?: boolean; viewing?: string | null } | null | undefined) {
    return s ? [s.status, s.username || '', s.admin ? 1 : 0, s.viewing || ''].join('\u0000') : '';
  }
  // the sharing switch: the person's own consent to be viewed by the admin
  function toggleShare(btn: Element) {
    var a = auth(), G = T.goal, b = btn as HTMLButtonElement;
    if (!a || typeof a.setSharing !== 'function' || b.disabled) return;
    var next = b.getAttribute('aria-checked') !== 'true';
    b.disabled = true;
    setText('pf-share-msg', G.saving);
    a.setSharing(next).then(function (on) {
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      setText('pf-share-msg', G.saved);
    }, function (e: { code?: string } | null) {
      setText('pf-share-msg', format(G.failed, { reason: G.reasons[(e && e.code) as keyof typeof G.reasons] || G.reasons.generic }));
    }).then(function () { b.disabled = false; });
  }
  function signOut() {
    var a = auth(), A = T.account, btn = el('pf-signout') as HTMLButtonElement | null;
    if (!a || !A || (btn && btn.disabled)) return;
    if (btn) btn.disabled = true;
    setText('pf-signout-msg', A.signingOut);
    // success: the session check answers signed out and the sign-in sheet opens (client/signin.ts)
    a.signOut().catch(function () {
      if (btn) btn.disabled = false;
      setText('pf-signout-msg', A.failed);
    });
  }
  if (document.addEventListener) {
    document.addEventListener('click', function (e) {
      var t = (e && e.target) as Element | null;
      var hit = t && t.closest ? t.closest('[data-pf-signout]') : null;
      if (hit) { signOut(); return; }
      var share = t && t.closest ? t.closest('[data-pf-share]') : null;
      if (share) toggleShare(share);
    });
  }
  // a profile sheet drawn before the session answer (a #profile link) gets its account section when it arrives
  var AU = auth();
  if (AU && typeof AU.onChange === 'function') {
    lastAuth = authKey(AU.state());
    AU.onChange(function (s) {
      // only what the section shows (who, admin, viewing) redraws it: a sharing change is saved in place
      if (authKey(s) === lastAuth) return;
      lastAuth = authKey(s);
      var D = window.HCDetail, open = D && typeof D.state === 'function' ? D.state() : null;
      if (open && open.key === 'profile') D.open('profile', null, {});
    });
  }

  function stravaHtml() {
    var S = T.strava, out = [];
    if (P.focus && S.focusValues[P.focus]) out.push('<div class="pf-row"><span class="pf-lbl">' + esc(S.focus) + '</span><b class="pf-row-val">' + esc(S.focusValues[P.focus]) + '</b></div>');
    if (P.stravaAsOf) out.push(note(format(S.asOf, { date: HC.fmtDate(P.stravaAsOf) })));
    return out.length ? section(S.heading, out.join('')) : '';
  }

  // the plan's goal: owned by client/nutri-day.ts (window.HCNutri); a ready-made description per option
  function nutri() {
    var n = window.HCNutri;
    return n && typeof n.setGoal === 'function' && typeof n.state === 'function' ? n : null;
  }
  function goalDesc(o: GoalOption) {
    var G = T.goal;
    if (o.goal === 'maintain') return G.maintain;
    if (!fin(o.kcal) || o.kcal === 0) return G.same;
    var kcal = (o.kcal < 0 ? '\u2212' : '+') + HC.num(Math.abs(o.kcal), 0);
    var key = ((o.kcal < 0 ? 'deficit' : 'surplus') + (o.bikeKept ? 'BikeKept' : '')) as 'deficit' | 'surplus' | 'deficitBikeKept' | 'surplusBikeKept';
    return format(G[key], { kcal: kcal });
  }
  // the server-side settings (client/settings.ts), only once the LAN API answered
  function settings() {
    var st = window.HCSettings;
    return st && typeof st.ready === 'function' && st.ready() ? st : null;
  }
  function targetHtml(st: NonNullable<Window['HCSettings']>) {
    var G = T.goal, L = st.limits(), v = st.targetWeight();
    return '<div class="food-field pf-target"><label class="food-lbl" for="pf-target">' + esc(G.target) + '</label>' +
      '<div class="food-in-wrap"><input class="food-in" id="pf-target" type="text" inputmode="decimal" autocomplete="off" value="' +
      (fin(v) ? esc(HC.numInput(v, 1)) : '') + '" aria-describedby="pf-target-hint pf-target-err"><span class="food-suffix" aria-hidden="true">kg</span></div>' +
      '<small class="pf-goal-desc" id="pf-target-hint">' + esc(format(G.targetHint, { min: L.min, max: L.max })) + '</small>' +
      '<small class="food-err" id="pf-target-err"></small></div>';
  }
  function progressText() {
    var p = window.HCProgress;
    try { return p && typeof p.line === 'function' ? p.line() : ''; } catch (e) { return ''; }
  }
  function goalHtml() {
    var n = nutri(), G = T.goal;
    var opts = list(P.goals).filter(function (o) { return o && G.options[o.goal]; });
    if (!n || !opts.length) return '';
    var cur = n.state().goal, st = settings(), prog = progressText();
    return '<section class="pf-sec pf-goal-sec"><fieldset class="pf-goal" id="pf-goal"><legend class="pf-h">' + esc(G.heading) + '</legend>' +
      opts.map(function (o) {
        return '<label class="pf-goal-opt"><input type="radio" name="pf-goal" value="' + esc(o.goal) + '"' + (o.goal === cur ? ' checked' : '') + '>' +
          '<span class="pf-goal-txt"><b class="pf-goal-name">' + esc(G.options[o.goal]) + '</b><small class="pf-goal-desc">' + esc(goalDesc(o)) + '</small></span></label>';
      }).join('') + '</fieldset>' +
      (st ? targetHtml(st) + '<p class="pf-note pf-status" id="pf-goal-msg" role="status" aria-live="polite"></p>' : '') +
      (prog ? '<p class="pf-note pf-progress" id="pf-progress"><span class="pf-lbl">' + esc(G.progress) + '</span> <span id="pf-progress-txt">' + esc(prog) + '</span></p>' : '') +
      '</section>';
  }
  function el(id: string) {
    return document.getElementById ? document.getElementById(id) : null;
  }
  function setText(id: string, text: string) {
    var x = el(id);
    if (x) x.textContent = text;
  }
  // the one status line of the goal section: the last goal / target save
  function statusText(s: SettingsState) {
    var G = T.goal, last = s && s.last, pend = s && s.pending ? ' ' + G.pending : '';
    if (!last) return s && s.pending ? G.pending : '';
    if (last.status === 'saving') return G.saving;
    if (last.status === 'saved') return (last.what === 'goal' ? G.savedGoal : G.saved) + pend;
    return format(G.failed, { reason: G.reasons[last.code] || G.reasons.generic }) + pend;
  }
  function targetError(kind: string | null) {
    var input = el('pf-target'), G = T.goal, st = settings();
    var L = st ? st.limits() : { min: '', max: '' };
    setText('pf-target-err', kind ? format(G.targetErr[kind] || G.targetErr.number, { min: L.min, max: L.max }) : '');
    if (input && input.setAttribute) {
      if (kind) input.setAttribute('aria-invalid', 'true');
      else if (input.removeAttribute) input.removeAttribute('aria-invalid');
    }
  }
  if (document.addEventListener) {
    document.addEventListener('change', function (e) {
      const t = (e && e.target) as HTMLInputElement | null;
      if (!t) return;
      if (t.id === 'pf-target') {
        var st = settings();
        if (!st) return;
        var r = st.parseTarget(t.value);
        if (r.error) { targetError(r.error); return; }
        targetError(null);
        if (r.value === st.targetWeight()) return;
        st.saveTarget(r.value).catch(function () { /* the status line says why */ });
        return;
      }
      if (t.name === 'pf-lang') { saveLang(t.value); return; }
      if (t.name !== 'pf-goal') return;
      var n = nutri(), ok = list(P.goals).some(function (o) { return o && o.goal === t.value; });
      if (n && ok) n.setGoal(t.value);
    });
  }
  var ST = window.HCSettings;
  // whether the last render saw the server settings: a sheet a #profile link opens on load can render before
  // GET /settings answers, without the target field and the Language section; their arrival draws it again
  var drawnWithSettings = false;
  // a selector that finds the focused control again in the redrawn sheet: its id, or a radio's name + value
  function focusSelector(a: (Element & { id?: string; name?: string; value?: string | null }) | null) {
    if (!a || !a.closest || !a.closest('#detail')) return null;
    var esc1 = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape : function (v: string) { return String(v).replace(/["\\]/g, '\\$&'); };
    if (a.id) return '#' + esc1(a.id);
    if (a.name && a.value != null) return 'input[name="' + esc1(a.name) + '"][value="' + esc1(a.value) + '"]';
    return null;
  }
  function redrawIfEarly() {
    var D = window.HCDetail, open = D && typeof D.state === 'function' ? D.state() : null;
    if (drawnWithSettings || !settings() || !open || open.key !== 'profile') return;
    // reopening the open sheet re-renders it in place (no history entry: detail.ts only replaces the hash)
    var focus = focusSelector(document.activeElement);
    D.open('profile', null, focus ? { focus: focus } : {});
  }
  if (ST && typeof ST.onChange === 'function') {
    ST.onChange(function (s: SettingsState) {
      // first draw it again if it was drawn without the settings; the status lines below then go to the new sheet
      redrawIfEarly();
      if (s && s.last && s.last.what === 'locale') { setText('pf-lang-msg', langStatusText(s.last)); return; }
      setText('pf-goal-msg', statusText(s));
      var prog = progressText();
      if (prog) setText('pf-progress-txt', prog);
    });
  }

  // the page language (LAN page only): stored on the server, used by the next build
  var LANGS = ['es', 'en'];
  function pageLang() {
    return typeof LOCALE !== 'undefined' && LANGS.indexOf(LOCALE) >= 0 ? LOCALE : 'en';
  }
  function currentLang(st: NonNullable<Window['HCSettings']>) {
    var l = st && typeof st.locale === 'function' ? st.locale() : null;
    return LANGS.indexOf(l) >= 0 ? l : pageLang();
  }
  function langHtml() {
    var st = settings(), L = T.language;
    if (!st || !L || typeof st.saveLocale !== 'function') return '';
    var cur = currentLang(st);
    return '<section class="pf-sec pf-lang-sec"><fieldset class="pf-goal" id="pf-lang"><legend class="pf-h">' + esc(L.heading) + '</legend>' +
      LANGS.map(function (l) {
        return '<label class="pf-goal-opt"><input type="radio" name="pf-lang" value="' + l + '"' + (l === cur ? ' checked' : '') + '>' +
          '<span class="pf-goal-txt"><b class="pf-goal-name" lang="' + l + '">' + esc(L.options[l]) + '</b></span></label>';
      }).join('') + '</fieldset>' +
      '<small class="pf-goal-desc">' + esc(L.hint) + '</small>' +
      '<p class="pf-note pf-status" id="pf-lang-msg" role="status" aria-live="polite"></p></section>';
  }
  function langStatusText(last: SaveStatus) {
    var G = T.goal, L = T.language;
    if (last.status === 'saving') return G.saving;
    if (last.status === 'saved') return L.rebuilding;
    return format(G.failed, { reason: G.reasons[last.code] || G.reasons.generic });
  }
  function saveLang(v: string) {
    var st = settings();
    if (!st || typeof st.saveLocale !== 'function' || LANGS.indexOf(v) < 0 || v === currentLang(st)) return;
    Promise.resolve(st.saveLocale(v)).then(function () {
      // the normal refresh: the next build reads the new language (a hidden button = the hourly build picks it up)
      var b = el('sync-btn');
      if (b && !b.hidden && typeof b.click === 'function') b.click();
    }).catch(function () { /* the status line says why */ });
  }

  // the in-page onboarding's entry (client/onboarding.ts registers the view; LAN page only)
  // the in-page onboarding's opener: a short chip at the end of the header row (LAN page only: it saves to
  // the ingest service)
  function onbHtml() {
    var O = typeof I18N_ONB !== 'undefined' ? I18N_ONB : null, V = window.HCViews;
    if (!O || !V || !V.onboarding || !HC.lan()) return '';
    return '<button type="button" class="chip pf-edit" data-onb-open="">' + esc(O.edit) + '</button>';
  }
  /* ---------- People: the admin's user management (its own sheet, opened from the Account section) ----------
   * Everything goes through /api/admin/* (docs/lan-services.md -> Admin routes) with the X-HC-Admin header. A secret
   * (a password link, a machine token) is shown ONCE, from memory only (PS.secret), and dropped at the next action;
   * the fields that take a secret (client secret, Garmin key, Strava code) are cleared after every use and never
   * written back into the page. Nothing here touches storage. */
  type Person = { username: string; hasPassword?: boolean; admin?: boolean; sharing?: boolean; owner?: boolean; self?: boolean };
  type TokenRow = { id: number; label: string; created?: string; lastUsed?: string | null; revoked?: string | null };
  type Providers = { strava?: boolean; garmin?: boolean; garminExpires?: string | null };
  type ApiError = { code?: string } | null;
  var PS = {
    list: null as Person[] | null, listErr: '', open: null as string | null, busy: false,
    secret: null as { kind: 'link' | 'token'; value: string; note: string } | null,
    tokens: null as TokenRow[] | null, prov: null as Providers | null, stravaUrl: '', stravaId: '',
  };
  var adminApi = HC.jsonApi('/api/admin', 'X-HC-Admin', 15000);
  function PT() { return T.people; }
  function isAdmin() {
    var a = auth(), s = a ? a.state() : null;
    return Boolean(s && s.status === 'signedin' && s.admin && !s.viewing);
  }
  function errText(e: ApiError) {
    var errs = PT().errors as Record<string, string>;
    return e && e.code && Object.prototype.hasOwnProperty.call(errs, e.code) ? errs[e.code] : errs.generic;
  }
  function userPath(name: string, tail?: string) {
    return '/users/' + encodeURIComponent(name) + (tail || '');
  }
  function ppMsg(text: string) {
    setText('pp-msg', text);
  }
  function setHtml(id: string, html: string) {
    var x = el(id);
    if (x) x.innerHTML = html;
  }
  function field(id: string, label: string, extra: string, value?: string) {
    return '<div class="food-field"><label class="food-lbl" for="' + id + '">' + esc(label) + '</label>' +
      '<input class="food-in" id="' + id + '" ' + extra + ' autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"' +
      (value ? ' value="' + esc(value) + '"' : '') + '></div>';
  }
  function secretField(id: string, label: string) {
    return field(id, label, 'type="password"');
  }
  function btn(act: string, label: string, name?: string, cls?: string, type?: string) {
    return '<button type="' + (type || 'button') + '" class="food-btn ' + (cls || 'food-btn-ghost') + '" data-pp-act="' + act + '"' +
      (name != null ? ' data-name="' + esc(name) + '"' : '') + '>' + esc(label) + '</button>';
  }
  function form(name: string, inner: string) {
    return '<form data-pp-form="' + name + '" novalidate autocomplete="off">' + inner + '</form>';
  }
  function badges(p: Person) {
    var B = PT().badges, out: string[] = [];
    if (p.owner) out.push(B.owner);
    if (p.self) out.push(B.you);
    if (p.admin) out.push(B.admin);
    if (p.hasPassword === false) out.push(B.noPassword);
    if (p.sharing) out.push(B.shares);
    return out.map(function (b) { return '<span class="pf-badge">' + esc(b) + '</span>'; }).join('');
  }
  function listHtml() {
    var P2 = PT();
    if (PS.list == null) {
      return PS.listErr ? note(PS.listErr, 'pf-note-warn') + btn('reload', P2.retry) : note(P2.loading);
    }
    if (!PS.list.length) return note(P2.none);
    // the open person's panel sits right under THEIR row (#pp-panel: one slot, after the open row, else empty at the end)
    var slot = function (inner: string) { return '<li class="pp-slot"><div id="pp-panel">' + inner + '</div></li>'; };
    var open = PS.open, found = false;
    var rows = PS.list.map(function (p) {
      var on = open === p.username;
      if (on) found = true;
      return '<li class="pf-item' + (on ? ' pp-on' : '') + '"><div class="pf-item-main"><span class="pf-item-name">' + esc(p.username) + '</span>' + badges(p) + '</div>' +
        '<button type="button" class="food-btn food-btn-ghost" data-pp-act="manage" data-name="' + esc(p.username) + '"' +
        ' aria-expanded="' + (on ? 'true' : 'false') + '" aria-label="' + esc(format(on ? P2.closeOf : P2.manageOf, { name: p.username })) + '">' + esc(on ? P2.close : P2.manage) + '</button></li>' +
        (on ? slot(panelHtml()) : '');
    }).join('');
    return '<ul class="pf-list">' + rows + (found ? '' : slot('')) + '</ul>';
  }
  function dateOf(iso: string | null | undefined) {
    var d = HC.isoDate(typeof iso === 'string' ? iso.slice(0, 10) : null);
    return d ? HC.fmtDate(d) : '';
  }
  function secretHtml() {
    var S = PS.secret, P2 = PT();
    if (!S) return '';
    var label = S.kind === 'link' ? format(P2.linkLabel, { name: PS.open || '' }) : P2.tokenLabel;
    return '<div class="food-field"><label class="food-lbl" for="pp-secret">' + esc(label) + '</label>' +
      '<input class="food-in pp-secret" id="pp-secret" type="text" readonly autocomplete="off" spellcheck="false" value="' + esc(S.value) + '"></div>' +
      '<div class="food-btns">' + btn('copy', P2.copy) + '</div>' + note(S.note);
  }
  function tokensHtml(name: string) {
    var P2 = PT(), rows = PS.tokens;
    var inner = rows == null ? note(P2.loading) : !rows.length ? note(P2.tokensNone) : '<ul class="pf-list">' + rows.map(function (t) {
      var bits = [format(P2.tokenMeta, { created: dateOf(t.created) })];
      if (t.lastUsed) bits.push(format(P2.tokenUsed, { used: dateOf(t.lastUsed) }));
      return '<li class="pf-item"><div class="pf-item-main"><span class="pf-item-name">' + esc(t.label) + '</span>' +
        (t.revoked ? '<span class="pf-badge">' + esc(P2.tokenRevoked) + '</span>' : '') +
        '<small class="pf-item-sub">' + esc(bits.join(' · ')) + '</small></div>' +
        (t.revoked ? '' : '<button type="button" class="food-btn food-btn-ghost" data-pp-act="token-revoke" data-id="' + esc(String(t.id)) + '">' + esc(P2.tokenRevoke) + '</button>') + '</li>';
    }).join('') + '</ul>';
    return inner +
      form('token-add', field('pp-tlabel', P2.tokenName, 'type="text" maxlength="60"') + '<div class="food-btns">' + btn('token-add', P2.tokenAdd, name, 'food-btn-ghost', 'submit') + '</div>');
  }
  function providersHtml(name: string) {
    var P2 = PT(), pr = PS.prov;
    var st = function (on: boolean | undefined, extra?: string) {
      return note(pr == null ? P2.loading : (on ? P2.connected : P2.notConnected) + (on && extra ? ' · ' + extra : ''));
    };
    var until = pr && pr.garminExpires ? dateOf(pr.garminExpires) : '';
    var strava = '<h4 class="pf-sub-h">' + esc(P2.strava) + '</h4>' + st(pr ? pr.strava : false) +
      (pr && pr.strava ? '<div class="food-btns">' + btn('strava-remove', P2.remove, name, 'food-btn-warn') + '</div>' : '') +
      form('strava-url', field('pp-sid', P2.stravaId, 'type="text" inputmode="numeric"', PS.stravaId) + '<div class="food-btns">' + btn('strava-url', P2.stravaGet, name, 'food-btn-ghost', 'submit') + '</div>') +
      (PS.stravaUrl ? note(P2.stravaOpen) + '<p class="pf-note"><a class="cta" href="' + esc(PS.stravaUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(P2.stravaLink) + '</a></p>' +
        form('strava-save', secretField('pp-ssec', P2.stravaSecret) + field('pp-scode', P2.stravaCode, 'type="text"') +
          '<div class="food-btns">' + btn('strava-save', P2.stravaConnect, name, 'food-btn-ghost', 'submit') + '</div>') : '');
    var garmin = '<h4 class="pf-sub-h">' + esc(P2.garmin) + '</h4>' + st(pr ? pr.garmin : false, until ? format(P2.garminUntil, { date: until }) : '') +
      (pr && pr.garmin ? '<div class="food-btns">' + btn('garmin-remove', P2.remove, name, 'food-btn-warn') + '</div>' : '') +
      form('garmin-save', secretField('pp-gkey', P2.garminKey) + field('pp-gexp', P2.garminExpires, 'type="date"') +
        '<div class="food-btns">' + btn('garmin-save', P2.garminSave, name, 'food-btn-ghost', 'submit') + '</div>');
    return strava + garmin;
  }
  // one fold of the person's panel: closed until asked for, so the panel opens calm (the actions first, the rest by name)
  function fold(label: string, inner: string, cls?: string) {
    // .acc-body: the padded body of every fold in the page (tablas.css gives a bare <details> its card look)
    return '<details class="pf-retired pp-fold' + (cls ? ' ' + cls : '') + '"><summary>' + esc(label) + '</summary><div class="acc-body">' + inner + '</div></details>';
  }
  function panelHtml() {
    var P2 = PT(), name = PS.open, p = name && PS.list ? PS.list.filter(function (x) { return x.username === name; })[0] : null;
    if (!name || !p) return '';
    return '<div class="pp-panel" role="group" aria-label="' + esc(format(P2.manageOf, { name: name })) + '">' +
      '<div class="food-btns">' +
      (p.sharing && !p.self ? btn('view', P2.view, name, 'food-btn') : '') + btn('link', P2.link, name) + '</div>' +
      (p.sharing && !p.self ? note(P2.viewHint) : '') +
      '<div id="pp-secret-box">' + secretHtml() + '</div>' +
      fold(P2.rename, form('rename', field('pp-rename', P2.renameLabel, 'type="text"', name) + '<div class="food-btns">' + btn('rename', P2.rename, name, 'food-btn-ghost', 'submit') + '</div>')) +
      fold(P2.tokens, '<div id="pp-tokens">' + tokensHtml(name) + '</div>') +
      fold(P2.providers, '<div id="pp-prov">' + providersHtml(name) + '</div>') +
      (p.owner || p.self ? '' : fold(format(P2.deleteHead, { name: name }), note(P2.deleteHint) +
        form('delete', field('pp-confirm', P2.deleteLabel, 'type="text"') + '<div class="food-btns">' + btn('delete', P2.delete, name, 'food-btn-warn', 'submit') + '</div>'), 'pp-danger')) +
      '</div>';
  }
  function peopleBody() {
    var P2 = PT();
    if (!isAdmin()) return note(P2.denied);
    // two cards, as the profile's own sections: who has an account (each person's panel opens under their row), then adding one
    return '<section class="pf-sec"><h3 class="pf-h">' + esc(P2.list) + '</h3>' +
      '<p class="pf-note pf-status" id="pp-msg" role="status" aria-live="polite"></p><div id="pp-list">' + listHtml() + '</div></section>' +
      '<section class="pf-sec"><h3 class="pf-h">' + esc(P2.addLabel) + '</h3>' +
      form('add', field('pp-new', P2.addName, 'type="text"') + '<small class="pf-goal-desc">' + esc(P2.addHint) + '</small>' +
        '<div class="food-btns">' + btn('add', P2.add, undefined, 'food-btn', 'submit') + '</div>') + '</section>';
  }
  function drawList() { setHtml('pp-list', listHtml()); }
  function drawPanel() { setHtml('pp-panel', panelHtml()); }
  function loadList() {
    PS.listErr = '';
    adminApi('GET', '/users').then(function (d: { users?: Person[] }) {
      PS.list = Array.isArray(d && d.users) ? d.users! : [];
      if (PS.open && !PS.list.some(function (p) { return p.username === PS.open; })) PS.open = null;
      drawList();
      drawPanel();
    }, function (e: ApiError) {
      PS.list = null;
      PS.listErr = errText(e);
      drawList();
    });
  }
  function loadPerson(name: string) {
    PS.tokens = null;
    PS.prov = null;
    adminApi('GET', userPath(name, '/tokens')).then(function (d: { tokens?: TokenRow[] }) {
      if (PS.open !== name) return;
      PS.tokens = Array.isArray(d && d.tokens) ? d.tokens! : [];
      setHtml('pp-tokens', tokensHtml(name));
    }, function (e: ApiError) { if (PS.open === name) ppMsg(errText(e)); });
    adminApi('GET', userPath(name, '/providers')).then(function (d: Providers) {
      if (PS.open !== name) return;
      PS.prov = d || {};
      setHtml('pp-prov', providersHtml(name));
    }, function (e: ApiError) { if (PS.open === name) ppMsg(errText(e)); });
  }
  function openPerson(name: string | null) {
    PS.open = name;
    PS.secret = null;
    PS.stravaUrl = '';
    PS.stravaId = '';
    ppMsg('');
    // the list too: the panel's slot moves under the opened row and that row's button becomes its Close
    drawList();
    drawPanel();
    if (name) {
      loadPerson(name);
      var x = el('pp-panel');
      if (x && typeof x.scrollIntoView === 'function') x.scrollIntoView({ block: 'nearest' });
    }
  }
  // one request at a time: `go` runs it, `ok(result)` says what came of it; a failure is one readable line
  function run(go: () => Promise<any>, ok: (r: any) => void) {
    if (PS.busy) return;
    PS.busy = true;
    PS.secret = null;
    setHtml('pp-secret-box', '');
    ppMsg(PT().working);
    go().then(function (r) { PS.busy = false; ok(r); }, function (e: ApiError) { PS.busy = false; ppMsg(errText(e)); });
  }
  function val(id: string) {
    var x = el(id) as HTMLInputElement | null;
    return x ? String(x.value || '') : '';
  }
  // a secret field is emptied once it was used, whatever came of it
  function wipe(ids: string[]) {
    ids.forEach(function (id) { var x = el(id) as HTMLInputElement | null; if (x) x.value = ''; });
  }
  function showSecret(kind: 'link' | 'token', value: string, noteText: string) {
    PS.secret = { kind: kind, value: value, note: noteText };
    setHtml('pp-secret-box', secretHtml());
    var f = el('pp-secret') as HTMLInputElement | null;
    if (f && typeof f.focus === 'function') f.focus();
    if (f && typeof f.select === 'function') f.select();
  }
  function copySecret() {
    var f = el('pp-secret') as HTMLInputElement | null, P2 = PT();
    if (!f) return;
    var manual = function () {
      try { f!.focus(); f!.select(); ppMsg(document.execCommand && document.execCommand('copy') ? P2.copied : P2.copyManual); } catch (e) { ppMsg(P2.copyManual); }
    };
    var c = typeof navigator !== 'undefined' && navigator && navigator.clipboard;
    if (c && typeof c.writeText === 'function') c.writeText(f.value).then(function () { ppMsg(P2.copied); }, manual);
    else manual();
  }
  function addPerson() {
    var name = val('pp-new').trim();
    if (!name) return;
    run(function () { return adminApi('POST', '/users', { username: name }); }, function (r: { username?: string }) {
      var who = r && typeof r.username === 'string' ? r.username : name;
      wipe(['pp-new']);
      ppMsg(format(PT().added, { name: who }));
      PS.open = who;
      loadList();
      loadPerson(who);
    });
  }
  function passwordLink(name: string) {
    run(function () { return adminApi('POST', userPath(name, '/password-link')); }, function (r: { token?: string; expires?: string }) {
      ppMsg('');
      if (!r || typeof r.token !== 'string') { ppMsg(PT().errors.generic); return; }
      // the page's own address plus the fragment: a browser never sends a fragment to a server
      showSecret('link', location.origin + '/#set-password=' + r.token, format(PT().linkNote, { date: dateOf(r.expires) }));
    });
  }
  function rename(name: string) {
    var next = val('pp-rename').trim();
    if (!next || next === name) return;
    run(function () { return adminApi('PUT', userPath(name), { username: next }); }, function (r: { username?: string }) {
      var who = r && typeof r.username === 'string' ? r.username : next;
      PS.open = who;
      ppMsg(format(PT().renamed, { name: who }));
      loadList();
      loadPerson(who);
      // renaming yourself changes the name the session shows
      var a = auth();
      if (a && typeof a.check === 'function') a.check();
    });
  }
  function deletePerson(name: string) {
    run(function () { return adminApi('DELETE', userPath(name), { confirm: val('pp-confirm') }); }, function (r: { manual?: string[] }) {
      var manual = r && Array.isArray(r.manual) ? r.manual : [];
      PS.open = null;
      loadList();
      ppMsg(format(PT().deleted, { name: name }) + (manual.length ? ' ' + format(PT().manual, { list: manual.join(', ') }) : ''));
    });
  }
  function addToken(name: string) {
    var label = val('pp-tlabel').trim();
    run(function () { return adminApi('POST', userPath(name, '/tokens'), { label: label }); }, function (r: { token?: string }) {
      ppMsg('');
      loadPerson(name);
      if (r && typeof r.token === 'string') showSecret('token', r.token, PT().tokenNote);
    });
  }
  function revokeToken(id: string) {
    var name = PS.open;
    if (!name || !/^[1-9][0-9]{0,15}$/.test(id)) return;
    run(function () { return adminApi('DELETE', '/tokens/' + id); }, function () {
      ppMsg(PT().tokenRevokedMsg);
      loadPerson(name!);
    });
  }
  function stravaUrl() {
    var id = val('pp-sid').trim();
    run(function () { return adminApi('POST', '/strava/authorize-url', { clientId: id }); }, function (r: { url?: string }) {
      PS.stravaId = id;
      // only an https address is ever put into a link
      PS.stravaUrl = r && typeof r.url === 'string' && /^https:\/\//i.test(r.url) ? r.url : '';
      ppMsg(PS.stravaUrl ? '' : PT().errors.generic);
      if (PS.open) setHtml('pp-prov', providersHtml(PS.open));
    });
  }
  function stravaSave(name: string) {
    var body = { clientId: PS.stravaId || val('pp-sid').trim(), clientSecret: val('pp-ssec'), code: val('pp-scode').trim() };
    wipe(['pp-ssec', 'pp-scode']);
    run(function () { return adminApi('PUT', userPath(name, '/strava'), body); }, function () {
      body.clientSecret = '';
      PS.stravaUrl = '';
      PS.stravaId = '';
      ppMsg(PT().stravaDone);
      loadPerson(name);
    });
  }
  function providerRemove(name: string, which: 'strava' | 'garmin') {
    run(function () { return adminApi('DELETE', userPath(name, '/' + which)); }, function () {
      ppMsg(PT().removed);
      loadPerson(name);
    });
  }
  function garminSave(name: string) {
    var body = { apiKey: val('pp-gkey'), expires: val('pp-gexp').trim() };
    wipe(['pp-gkey']);
    run(function () { return adminApi('PUT', userPath(name, '/garmin'), body); }, function () {
      body.apiKey = '';
      ppMsg(PT().garminDone);
      loadPerson(name);
    });
  }
  function viewPerson(name: string) {
    var a = auth();
    if (!a || typeof a.view !== 'function') return;
    // success reloads the page (HCAuth.view): the next page is that person's
    run(function () { return a!.view(name); }, function () { /* the reload follows */ });
  }
  function onPeopleClick(t: Element) {
    var open = t.closest('[data-pp-sheet]');
    if (open) {
      var D = window.HCDetail;
      if (isAdmin() && D && typeof D.open === 'function') D.open('people', null, {});
      return;
    }
    var b = t.closest('[data-pp-act]');
    if (!b) return;
    var act = b.getAttribute('data-pp-act'), name = b.getAttribute('data-name') || '';
    if (act === 'manage') openPerson(PS.open === name ? null : name);
    else if (act === 'close') openPerson(null);
    else if (act === 'reload') { PS.listErr = ''; drawList(); loadList(); }
    else if (act === 'view') viewPerson(name);
    else if (act === 'link') passwordLink(name);
    else if (act === 'copy') copySecret();
    else if (act === 'token-revoke') revokeToken(b.getAttribute('data-id') || '');
    else if (act === 'strava-remove') providerRemove(name, 'strava');
    else if (act === 'garmin-remove') providerRemove(name, 'garmin');
  }
  // a form's submit button (Enter in a field included): the form names the action; its person is the open panel's
  function onPeopleSubmit(f: Element) {
    var which = f.getAttribute('data-pp-form'), name = PS.open || '';
    if (which === 'add') addPerson();
    else if (!name) return;
    else if (which === 'rename') rename(name);
    else if (which === 'delete') deletePerson(name);
    else if (which === 'token-add') addToken(name);
    else if (which === 'strava-url') stravaUrl();
    else if (which === 'strava-save') stravaSave(name);
    else if (which === 'garmin-save') garminSave(name);
  }
  if (document.addEventListener) {
    document.addEventListener('click', function (e) {
      var t = (e && e.target) as Element | null;
      if (t && typeof t.closest === 'function') onPeopleClick(t);
    });
    document.addEventListener('submit', function (e) {
      var t = (e && e.target) as Element | null;
      var f = t && t.closest ? t.closest('[data-pp-form]') : null;
      if (!f) return;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      onPeopleSubmit(f);
    });
  }
  function peopleRender() {
    // a fresh draw of the sheet starts from nothing shown: the list is asked again, no secret lingers
    PS.secret = null;
    PS.stravaUrl = '';
    if (isAdmin()) loadList();
    return { head: '', body: peopleBody() };
  }
  HC.registerView('people', { title: function () { return PT().title; }, render: peopleRender });

  function render() {
    drawnWithSettings = !!settings();
    if (!P.hasData) return { head: headHtml(), body: goalHtml() + langHtml() + note(T.onboarding, 'pf-onboard') + accountHtml() };
    return { head: headHtml(), body: goalHtml() + langHtml() + eventsHtml() + bodyHtml() + gearHtml() + devicesHtml() + supplementsHtml() + stravaHtml() + accountHtml() + note(stravaOn() ? T.note : T.noteNoStrava, 'pf-foot') };
  }

  HC.registerView('profile', { title: function () { return T.title; }, render: render });
  window.HCProfile = { ageOn: ageOn, render: render };
})();

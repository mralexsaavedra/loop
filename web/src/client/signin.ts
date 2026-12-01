/* Sign-in sheet + session state (window.HCAuth): the page side of LOOP's own login (docs/lan-services.md →
 * Login, services/loop-ingest/src/auth-routes.js). Every call goes through HC.jsonApi (util.ts) with the
 * `X-HC-Auth: 1` header, under /api/auth/:
 *   GET  /session  200 {open: true}  open single-user mode: no login exists, the page works as ever -> 'open'
 *                  200 {open: false, username}  a session -> 'signedin'
 *                  401  no session -> 'signedout' and the sheet opens
 *   POST /login    {username, password} -> 200 {username} + the session cookie (HttpOnly: this script never sees it);
 *                  401 invalid_credentials / 429 rate_limited / 400
 *   POST /logout   204
 *   POST /password {token, password}  204: the set-password form below (a one-time link from an admin)
 *   POST /sharing {sharing}  200 {sharing}: this person's consent to be viewed by the admin (profile sheet switch)
 *   POST /view {username}  200 {viewing}, POST /unview  204: the admin's coach view (a reload follows: the HTML belongs
 *                  to the viewed person)
 * The session answer also carries {admin, sharing, viewing} (docs/lan-services.md -> Coach view); an older server that
 * omits them means false / false / null.
 * Anything else (404 from a server that predates /auth, 5xx, no answer, a body that is neither shape) is 'unknown':
 * no sheet, no change, the page exactly as without this script. A page opened from a file (HC.lan() false), the
 * example / demo build and a browser without fetch never ask anything.
 *
 * The sheet opens when the session check answers 401 at load, and whenever any /api/ call answers 401
 * unauthenticated later (the session expired): util.ts tells its HC.onUnauthenticated listeners from the ONE
 * fetch wrapper, so food, journal, settings, sync and freshness are all covered. While signed out the sheet cannot
 * be dismissed (no close control, no Escape or scrim handling, the page and the detail sheet behind are `inert`).
 * A successful sign-in reloads the page, which then loads its live data exactly as a normal load does. The
 * password only ever lives in the field and one local variable: it is cleared from the field on submit, never put
 * in storage, the state or a global.
 *
 * Set-password mode: when the address fragment is `#set-password=<token>` (`hcp_` + 43 base64url characters) the
 * sheet / sign-in page shows a "choose your password" form instead of the sign-in form (two fields, 12 to 256
 * characters, both equal, checked here; one show / hide control). On 204 the fragment is removed and the normal form
 * shows with "Password set. Sign in.". The token lives in one local variable: never logged, stored or sent anywhere
 * but that one POST body.
 *
 * Coach view: while the session views somebody (`viewing`) a banner "Viewing {name} · read-only" with a "Back to my
 * page" button is fixed at the top (its height is reserved by profile.css), and any /api/ `403 read_only` (HC.onReadOnly,
 * util.ts) shows a short notice instead of a generic failure.
 *
 * window.HCAuth = { state() -> {status: 'unknown' | 'open' | 'signedin' | 'signedout', username, admin, sharing,
 *   viewing}, check(), signOut() (rejects when the server did not answer), onChange(fn), setSharing(on), view(name),
 *   unview() (view / unview reload the page on success; all three reject on failure) }. The profile sheet
 *   (client/profile.ts) shows "Sign out" only while status is 'signedin'. Copy: I18N_SIGNIN (i18n/signin-templates.mjs).
 * Module script (bundled into the page, docs/plan-page.md → Module scripts); reads window.HC (util.ts).
 */
import type { PageGlobals } from './page-globals';

declare const HC: PageGlobals['HC'];
declare const I18N_SIGNIN: PageGlobals['I18N_SIGNIN'] | undefined;

type Status = 'unknown' | 'open' | 'signedin' | 'signedout';
type AuthState = { status: Status; username: string | null; admin: boolean; sharing: boolean; viewing: string | null };
type Flags = { admin?: boolean; sharing?: boolean; viewing?: string | null };

(function () {
  if (typeof window === 'undefined' || typeof fetch !== 'function' || typeof I18N_SIGNIN === 'undefined' || !I18N_SIGNIN || !HC.lan()) return;
  var T = I18N_SIGNIN, esc = HC.esc;
  // a one-time password link token (services/loop-ingest/src/password-links.js: `hcp_` + 32 random bytes, base64url)
  var TOKEN_RE = /^hcp_[A-Za-z0-9_-]{43}$/;
  var api = HC.jsonApi('/api/auth', 'X-HC-Auth', 10000);
  var status: Status = 'unknown', username: string | null = null;
  var admin = false, sharing = false, viewing: string | null = null;
  // the set-password link's token, read from the address once (never logged, stored or put in another URL)
  var pwToken: string | null = readToken();
  var done = false; // "Password set. Sign in." shows above the sign-in form
  var listeners: Array<(s: AuthState) => void> = [];
  var sheet: HTMLElement | null = null;
  var busy = false;

  function readToken(): string | null {
    var h = typeof location !== 'undefined' && location && typeof location.hash === 'string' ? location.hash : '';
    var m = /^#set-password=(.+)$/.exec(h);
    return m && TOKEN_RE.test(m[1]) ? m[1] : null;
  }
  function snapshot(): AuthState {
    return { status: status, username: username, admin: admin, sharing: sharing, viewing: viewing };
  }
  function key(): string {
    return [status, username, admin, sharing, viewing].join('\u0000');
  }
  function notify() {
    listeners.slice().forEach(function (fn) {
      try { fn(snapshot()); } catch (e) { /* a listener never breaks the others */ }
    });
  }
  function set(next: Status, name?: string | null, flags?: Flags) {
    var before = key(), on = next === 'signedin', f = flags || {};
    status = next;
    username = on ? name || null : null;
    admin = on && f.admin === true;
    sharing = on && f.sharing === true;
    viewing = on && typeof f.viewing === 'string' && f.viewing ? f.viewing : null;
    if (next === 'signedout') showSheet();
    drawBanner();
    if (key() !== before) notify();
  }

  function brand(): string {
    // the brand mark is the favicon's three arcs (sleep, recovery, strain), coloured by the tokens in profile.css
    var arc = function (cls: string, turn: string) {
      return '<circle class="' + cls + '" cx="50" cy="50" r="43" fill="none" stroke-width="12" stroke-linecap="round" stroke-dasharray="73.059 197.118" transform="rotate(' + turn + ' 50 50)"/>';
    };
    return '<div class="signin-brand" aria-hidden="true"><svg class="signin-ring" viewBox="0 0 100 100" focusable="false">' +
      arc('signin-arc-sleep', '-78.674') + arc('signin-arc-recovery', '41.326') + arc('signin-arc-strain', '161.326') +
      '</svg><span class="signin-word">LOOP</span></div>';
  }
  function eye(controls: string): string {
    return '<button type="button" class="signin-eye" id="signin-eye" aria-pressed="false" aria-controls="' + controls + '">' + esc(T.show) + '</button>';
  }
  function markup(): string {
    if (pwToken) return setPasswordMarkup();
    return '<div class="dt-panel signin-panel">' +
      '<form id="signin-form" class="signin-form" method="post" autocomplete="on" novalidate>' + brand() +
      '<h2 class="sh-title signin-title" id="signin-title">' + esc(T.title) + '</h2>' +
      (done ? '<p class="signin-intro" role="status">' + esc(T.setPassword.done) + '</p>' : '') +
      '<p class="signin-intro">' + esc(T.intro) + '</p>' +
      '<div class="food-field"><label class="food-lbl" for="signin-user">' + esc(T.username) + '</label>' +
      '<input class="food-in" id="signin-user" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></div>' +
      '<div class="food-field"><label class="food-lbl" for="signin-pass">' + esc(T.password) + '</label>' +
      '<div class="signin-pass"><input class="food-in" id="signin-pass" name="password" type="password" autocomplete="current-password" required>' +
      eye('signin-pass') + '</div></div>' +
      '<small class="food-err signin-err" id="signin-err" role="alert"></small>' +
      '<div class="signin-go"><button type="submit" class="save-btn" id="signin-go">' + esc(T.submit) + '</button></div>' +
      '<p class="signin-foot">' + esc(T.help) + '</p></form></div>';
  }
  // the "choose your password" form of a one-time link (#set-password=<token>)
  function setPasswordMarkup(): string {
    var P = T.setPassword;
    return '<div class="dt-panel signin-panel">' +
      '<form id="signin-setpw" class="signin-form" method="post" autocomplete="off" novalidate>' + brand() +
      '<h2 class="sh-title signin-title" id="signin-title">' + esc(P.title) + '</h2>' +
      '<p class="signin-intro">' + esc(P.intro) + '</p>' +
      '<div class="food-field"><label class="food-lbl" for="signin-new">' + esc(P.password) + '</label>' +
      '<div class="signin-pass"><input class="food-in" id="signin-new" name="new-password" type="password" autocomplete="new-password" required>' +
      eye('signin-new signin-again') + '</div></div>' +
      '<div class="food-field"><label class="food-lbl" for="signin-again">' + esc(P.repeat) + '</label>' +
      '<input class="food-in" id="signin-again" name="new-password-again" type="password" autocomplete="new-password" required></div>' +
      '<small class="food-err signin-err" id="signin-err" role="alert"></small>' +
      '<div class="signin-go"><button type="submit" class="save-btn" id="signin-go">' + esc(P.submit) + '</button></div></form></div>';
  }
  // the page behind (and an open detail sheet) cannot be reached while the sheet is up
  function lockPage() {
    var wrap = document.querySelector ? document.querySelector('.wrap') : null;
    if (wrap) { wrap.setAttribute('inert', ''); wrap.setAttribute('aria-hidden', 'true'); }
    var detail = document.getElementById ? document.getElementById('detail') : null;
    if (detail) { detail.setAttribute('inert', ''); detail.setAttribute('aria-hidden', 'true'); }
    var root = document.documentElement;
    if (root && root.classList) root.classList.add('dt-lock');
  }
  function part(id: string) {
    return sheet!.querySelector('#' + id) as HTMLInputElement & HTMLButtonElement & HTMLElement;
  }
  function showSheet() {
    // already up (a later 401 while the person is typing): leave the focus and the fields alone
    if (sheet && !sheet.hidden) return;
    if (!sheet) {
      var el = document.createElement('div');
      el.id = 'signin';
      el.className = 'dt-sheet signin-sheet';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-labelledby', 'signin-title');
      sheet = el;
      draw();
      document.body.appendChild(el);
    }
    sheet.hidden = false;
    lockPage();
    focusFirst();
  }
  // (re)build the form in the sheet for the current mode and wire it
  function draw() {
    shown = false;
    sheet!.innerHTML = markup();
    if (pwToken) part('signin-setpw').addEventListener('submit', submitSetPassword);
    else part('signin-form').addEventListener('submit', submit);
    part('signin-eye').addEventListener('click', function () { reveal(!shown, true); });
  }
  function focusFirst() {
    var u = part(pwToken ? 'signin-new' : 'signin-user');
    if (u && typeof u.focus === 'function') u.focus();
  }
  // show or hide what is typed in the password field; the text and the focus stay where they are
  var shown = false;
  function reveal(on: boolean, refocus: boolean) {
    var pass = part(pwToken ? 'signin-new' : 'signin-pass'), btn = part('signin-eye');
    shown = on;
    pass.setAttribute('type', on ? 'text' : 'password');
    if (pwToken) part('signin-again').setAttribute('type', on ? 'text' : 'password');
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.textContent = on ? T.hide : T.show;
    if (refocus && typeof pass.focus === 'function') pass.focus();
  }
  function reason(e: { code?: string } | null): string {
    var code = e && e.code && Object.prototype.hasOwnProperty.call(T.errors, e.code) ? e.code : 'generic';
    return T.errors[code as keyof typeof T.errors];
  }
  function submit(ev: Event) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (busy) return;
    var user = part('signin-user'), pass = part('signin-pass'), err = part('signin-err'), go = part('signin-go');
    var name = String(user.value || ''), pw = String(pass.value || '');
    // a shown password is hidden again before anything else happens (and stays hidden on the next attempt)
    if (shown) reveal(false, false);
    pass.value = '';
    err.textContent = '';
    if (!name.trim() || !pw) {
      (name.trim() ? pass : user).focus();
      return;
    }
    busy = true;
    go.disabled = true;
    go.textContent = T.busy;
    api('POST', '/login', { username: name, password: pw }).then(function (d: { username?: string }) {
      busy = false;
      set('signedin', d && typeof d.username === 'string' ? d.username : name);
      // the simplest correct way to load the live data: a normal load, signed in
      if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
    }, function (e: { code?: string }) {
      busy = false;
      go.disabled = false;
      go.textContent = T.submit;
      err.textContent = reason(e);
      pass.focus();
    });
    pw = '';
  }

  function pwReason(e: { code?: string } | null): string {
    var errs = T.setPassword.errors;
    return errs[(e && e.code && Object.prototype.hasOwnProperty.call(errs, e.code) ? e.code : 'generic') as keyof typeof errs];
  }
  function submitSetPassword(ev: Event) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (busy || !pwToken) return;
    var a = part('signin-new'), b = part('signin-again'), err = part('signin-err'), go = part('signin-go');
    var pw = String(a.value || ''), again = String(b.value || '');
    err.textContent = '';
    // checked here before anything is sent: the text stays in the fields for the person to fix
    if (pw.length < 12 || pw.length > 256) { err.textContent = T.setPassword.errors.length; a.focus(); return; }
    if (pw !== again) { err.textContent = T.setPassword.errors.mismatch; b.focus(); return; }
    if (shown) reveal(false, false);
    a.value = '';
    b.value = '';
    busy = true;
    go.disabled = true;
    go.textContent = T.setPassword.busy;
    api('POST', '/password', { token: pwToken, password: pw }).then(function () {
      busy = false;
      // the link is spent: the fragment goes, the normal form shows
      pwToken = null;
      done = true;
      if (typeof history !== 'undefined' && history && typeof history.replaceState === 'function' && typeof location !== 'undefined') {
        history.replaceState(null, '', String(location.pathname || '/') + String(location.search || ''));
      }
      draw();
      focusFirst();
    }, function (e: { code?: string }) {
      busy = false;
      go.disabled = false;
      go.textContent = T.setPassword.submit;
      err.textContent = pwReason(e);
      a.focus();
    });
    pw = '';
    again = '';
  }

  /* ---------- the coach view: banner, notice ---------- */
  // the notice for a refused write replaces the banner's words for a few seconds (one bar, no second element)
  var banner: HTMLElement | null = null, drawn: string | null = null, noticeTimer: ReturnType<typeof setTimeout> | null = null;
  function bannerText(): string {
    return HC.format(T.coach.viewing, { name: viewing });
  }
  function drawBanner() {
    var root = document.documentElement;
    if (viewing === drawn) return;
    drawn = viewing;
    if (!viewing) {
      if (banner) {
        banner.hidden = true;
        if (banner.parentNode) banner.parentNode.removeChild(banner);
      }
      if (root && root.classList) root.classList.remove('coach-on');
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'hc-coach';
      banner.className = 'coach-bar';
      banner.setAttribute('role', 'region');
    }
    banner.setAttribute('aria-label', bannerText());
    banner.innerHTML = '<span class="coach-txt" id="coach-txt" role="status">' + esc(bannerText()) + '</span>' +
      '<button type="button" class="food-btn food-btn-ghost coach-back" id="coach-back">' + esc(T.coach.back) + '</button>';
    banner.hidden = false;
    // the first thing in the body: in flow (nothing is covered at rest) and sticky (profile.css)
    if (!banner.parentNode) {
      if (document.body.firstChild && typeof document.body.insertBefore === 'function') document.body.insertBefore(banner, document.body.firstChild);
      else document.body.appendChild(banner);
    }
    if (root && root.classList) root.classList.add('coach-on');
    banner.querySelector('#coach-back')!.addEventListener('click', function () {
      unview().catch(function () { showNotice(T.coach.backFailed); });
    });
  }
  function showNotice(text: string) {
    var txt = banner ? banner.querySelector('#coach-txt') : null;
    if (!txt) return;
    txt.textContent = text;
    if (noticeTimer != null) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () { if (viewing) txt!.textContent = bannerText(); }, 5000);
  }
  function readOnlyNotice() {
    // a refused write while the page does not know it is a view (the session changed elsewhere): ask once, the banner follows
    if (!viewing) { check().then(function (s) { if (s.viewing) readOnlyNotice(); }); return; }
    showNotice(HC.format(T.coach.readOnly, { name: viewing }));
  }

  function check(): Promise<AuthState> {
    return api('GET', '/session').then(function (d: { open?: unknown; username?: unknown; admin?: unknown; sharing?: unknown; viewing?: unknown }) {
      if (d && d.open === true) set('open');
      else if (d && d.open === false && typeof d.username === 'string') {
        set('signedin', d.username, { admin: d.admin === true, sharing: d.sharing === true, viewing: typeof d.viewing === 'string' ? d.viewing : null });
        reconcileView(viewing);
      } else set('unknown');
      return snapshot();
    }, function (e: { status?: number }) {
      // only a 401 means "log in"; a 404 (a server without /auth), a 5xx or no answer is not a login screen
      if (e && e.status === 401) { set('signedout'); setViewFlag(null); }
      else set('unknown');
      return snapshot();
    });
  }
  function signOut(): Promise<void> {
    return api('POST', '/logout').then(function () { set('signedout'); });
  }
  // the person's own consent to be viewed by the admin; resolves the saved value
  function setSharing(on: boolean): Promise<boolean> {
    return api('POST', '/sharing', { sharing: Boolean(on) }).then(function (d: { sharing?: unknown }) {
      sharing = d && typeof d.sharing === 'boolean' ? d.sharing : Boolean(on);
      notify();
      return sharing;
    });
  }
  function reload() {
    if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
  }
  /* WHOSE page this tab has loaded, for the scripts that run before the session answer: sessionStorage `hc.viewing` holds
     the viewed person's name while this tab shows somebody else's page (nutri-day.ts then keeps its per-viewer storage
     untouched: the admin's own cached goal is neither shown on the other person's page nor overwritten by theirs). It is
     written before the reload that view() / unview() make, and reconciled with every session answer: when the server's
     `viewing` and the flag differ (the view was started or ended elsewhere, or consent was taken back), the flag is
     corrected and the page reloaded ONCE, so the HTML and the data are the same person's again. Without sessionStorage
     nothing is written and nothing reloads. */
  var VIEW_FLAG = 'hc.viewing';
  function viewFlag(): string | null {
    try { return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(VIEW_FLAG) : null; } catch (e) { return null; }
  }
  function setViewFlag(name: string | null): boolean {
    try {
      if (typeof sessionStorage === 'undefined') return false;
      if (name) sessionStorage.setItem(VIEW_FLAG, name); else sessionStorage.removeItem(VIEW_FLAG);
      return viewFlag() === (name || null);
    } catch (e) { return false; }
  }
  function reconcileView(serverViewing: string | null) {
    if (viewFlag() === serverViewing) return;
    if (setViewFlag(serverViewing)) reload();
  }
  // the admin starts / ends the coach view: the page's HTML belongs to the viewed person, so a reload follows
  function view(name: string): Promise<void> {
    return api('POST', '/view', { username: String(name) }).then(function (d: { viewing?: unknown }) {
      setViewFlag(d && typeof d.viewing === 'string' ? d.viewing : String(name));
      reload();
    });
  }
  function unview(): Promise<void> {
    return api('POST', '/unview').then(function () { setViewFlag(null); reload(); });
  }

  HC.onUnauthenticated(function () { set('signedout'); });
  if (typeof HC.onReadOnly === 'function') HC.onReadOnly(readOnlyNotice);
  window.HCAuth = {
    state: snapshot, check: check, signOut: signOut, setSharing: setSharing, view: view, unview: unview,
    onChange: function (fn: (s: AuthState) => void) { listeners.push(fn); },
  };
  check();
})();

/* Sign-in sheet + session state (window.HCAuth): the page side of LOOP's own login (docs/lan-services.md →
 * Login, services/loop-ingest/src/auth-routes.js). Every call goes through HC.jsonApi (util.ts) with the
 * `X-HC-Auth: 1` header, under /api/auth/:
 *   GET  /session  200 {open: true}  open single-user mode: no login exists, the page works as ever -> 'open'
 *                  200 {open: false, username}  a session -> 'signedin'
 *                  401  no session -> 'signedout' and the sheet opens
 *   POST /login    {username, password} -> 200 {username} + the session cookie (HttpOnly: this script never sees it);
 *                  401 invalid_credentials / 429 rate_limited / 400
 *   POST /logout   204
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
 * window.HCAuth = { state() -> {status: 'unknown' | 'open' | 'signedin' | 'signedout', username}, check(),
 *   signOut() (rejects when the server did not answer), onChange(fn) }. The profile sheet (client/profile.ts)
 * shows "Sign out" only while status is 'signedin'. Copy: I18N_SIGNIN (i18n/signin-templates.mjs).
 * Module script (bundled into the page, docs/plan-page.md → Module scripts); reads window.HC (util.ts).
 */
import type { PageGlobals } from './page-globals';

declare const HC: PageGlobals['HC'];
declare const I18N_SIGNIN: PageGlobals['I18N_SIGNIN'] | undefined;

type Status = 'unknown' | 'open' | 'signedin' | 'signedout';
type AuthState = { status: Status; username: string | null };

(function () {
  if (typeof window === 'undefined' || typeof fetch !== 'function' || typeof I18N_SIGNIN === 'undefined' || !I18N_SIGNIN || !HC.lan()) return;
  var T = I18N_SIGNIN, esc = HC.esc;
  var api = HC.jsonApi('/api/auth', 'X-HC-Auth', 10000);
  var status: Status = 'unknown', username: string | null = null;
  var listeners: Array<(s: AuthState) => void> = [];
  var sheet: HTMLElement | null = null;
  var busy = false;

  function snapshot(): AuthState {
    return { status: status, username: username };
  }
  function set(next: Status, name?: string | null) {
    var changed = status !== next || username !== (next === 'signedin' ? name || null : null);
    status = next;
    username = next === 'signedin' ? name || null : null;
    if (next === 'signedout') showSheet();
    if (!changed) return;
    listeners.slice().forEach(function (fn) {
      try { fn(snapshot()); } catch (e) { /* a listener never breaks the others */ }
    });
  }

  function markup(): string {
    // the brand mark is the favicon's three arcs (sleep, recovery, strain), coloured by the tokens in profile.css
    var arc = function (cls: string, turn: string) {
      return '<circle class="' + cls + '" cx="50" cy="50" r="43" fill="none" stroke-width="12" stroke-linecap="round" stroke-dasharray="73.059 197.118" transform="rotate(' + turn + ' 50 50)"/>';
    };
    return '<div class="dt-panel signin-panel">' +
      '<form id="signin-form" class="signin-form" method="post" autocomplete="on" novalidate>' +
      '<div class="signin-brand" aria-hidden="true"><svg class="signin-ring" viewBox="0 0 100 100" focusable="false">' +
      arc('signin-arc-sleep', '-78.674') + arc('signin-arc-recovery', '41.326') + arc('signin-arc-strain', '161.326') +
      '</svg><span class="signin-word">LOOP</span></div>' +
      '<h2 class="sh-title signin-title" id="signin-title">' + esc(T.title) + '</h2>' +
      '<p class="signin-intro">' + esc(T.intro) + '</p>' +
      '<div class="food-field"><label class="food-lbl" for="signin-user">' + esc(T.username) + '</label>' +
      '<input class="food-in" id="signin-user" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></div>' +
      '<div class="food-field"><label class="food-lbl" for="signin-pass">' + esc(T.password) + '</label>' +
      '<div class="signin-pass"><input class="food-in" id="signin-pass" name="password" type="password" autocomplete="current-password" required>' +
      '<button type="button" class="signin-eye" id="signin-eye" aria-pressed="false" aria-controls="signin-pass">' + esc(T.show) + '</button></div></div>' +
      '<small class="food-err signin-err" id="signin-err" role="alert"></small>' +
      '<div class="signin-go"><button type="submit" class="save-btn" id="signin-go">' + esc(T.submit) + '</button></div>' +
      '<p class="signin-foot">' + esc(T.help) + '</p></form></div>';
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
      el.innerHTML = markup();
      sheet = el;
      part('signin-form').addEventListener('submit', submit);
      part('signin-eye').addEventListener('click', function () { reveal(!shown, true); });
      document.body.appendChild(el);
    }
    sheet.hidden = false;
    lockPage();
    var u = part('signin-user');
    if (u && typeof u.focus === 'function') u.focus();
  }
  // show or hide what is typed in the password field; the text and the focus stay where they are
  var shown = false;
  function reveal(on: boolean, refocus: boolean) {
    var pass = part('signin-pass'), eye = part('signin-eye');
    shown = on;
    pass.setAttribute('type', on ? 'text' : 'password');
    eye.setAttribute('aria-pressed', on ? 'true' : 'false');
    eye.textContent = on ? T.hide : T.show;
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

  function check(): Promise<AuthState> {
    return api('GET', '/session').then(function (d: { open?: unknown; username?: unknown }) {
      if (d && d.open === true) set('open');
      else if (d && d.open === false && typeof d.username === 'string') set('signedin', d.username);
      else set('unknown');
      return snapshot();
    }, function (e: { status?: number }) {
      // only a 401 means "log in"; a 404 (a server without /auth), a 5xx or no answer is not a login screen
      if (e && e.status === 401) set('signedout');
      else set('unknown');
      return snapshot();
    });
  }
  function signOut(): Promise<void> {
    return api('POST', '/logout').then(function () { set('signedout'); });
  }

  HC.onUnauthenticated(function () { set('signedout'); });
  window.HCAuth = { state: snapshot, check: check, signOut: signOut, onChange: function (fn: (s: AuthState) => void) { listeners.push(fn); } };
  check();
})();

/* Tests for the sign-in sheet and the session state (web/src/client/signin.ts): the classic script runs in a vm
 * with a fake fetch (the /api/auth/* contract of services/loop-ingest/src/auth-routes.js), a tiny fake DOM and the
 * real util.ts. Open mode, a missing /auth (404), no answer and a file:// page must leave the page exactly as it was. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadUtil } from '../../test/client-util.mjs';
import { es as esS, en as enS } from '../i18n/signin-templates.mjs';
import { clientScriptSource } from '../client-bundle.mjs';

const source = clientScriptSource('signin.ts');

/** @typedef {import('node:vm').Context} VmGlobals */
/** @typedef {{url: string, init: {method?: string, headers?: Record<string, string>, body?: string}}} FetchCall */

/** A fake element: records attributes, listeners and children by selector. */
class El {
  constructor() {
    /** @type {Record<string, string>} */ this.attrs = {};
    /** @type {Record<string, Function[]>} */ this.listeners = {};
    /** @type {Record<string, El>} */ this.subs = {};
    this.innerHTML = '';
    this.textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.focused = false;
    /** @type {Set<string>} */ this.classes = new Set();
    this.classList = { add: (/** @type {string} */ c) => this.classes.add(c), remove: (/** @type {string} */ c) => this.classes.delete(c) };
  }
  /** @param {string} k @param {string} v */ setAttribute(k, v) { this.attrs[k] = String(v); }
  /** @param {string} k */ removeAttribute(k) { delete this.attrs[k]; }
  /** @param {string} k */ getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  /** @param {string} t @param {Function} fn */ addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  focus() { this.focused = true; }
  /** @param {string} sel */ querySelector(sel) { return (this.subs[sel] = this.subs[sel] || new El()); }
  /** @param {string} t @param {Record<string, unknown>} [e] */
  fire(t, e = {}) { (this.listeners[t] || []).forEach((fn) => fn({ preventDefault() {}, target: this, ...e })); }
}

/** A response of the fake server.
 * @param {number} status @param {unknown} [body] */
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: () => (body === undefined ? Promise.reject(new Error('no json')) : Promise.resolve(body)), clone() { return res(status, body); } });
const tick = () => new Promise((r) => setTimeout(r, 5));

/** @typedef {(url: string, init: FetchCall['init']) => unknown} Server */
/** `tab`: a working sessionStorage (a plain map) instead of the inert stand-in.
 * @param {{server?: Server | null, locale?: string, protocol?: string, hash?: string, tab?: Record<string, string> | null}} [o] */
function setup({ server = null, locale = 'en', protocol = 'http:', hash = '', tab = null } = {}) {
  /** @type {FetchCall[]} */
  const calls = [];
  const body = new El();
  /** @type {El[]} */ const appended = [];
  /** @type {Record<string, ((e: unknown) => void)[]>} */ const docListeners = {};
  const wrap = new El();
  const root = new El();
  // inert: keeps nothing. `written` records every value a script tried to store (the only storage use allowed is the
  // tab's hc.viewing flag, a username: never a password or a link token)
  const storage = { written: /** @type {string[]} */ ([]), getItem() { return null; }, setItem(/** @type {string} */ k, /** @type {string} */ v) { this.written.push(k + '=' + v); }, removeItem() {} };
  let reloads = 0;
  /** @type {string[]} */ const replaced = [];
  /** @type {VmGlobals} */
  const ctx = {
    window: {}, LOCALE: locale, I18N_SIGNIN: locale === 'es' ? esS : enS,
    location: { protocol, hash, pathname: '/', search: '', reload: () => { reloads++; } },
    history: { replaceState: (/** @type {unknown} */ _s, /** @type {string} */ _t, /** @type {string} */ url) => { replaced.push(url); } },
    localStorage: storage,
    sessionStorage: tab
      ? { getItem: (/** @type {string} */ k) => (k in tab ? tab[k] : null), setItem: (/** @type {string} */ k, /** @type {string} */ v) => { tab[k] = String(v); }, removeItem: (/** @type {string} */ k) => { delete tab[k]; } }
      : storage,
    document: {
      body: { appendChild: (/** @type {El & {parentNode?: unknown}} */ e) => { e.parentNode = { removeChild() {} }; appended.push(e); } },
      documentElement: root,
      createElement: () => new El(),
      getElementById: () => null,
      querySelector: (/** @type {string} */ s) => (s === '.wrap' ? wrap : null),
      addEventListener: (/** @type {string} */ t, /** @type {(e: unknown) => void} */ fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
    },
    Math, String, Number, Array, Object, JSON, Promise, setTimeout, clearTimeout, AbortController, AbortSignal, isFinite, parseInt,
  };
  if (server) ctx.fetch = (/** @type {string} */ url, /** @type {FetchCall['init']} */ init) => { calls.push({ url, init }); return Promise.resolve(server(url, init)); };
  vm.createContext(ctx);
  loadUtil(ctx);
  vm.runInContext(source, ctx);
  void body;
  return { ctx, win: /** @type {VmGlobals} */ (ctx.window), calls, appended, wrap, root, storage, reloads: () => reloads, docListeners, replaced };
}
/** the sheet's form parts after it was built */
/** @param {El} sheet */
function parts(sheet) {
  return { form: sheet.querySelector('#signin-form'), user: sheet.querySelector('#signin-user'), pass: sheet.querySelector('#signin-pass'), err: sheet.querySelector('#signin-err'), go: sheet.querySelector('#signin-go') };
}

const session = (/** @type {number} */ status, /** @type {unknown} */ body) => (/** @type {string} */ url) => (url === '/api/auth/session' ? res(status, body) : res(500, { error: 'unexpected' }));

test('session answer { open: true }: open single-user mode, no sheet, nothing changes', async () => {
  const s = setup({ server: session(200, { open: true }) });
  await tick();
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'open', username: null, admin: false, sharing: false, viewing: null });
  assert.equal(s.appended.length, 0, 'no sign-in sheet');
  assert.equal(s.wrap.attrs.inert, undefined, 'the page is not locked');
  assert.equal(s.calls.length, 1);
});

test('the session check is one GET /api/auth/session with the X-HC-Auth header', async () => {
  const s = setup({ server: session(200, { open: true }) });
  await tick();
  assert.equal(s.calls[0].url, '/api/auth/session');
  assert.equal(s.calls[0].init.method, 'GET');
  assert.equal(s.calls[0].init.headers?.['X-HC-Auth'], '1');
});

test('session answer { open: false, username }: signed in, no sheet, the username is known', async () => {
  const s = setup({ server: session(200, { open: false, username: 'ana' }) });
  await tick();
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'signedin', username: 'ana', admin: false, sharing: false, viewing: null });
  assert.equal(s.appended.length, 0);
});

test('session answer 401: the sign-in sheet appears at load, as a modal dialog that cannot be dismissed', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }) });
  await tick();
  assert.equal(s.win.HCAuth.state().status, 'signedout');
  assert.equal(s.appended.length, 1);
  const sheet = s.appended[0];
  assert.equal(sheet.attrs.role, 'dialog');
  assert.equal(sheet.attrs['aria-modal'], 'true');
  assert.equal(sheet.hidden, false);
  assert.equal(s.wrap.attrs.inert, '', 'the page behind is inert');
  assert.ok(s.root.classes.has('dt-lock'), 'scroll locked');
  assert.doesNotMatch(sheet.innerHTML, /data-dt-act|sh-back|close/i, 'no close control');
  assert.equal(sheet.listeners.keydown, undefined, 'no Escape handling');
  assert.equal(sheet.listeners.click, undefined, 'a tap on the scrim does not dismiss it');
});

test('the form: username + password fields, labelled, with the autofill hints a password manager needs', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }) });
  await tick();
  const h = s.appended[0].innerHTML;
  assert.match(h, /<form[^>]*id="signin-form"/);
  assert.match(h, /id="signin-user"[^>]*type="text"|type="text"[^>]*id="signin-user"/);
  assert.match(h, /autocomplete="username"/);
  assert.match(h, /autocapitalize="none"/);
  assert.match(h, /autocorrect="off"/);
  assert.match(h, /spellcheck="false"/);
  assert.match(h, /type="password"/);
  assert.match(h, /autocomplete="current-password"/);
  assert.match(h, /<label[^>]*for="signin-user"[^>]*>Username</);
  assert.match(h, /<label[^>]*for="signin-pass"[^>]*>Password</);
  assert.match(h, /<button[^>]*type="submit"[^>]*id="signin-go"[^>]*>Sign in</);
  assert.match(h, /id="signin-err"[^>]*role="alert"/);
  assert.ok(parts(s.appended[0]).user.focused, 'the username is focused');
});

test('es: the sheet is in Spanish', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }), locale: 'es' });
  await tick();
  assert.match(s.appended[0].innerHTML, /Iniciar sesión/);
  assert.match(s.appended[0].innerHTML, /Contraseña/);
});

test('open-mode look-alikes never show the sheet: 404 (an older server), 500, no answer, an odd body', async () => {
  for (const server of [session(404, { error: 'not_found' }), session(500, { error: 'x' }), session(200, {}), session(200, null), () => { throw new TypeError('Failed to fetch'); }]) {
    const s = setup({ server: /** @type {Server} */ (server) });
    await tick();
    assert.equal(s.appended.length, 0);
    assert.equal(s.wrap.attrs.inert, undefined);
    assert.equal(s.win.HCAuth.state().status, 'unknown');
  }
});

test('a page opened from a file (or the example build with no API): no request at all, no sheet', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }), protocol: 'file:' });
  await tick();
  assert.equal(s.calls.length, 0);
  assert.equal(s.appended.length, 0);
});

test('no fetch at all (an old browser): the script stays out of the way', async () => {
  const s = setup({ server: null });
  await tick();
  assert.equal(s.appended.length, 0);
  assert.equal(s.win.HCAuth, undefined);
});

test('a 401 unauthenticated from any other /api/ call later (the session expired) shows the sheet, once', async () => {
  let expired = false;
  const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(200, { open: false, username: 'ana' }) : expired ? res(401, { error: 'unauthenticated' }) : res(200, {})) });
  await tick();
  assert.equal(s.appended.length, 0);
  expired = true;
  await assert.rejects(s.ctx.HC.jsonApi('/api/food', 'X-HC-Food', 1000)('GET', '/log'), (/** @type {{status: number}} */ e) => e.status === 401);
  await s.ctx.HC.fetchJson('/api/sync/status', {}, 1000);
  await tick();
  assert.equal(s.win.HCAuth.state().status, 'signedout');
  assert.equal(s.appended.length, 1, 'one sheet, not one per 401');
});

test('a second 401 while the sheet is already up leaves it alone: focus stays where the person is typing, the fields keep their text', async () => {
  const s = setup({ server: (/** @type {string} */ url) => res(401, { error: 'unauthenticated' }) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'half typed';
  p.user.focused = false; // the person moved on to the password field
  await s.ctx.HC.fetchJson('/api/sync/status', {}, 1000);
  await tick();
  assert.equal(s.appended.length, 1);
  assert.equal(p.user.focused, false, 'focus was not pulled back to the username');
  assert.deepEqual([p.user.value, p.pass.value], ['ana', 'half typed']);
});

test('also while the page believed it was in open mode (a password was set meanwhile)', async () => {
  let locked = false;
  const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(200, { open: true }) : locked ? res(401, { error: 'unauthenticated' }) : res(200, {})) });
  await tick();
  locked = true;
  await s.ctx.HC.fetchJson('/api/journal/x', {}, 1000);
  await tick();
  assert.equal(s.appended.length, 1);
});

test('submit: POST /api/auth/login with the credentials, the password field cleared, then the page reloads for its live data', async () => {
  const s = setup({ server: (/** @type {string} */ url, /** @type {FetchCall['init']} */ init) => (url === '/api/auth/session' ? res(401, { error: 'unauthenticated' }) : url === '/api/auth/login' && init.method === 'POST' ? res(200, { username: 'ana' }) : res(500)) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'correct horse';
  p.form.fire('submit');
  assert.equal(p.pass.value, '', 'the password leaves the field at once');
  assert.equal(p.go.disabled, true, 'busy while it waits');
  await tick();
  const login = s.calls.find((c) => c.url === '/api/auth/login');
  assert.ok(login);
  assert.equal(login.init.headers?.['X-HC-Auth'], '1');
  assert.equal(login.init.headers?.['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(login.init.body || ''), { username: 'ana', password: 'correct horse' });
  assert.equal(s.reloads(), 1);
});

test('submit failures: each one a readable message, the password cleared, the form usable again, no reload', async () => {
  /** @type {[number, unknown, string][]} */
  const cases = [
    [401, { error: 'invalid_credentials' }, 'Wrong username or password.'],
    [429, { error: 'rate_limited' }, 'Too many attempts. Wait a few minutes and try again.'],
    [400, { error: 'bad_request' }, 'Could not sign in. Try again in a moment.'],
    [500, { error: 'internal' }, 'Could not sign in. Try again in a moment.'],
  ];
  for (const [status, body, text] of cases) {
    const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(401, { error: 'unauthenticated' }) : res(status, body)) });
    await tick();
    const p = parts(s.appended[0]);
    p.user.value = 'ana';
    p.pass.value = 'x';
    p.form.fire('submit');
    await tick();
    assert.equal(p.err.textContent, text, String(status));
    assert.equal(p.pass.value, '');
    assert.equal(p.go.disabled, false);
    assert.ok(p.pass.focused, 'back to the password');
    assert.equal(s.reloads(), 0);
    assert.equal(s.win.HCAuth.state().status, 'signedout');
  }
});

test('submit with no answer from the server: the offline message', async () => {
  let down = false;
  const s = setup({ server: (/** @type {string} */ url) => { if (url === '/api/auth/session') return res(401, { error: 'unauthenticated' }); if (down) throw new TypeError('Failed to fetch'); return res(200, {}); } });
  await tick();
  down = true;
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'x';
  p.form.fire('submit');
  await tick();
  assert.equal(p.err.textContent, 'The server did not answer. Check your connection and try again.');
});

test('submit in es: the Spanish message', async () => {
  const s = setup({ locale: 'es', server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(401, { error: 'unauthenticated' }) : res(401, { error: 'invalid_credentials' })) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'x';
  p.form.fire('submit');
  await tick();
  assert.equal(p.err.textContent, 'Usuario o contraseña incorrectos.');
});

test('an empty username or password sends nothing', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = '';
  p.form.fire('submit');
  p.user.value = '';
  p.pass.value = 'x';
  p.form.fire('submit');
  await tick();
  assert.equal(s.calls.filter((c) => c.url === '/api/auth/login').length, 0);
});

test('a wrong password is not an expired session: the sheet is not drawn a second time', async () => {
  const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(401, { error: 'unauthenticated' }) : res(401, { error: 'invalid_credentials' })) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'x';
  p.form.fire('submit');
  await tick();
  assert.equal(s.appended.length, 1);
});

test('the password is never stored: no storage call, not in the state, not on window', async () => {
  const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(401, { error: 'unauthenticated' }) : res(401, { error: 'invalid_credentials' })) });
  await tick();
  const p = parts(s.appended[0]);
  p.user.value = 'ana';
  p.pass.value = 'S3cret-pass';
  p.form.fire('submit');
  await tick();
  assert.deepEqual(s.storage.written.filter((w) => !w.startsWith('hc.viewing=')), [], 'nothing but the view flag is ever stored');
  assert.ok(s.storage.written.every((w) => /^hc\.viewing=[a-z0-9._-]{1,64}$/.test(w)), 'and that flag is a username');
  assert.doesNotMatch(JSON.stringify(s.win.HCAuth.state()), /S3cret/);
  assert.doesNotMatch(String(s.appended[0].innerHTML), /S3cret/);
  assert.doesNotMatch(JSON.stringify(Object.keys(s.win)), /S3cret/);
  assert.equal(p.pass.value, '');
});

test('signOut: POST /api/auth/logout, then signed out and the sheet shows', async () => {
  const s = setup({ server: (/** @type {string} */ url) => (url === '/api/auth/session' ? res(200, { open: false, username: 'ana' }) : url === '/api/auth/logout' ? res(204) : res(500)) });
  await tick();
  await s.win.HCAuth.signOut();
  const out = s.calls.find((c) => c.url === '/api/auth/logout');
  assert.ok(out);
  assert.equal(out.init.method, 'POST');
  assert.equal(out.init.headers?.['X-HC-Auth'], '1');
  assert.equal(s.win.HCAuth.state().status, 'signedout');
  assert.equal(s.appended.length, 1);
  assert.equal(s.appended[0].hidden, false);
});

test('signOut that fails (no answer): still signed in, the promise rejects so the caller can say so', async () => {
  let down = false;
  const s = setup({ server: (/** @type {string} */ url) => { if (url === '/api/auth/session') return res(200, { open: false, username: 'ana' }); if (down) throw new TypeError('x'); return res(204); } });
  await tick();
  down = true;
  await assert.rejects(s.win.HCAuth.signOut());
  assert.equal(s.win.HCAuth.state().status, 'signedin');
  assert.equal(s.appended.length, 0);
});

test('onChange: listeners hear every state change (the profile sheet draws the sign-out from it)', async () => {
  const s = setup({ server: session(200, { open: false, username: 'ana' }) });
  /** @type {string[]} */
  const seen = [];
  s.win.HCAuth.onChange((/** @type {{status: string}} */ st) => seen.push(st.status));
  await s.win.HCAuth.check();
  assert.deepEqual(seen, ['signedin']);
});

test('the password can be shown while typing: a real button inside the field, labelled, that keeps the text and the focus, and the field is hidden again on submit', async () => {
  const s = setup({ server: (url) => (url === '/api/auth/login' ? res(401, { error: 'invalid_credentials' }) : res(401, { error: 'unauthenticated' })) });
  await tick();
  const sheet = s.appended[0];
  assert.match(sheet.innerHTML, /<button[^>]*type="button"[^>]*id="signin-eye"[^>]*aria-pressed="false"[^>]*aria-controls="signin-pass"[^>]*>Show</);
  const eye = sheet.querySelector('#signin-eye');
  const { user, pass, form } = parts(sheet);
  pass.value = 'a typed password';
  eye.fire('click');
  assert.deepEqual([pass.attrs.type, eye.attrs['aria-pressed'], eye.textContent], ['text', 'true', 'Hide']);
  assert.equal(pass.value, 'a typed password', 'what was typed stays');
  assert.ok(pass.focused, 'the focus goes back to the field');
  eye.fire('click');
  assert.deepEqual([pass.attrs.type, eye.attrs['aria-pressed'], eye.textContent], ['password', 'false', 'Show']);
  // shown, then submitted: the field is a password field again before anything is sent
  eye.fire('click');
  user.value = 'ana';
  form.fire('submit');
  assert.deepEqual([pass.attrs.type, eye.attrs['aria-pressed'], eye.textContent], ['password', 'false', 'Show']);
  await tick();
});

test('es: the show / hide control is in Spanish', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }), locale: 'es' });
  await tick();
  const eye = s.appended[0].querySelector('#signin-eye');
  assert.match(s.appended[0].innerHTML, /id="signin-eye"[^>]*>Mostrar</);
  eye.fire('click');
  assert.equal(eye.textContent, 'Ocultar');
});

/* ---------- the session flags, sharing, the coach view ---------- */
const TOKEN = `hcp_${'Ab3_-'.repeat(8)}xyz`; // hcp_ + 43 base64url characters
assert.match(TOKEN, /^hcp_[A-Za-z0-9_-]{43}$/);
/** @param {Record<string, unknown>} extra */
const signedIn = (extra) => session(200, { open: false, username: 'alex', ...extra });
/** @param {(url: string, init: FetchCall['init']) => unknown} next the answers after the session check
 * @param {Record<string, unknown>} [extra] */
const withSession = (next, extra = {}) => (/** @type {string} */ url, /** @type {FetchCall['init']} */ init) => (url === '/api/auth/session' ? res(200, { open: false, username: 'alex', ...extra }) : next(url, init));

test('the session answer carries admin, sharing and viewing into the state; an older server that omits them means false / false / null', async () => {
  const s = setup({ server: signedIn({ admin: true, sharing: true, viewing: 'ana' }) });
  await tick();
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'signedin', username: 'alex', admin: true, sharing: true, viewing: 'ana' });
  const old = setup({ server: signedIn({}) });
  await tick();
  assert.deepEqual({ ...old.win.HCAuth.state() }, { status: 'signedin', username: 'alex', admin: false, sharing: false, viewing: null });
  const odd = setup({ server: signedIn({ admin: 'yes', sharing: 1, viewing: 7 }) });
  await tick();
  assert.deepEqual({ ...odd.win.HCAuth.state() }, { status: 'signedin', username: 'alex', admin: false, sharing: false, viewing: null }, 'only real booleans and a string count');
});

test('signed out and open mode carry no flags', async () => {
  const s = setup({ server: session(401, { error: 'unauthenticated' }) });
  await tick();
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'signedout', username: null, admin: false, sharing: false, viewing: null });
});

test('setSharing: POST /api/auth/sharing {sharing} with the X-HC-Auth header, the state follows and the listeners hear it', async () => {
  const s = setup({ server: withSession((url, init) => (url === '/api/auth/sharing' ? res(200, { sharing: JSON.parse(init.body || '{}').sharing }) : res(500))) });
  await tick();
  /** @type {boolean[]} */ const seen = [];
  s.win.HCAuth.onChange((/** @type {{sharing: boolean}} */ st) => seen.push(st.sharing));
  assert.equal(await s.win.HCAuth.setSharing(true), true);
  const c = s.calls.find((x) => x.url === '/api/auth/sharing');
  assert.ok(c);
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers?.['X-HC-Auth'], '1');
  assert.deepEqual(JSON.parse(c.init.body || ''), { sharing: true });
  assert.equal(s.win.HCAuth.state().sharing, true);
  assert.equal(await s.win.HCAuth.setSharing(false), false);
  assert.deepEqual(seen, [true, false]);
  assert.equal(s.reloads(), 0, 'no reload for a consent change');
});

test('setSharing that fails: it rejects with the error and the state stays', async () => {
  const s = setup({ server: withSession(() => res(403, { error: 'read_only' }), { sharing: true }) });
  await tick();
  await assert.rejects(s.win.HCAuth.setSharing(false), (/** @type {{code: string, status: number}} */ e) => e.code === 'read_only' && e.status === 403);
  assert.equal(s.win.HCAuth.state().sharing, true);
});

test('view(name): POST /api/auth/view {username}, then the page reloads (its HTML belongs to another person)', async () => {
  const s = setup({ server: withSession((url) => (url === '/api/auth/view' ? res(200, { viewing: 'ana' }) : res(500)), { admin: true }) });
  await tick();
  await s.win.HCAuth.view('ana');
  const c = s.calls.find((x) => x.url === '/api/auth/view');
  assert.ok(c);
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers?.['X-HC-Auth'], '1');
  assert.deepEqual(JSON.parse(c.init.body || ''), { username: 'ana' });
  assert.equal(s.reloads(), 1);
});

test('view(name) refused (403 not_shared): it rejects and nothing reloads', async () => {
  const s = setup({ server: withSession(() => res(403, { error: 'not_shared' }), { admin: true }) });
  await tick();
  await assert.rejects(s.win.HCAuth.view('ana'), (/** @type {{code: string}} */ e) => e.code === 'not_shared');
  assert.equal(s.reloads(), 0);
});

test('unview(): POST /api/auth/unview, then the page reloads; a failure rejects without a reload', async () => {
  let ok = true;
  const s = setup({ server: withSession((url) => (url === '/api/auth/unview' ? (ok ? res(204) : res(500, { error: 'internal' })) : res(500)), { admin: true, viewing: 'ana' }) });
  await tick();
  ok = false;
  await assert.rejects(s.win.HCAuth.unview());
  assert.equal(s.reloads(), 0);
  ok = true;
  await s.win.HCAuth.unview();
  const c = s.calls.filter((x) => x.url === '/api/auth/unview').pop();
  assert.equal(c?.init.method, 'POST');
  assert.equal(c?.init.headers?.['X-HC-Auth'], '1');
  assert.equal(s.reloads(), 1);
});

test('the coach banner: only while viewing, with the name (escaped), the reserved height class and a way back', async () => {
  const none = setup({ server: signedIn({ admin: true }) });
  await tick();
  assert.equal(none.appended.length, 0, 'no banner when not viewing');
  assert.equal(none.root.classes.has('coach-on'), false);
  const s = setup({ server: withSession((url) => (url === '/api/auth/unview' ? res(204) : res(500)), { admin: true, viewing: '<b>ana</b>' }) });
  await tick();
  assert.equal(s.appended.length, 1);
  const bar = s.appended[0];
  assert.equal(bar.attrs.role, 'region');
  assert.equal(bar.hidden, false);
  assert.match(bar.innerHTML, /Viewing &lt;b&gt;ana&lt;\/b&gt; · read-only/);
  assert.match(bar.innerHTML, /<button[^>]*type="button"[^>]*id="coach-back"[^>]*>Back to my page</);
  assert.ok(s.root.classes.has('coach-on'), 'the page reserves the banner height');
  bar.querySelector('#coach-back').fire('click');
  await tick();
  assert.ok(s.calls.some((c) => c.url === '/api/auth/unview'));
  assert.equal(s.reloads(), 1);
});

test('the coach banner back button that fails says so in the banner and does not reload', async () => {
  const s = setup({ server: withSession(() => res(500, { error: 'internal' }), { admin: true, viewing: 'ana' }) });
  await tick();
  s.appended[0].querySelector('#coach-back').fire('click');
  await tick();
  assert.equal(s.reloads(), 0);
  assert.equal(s.appended[0].querySelector('#coach-txt').textContent, 'Could not go back. Try again.');
});

test('es: the banner is in Spanish', async () => {
  const s = setup({ locale: 'es', server: signedIn({ admin: true, viewing: 'ana' }) });
  await tick();
  assert.match(s.appended[0].innerHTML, /Viendo a ana · solo lectura/);
  assert.match(s.appended[0].innerHTML, />Volver a mi página</);
});

test('a 403 read_only from any /api/ call shows the notice in the banner with the viewed name; /api/auth/ answers never do', async () => {
  const s = setup({ server: withSession(() => res(403, { error: 'read_only' }), { admin: true, viewing: 'ana' }) });
  await tick();
  const txt = s.appended[0].querySelector('#coach-txt');
  assert.match(s.appended[0].innerHTML, /id="coach-txt" role="status"/, 'a live region: the notice is announced');
  await s.ctx.HC.fetchTimeout('/api/auth/sharing', { method: 'POST' }, 1000);
  await tick();
  assert.equal(txt.textContent, '', 'an /api/auth/ answer is not the page writing (the stub keeps the markup, not the text)');
  await s.ctx.HC.jsonApi('/api/food', 'X-HC-Food', 1000)('POST', '/log', {}).catch(() => {});
  await tick();
  assert.equal(txt.textContent, "Read-only: you are viewing ana's page.");
  assert.equal(s.appended.length, 1, 'no second element');
});

test('the read_only notice in es; a page that did not know it was a view asks the session once and then shows it', async () => {
  const es = setup({ locale: 'es', server: withSession(() => res(403, { error: 'read_only' }), { viewing: 'ana' }) });
  await tick();
  await es.ctx.HC.fetchTimeout('/api/food/log', { method: 'POST' }, 1000);
  await tick();
  assert.equal(es.appended[0].querySelector('#coach-txt').textContent, 'Solo lectura: estás viendo la página de ana.');
  // not viewing and still refused: the session is asked again, nothing is drawn when it says no
  const anon = setup({ server: withSession(() => res(403, { error: 'read_only' })) });
  await tick();
  const before = anon.calls.length;
  await anon.ctx.HC.fetchTimeout('/api/food/log', { method: 'POST' }, 1000);
  await tick();
  assert.equal(anon.calls.filter((c) => c.url === '/api/auth/session').length, 2, 'one more session check');
  assert.ok(anon.calls.length > before);
  assert.equal(anon.appended.length, 0);
});

/* ---------- set-password mode ---------- */
/** @param {Record<string, [number, unknown]>} [answers] by url after the 401 session check */
function pwServer(answers = {}) {
  return (/** @type {string} */ url) => {
    if (url === '/api/auth/session') return res(401, { error: 'unauthenticated' });
    const a = answers[url];
    return a ? res(a[0], a[1]) : res(500, { error: 'unexpected' });
  };
}
/** @param {El} sheet */
const pw = (sheet) => ({ form: sheet.querySelector('#signin-setpw'), a: sheet.querySelector('#signin-new'), b: sheet.querySelector('#signin-again'), err: sheet.querySelector('#signin-err'), go: sheet.querySelector('#signin-go'), eye: sheet.querySelector('#signin-eye') });
const LONG = 'a long enough password';

test('#set-password=<token>: the sheet asks for a new password (two fields, autofill hints for a new password) instead of the sign-in form', async () => {
  const s = setup({ server: pwServer(), hash: `#set-password=${TOKEN}` });
  await tick();
  const h = s.appended[0].innerHTML;
  assert.match(h, /<form[^>]*id="signin-setpw"/);
  assert.doesNotMatch(h, /id="signin-user"|id="signin-form"/);
  assert.match(h, /Choose your password/);
  assert.match(h, /<label[^>]*for="signin-new"[^>]*>New password</);
  assert.match(h, /<label[^>]*for="signin-again"[^>]*>Repeat the password</);
  assert.equal((h.match(/type="password"/g) || []).length, 2);
  assert.equal((h.match(/autocomplete="new-password"/g) || []).length, 2);
  assert.match(h, /<button[^>]*type="submit"[^>]*id="signin-go"[^>]*>Set password</);
  assert.match(h, /id="signin-err"[^>]*role="alert"/);
  assert.doesNotMatch(h, new RegExp(TOKEN), 'the token is not in the markup');
  assert.ok(pw(s.appended[0]).a.focused);
});

test('a fragment that is not a link token (wrong prefix, length or alphabet, extra text) leaves the normal sign-in form', async () => {
  for (const hash of ['#set-password=', '#set-password=hcp_short', `#set-password=${TOKEN}x`, `#set-password=${TOKEN.replace('hcp_', 'hcq_')}`, `#set-password=${TOKEN}&x=1`, `#x=set-password=${TOKEN}`, '#set-password=hcp_' + '!'.repeat(43)]) {
    const s = setup({ server: pwServer(), hash });
    await tick();
    assert.match(s.appended[0].innerHTML, /id="signin-form"/, hash);
    assert.doesNotMatch(s.appended[0].innerHTML, /signin-setpw/, hash);
  }
});

test('es: the set-password form is in Spanish', async () => {
  const s = setup({ locale: 'es', server: pwServer(), hash: `#set-password=${TOKEN}` });
  await tick();
  assert.match(s.appended[0].innerHTML, /Elige tu contraseña/);
  assert.match(s.appended[0].innerHTML, />Guardar contraseña</);
});

test('set password: the length (12 to 256) and the match are checked in the page, nothing is sent, the text stays', async () => {
  const s = setup({ server: pwServer(), hash: `#set-password=${TOKEN}` });
  await tick();
  const p = pw(s.appended[0]);
  for (const bad of ['a'.repeat(11), 'a'.repeat(257)]) {
    p.a.value = bad;
    p.b.value = bad;
    p.form.fire('submit');
    assert.equal(p.err.textContent, 'The password needs 12 to 256 characters.');
    assert.equal(p.a.value, bad, 'what was typed stays');
  }
  p.a.value = LONG;
  p.b.value = LONG + '!';
  p.form.fire('submit');
  assert.equal(p.err.textContent, 'The two passwords are not the same.');
  assert.ok(p.b.focused);
  await tick();
  assert.equal(s.calls.filter((c) => c.url === '/api/auth/password').length, 0);
  // the limits themselves are fine
  for (const edge of ['a'.repeat(12), 'a'.repeat(256)]) {
    p.a.value = edge;
    p.b.value = edge;
    p.form.fire('submit');
    await tick();
  }
  assert.equal(s.calls.filter((c) => c.url === '/api/auth/password').length, 2);
});

test('set password: POST /api/auth/password {token, password} with X-HC-Auth; on 204 the fragment goes and the sign-in form shows with the confirmation', async () => {
  const s = setup({ server: pwServer({ '/api/auth/password': [204, undefined] }), hash: `#set-password=${TOKEN}` });
  await tick();
  const sheet = s.appended[0];
  const p = pw(sheet);
  p.a.value = LONG;
  p.b.value = LONG;
  p.form.fire('submit');
  assert.deepEqual([p.a.value, p.b.value], ['', ''], 'the fields are cleared at once');
  assert.equal(p.go.disabled, true);
  await tick();
  const c = s.calls.find((x) => x.url === '/api/auth/password');
  assert.ok(c);
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers?.['X-HC-Auth'], '1');
  assert.deepEqual(JSON.parse(c.init.body || ''), { token: TOKEN, password: LONG });
  assert.deepEqual(s.replaced, ['/'], 'the fragment is removed from the address');
  assert.match(sheet.innerHTML, /id="signin-form"/);
  assert.match(sheet.innerHTML, /<p[^>]*role="status"[^>]*>Password set\. Sign in\.</);
  assert.doesNotMatch(sheet.innerHTML, /signin-setpw/);
  assert.equal(s.reloads(), 0, 'no session was started');
  assert.equal(s.win.HCAuth.state().status, 'signedout');
});

test('set password errors: each one readable, the fields cleared, the form usable again, the link kept', async () => {
  /** @type {[number, unknown, string][]} */
  const cases = [
    [400, { error: 'invalid_password' }, 'The password needs 12 to 256 characters.'],
    [410, { error: 'invalid_link' }, 'This link is no longer valid. Ask for a new one.'],
    [429, { error: 'rate_limited' }, 'Too many attempts. Wait a few minutes and try again.'],
    [500, { error: 'internal' }, 'Could not set the password. Try again in a moment.'],
    [403, { error: 'forbidden_origin' }, 'Could not set the password. Try again in a moment.'],
  ];
  for (const [status, body, text] of cases) {
    const s = setup({ server: pwServer({ '/api/auth/password': [status, body] }), hash: `#set-password=${TOKEN}` });
    await tick();
    const p = pw(s.appended[0]);
    p.a.value = LONG;
    p.b.value = LONG;
    p.form.fire('submit');
    await tick();
    assert.equal(p.err.textContent, text, String(status));
    assert.deepEqual([p.a.value, p.b.value], ['', '']);
    assert.equal(p.go.disabled, false);
    assert.deepEqual(s.replaced, [], 'the address is untouched on an error');
    assert.match(s.appended[0].innerHTML, /signin-setpw/, 'still the set-password form');
  }
});

test('set password with no answer: the offline message', async () => {
  let down = false;
  const s = setup({ server: (/** @type {string} */ url) => { if (url === '/api/auth/session') return res(401, { error: 'unauthenticated' }); if (down) throw new TypeError('x'); return res(204); }, hash: `#set-password=${TOKEN}` });
  await tick();
  down = true;
  const p = pw(s.appended[0]);
  p.a.value = LONG;
  p.b.value = LONG;
  p.form.fire('submit');
  await tick();
  assert.equal(p.err.textContent, 'The server did not answer. Check your connection and try again.');
});

test('the show / hide control of the set-password form toggles both fields', async () => {
  const s = setup({ server: pwServer(), hash: `#set-password=${TOKEN}` });
  await tick();
  const p = pw(s.appended[0]);
  assert.match(s.appended[0].innerHTML, /id="signin-eye"[^>]*aria-controls="signin-new signin-again"[^>]*>Show</);
  p.eye.fire('click');
  assert.deepEqual([p.a.attrs.type, p.b.attrs.type, p.eye.textContent], ['text', 'text', 'Hide']);
  p.eye.fire('click');
  assert.deepEqual([p.a.attrs.type, p.b.attrs.type, p.eye.textContent], ['password', 'password', 'Show']);
});

test('the link token and the new password are never stored, put in another request URL, the state or a global', async () => {
  const s = setup({ server: pwServer({ '/api/auth/password': [204, undefined] }), hash: `#set-password=${TOKEN}` });
  await tick();
  const p = pw(s.appended[0]);
  p.a.value = LONG;
  p.b.value = LONG;
  p.form.fire('submit');
  await tick();
  assert.deepEqual(s.storage.written.filter((w) => !w.startsWith('hc.viewing=')), [], 'nothing but the view flag is ever stored');
  assert.ok(s.storage.written.every((w) => /^hc\.viewing=[a-z0-9._-]{1,64}$/.test(w)), 'and that flag is a username');
  for (const c of s.calls) assert.doesNotMatch(c.url, new RegExp(TOKEN + '|' + LONG));
  assert.equal(s.calls.filter((c) => /hcp_/.test(String(c.init.body))).length, 1, 'the token is only in the one POST body');
  assert.doesNotMatch(JSON.stringify(s.win.HCAuth.state()) + JSON.stringify(Object.keys(s.win)), new RegExp(TOKEN + '|' + LONG));
  assert.doesNotMatch(String(s.appended[0].innerHTML), new RegExp(TOKEN + '|' + LONG));
});

/* ---------- whose page this tab shows (sessionStorage hc.viewing) ---------- */

test('view() / unview() write whose page the tab shows BEFORE the reload, so the next load knows it at once', async () => {
  /** @type {Record<string, string>} */ const tab = {};
  const s = setup({ tab, server: withSession((url) => (url === '/api/auth/view' ? res(200, { viewing: 'ana' }) : url === '/api/auth/unview' ? res(204) : res(500)), { admin: true }) });
  await tick();
  assert.deepEqual([tab['hc.viewing'], s.reloads()], [undefined, 0], 'an own page: no flag, no reload');
  await s.win.HCAuth.view('Ana');
  assert.deepEqual([tab['hc.viewing'], s.reloads()], ['ana', 1], 'the name the server answered');
  await s.win.HCAuth.unview();
  assert.deepEqual(['hc.viewing' in tab, s.reloads()], [false, 2]);
});

test('the session answer and the tab disagree: the flag is corrected and the page reloads ONCE; when they agree nothing happens', async () => {
  /** @type {Record<string, string>} */ const started = {};
  const a = setup({ tab: started, server: signedIn({ admin: true, viewing: 'ana' }) });
  await tick();
  assert.deepEqual([started['hc.viewing'], a.reloads()], ['ana', 1], 'a view started elsewhere');
  await a.win.HCAuth.check();
  assert.equal(a.reloads(), 1, 'now they agree: no second reload');

  /** @type {Record<string, string>} */ const ended = { 'hc.viewing': 'ana' };
  const b = setup({ tab: ended, server: signedIn({ admin: true }) });
  await tick();
  assert.deepEqual(['hc.viewing' in ended, b.reloads()], [false, 1], 'the view ended (consent taken back): this HTML is not the session\'s any more');

  /** @type {Record<string, string>} */ const other = { 'hc.viewing': 'ana' };
  const c = setup({ tab: other, server: signedIn({ admin: true, viewing: 'luis' }) });
  await tick();
  assert.deepEqual([other['hc.viewing'], c.reloads()], ['luis', 1]);

  /** @type {Record<string, string>} */ const out = { 'hc.viewing': 'ana' };
  const d = setup({ tab: out, server: session(401, { error: 'unauthenticated' }) });
  await tick();
  assert.deepEqual(['hc.viewing' in out, d.reloads()], [false, 0], 'signed out: the flag goes, the sign-in sheet is the answer');
});

test('a tab whose sessionStorage does not keep a value never reloads on a session answer (no loop)', async () => {
  const s = setup({ server: signedIn({ admin: true, viewing: 'ana' }) });
  await tick();
  await s.win.HCAuth.check();
  assert.equal(s.reloads(), 0);
  assert.equal(s.win.HCAuth.state().viewing, 'ana', 'the banner still follows the server');
});

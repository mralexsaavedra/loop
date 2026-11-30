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
/** @param {{server?: Server | null, locale?: string, protocol?: string}} [o] */
function setup({ server = null, locale = 'en', protocol = 'http:' } = {}) {
  /** @type {FetchCall[]} */
  const calls = [];
  const body = new El();
  /** @type {El[]} */ const appended = [];
  /** @type {Record<string, ((e: unknown) => void)[]>} */ const docListeners = {};
  const wrap = new El();
  const root = new El();
  const storage = { touched: 0, getItem() { this.touched++; return null; }, setItem() { this.touched++; }, removeItem() { this.touched++; } };
  let reloads = 0;
  /** @type {VmGlobals} */
  const ctx = {
    window: {}, LOCALE: locale, I18N_SIGNIN: locale === 'es' ? esS : enS,
    location: { protocol, reload: () => { reloads++; } },
    localStorage: storage, sessionStorage: storage,
    document: {
      body: { appendChild: (/** @type {El} */ e) => { appended.push(e); } },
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
  return { ctx, win: /** @type {VmGlobals} */ (ctx.window), calls, appended, wrap, root, storage, reloads: () => reloads, docListeners };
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
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'open', username: null });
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
  assert.deepEqual({ ...s.win.HCAuth.state() }, { status: 'signedin', username: 'ana' });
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
  assert.equal(s.storage.touched, 0);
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

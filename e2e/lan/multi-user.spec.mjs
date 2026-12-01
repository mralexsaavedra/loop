// Each person is served only their own page (docs/lan-services.md -> How a page is served; services/loop-ingest/src/site-routes.js
// decides, the stand-in of e2e/lan/stack.mjs obeys exactly like loop-web's nginx). The shared LAN stack runs in OPEN mode (no user
// has a password; every other LAN spec needs that), so these specs boot their OWN isolated stack (its own database, data root,
// site folder and port) and put it behind a login: an owner and andrea, each with a password. NOT runnable on a machine without
// the browser libraries (libnspr4 missing on the dev box this was written on) or without nginx: run it where `npm run test:e2e`
// works. It runs once (lan-phone): three boots of a second stack would add minutes for nothing.
import { test, expect } from './fixtures.mjs';
import { startStack, runUserScript, LAN_PORT } from './stack.mjs';
import { en as siEn } from '../../web/src/i18n/signin-templates.mjs';
import { en as pfEn } from '../../web/src/i18n/profile-templates.mjs';

test.describe.configure({ mode: 'serial', timeout: 300_000 });
const ONLY_PROJECT = 'lan-phone';
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== ONLY_PROJECT, 'one isolated stack, one project');
});

const OWNER_PW = 'owner has a long password';
const ANDREA_PW = 'andrea has a long password';
const CARLA_PW = 'carla chose this long password';

/** @type {Awaited<ReturnType<typeof startStack>> | null} */
let stack = null;
/** @type {string} */
let base = '';

test.beforeAll(async ({}, testInfo) => {
  if (testInfo.project.name !== ONLY_PROJECT) return;
  test.setTimeout(420_000);
  stack = await startStack({ port: LAN_PORT + 1 });
  base = stack.baseURL;
  for (const args of [['add', 'andrea']]) {
    const r = await runUserScript(stack, args);
    expect(r.code, r.stderr).toBe(0);
  }
  for (const [name, pw] of [['owner', OWNER_PW], ['andrea', ANDREA_PW]]) {
    const r = await runUserScript(stack, ['set-password', name], pw);
    expect(r.code, r.stderr).toBe(0);
  }
  // the running service notices the first password within a couple of seconds
  await expect.poll(async () => (await fetch(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).status, { timeout: 15_000 }).toBe(401);
});

test.afterAll(async () => {
  await stack?.stop();
});

/** Sign in through the page's own sheet; resolves once the reload after the login has loaded.
 * @param {import('@playwright/test').Page} page @param {string} user @param {string} pw */
async function signIn(page, user, pw) {
  await expect(page.locator('#signin')).toBeVisible();
  await page.locator('#signin-user').fill(user);
  await page.locator('#signin-pass').fill(pw);
  const reloaded = page.waitForEvent('load');
  await page.locator('#signin-go').click();
  await reloaded;
}

test('a signed-out visitor gets the sign-in page and no data of anybody', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  await page.goto(`${base}/`);
  await expect(page.locator('#signin')).toBeVisible();
  await expect(page.locator('#signin').getByRole('heading', { name: siEn.title })).toBeVisible();
  // none of the page: no tabs, no dials, no avatar, no food button
  for (const selector of ['.tabnav', '#act-btn', '#avatar-btn', '.dial']) await expect(page.locator(selector)).toHaveCount(0);
  // what the server sent for / is the data-free sign-in page, never cacheable by a shared cache or the browser
  const res = await page.request.get(`${base}/`);
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toBe('private, no-store');
  expect(res.headers()['vary']).toContain('Cookie');
  const body = await res.text();
  expect(body).toContain('I18N_SIGNIN');
  expect(body).not.toMatch(/var (NUTRI|HEALTH|SCORES|TRAINING|DETAIL|PROFILE) =/);
  // status.json and a manual are refused, never the owner's
  expect((await page.request.get(`${base}/status.json`)).status()).toBe(401);
  expect((await page.request.get(`${base}/manuales/ficha.pdf`)).status()).toBe(401);
  // pictures of the screen for a design look (CI uploads e2e/.results/shots/): the phone, a refused sign-in, a desktop width
  await expect(page.locator('#signin .signin-foot')).toHaveText(siEn.help);
  await expect(page.locator('#signin-go')).toHaveText(siEn.submit);
  await page.screenshot({ path: 'e2e/.results/shots/signin-phone.png' });
  // a name nobody has: no real user's attempt budget is spent on a picture
  await page.locator('#signin-user').fill('nobody');
  await page.locator('#signin-pass').fill('not the right password');
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-err')).toHaveText(siEn.errors.invalid_credentials);
  await page.screenshot({ path: 'e2e/.results/shots/signin-phone-error.png' });
  // the password can be shown while typing, and hidden again
  await page.locator('#signin-pass').fill('a typed password');
  await page.locator('#signin-eye').click();
  await expect(page.locator('#signin-pass')).toHaveAttribute('type', 'text');
  await expect(page.locator('#signin-eye')).toHaveText(siEn.hide);
  await expect(page.locator('#signin-pass')).toBeFocused();
  await page.screenshot({ path: 'e2e/.results/shots/signin-phone-shown.png' });
  await page.locator('#signin-eye').click();
  await expect(page.locator('#signin-pass')).toHaveAttribute('type', 'password');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: 'e2e/.results/shots/signin-desktop.png' });
});

test('/users/2/ and the internal locations are a 404, signed out and signed in', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  pageErrors.allow(/status of 404/);
  const forbidden = ['/users/2/', '/users/2/index.html', '/users/2/status.json', '/users/1/index.html', '/signin.html', '/_user/users/2/index.html', '/_open/index.html', '/.hc-open-mode', '/users'];
  for (const p of forbidden) expect((await page.request.get(`${base}${p}`)).status(), `signed out ${p}`).toBe(404);
  await page.goto(`${base}/`);
  await signIn(page, 'andrea', ANDREA_PW);
  for (const p of forbidden) expect((await page.request.get(`${base}${p}`)).status(), `andrea ${p}`).toBe(404);
});

test('signing in shows the person\'s OWN page; a different person in the same browser never gets the first one from the cache', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  await page.goto(`${base}/`);
  await signIn(page, 'andrea', ANDREA_PW);
  // her page is built on demand: until then the data-free "being prepared" page reloads itself
  await expect(page.locator('#act-btn')).toBeVisible({ timeout: 240_000 });
  const andreaStatus = await (await page.request.get(`${base}/status.json`)).json();
  expect(andreaStatus.publishedAt).toBeTruthy();
  expect((await page.request.get(`${base}/`)).headers()['cache-control']).toBe('private, no-store');
  const session = await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json();
  expect(session).toEqual({ open: false, username: 'andrea', admin: false, sharing: false, viewing: null });

  // sign out: the very next load of / is the sign-in page, not her page from a cache
  await page.evaluate(() => /** @type {any} */ (window).HCAuth.signOut());
  await page.goto(`${base}/`);
  await expect(page.locator('#signin')).toBeVisible();
  await expect(page.locator('#act-btn')).toHaveCount(0);
  expect((await page.request.get(`${base}/status.json`)).status()).toBe(401);

  // the owner signs in on the same browser: the OWNER's page, with its own status.json
  await signIn(page, 'owner', OWNER_PW);
  await expect(page.locator('#act-btn')).toBeVisible({ timeout: 60_000 });
  const ownerStatus = await (await page.request.get(`${base}/status.json`)).json();
  expect(ownerStatus.publishedAt).toBeTruthy();
  expect(ownerStatus).not.toEqual(andreaStatus);
  // user 1 is the admin (sql/026)
  expect(await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json()).toEqual({ open: false, username: 'owner', admin: true, sharing: false, viewing: null });
});

/* ---------- the admin manages people from the page; the coach view (docs/profile.md -> People, docs/plan-page.md -> Coach view) ---------- */
/** the one-time password link the admin made for carla (test 1), used by test 1 only
 * @type {string} */
let carlaLink = '';

/** A person without a profile or a goal gets the onboarding assistant by itself at load (client/onboarding.ts), which covers
 * the page; these tests are about the profile sheet, so the assistant is postponed the way its own "Later" button does it.
 * @param {import('@playwright/test').Page} page */
async function postponeOnboarding(page) {
  await page.addInitScript(() => { try { localStorage.setItem('hc.onboarding.later', '1'); } catch { /* no storage: the test would say */ } });
}

/** @param {import('@playwright/test').Page} page the profile sheet, then the admin's People sheet */
async function openPeople(page) {
  await page.locator('#avatar-btn').click();
  await expect(page.locator('#detail')).toBeVisible();
  await page.locator('[data-pp-sheet]').click();
  await expect(page.locator('#detail #dt-title')).toHaveText(pfEn.people.title);
}

test('the admin adds a person and makes a one-time password link; the person chooses a password with it and signs in', async ({ page, pageErrors }) => {
  await postponeOnboarding(page);
  pageErrors.allow(/status of 401/);
  // the spent link, used again on purpose below
  pageErrors.allow(/status of 410/);
  await page.goto(`${base}/`);
  await signIn(page, 'owner', OWNER_PW);
  await expect(page.locator('#act-btn')).toBeVisible({ timeout: 240_000 });
  await openPeople(page);
  await expect(page.locator('#pp-list')).toContainText('andrea');
  await expect(page.locator('#pp-list')).toContainText(pfEn.people.badges.owner);
  await page.screenshot({ path: 'e2e/.results/shots/people-phone.png' });
  await page.locator('#pp-new').fill('carla');
  await page.locator('[data-pp-form="add"] button[type="submit"]').click();
  await expect(page.locator('#pp-msg')).toContainText('carla added');
  await expect(page.locator('.pp-panel')).toBeVisible();
  await expect(page.locator('#pp-list')).toContainText(pfEn.people.badges.noPassword);
  // a person who does not share cannot be viewed; the owner and yourself cannot be deleted, a new person can
  await expect(page.locator('[data-pp-act="view"]')).toHaveCount(0);
  await page.locator('[data-pp-act="link"]').click();
  const field = page.locator('#pp-secret');
  await expect(field).toBeVisible();
  carlaLink = await field.inputValue();
  expect(carlaLink).toMatch(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/#set-password=hcp_[A-Za-z0-9_-]{43}$`));
  await expect(page.locator('#pp-secret-box')).toContainText('send it to carla');
  await page.screenshot({ path: 'e2e/.results/shots/people-person-phone.png' });
  // what is not an everyday action waits in folds: one opens on a tap
  await page.locator('.pp-fold summary', { hasText: pfEn.people.providers }).click();
  await expect(page.locator('#pp-sid')).toBeVisible();
  await page.screenshot({ path: 'e2e/.results/shots/people-fold-phone.png', fullPage: true });

  // the person opens the link signed out: the "choose your password" form, not the sign-in form
  await page.evaluate(() => /** @type {any} */ (window).HCAuth.signOut());
  await page.goto('about:blank');
  await page.goto(carlaLink);
  await expect(page.locator('#signin-setpw')).toBeVisible();
  await expect(page.locator('#signin-user')).toHaveCount(0);
  await page.screenshot({ path: 'e2e/.results/shots/set-password-phone.png' });
  await page.locator('#signin-new').fill(CARLA_PW);
  await page.locator('#signin-again').fill(`${CARLA_PW} but different`);
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-err')).toHaveText(siEn.setPassword.errors.mismatch);
  await page.locator('#signin-again').fill(CARLA_PW);
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-form')).toBeVisible();
  await expect(page.locator('#signin p[role="status"]')).toHaveText(siEn.setPassword.done);
  expect(new URL(page.url()).hash, 'the link token is gone from the address').toBe('');
  await page.screenshot({ path: 'e2e/.results/shots/set-password-done-phone.png' });
  // the link is spent: the same one again is refused
  await page.goto('about:blank');
  await page.goto(carlaLink);
  await page.locator('#signin-new').fill(CARLA_PW);
  await page.locator('#signin-again').fill(CARLA_PW);
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-err')).toHaveText(siEn.setPassword.errors.invalid_link);
  // and carla signs in with the password she chose
  await page.goto(`${base}/`);
  await signIn(page, 'carla', CARLA_PW);
  const session = await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json();
  expect(session).toEqual({ open: false, username: 'carla', admin: false, sharing: false, viewing: null });
});

test('a person turns "Share with my coach" on from their profile and sees no People area', async ({ page, pageErrors }) => {
  await postponeOnboarding(page);
  pageErrors.allow(/status of 401/);
  pageErrors.allow(/status of 403/);
  await page.goto(`${base}/`);
  await signIn(page, 'carla', CARLA_PW);
  await expect(page.locator('#act-btn')).toBeVisible({ timeout: 240_000 });
  await page.locator('#avatar-btn').click();
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('[data-pp-sheet]'), 'a non-admin has no People area').toHaveCount(0);
  const sw = page.locator('#detail [data-pf-share]');
  await expect(sw).toHaveAttribute('role', 'switch');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await sw.scrollIntoViewIfNeeded();
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#pf-share-msg')).toHaveText(pfEn.goal.saved);
  await page.screenshot({ path: 'e2e/.results/shots/profile-share-phone.png' });
  const session = await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json();
  expect(session.sharing).toBe(true);
  // the admin routes are the admin's alone
  expect((await page.request.get(`${base}/api/admin/users`, { headers: { 'x-hc-admin': '1' } })).status()).toBe(403);
});

test('the admin views a person who shares: banner, their page, a write is refused with the notice, and a way back', async ({ page, pageErrors }) => {
  await postponeOnboarding(page);
  pageErrors.allow(/status of 401/);
  pageErrors.allow(/status of 403/);
  await page.goto(`${base}/`);
  await signIn(page, 'owner', OWNER_PW);
  await expect(page.locator('#act-btn')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#hc-coach')).toHaveCount(0);
  await openPeople(page);
  await page.locator('[data-pp-act="manage"][data-name="carla"]').click();
  await expect(page.locator('[data-pp-act="view"][data-name="carla"]')).toBeVisible();
  const reloaded = page.waitForEvent('load');
  await page.locator('[data-pp-act="view"][data-name="carla"]').click();
  await reloaded;
  // the page is carla's, under a banner that says so
  await expect(page.locator('#hc-coach')).toBeVisible();
  await expect(page.locator('#hc-coach')).toContainText(siEn.coach.viewing.replace('{name}', 'carla'));
  await expect(page.locator('#coach-back')).toHaveText(siEn.coach.back);
  await expect(page.locator('#act-btn')).toBeVisible();
  const during = await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json();
  expect(during).toEqual({ open: false, username: 'owner', admin: true, sharing: false, viewing: 'carla' });
  // a write goes to the server, which refuses it; the page says so in the banner, not with a generic failure
  const code = await page.evaluate(() => /** @type {any} */ (window).HC.jsonApi('/api/food', 'X-HC-Food', 5000)('PUT', '/settings', { goal: 'maintain' }).then(() => 'ok', (/** @type {{code: string}} */ e) => e.code));
  expect(code).toBe('read_only');
  await expect(page.locator('#coach-txt')).toHaveText(siEn.coach.readOnly.replace('{name}', 'carla'));
  await page.screenshot({ path: 'e2e/.results/shots/coach-banner-phone.png' });
  // while viewing, neither the sharing switch nor the People area is offered
  await page.locator('#avatar-btn').click();
  await expect(page.locator('#detail')).toBeVisible();
  await expect(page.locator('[data-pf-share], [data-pp-sheet]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // back to my page: the banner goes and the session no longer views anybody
  const back = page.waitForEvent('load');
  await page.locator('#coach-back').click();
  await back;
  await expect(page.locator('#hc-coach')).toHaveCount(0);
  const after = await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json();
  expect(after).toEqual({ open: false, username: 'owner', admin: true, sharing: false, viewing: null });
});

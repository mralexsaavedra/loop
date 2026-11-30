// Each person is served only their own page (docs/lan-services.md -> How a page is served; services/loop-ingest/src/site-routes.js
// decides, the stand-in of e2e/lan/stack.mjs obeys exactly like loop-web's nginx). The shared LAN stack runs in OPEN mode (no user
// has a password; every other LAN spec needs that), so these specs boot their OWN isolated stack (its own database, data root,
// site folder and port) and put it behind a login: an owner and andrea, each with a password. NOT runnable on a machine without
// the browser libraries (libnspr4 missing on the dev box this was written on) or without nginx: run it where `npm run test:e2e`
// works. It runs once (lan-phone): three boots of a second stack would add minutes for nothing.
import { test, expect } from './fixtures.mjs';
import { startStack, runUserScript, LAN_PORT } from './stack.mjs';
import { en as siEn } from '../../web/src/i18n/signin-templates.mjs';

test.describe.configure({ mode: 'serial', timeout: 300_000 });
const ONLY_PROJECT = 'lan-phone';
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== ONLY_PROJECT, 'one isolated stack, one project');
});

const OWNER_PW = 'owner has a long password';
const ANDREA_PW = 'andrea has a long password';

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
  expect(session).toEqual({ open: false, username: 'andrea' });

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
  expect(await (await page.request.get(`${base}/api/auth/session`, { headers: { 'x-hc-auth': '1' } })).json()).toEqual({ open: false, username: 'owner' });
});

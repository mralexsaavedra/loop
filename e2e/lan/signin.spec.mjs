// Sign-in on the page (docs/profile.md → Account, docs/plan-page.md → Sign-in sheet; web/src/client/signin.ts) against
// the page the real data service serves. The stack's database is shared and runs in open mode, and a password in it
// would put every other LAN spec behind a login, so the LOGIN API itself (/api/auth/*) is answered at the page
// boundary, exactly as services/loop-ingest/src/auth-routes.js does (docs/lan-services.md → Login); everything else
// is the real service. NOT runnable on a machine without the browser libraries (libnspr4 missing on the dev box
// this was written on): run it where `npm run test:e2e` works.
import { test, expect, openLan, openProfile } from './fixtures.mjs';
import { en as siEn, es as siEs } from '../../web/src/i18n/signin-templates.mjs';
import { en as pfEn, es as pfEs } from '../../web/src/i18n/profile-templates.mjs';

test.describe.configure({ timeout: 90_000 });

/** @typedef {{ session: { status: number, body: unknown }, password?: string, loginStatus?: number }} AuthState */
/** The login API as the server answers it. `session` = what GET /session says now; login accepts `password`.
 * @param {import('@playwright/test').Page} page
 * @param {AuthState} state
 * @returns {Promise<{ logins: unknown[], logouts: number, state: AuthState }>} */
async function mockAuth(page, state) {
  /** @type {unknown[]} */
  const logins = [];
  const seen = { logins, logouts: 0, state };
  await page.route('**/api/auth/session', (route) => route.fulfill({ status: state.session.status, json: state.session.body }));
  await page.route('**/api/auth/login', (route) => {
    const body = route.request().postDataJSON();
    logins.push(body);
    if (state.loginStatus && state.loginStatus !== 200) return route.fulfill({ status: state.loginStatus, json: { error: state.loginStatus === 429 ? 'rate_limited' : 'internal' } });
    if (body.password !== state.password) return route.fulfill({ status: 401, json: { error: 'invalid_credentials' } });
    state.session = { status: 200, body: { open: false, username: body.username } };
    return route.fulfill({ json: { username: body.username } });
  });
  await page.route('**/api/auth/logout', (route) => {
    seen.logouts++;
    state.session = { status: 401, body: { error: 'unauthenticated' } };
    return route.fulfill({ status: 204 });
  });
  return seen;
}
const SIGNED_OUT = { status: 401, body: { error: 'unauthenticated' } };
const SIGNED_IN = { status: 200, body: { open: false, username: 'ana' } };

/** @param {import('@playwright/test').Page} page */
async function copies(page) {
  const es = (await page.evaluate(() => document.documentElement.lang)) === 'es';
  return { si: es ? siEs : siEn, pf: es ? pfEs : pfEn };
}

test('a signed-out page asks for the sign-in, a wrong password says so, the right one loads the page signed in', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  const auth = await mockAuth(page, { session: SIGNED_OUT, password: 'right horse' });
  await openLan(page);
  const { si } = await copies(page);
  const sheet = page.locator('#signin');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('heading', { name: si.title })).toBeVisible();
  // a password manager's hints, the keyboard
  await expect(page.locator('#signin-user')).toHaveAttribute('autocomplete', 'username');
  await expect(page.locator('#signin-pass')).toHaveAttribute('type', 'password');
  await expect(page.locator('#signin-pass')).toHaveAttribute('autocomplete', 'current-password');
  await expect(page.locator('#signin-user')).toBeFocused();

  await page.locator('#signin-user').fill('ana');
  await page.locator('#signin-pass').fill('wrong');
  await page.locator('#signin-pass').press('Enter');
  await expect(page.locator('#signin-err')).toHaveText(si.errors.invalid_credentials);
  await expect(page.locator('#signin-pass')).toHaveValue('');
  await expect(sheet).toBeVisible();

  const reloaded = page.waitForEvent('load');
  await page.locator('#signin-pass').fill('right horse');
  await page.locator('#signin-go').click();
  await reloaded;
  await expect(page.locator('#signin')).toHaveCount(0);
  expect(auth.logins).toEqual([{ username: 'ana', password: 'wrong' }, { username: 'ana', password: 'right horse' }]);
  // the password is nowhere in the page's storage
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('right horse');
});

test('too many attempts and a server failure are readable messages', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  pageErrors.allow(/status of 429/);
  pageErrors.allow(/status of 500/);
  const auth = await mockAuth(page, { session: SIGNED_OUT, password: 'x', loginStatus: 429 });
  await openLan(page);
  const { si } = await copies(page);
  await page.locator('#signin-user').fill('ana');
  await page.locator('#signin-pass').fill('anything');
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-err')).toHaveText(si.errors.rate_limited);
  auth.state.loginStatus = 500;
  await page.locator('#signin-pass').fill('anything');
  await page.locator('#signin-go').click();
  await expect(page.locator('#signin-err')).toHaveText(si.errors.generic);
});

test('the sign-in sheet cannot be dismissed while signed out', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  await mockAuth(page, { session: SIGNED_OUT, password: 'x' });
  await openLan(page);
  await expect(page.locator('#signin')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.click(2, 2);
  // the back button (a popstate) must not close it either; a real goBack() would leave the page itself
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
  await expect(page.locator('#signin')).toBeVisible();
  // the page behind is not reachable
  await expect(page.locator('.wrap')).toHaveAttribute('inert', '');
});

test('the profile sheet shows who is signed in and signs out; the sign-in sheet then opens', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  const auth = await mockAuth(page, { session: SIGNED_IN, password: 'x' });
  await openProfile(page);
  const { pf } = await copies(page);
  await expect(page.locator('#signin')).toHaveCount(0);
  await expect(page.locator('#detail')).toContainText(pf.account.signedInAs.replace('{name}', 'ana'));
  await page.locator('#pf-signout').click();
  await expect(page.locator('#signin')).toBeVisible();
  expect(auth.logouts).toBe(1);
});

test('a session that expires while the page is open opens the sign-in sheet on the next 401', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 401/);
  await mockAuth(page, { session: SIGNED_IN, password: 'x' });
  await openLan(page);
  await expect(page.locator('#signin')).toHaveCount(0);
  // the server forgets the session: any /api/ call now answers 401 unauthenticated (here: the Sync button's)
  await page.route('**/api/sync', (route) => route.fulfill({ status: 401, json: { error: 'unauthenticated' } }));
  await page.locator('#sync-btn').click();
  await expect(page.locator('#signin')).toBeVisible();
});

test('open mode and a server without /auth: no sign-in sheet and no Sign out', async ({ page, pageErrors }) => {
  // the browser logs every expected error answer as a console error: named here, anything else still fails the test
  pageErrors.allow(/status of 404/);
  await mockAuth(page, { session: { status: 200, body: { open: true } } });
  await openProfile(page);
  await expect(page.locator('#signin')).toHaveCount(0);
  await expect(page.locator('#pf-signout')).toHaveCount(0);
  await page.unroute('**/api/auth/session');
  await page.route('**/api/auth/session', (route) => route.fulfill({ status: 404, json: { error: 'not_found' } }));
  await openProfile(page);
  await expect(page.locator('#signin')).toHaveCount(0);
  await expect(page.locator('#pf-signout')).toHaveCount(0);
});

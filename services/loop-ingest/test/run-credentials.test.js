import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunCredentials, isRunCredential, withRunCredential, RUN_TOKEN_PREFIX } from '../src/run-credentials.js'
import { createBearerCheck } from '../src/auth.js'
import { machineUserId } from '../src/tenancy.js'

const ENV = 'e'.repeat(64)
/** @param {string | undefined} authorization @param {string} [method] @param {string} [url] @returns {import('node:http').IncomingMessage} */
/** @param {string} [authorization] @param {string} [method] @param {string} [url] */
const req = (authorization, method = 'GET', url = '/export/raw') => /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ ({ method, url, headers: authorization === undefined ? {} : { authorization }, socket: { remoteAddress: '127.0.0.1' } }))

test('a run credential is hcr_ + 43 base64url characters, different every time, and the store keeps only a hash', () => {
  const creds = createRunCredentials()
  const a = creds.issue(2)
  const b = creds.issue(2)
  assert.match(a.token, /^hcr_[A-Za-z0-9_-]{43}$/)
  assert.ok(a.token.startsWith(RUN_TOKEN_PREFIX))
  assert.notEqual(a.token, b.token)
  assert.equal(isRunCredential(a.token), true)
  for (const bad of ['', 'hcr_', `hcr_${'a'.repeat(42)}`, `hcr_${'a'.repeat(44)}`, `hct_${'a'.repeat(43)}`, ENV, undefined, null, 5]) assert.equal(isRunCredential(bad), false, String(bad))
  assert.equal(creds.size(), 2)
  // the store is closure state: nothing that serialises it can carry a token
  assert.ok(!JSON.stringify(creds).includes(a.token))
})

test('issue refuses a missing or invalid user id (never a default user)', () => {
  const creds = createRunCredentials()
  for (const bad of [undefined, null, 0, -1, 1.5, '2', NaN]) assert.throws(() => creds.issue(/** @type {any} */ (bad)), TypeError, String(bad))
})

test('resolve: acts only for its own user, only for a read (GET / HEAD), only while live', () => {
  let t = 1_000_000
  const creds = createRunCredentials({ now: () => t, ttlMs: 60_000 })
  const run = creds.issue(3)
  assert.deepEqual(creds.resolve(run.token, req(`Bearer ${run.token}`)), { userId: 3 })
  assert.deepEqual(creds.resolve(run.token, req(`Bearer ${run.token}`, 'HEAD')), { userId: 3 }, 'HEAD is a read too')
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(creds.resolve(run.token, req(undefined, method)), null, method)
  // another credential, a made-up one and a stored-looking one never resolve
  assert.equal(creds.resolve(`hcr_${'a'.repeat(43)}`, req('x')), null)
  t += 60_001
  assert.equal(creds.resolve(run.token, req(`Bearer ${run.token}`)), null, 'past its TTL')
  assert.equal(creds.size(), 0, 'an expired credential is dropped')
})

test('revoke kills it at once and is idempotent; two credentials of one user are independent', () => {
  const creds = createRunCredentials()
  const a = creds.issue(2)
  const b = creds.issue(2)
  a.revoke()
  a.revoke()
  assert.equal(creds.resolve(a.token, req()), null)
  assert.deepEqual(creds.resolve(b.token, req()), { userId: 2 })
  b.revoke()
  assert.equal(creds.size(), 0)
})

test('the bearer check accepts a run credential for its user (no env token, no database) and refuses it after revoke', () => {
  const creds = createRunCredentials()
  /** @type {string[]} */
  const lines = []
  const check = createBearerCheck(ENV, { log: (l) => lines.push(l), resolveRunToken: creds.resolve })
  const run = creds.issue(4)
  const r1 = req(`Bearer ${run.token}`)
  assert.equal(check(r1), true)
  assert.equal(machineUserId(r1), 4)
  // the env token is still user 1's, synchronously
  const r2 = req(`Bearer ${ENV}`)
  assert.equal(check(r2), true)
  assert.equal(machineUserId(r2), 1)
  // not for a write
  assert.equal(check(req(`Bearer ${run.token}`, 'POST', '/ingest/health-auto-export')), false)
  run.revoke()
  assert.equal(check(req(`Bearer ${run.token}`)), false)
  // the audit lines never carry a token
  assert.ok(lines.length >= 2)
  assert.ok(lines.every((l) => !l.includes(run.token) && !l.includes('hcr_')), lines.join('\n'))
})

test('without a resolveRunToken the bearer check treats hcr_ as any unknown token (a plain 401)', async () => {
  const check = createBearerCheck(ENV, { log: () => {} })
  assert.equal(check(req(`Bearer hcr_${'a'.repeat(43)}`)), false)
})

test('identify: a run credential is the identity of its user; a bad one is NOT signed in (never open mode); anything else goes to the login', async () => {
  const creds = createRunCredentials()
  /** @type {string[]} */
  const asked = []
  const inner = async (/** @type {import('node:http').IncomingMessage} */ r) => { asked.push(String(r.headers.authorization)); return { userId: 1, username: null, open: true } }
  const identify = withRunCredential(inner, creds)
  const run = creds.issue(5)
  assert.deepEqual(await identify(req(`Bearer ${run.token}`)), { userId: 5, username: null, open: false })
  assert.equal(asked.length, 0)
  // a POST (write) with a run credential, or a revoked / unknown one: not signed in, and the login is NOT asked (open mode would answer user 1)
  assert.equal(await identify(req(`Bearer ${run.token}`, 'POST', '/sync')), null)
  run.revoke()
  assert.equal(await identify(req(`Bearer ${run.token}`)), null)
  assert.equal(await identify(req(`Bearer hcr_${'b'.repeat(43)}`)), null)
  assert.equal(asked.length, 0)
  // no run credential: the login decides, untouched
  assert.deepEqual(await identify(req(undefined)), { userId: 1, username: null, open: true })
  assert.deepEqual(await identify(req(`Bearer ${ENV}`)), { userId: 1, username: null, open: true })
  assert.equal(asked.length, 2)
})

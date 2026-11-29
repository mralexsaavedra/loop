import test from 'node:test'
import assert from 'node:assert/strict'
import { hashPassword, verifyPassword, validPassword, normalizeUsername, SCRYPT_DEFAULTS, PASSWORD_MIN, PASSWORD_MAX } from '../src/password.js'
import { FAST_SCRYPT } from './auth-helper.js'

test('hashPassword: scrypt string with the parameters inside, a fresh random salt each time', async () => {
  const a = await hashPassword('correct horse battery', FAST_SCRYPT)
  const b = await hashPassword('correct horse battery', FAST_SCRYPT)
  assert.match(a, /^scrypt\$N=1024,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
  assert.notEqual(a, b, 'per-password salt')
  assert.ok(!a.includes('correct horse'))
})

test('the default parameters are explicit and strong (N=2^16, r=8, p=1, 32-byte key, 16-byte salt)', () => {
  assert.deepEqual(SCRYPT_DEFAULTS, { N: 65536, r: 8, p: 1, keylen: 32, saltLen: 16 })
})

test('verifyPassword: right password true, wrong false, uses the parameters stored in the string', async () => {
  const stored = await hashPassword('correct horse battery', FAST_SCRYPT)
  assert.equal(await verifyPassword('correct horse battery', stored), true)
  assert.equal(await verifyPassword('correct horse batterz', stored), false)
  assert.equal(await verifyPassword('', stored), false)
  // a hash written with other parameters still verifies (parameters can change later)
  const other = await hashPassword('another password 1', { ...FAST_SCRYPT, N: 2048, r: 4 })
  assert.match(other, /N=2048,r=4,p=1/)
  assert.equal(await verifyPassword('another password 1', other), true)
})

test('verifyPassword: a malformed or out-of-bounds stored string is false, never a throw', async () => {
  for (const bad of ['', 'x', 'bcrypt$abc', 'scrypt$N=1024,r=8,p=1$AAAA', 'scrypt$N=3,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43),
    'scrypt$N=4294967296,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43), 'scrypt$N=1024,r=0,p=1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43)]) {
    assert.equal(await verifyPassword('whatever password', bad), false, bad)
  }
  assert.equal(await verifyPassword('whatever password', /** @type {any} */ (null)), false)
})

test('password policy: 12 to 256 characters', () => {
  assert.equal(PASSWORD_MIN, 12)
  assert.equal(PASSWORD_MAX, 256)
  assert.equal(validPassword('a'.repeat(11)), false)
  assert.equal(validPassword('a'.repeat(12)), true)
  assert.equal(validPassword('a'.repeat(256)), true)
  assert.equal(validPassword('a'.repeat(257)), false)
  assert.equal(validPassword(/** @type {any} */ (12345678901234)), false)
})

test('usernames: lowercase [a-z0-9._-], 1 to 64 characters, compared case-insensitively by normalising', () => {
  assert.equal(normalizeUsername('Andrea'), 'andrea')
  assert.equal(normalizeUsername('a.b_c-9'), 'a.b_c-9')
  assert.equal(normalizeUsername('x'.repeat(64)), 'x'.repeat(64))
  for (const bad of ['', 'x'.repeat(65), 'a b', 'a/b', 'ñandú', 'a@b', ' a', 'a\n', 'a\0']) assert.equal(normalizeUsername(bad), null, JSON.stringify(bad))
  assert.equal(normalizeUsername(/** @type {any} */ (null)), null)
  assert.equal(normalizeUsername(/** @type {any} */ (5)), null)
})

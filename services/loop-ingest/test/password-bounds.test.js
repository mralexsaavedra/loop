import test from 'node:test'
import assert from 'node:assert/strict'
import { hashPassword, verifyPassword, parseStored, MAX_SCRYPT_BYTES, SCRYPT_DEFAULTS } from '../src/password.js'

test('a stored hash cannot ask for more than 256 MiB (128*N*r) or a runaway amount of work: refused before any scrypt runs', async () => {
  const salt = 'A'.repeat(22)
  const key = 'A'.repeat(43)
  const at = (/** @type {number} */ N, /** @type {number} */ r, /** @type {number} */ p) => `scrypt$N=${N},r=${r},p=${p}$${salt}$${key}`
  // the old bounds let N=2^20, r=16 (2 GiB) through; over 256 MiB is refused now, cheaply
  for (const bad of [at(1 << 20, 16, 1), at(1 << 20, 8, 1), at(1 << 20, 3, 1), at(1 << 19, 8, 1), at(1 << 20, 2, 16), at(1 << 16, 8, 17), at(1 << 17, 8, 5)]) {
    assert.equal(parseStored(bad), null, bad)
    assert.equal(await verifyPassword('whatever password', bad), false, bad)
  }
  // exactly 256 MiB of memory is the largest accepted request; the defaults are well inside it
  assert.equal(MAX_SCRYPT_BYTES, 256 * 1024 * 1024)
  for (const ok of [at(1 << 20, 2, 1), at(1 << 17, 8, 2), at(1 << 16, 8, 1), at(1 << 10, 16, 16)]) assert.notEqual(parseStored(ok), null, ok)
  assert.ok(128 * SCRYPT_DEFAULTS.N * SCRYPT_DEFAULTS.r <= MAX_SCRYPT_BYTES)
  assert.match(await hashPassword('boundary password 1', { N: 1 << 14, r: 16, p: 1, keylen: 32, saltLen: 16 }), /^scrypt\$N=16384,r=16,p=1\$/)
})

test('hashPassword refuses parameters the verifier would refuse: no hash can be created that never verifies', async () => {
  for (const [N, r, p] of [[1 << 19, 8, 1], [1 << 20, 3, 1], [1 << 16, 8, 17], [1 << 17, 8, 5], [1000, 8, 1], [512, 8, 1]]) {
    await assert.rejects(hashPassword('a long enough password', { N, r, p, saltLen: 16, keylen: 32 }), RangeError, `N=${N} r=${r} p=${p}`)
  }
  const stored = await hashPassword('a long enough password', { N: 1 << 14, r: 8, p: 1, saltLen: 16, keylen: 32 })
  assert.notEqual(parseStored(stored), null)
  assert.equal(await verifyPassword('a long enough password', stored), true)
})

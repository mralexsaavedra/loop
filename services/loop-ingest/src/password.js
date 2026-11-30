/**
 * Passwords and usernames of LOOP's own login (docs/lan-services.md -> Security).
 *
 * Hash: node:crypto scrypt, a fresh 16-byte random salt per password, stored as one self-describing string
 *   `scrypt$N=65536,r=8,p=1$<salt>$<key>` (salt and key base64url, no padding). The cost parameters live in the
 *   string, so they can be raised later without a migration: verification always follows the stored ones (within
 *   sane bounds: at most 256 MiB of scrypt memory (128*N*r) and N*r*p at most 2^22, so a damaged row cannot ask for
 *   gigabytes and is refused before any scrypt runs), and an old hash keeps working.
 * Verify: scrypt of the candidate with the stored salt, compared with timingSafeEqual. (sessions.js verifies an
 *   unknown user or a user without a password against a dummy hash made with the same parameters, so "no such
 *   user" costs the same time as "wrong password".)
 * Policy: passwords 12 to 256 characters; usernames lowercase [a-z0-9._-], 1 to 64 characters, folded to
 *   lowercase before any comparison (normalizeUsername).
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

export const PASSWORD_MIN = 12
export const PASSWORD_MAX = 256
/** The parameters new hashes are written with (OWASP's scrypt guidance: N=2^16 is 64 MiB, a few hundred ms). */
export const SCRYPT_DEFAULTS = Object.freeze({ N: 65536, r: 8, p: 1, keylen: 32, saltLen: 16 })

/** @typedef {{ N: number, r: number, p: number, keylen: number, saltLen: number }} ScryptParams */

// bounds a stored string must respect before it is run: N a power of two 2^10..2^20, r and p 1..16, and the product
// limits below (a damaged or tampered row is refused cheaply, before any scrypt runs)
const N_MIN = 1024
const N_MAX = 1 << 20
/** The most memory a stored hash may ask scrypt for: 128 * N * r bytes, at most 256 MiB (the default is 64 MiB). */
export const MAX_SCRYPT_BYTES = 256 * 1024 * 1024
/** The most work a stored hash may ask for: N * r * p at most 2^22 (8 times the default's 2^19). */
export const MAX_SCRYPT_WORK = 1 << 22
const SALT_BYTES = [8, 64]
const KEY_BYTES = [16, 128]
const STORED_RE = /^scrypt\$N=(\d{1,8}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/
const USERNAME_RE = /^[a-z0-9._-]{1,64}$/

/** The scrypt key of `password` (async: it runs on the libuv pool, not on the event loop).
 * @param {string} password @param {Buffer} salt @param {{ N: number, r: number, p: number }} cost @param {number} keylen
 * @returns {Promise<Buffer>} */
function derive (password, salt, { N, r, p }, keylen) {
  return new Promise((resolve, reject) => {
    // maxmem: scrypt needs 128 * N * r bytes; Node's default cap (32 MiB) is below the default N, so state it
    scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** Whether scrypt parameters are ones this module will run: N a power of two N_MIN..N_MAX, r and p 1..16, and the
 * memory and work products within their caps. @param {number} N @param {number} r @param {number} p */
function withinBounds (N, r, p) {
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  if (!Number.isInteger(Math.log2(N)) || N < N_MIN || N > N_MAX || r < 1 || r > 16 || p < 1 || p > 16) return false
  return 128 * N * r <= MAX_SCRYPT_BYTES && N * r * p <= MAX_SCRYPT_WORK
}

/** The stored string for a password. @param {string} password @param {ScryptParams} [params] @returns {Promise<string>} */
export async function hashPassword (password, params = SCRYPT_DEFAULTS) {
  // the same bounds the verifier applies to a stored string: a hash that could never verify is never created
  if (!withinBounds(params.N, params.r, params.p)) throw new RangeError(`scrypt parameters out of bounds: N=${params.N}, r=${params.r}, p=${params.p}`)
  const salt = randomBytes(params.saltLen)
  const key = await derive(password, salt, params, params.keylen)
  return `scrypt$N=${params.N},r=${params.r},p=${params.p}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

/** The parts of a stored string, or null when it is not one this module wrote (or is out of bounds).
 * @param {unknown} stored */
export function parseStored (stored) {
  if (typeof stored !== 'string') return null
  const m = STORED_RE.exec(stored)
  if (!m) return null
  const N = Number(m[1]); const r = Number(m[2]); const p = Number(m[3])
  if (!withinBounds(N, r, p)) return null
  const salt = Buffer.from(m[4], 'base64url'); const key = Buffer.from(m[5], 'base64url')
  if (salt.length < SALT_BYTES[0] || salt.length > SALT_BYTES[1] || key.length < KEY_BYTES[0] || key.length > KEY_BYTES[1]) return null
  return { N, r, p, salt, key }
}

/** Whether `password` is the one `stored` was made from: constant-time compare; false for any malformed string.
 * @param {string} password @param {unknown} stored @returns {Promise<boolean>} */
export async function verifyPassword (password, stored) {
  const parts = parseStored(stored)
  if (!parts || typeof password !== 'string') return false
  const key = await derive(password, parts.salt, parts, parts.key.length)
  return timingSafeEqual(key, parts.key)
}

/** Whether a password is within the policy. @param {unknown} password */
export function validPassword (password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX
}

/** The folded username, or null when it is not a valid one. @param {unknown} username @returns {string | null} */
export function normalizeUsername (username) {
  if (typeof username !== 'string') return null
  const name = username.toLowerCase()
  return USERNAME_RE.test(name) ? name : null
}

/**
 * One-time links to set a password (docs/lan-services.md -> Security -> Password links; sql/027; the SQL is
 * password-link-db.js). An admin issues a link for a user (admin-routes.js) and hands it over; whoever holds it sets
 * that user's password ONCE, within PASSWORD_LINK_TTL_MS (auth-routes.js POST /auth/password). So the admin never knows
 * a password, and a person never needs a shell.
 *
 * The token is `hcp_` + 32 random bytes (base64url); only its SHA-256 is stored. A user has at most one link: issuing a
 * new one cancels the old one. Using a link sets the password, ends every session of that user and deletes the link, in
 * one statement. An unknown, expired, used or malformed link is the same answer ('invalid'); the cheap "is it live"
 * check runs BEFORE the password is hashed, so a junk link never costs a scrypt.
 */
import { createHash, randomBytes } from 'node:crypto'
import { hashPassword, validPassword, SCRYPT_DEFAULTS } from './password.js'

/** How long a link can be used. */
export const PASSWORD_LINK_TTL_MS = 48 * 3_600_000
const PREFIX = 'hcp_'
const LINK_RE = /^hcp_[A-Za-z0-9_-]{43}$/

/** @param {unknown} value @returns {value is string} */
export function isPasswordLink (value) {
  return typeof value === 'string' && LINK_RE.test(value)
}

/** The stored form of a link token: SHA-256 of its 32 bytes. @param {string} token */
export function hashPasswordLink (token) {
  return createHash('sha256').update(Buffer.from(token.slice(PREFIX.length), 'base64url')).digest()
}

/**
 * @param {{ store: import('./password-link-db.js').PasswordLinkStore, now?: () => number, ttlMs?: number,
 *   params?: import('./password.js').ScryptParams, onPasswordSet?: () => void }} options
 * `onPasswordSet`: called after a link set a password (the login service drops its cached open-mode answer)
 */
export function createPasswordLinks ({ store, now = Date.now, ttlMs = PASSWORD_LINK_TTL_MS, params = SCRYPT_DEFAULTS, onPasswordSet = () => {} }) {
  return {
    /** A new link for the user, replacing the one they had; the token is returned ONCE.
     * @param {number} userId @returns {Promise<{ token: string, expiresAt: Date }>} */
    async issue (userId) {
      const token = PREFIX + randomBytes(32).toString('base64url')
      const at = new Date(now())
      const expiresAt = new Date(at.getTime() + ttlMs)
      await store.deleteExpired(at).catch(() => {})
      await store.replace({ userId, tokenHash: hashPasswordLink(token), now: at, expiresAt })
      return { token, expiresAt }
    },

    /**
     * Sets the password of the link's user. 'invalid_password' when the password is not 12 to 256 characters (the link
     * stays usable), 'invalid_link' for a link that is malformed, unknown, expired or already used.
     * @param {unknown} token @param {unknown} password
     * @returns {Promise<{ ok: true, username: string } | { ok: false, reason: 'invalid_link' | 'invalid_password' }>}
     */
    async redeem (token, password) {
      if (!isPasswordLink(token)) return { ok: false, reason: 'invalid_link' }
      const hash = hashPasswordLink(token)
      if (!(await store.isLive(hash, new Date(now())))) return { ok: false, reason: 'invalid_link' }
      if (!validPassword(password)) return { ok: false, reason: 'invalid_password' }
      const passwordHash = await hashPassword(/** @type {string} */ (password), params)
      const user = await store.redeem(hash, new Date(now()), passwordHash)
      if (!user) return { ok: false, reason: 'invalid_link' }
      onPasswordSet()
      return { ok: true, username: user.username }
    }
  }
}

/** @typedef {ReturnType<typeof createPasswordLinks>} PasswordLinks */

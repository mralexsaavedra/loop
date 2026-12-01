/**
 * LOOP's own login, as a service (docs/lan-services.md -> Security): credentials, sessions and open mode. The HTTP
 * layer is auth-routes.js; the SQL is auth-db.js; the password hashing is password.js.
 *
 * Session: the browser holds a random 32-byte token (cookie `hc_session`, base64url); the database holds only its
 * SHA-256. A session ends at a FIXED time (30 days after the login: signing in again renews it) and carries a
 * last-seen time that is refreshed while the session is in use (at most once per touchIntervalMs: no write per
 * request). An expired or unknown token is "no session"; expired rows are deleted when somebody signs in and,
 * at most once a minute, when a lookup misses.
 *
 * Open mode (assumption A6): while NO user has a password the install is in today's open single-user mode and
 * identify() answers user 1 without a session; as soon as any user has a password a session is required. The
 * answer is cached so a request is not a second query, with two rules: an "open" answer is cached for at most
 * openCacheMs (2 s), so a password set by the user script in ANOTHER process ends open mode within that bound;
 * setPassword() in THIS process drops it at once. A "required" answer is cached for the life of the process (the
 * safe direction: nothing in the service removes a password). A failing check throws: it never answers open.
 *
 * Login: the username is folded to lowercase; an unknown user, a user without a password and a wrong password all
 * return null after ONE password verification (the unknown ones against a dummy hash made with the same
 * parameters), so the answer and its cost do not tell which case it was.
 */
import { createHash, randomBytes } from 'node:crypto'
import { DEFAULT_USER_ID } from './tenancy.js'
import { hashPassword, verifyPassword, validPassword, normalizeUsername, SCRYPT_DEFAULTS, PASSWORD_MIN, PASSWORD_MAX } from './password.js'

/** The session cookie's name. */
export const SESSION_COOKIE = 'hc_session'
/** A session's lifetime. */
export const SESSION_TTL_MS = 30 * 86_400_000

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

/** The session token a request carries (a well-formed `hc_session` cookie), or null. @param {import('node:http').IncomingMessage} req
 * @returns {{ token: string, hash: Buffer } | null} */
export function sessionTokenOf (req) {
  const header = req.headers.cookie
  if (typeof header !== 'string') return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0 || part.slice(0, eq).trim() !== SESSION_COOKIE) continue
    const token = part.slice(eq + 1).trim()
    if (!TOKEN_RE.test(token)) return null
    return { token, hash: hashToken(token) }
  }
  return null
}

/** The stored form of a token: SHA-256 of its 32 bytes. @param {string} token */
export function hashToken (token) {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest()
}

/**
 * @typedef {{ userId: number, username: string | null, open: boolean }} Identity who a request acts for (username null in open mode)
 * @param {{ store: import('./auth-db.js').AuthStore, now?: () => number, log?: (line: string) => void,
 *   params?: import('./password.js').ScryptParams, verify?: (password: string, stored: string) => Promise<boolean>,
 *   ttlMs?: number, touchIntervalMs?: number, openCacheMs?: number }} options
 */
export function createAuthService ({ store, now = Date.now, log = console.log, params = SCRYPT_DEFAULTS, verify = verifyPassword, ttlMs = SESSION_TTL_MS, touchIntervalMs = 60_000, openCacheMs = 2000 }) {
  // the dummy hash is made once, in the background; a failure surfaces when the first unknown user needs it
  const dummyHash = hashPassword(randomBytes(24).toString('base64'), params)
  dummyHash.catch(() => {})

  let required = false
  /** @type {number | null} */
  let openCheckedAt = null
  let lastCleanupAt = -Infinity

  /** Whether the install is in open single-user mode (no user has a password). Throws when the database cannot say. */
  async function isOpen () {
    if (required) return false
    const t = now()
    if (openCheckedAt != null && t - openCheckedAt < openCacheMs) return true
    if (await store.anyPassword()) {
      required = true
      return false
    }
    openCheckedAt = t
    return true
  }

  /** The user of the session a request carries, refreshing its last-seen; null for none, junk or expired.
   * `admin` and `sharing` are read with the session on every request, so a role or a consent that changes holds at once.
   * @param {import('node:http').IncomingMessage} req @returns {Promise<{ userId: number, username: string, admin: boolean, sharing: boolean } | null>} */
  async function sessionOf (req) {
    const presented = sessionTokenOf(req)
    if (!presented) return null
    const at = new Date(now())
    const found = await store.findSession(presented.hash, at)
    if (!found) {
      if (at.getTime() - lastCleanupAt >= 60_000) {
        lastCleanupAt = at.getTime()
        await store.deleteExpired(at).catch(() => {})
      }
      return null
    }
    if (at.getTime() - found.lastSeenAt.getTime() >= touchIntervalMs) {
      // bookkeeping only: a failed refresh never fails the request
      await store.touchSession(presented.hash, at).catch((err) => log(JSON.stringify({ event: 'session_touch_failed', message: err.message })))
    }
    return { userId: found.userId, username: found.username, admin: found.admin, sharing: found.sharing }
  }

  return {
    isOpen,
    sessionOf,

    /** Who a request acts for: user 1 in open mode, else its session's user; null = not signed in.
     * @param {import('node:http').IncomingMessage} req @returns {Promise<Identity | null>} */
    async identify (req) {
      if (await isOpen()) return { userId: DEFAULT_USER_ID, username: null, open: true }
      const s = await sessionOf(req)
      return s ? { userId: s.userId, username: s.username, open: false } : null
    },

    /**
     * Checks the credentials; on success starts a session (and ends the one the request presented, so a re-login
     * leaves no stale token) and returns its token. Null for every kind of failure.
     * @param {unknown} username @param {unknown} password @param {import('node:http').IncomingMessage} [req]
     * @returns {Promise<{ token: string, username: string, maxAgeSeconds: number } | null>}
     */
    async login (username, password, req) {
      const name = normalizeUsername(username)
      // a shape no stored user or password can have: nothing to compare, nothing to time
      if (name == null || !validPassword(password)) return null
      const user = await store.findUserByUsername(name)
      const stored = user?.passwordHash ?? await dummyHash
      const ok = await verify(/** @type {string} */ (password), stored)
      if (!user || user.passwordHash == null || !ok) return null
      const tokenBytes = randomBytes(32)
      const at = new Date(now())
      await store.deleteExpired(at).catch(() => {})
      const old = req ? sessionTokenOf(req) : null
      if (old) await store.deleteSession(old.hash).catch(() => {})
      await store.insertSession({ tokenHash: createHash('sha256').update(tokenBytes).digest(), userId: user.id, now: at, expiresAt: new Date(at.getTime() + ttlMs) })
      return { token: tokenBytes.toString('base64url'), username: user.username, maxAgeSeconds: Math.floor(ttlMs / 1000) }
    },

    /** A password was set outside setPassword() (a one-time link, password-links.js): drops the cached open-mode answer. */
    passwordChanged () {
      openCheckedAt = null
    },

    /** Ends the session a request presents (no-op without one). @param {import('node:http').IncomingMessage} req */
    async logout (req) {
      const presented = sessionTokenOf(req)
      if (presented) await store.deleteSession(presented.hash)
    },

    /**
     * Sets a user's password (policy: 12 to 256 characters, else a RangeError) and ends every session of that
     * user; false when the user does not exist. Drops the cached open-mode answer.
     * @param {string} username @param {string} password @returns {Promise<boolean>}
     */
    async setPassword (username, password) {
      if (!validPassword(password)) throw new RangeError(`a password must have ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`)
      const name = normalizeUsername(username)
      const user = name == null ? null : await store.findUserByUsername(name)
      if (!user) return false
      const ok = await store.setPassword(user.id, await hashPassword(password, params))
      openCheckedAt = null
      return ok
    }
  }
}

/** @typedef {ReturnType<typeof createAuthService>} AuthService */

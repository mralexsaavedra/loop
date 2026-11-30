/**
 * Run credentials: the short-lived, in-memory credential one refresh child uses to call back into this server for ONE
 * user (docs/lan-services.md -> Per-user data roots and the page build). The server mints one per child run
 * (builder.js), puts it in that child's environment as INGEST_TOKEN and revokes it when the child exits, so a user's
 * build syncs act for that user and for nobody else.
 *
 *   - `hcr_` + 32 random bytes (base64url, 43 characters), shown nowhere: only the child's environment holds it. It
 *     is never written to disk or the database and never logged; this store keeps only its SHA-256, in memory, so it
 *     does not survive a restart (a restart kills its child too) and nothing that dumps the store reveals one.
 *   - Read-only and single-purpose: it resolves only for a GET (or HEAD), the one thing the refresh syncs do
 *     (/export/*, /documents/*, and the page's own LAN layers /food/*, /journal/*), so it cannot ingest, sync a
 *     provider or write a document. A write with it is simply unauthorised.
 *   - Dead when the run ends: revoke() on the child's exit, and a hard TTL as a backstop for a child nobody reaped.
 *   - Bound to its user through the existing seam: the bearer check (auth.js createBearerCheck `resolveRunToken`)
 *     records it with setMachineUser, so machineUserId(req) is the run's user on every token route; and
 *     withRunCredential makes it the identity of the person routes (/food, /journal), which would otherwise answer
 *     "signed out" (login required) or user 1 (open mode) to a child that holds no cookie.
 * The env INGEST_TOKEN stays user 1's token: user 1's child keeps using it, exactly as before.
 */
import { createHash, randomBytes } from 'node:crypto'
import { assertUserId } from './tenancy.js'

export const RUN_TOKEN_PREFIX = 'hcr_'
/** The backstop lifetime of a run credential: longer than any refresh pass (its own step timeouts are bounded), shorter than forever. */
export const RUN_TTL_MS = 6 * 3_600_000
const RUN_TOKEN_RE = /^hcr_[A-Za-z0-9_-]{43}$/

/** Whether a value has the shape of a run credential. @param {unknown} value */
export function isRunCredential (value) {
  return typeof value === 'string' && RUN_TOKEN_RE.test(value)
}

/** @param {string} token */
const hashOf = (token) => createHash('sha256').update(token, 'utf8').digest('hex')

/**
 * @typedef {import('node:http').IncomingMessage} Req
 * @param {{ now?: () => number, ttlMs?: number }} [options]
 */
export function createRunCredentials ({ now = Date.now, ttlMs = RUN_TTL_MS } = {}) {
  /** @type {Map<string, { userId: number, expiresAt: number }>} */
  const live = new Map()

  return {
    /** A new credential for `userId`: `{ token, revoke }`. The caller hands the token to its child and revokes it when that child ends.
     * @param {number} userId @returns {{ token: string, revoke: () => void }} */
    issue (userId) {
      assertUserId(userId)
      const token = `${RUN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
      const key = hashOf(token)
      live.set(key, { userId, expiresAt: now() + ttlMs })
      return { token, revoke: () => { live.delete(key) } }
    },

    /** The user a presented credential acts for, or null (unknown, revoked, expired, or a request that is not a read).
     * Closure-bound: pass it as `resolveRunToken` as is. @param {string} token @param {Req} [req] @returns {{ userId: number } | null} */
    resolve (token, req) {
      if (!isRunCredential(token)) return null
      if (req && req.method !== 'GET' && req.method !== 'HEAD') return null
      const key = hashOf(token)
      const entry = live.get(key)
      if (!entry) return null
      if (now() >= entry.expiresAt) {
        live.delete(key)
        return null
      }
      return { userId: entry.userId }
    },

    /** How many credentials are live (the tests; an operator never sees this). */
    size () {
      return live.size
    }
  }
}

/** The Bearer token of a request, or null. @param {Req} req */
function bearerOf (req) {
  const header = req.headers.authorization
  return typeof header === 'string' ? (/^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? null) : null
}

/**
 * `identify` (sessions.js) that also knows run credentials: a request carrying one acts as its user, and a request
 * carrying a run credential that does not resolve (revoked, expired, a write) is "not signed in" (null): it never
 * falls through to the login, whose open mode would answer user 1. Any other request goes to `identify` untouched.
 * @template {{ userId: number }} I
 * @param {(req: Req) => Promise<I | null>} identify @param {Pick<ReturnType<typeof createRunCredentials>, 'resolve'>} credentials
 * @returns {(req: Req) => Promise<I | { userId: number, username: null, open: false } | null>}
 */
export function withRunCredential (identify, credentials) {
  return async (req) => {
    const token = bearerOf(req)
    if (token === null || !token.startsWith(RUN_TOKEN_PREFIX)) return identify(req)
    const who = credentials.resolve(token, req)
    return who ? { userId: who.userId, username: null, open: false } : null
  }
}

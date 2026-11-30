/**
 * Machine tokens (docs/lan-services.md -> Security): what a token is and how a Bearer token resolves to a user. The
 * SQL is machine-token-db.js; the check that routes call is auth.js createBearerCheck, which asks the resolver made
 * here. A token is `hct_` + 32 random bytes (base64url, 43 characters), shown to the operator once; the database holds
 * the SHA-256 of the whole string. The env INGEST_TOKEN is not one of these: it is user 1's token and never touches
 * the database.
 *
 * Resolution is one indexed read per request, no cache: a revocation made by the operator script (another process)
 * is the very next request's answer, and a token-bearing client (an upload, an hourly sync) is not a hot path.
 * last-used is written at most once per TOUCH_INTERVAL_MS per token (the row's own last_used_at decides, so it
 * holds across processes too); a failing write is logged (no secret) and never fails the request.
 */
import { createHash, randomBytes } from 'node:crypto'

/** Last-used is refreshed at most this often per token. */
export const TOUCH_INTERVAL_MS = 5 * 60_000
const TOKEN_RE = /^hct_[A-Za-z0-9_-]{43}$/

/** A new token: 32 random bytes. The caller shows it once and stores only its hash. */
export function newMachineToken () {
  return `hct_${randomBytes(32).toString('base64url')}`
}

/** Whether a string has the shape of a machine token (anything else is refused without a lookup). @param {string} value */
export function isMachineToken (value) {
  return TOKEN_RE.test(value)
}

/** The stored form of a token: SHA-256 of its text. @param {string} token */
export function hashMachineToken (token) {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * The resolver auth.js asks: a presented token string -> `{ userId }` or null (unknown, revoked or not shaped like one).
 * A lookup that fails (database down) throws: it is a 500, never a pass.
 * @param {{ store: Pick<import('./machine-token-db.js').MachineTokenStore, 'findActive' | 'touch'>, now?: () => number,
 *   touchIntervalMs?: number, log?: (line: string) => void }} options
 * @returns {(token: string) => Promise<{ userId: number } | null>}
 */
export function createTokenResolver ({ store, now = Date.now, touchIntervalMs = TOUCH_INTERVAL_MS, log = console.log }) {
  return async function resolveToken (token) {
    if (!isMachineToken(token)) return null
    const row = await store.findActive(hashMachineToken(token))
    if (!row) return null
    const at = now()
    if (row.lastUsedAt == null || at - row.lastUsedAt.getTime() >= touchIntervalMs) {
      try {
        await store.touch(row.id, new Date(at), touchIntervalMs)
      } catch (err) {
        log(JSON.stringify({ event: 'machine_token_touch_failed', message: /** @type {Error} */ (err).message }))
      }
    }
    return { userId: row.userId }
  }
}

/**
 * `identify` (sessions.js) that also knows machine tokens: a request carrying a live one acts as its user on the person
 * routes (/food, /journal, /sync), which is how a coach clone logs food for the person it is connected as. A bearer that
 * LOOKS like a machine token (`hct_...`) and does not resolve (unknown, revoked, badly shaped) is "not signed in" (null): it
 * never falls through to the login, whose open mode would answer user 1. Any other request (no bearer, the env token, a run
 * credential) goes to `identify` untouched. A lookup that fails rejects: a 500, never a pass. The page routes (site-routes.js)
 * do not use this: a token is no way to a page.
 * @template {{ userId: number }} I
 * @param {(req: import('node:http').IncomingMessage) => Promise<I | null>} identify
 * @param {(token: string) => Promise<{ userId: number } | null>} resolveToken createTokenResolver's
 * @returns {(req: import('node:http').IncomingMessage) => Promise<I | { userId: number, username: null, open: false } | null>}
 */
export function withMachineToken (identify, resolveToken) {
  return async (req) => {
    const header = req.headers.authorization
    const token = typeof header === 'string' ? (/^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? null) : null
    if (token === null || !token.startsWith('hct_')) return identify(req)
    const who = isMachineToken(token) ? await resolveToken(token) : null
    return who ? { userId: who.userId, username: null, open: false } : null
  }
}

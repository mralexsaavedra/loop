import { timingSafeEqual } from 'node:crypto'
import { DEFAULT_USER_ID, setMachineUser } from './tenancy.js'

/** The prefix of a run credential (run-credentials.js): checked in memory before any database lookup. */
const RUN_PREFIX = 'hcr_'

/**
 * Constant-time bearer token check.
 *
 * Health Auto Export can only send a static header, so the token is the whole
 * security boundary for the ingest endpoint. Compare it without leaking length
 * or content through timing.
 * @param {unknown} headerValue the Authorization header @param {string | null | undefined} expectedToken
 * @returns {boolean}
 */
export function isAuthorized (headerValue, expectedToken) {
  if (!expectedToken) return false
  if (typeof headerValue !== 'string') return false

  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim())
  if (!match) return false

  const provided = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (provided.length !== expected.length) return false

  return timingSafeEqual(provided, expected)
}

/** The token of a `Bearer <token>` header, or null. @param {unknown} header */
function bearerTokenOf (header) {
  if (typeof header !== 'string') return null
  return /^Bearer\s+(.+)$/i.exec(header.trim())?.[1] ?? null
}

/**
 * isAuthorized on a request, plus an audit line for every failure: `{event: 'unauthorized', path, reason,
 * remote, count}` where reason is missing (no Authorization header), malformed (not `Bearer <token>`) or
 * invalid (a wrong, unknown or revoked token), and count is the number of failures since this checker was created (one per
 * process: a rising count in `docker compose logs` is a misconfigured client or someone guessing). Never logs
 * the presented token, the expected one or the query string.
 *
 * Who the token belongs to: the env token (`expectedToken`) is user 1's, compared in constant time and answered
 * synchronously, with no database. With a `resolveToken` (machine-tokens.js) any other bearer token is looked up as a
 * per-user machine token; the answer is then a Promise. A `hcr_` token is a run credential (run-credentials.js: one refresh
 * child's short-lived, read-only, in-memory credential), resolved synchronously by `resolveRunToken` with no database; it is
 * refused when the check has no such resolver. Either way a request that passes is bound to its user
 * (tenancy.js setMachineUser) and the routes read it with machineUserId(req). Callers `await` the result.
 * @param {string | null | undefined} expectedToken
 * @param {{ log?: (line: string) => void, resolveToken?: (token: string) => Promise<{ userId: number } | null>,
 *   resolveRunToken?: (token: string, req: import('node:http').IncomingMessage) => { userId: number } | null }} [options]
 * @returns {(req: import('node:http').IncomingMessage) => boolean | Promise<boolean>}
 */
export function createBearerCheck (expectedToken, { log = (line) => console.log(line), resolveToken, resolveRunToken } = {}) {
  let failures = 0
  /** @param {import('node:http').IncomingMessage} req */
  function refuse (req) {
    const header = req.headers.authorization
    failures += 1
    const reason = typeof header !== 'string' || header.trim() === ''
      ? 'missing'
      : /^Bearer\s+\S/i.test(header.trim()) ? 'invalid' : 'malformed'
    let path = null
    try { path = new URL(/** @type {string} */ (req.url), 'http://localhost').pathname } catch {}
    log(JSON.stringify({ event: 'unauthorized', path, reason, remote: req.socket?.remoteAddress ?? null, count: failures }))
    return false
  }
  /** @param {import('node:http').IncomingMessage} req */
  return function checkBearer (req) {
    const header = req.headers.authorization
    if (isAuthorized(header, expectedToken)) {
      setMachineUser(req, DEFAULT_USER_ID)
      return true
    }
    const presented = bearerTokenOf(header)?.trim() ?? null
    if (presented !== null && presented.startsWith(RUN_PREFIX)) {
      const run = resolveRunToken ? resolveRunToken(presented, req) : null
      if (!run) return refuse(req)
      setMachineUser(req, run.userId)
      return true
    }
    const token = resolveToken ? presented : null
    if (!resolveToken || token === null) return refuse(req)
    return resolveToken(token.trim()).then((who) => {
      if (!who) return refuse(req)
      setMachineUser(req, who.userId)
      return true
    })
  }
}

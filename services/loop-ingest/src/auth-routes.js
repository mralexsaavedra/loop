/**
 * The login routes (LOOP's own login, sessions.js), mounted by server.js under /auth/ and reached from the page
 * through loop-web's /api/auth/ proxy:
 *
 *   POST /auth/login    {username, password} -> 200 {username} + the session cookie; any failure 401 invalid_credentials
 *   POST /auth/logout   ends the session the cookie names, clears the cookie -> 204 (also without a session)
 *   GET  /auth/session  200 {open: true} while no user has a password (open single-user mode: no login needed),
 *                       200 {open: false, username} with a session, 401 unauthenticated without one
 *
 * Cookie `hc_session`: HttpOnly (the page's scripts never see it), SameSite=Lax, Path=/, Max-Age 30 days, and
 * Secure when the request arrived over HTTPS. HTTPS is read from X-Forwarded-Proto === 'https' only, the way
 * loop-web's nginx sets it (it overwrites the header; a client reaching this port directly can send it too, which
 * can only add or drop the Secure flag on that client's own cookie, never open anything).
 *
 * Same layers as the food and journal routes (food.js header; http.js helpers): Host allowlist (421), the custom
 * header `X-HC-Auth: 1` on EVERY request (403; a cross-site request would need a CORS preflight this server never
 * approves, which also keeps a "login CSRF" away), an Origin / Sec-Fetch-Site check on writes (403 forbidden_origin),
 * `Content-Type: application/json` on login (415), a 16 KB body cap (413), and 405 / 404. No CORS headers anywhere.
 *
 * Brute force: login attempts are counted per client address (addressLimit) AND per folded username
 * (usernameLimit) in a fixed window, 429 rate_limited before any password work. Behind loop-web every request
 * comes from nginx, so the address budget is one shared budget (above one person's use, below a flood), and a
 * guesser can use up a username's budget (the person can sign in again when the window ends: a lock-out, never
 * a way in). The counters are in memory; a restart starts fresh. Every failure is the same 401 invalid_credentials
 * (unknown user, no password, wrong password, a credential no user could have). Nothing secret is logged:
 * only events, the client address and, on success, the username.
 */
import { createWindowLimiter } from './limits.js'
import { httpError, send, isJson, readJson, hostAllowed, hostOfHeader, writeOriginOk } from './http.js'
import { normalizeUsername } from './password.js'
import { SESSION_COOKIE } from './sessions.js'

/** Login attempts per client address per window. */
export const LOGIN_ADDRESS_LIMIT = 30
/** Login attempts per username per window. */
export const LOGIN_USERNAME_LIMIT = 8
/** The window of both counters. */
export const LOGIN_WINDOW_MS = 15 * 60_000

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */

/** path -> the one method it takes */
const ROUTES = /** @type {Record<string, string>} */ ({ '/auth/login': 'POST', '/auth/logout': 'POST', '/auth/session': 'GET' })

/** Whether the browser reached nginx over HTTPS. @param {Req} req */
function viaHttps (req) {
  return req.headers['x-forwarded-proto'] === 'https'
}

/** The Set-Cookie value. @param {string} value @param {number} maxAgeSeconds @param {boolean} secure */
function cookie (value, maxAgeSeconds, secure) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

/**
 * @param {{ auth: import('./sessions.js').AuthService, now?: () => number, log?: (line: string) => void, allowedHosts?: string[],
 *   addressLimit?: number, usernameLimit?: number, windowMs?: number }} options
 */
export function createAuthRoutes ({ auth, now = Date.now, log = console.log, allowedHosts = [], addressLimit = LOGIN_ADDRESS_LIMIT, usernameLimit = LOGIN_USERNAME_LIMIT, windowMs = LOGIN_WINDOW_MS }) {
  const byAddress = createWindowLimiter({ limit: addressLimit, windowMs, now })
  const byUsername = createWindowLimiter({ limit: usernameLimit, windowMs, now })

  /** @param {Req} req @param {Res} res */
  async function login (req, res) {
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const remote = req.socket?.remoteAddress ?? 'unknown'
    if (!byAddress.take(remote)) {
      log(JSON.stringify({ event: 'login_rate_limited', by: 'address', remote }))
      throw httpError(429, 'rate_limited')
    }
    const body = await readJson(req)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'bad_request')
    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes('username') || !keys.includes('password') || typeof body.username !== 'string' || typeof body.password !== 'string') throw httpError(400, 'bad_request')
    if (!byUsername.take(normalizeUsername(body.username) ?? `?${body.username.slice(0, 64).toLowerCase()}`)) {
      log(JSON.stringify({ event: 'login_rate_limited', by: 'username', remote }))
      throw httpError(429, 'rate_limited')
    }
    const session = await auth.login(body.username, body.password, req)
    if (!session) {
      log(JSON.stringify({ event: 'login_failed', remote }))
      throw httpError(401, 'invalid_credentials')
    }
    log(JSON.stringify({ event: 'login', username: session.username }))
    send(res, 200, { username: session.username }, { 'set-cookie': cookie(session.token, session.maxAgeSeconds, viaHttps(req)) })
  }

  /** @param {Req} req @param {Res} res */
  async function logout (req, res) {
    req.resume()
    await auth.logout(req)
    res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'set-cookie': cookie('', 0, viaHttps(req)) })
    res.end()
  }

  /** @param {Req} req @param {Res} res */
  async function session (req, res) {
    req.resume()
    if (await auth.isOpen()) return send(res, 200, { open: true })
    const who = await auth.sessionOf(req)
    if (!who) throw httpError(401, 'unauthenticated')
    return send(res, 200, { open: false, username: who.username })
  }

  return {
    /** Handles /auth and /auth/*; false for any other path (the caller keeps routing).
     * @param {Req} req @param {Res} res @param {URL} url */
    async handle (req, res, url) {
      const path = url.pathname
      if (path !== '/auth' && !path.startsWith('/auth/')) return false
      try {
        if (!hostAllowed(hostOfHeader(req.headers.host), allowedHosts)) throw httpError(421, 'misdirected')
        if (req.headers['x-hc-auth'] !== '1') throw httpError(403, 'forbidden')
        const method = Object.hasOwn(ROUTES, path) ? ROUTES[path] : null
        if (!method) throw httpError(404, 'not_found')
        if (req.method !== method) {
          req.resume()
          send(res, 405, { error: 'method_not_allowed' }, { allow: method })
          return true
        }
        if (method === 'POST' && !writeOriginOk(req.headers, allowedHosts)) throw httpError(403, 'forbidden_origin')
        if (path === '/auth/login') await login(req, res)
        else if (path === '/auth/logout') await logout(req, res)
        else await session(req, res)
      } catch (thrown) {
        const err = /** @type {Partial<import('./http.js').HttpError> | null | undefined} */ (thrown)
        if (res.headersSent) return true
        if (err && err.status && err.code) {
          if (err.status === 413) {
            // stop reading an oversized upload: answer, then drop the connection
            res.on('finish', () => req.destroy())
            send(res, 413, { error: err.code }, { connection: 'close' })
          } else {
            req.resume()
            send(res, err.status, { error: err.code })
          }
        } else {
          log(JSON.stringify({ event: 'auth_error', message: err?.message ?? String(err) }))
          req.resume()
          send(res, 500, { error: 'internal' })
        }
      }
      return true
    }
  }
}

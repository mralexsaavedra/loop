/**
 * The login routes (LOOP's own login, sessions.js), mounted by server.js under /auth/ and reached from the page
 * through loop-web's /api/auth/ proxy:
 *
 *   POST /auth/login    {username, password} -> 200 {username} + the session cookie; any failure 401 invalid_credentials
 *   POST /auth/logout   ends the session the cookie names, clears the cookie -> 204 (also without a session)
 *   POST /auth/password {token, password} -> 204: sets the password of the user a one-time link belongs to
 *                       (password-links.js; an admin issued it). 400 invalid_password (12 to 256 characters; the link
 *                       stays usable), 410 invalid_link for a link that is unknown, expired, used or malformed. It
 *                       needs no session (the person cannot sign in yet) and counts against the per-address budget
 *   POST /auth/view {username} -> 200 {viewing}: the coach view. The session of an ADMIN starts viewing, read-only, a
 *                       user who shares (sessions.js); 403 not_shared for anything else (not an admin, no such user, a
 *                       user who does not share, yourself: one answer). POST /auth/unview -> 204 ends it
 *   POST /auth/sharing {sharing: true|false} -> 200 {sharing}: the signed-in user's OWN consent to be viewed; 403
 *                       read_only while this session is viewing somebody (nobody changes another person's consent)
 *   GET  /auth/session  200 {open: true} while no user has a password (open single-user mode: no login needed),
 *                       200 {open: false, username, admin, sharing, viewing} with a session (admin: may manage users and use
 *                       the coach view; sharing: this user's consent to be viewed; viewing: the username this session
 *                       views, or null; always the session's OWN user, also while viewing), 401 without one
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
 * (usernameLimit) in a fixed window, 429 rate_limited before any password work. The address is the one loop-web's
 * nginx forwards in X-HC-Client-Address (it overwrites the header on every /api/auth/ request, so a browser cannot
 * choose it); without the header, or with anything but one IP literal in it, the socket peer is the key. A client
 * that reaches this port directly (loopback-only by default) can send any address: that lets it spread its own
 * attempts over keys or spend a victim address's budget, but it can already do the same by changing its own address
 * or lock a named user out through the username budget, and every username's cap still holds, so it gains no way in.
 * Behind a TLS tunnel in front of loop-web, nginx itself sees the tunnel, so all people share that one address budget
 * (30 failed or successful attempts per 15 minutes). The username budget counts FAILED attempts only: it is taken
 * before the password is checked (parallel guesses cannot beat the cap) and that one attempt is given back when the
 * login succeeds (failures recorded in the same window stay counted), so a user's own sign-ins never lock them out; a guesser can still use up a named user's budget (that user can sign in
 * again when the window ends: a lock-out, never a way in). The counters are in memory; a restart starts fresh. Every
 * failure is the same 401 invalid_credentials (unknown user, no password, wrong password, a credential no user could
 * have). Nothing secret is logged: only events, the client address and, on success, the username.
 */
import { isIP } from 'node:net'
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

/** The header loop-web's nginx sets, on every /api/auth/ request and always overwritten, to the address it saw the browser at. */
export const CLIENT_ADDRESS_HEADER = 'x-hc-client-address'

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */

/** path -> the one method it takes */
const ROUTES = /** @type {Record<string, string>} */ ({ '/auth/login': 'POST', '/auth/logout': 'POST', '/auth/session': 'GET', '/auth/password': 'POST', '/auth/view': 'POST', '/auth/unview': 'POST', '/auth/sharing': 'POST' })

/** Whether the browser reached nginx over HTTPS. @param {Req} req */
function viaHttps (req) {
  return req.headers['x-forwarded-proto'] === 'https'
}

/**
 * The key of the per-address login budget: the address loop-web forwards in X-HC-Client-Address when it is a single IP
 * literal, else the socket peer (a request that does not come through loop-web, or a malformed header). Nothing else
 * in the service trusts the header. Reaching this port directly lets a client choose its own key (see the header
 * comment: it gains nothing a second address would not, and the per-username budget still caps its guesses).
 * @param {Req} req
 */
export function clientAddress (req) {
  const forwarded = req.headers[CLIENT_ADDRESS_HEADER]
  if (typeof forwarded === 'string' && isIP(forwarded) !== 0) return forwarded.toLowerCase()
  return req.socket?.remoteAddress ?? 'unknown'
}

/** The Set-Cookie value. @param {string} value @param {number} maxAgeSeconds @param {boolean} secure */
function cookie (value, maxAgeSeconds, secure) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

/**
 * @param {{ auth: import('./sessions.js').AuthService, links?: Pick<import('./password-links.js').PasswordLinks, 'redeem'> | null, now?: () => number, log?: (line: string) => void, allowedHosts?: string[],
 *   addressLimit?: number, usernameLimit?: number, windowMs?: number }} options
 */
export function createAuthRoutes ({ auth, links = null, now = Date.now, log = console.log, allowedHosts = [], addressLimit = LOGIN_ADDRESS_LIMIT, usernameLimit = LOGIN_USERNAME_LIMIT, windowMs = LOGIN_WINDOW_MS }) {
  const byAddress = createWindowLimiter({ limit: addressLimit, windowMs, now })
  const byUsername = createWindowLimiter({ limit: usernameLimit, windowMs, now })

  /** @param {Req} req @param {Res} res */
  async function login (req, res) {
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const remote = clientAddress(req)
    if (!byAddress.take(remote)) {
      log(JSON.stringify({ event: 'login_rate_limited', by: 'address', remote }))
      throw httpError(429, 'rate_limited')
    }
    const body = await readJson(req)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'bad_request')
    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes('username') || !keys.includes('password') || typeof body.username !== 'string' || typeof body.password !== 'string') throw httpError(400, 'bad_request')
    // the budget is taken BEFORE the password is checked (parallel guesses cannot beat the cap) and given back on a success
    const usernameKey = normalizeUsername(body.username) ?? `?${body.username.slice(0, 64).toLowerCase()}`
    const slot = byUsername.reserve(usernameKey)
    if (!slot) {
      log(JSON.stringify({ event: 'login_rate_limited', by: 'username', remote }))
      throw httpError(429, 'rate_limited')
    }
    /** @type {Awaited<ReturnType<typeof auth.login>>} */
    let session
    try {
      session = await auth.login(body.username, body.password, req)
    } catch (err) {
      // the password was never judged (the database, the hash work): not a guess, so an outage cannot lock a user out
      slot.refund()
      throw err
    }
    if (session) slot.refund()
    if (!session) {
      log(JSON.stringify({ event: 'login_failed', remote }))
      throw httpError(401, 'invalid_credentials')
    }
    log(JSON.stringify({ event: 'login', username: session.username }))
    send(res, 200, { username: session.username }, { 'set-cookie': cookie(session.token, session.maxAgeSeconds, viaHttps(req)) })
  }

  /** @param {Req} req @param {Res} res */
  async function password (req, res) {
    if (!links) throw httpError(404, 'not_found')
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const remote = clientAddress(req)
    // the same per-address budget as a login: a link is 256 random bits, the budget only bounds the work a stranger can ask for
    if (!byAddress.take(remote)) {
      log(JSON.stringify({ event: 'login_rate_limited', by: 'address', remote }))
      throw httpError(429, 'rate_limited')
    }
    const body = await readJson(req)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'bad_request')
    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes('token') || !keys.includes('password') || typeof body.token !== 'string' || typeof body.password !== 'string') throw httpError(400, 'bad_request')
    const result = await links.redeem(body.token, body.password)
    if (!result.ok) {
      if (result.reason === 'invalid_password') throw httpError(400, 'invalid_password', 'password')
      log(JSON.stringify({ event: 'password_link_refused', remote }))
      throw httpError(410, 'invalid_link')
    }
    log(JSON.stringify({ event: 'password_set_by_link', username: result.username }))
    res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end()
  }

  /** @param {Req} req @param {Res} res */
  async function view (req, res) {
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const body = await readJson(req)
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.username !== 'string') throw httpError(400, 'bad_request')
    if (await auth.isOpen()) throw httpError(403, 'not_shared')
    const started = await auth.startView(req, body.username)
    if (!started.ok) throw started.reason === 'unauthenticated' ? httpError(401, 'unauthenticated') : httpError(403, 'not_shared')
    log(JSON.stringify({ event: 'view_started', by: started.viewer, username: started.viewing }))
    send(res, 200, { viewing: started.viewing })
  }

  /** @param {Req} req @param {Res} res */
  async function unview (req, res) {
    req.resume()
    await auth.endView(req)
    res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end()
  }

  /** @param {Req} req @param {Res} res */
  async function sharing (req, res) {
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const body = await readJson(req)
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.sharing !== 'boolean') throw httpError(400, 'bad_request')
    if (await auth.isOpen()) throw httpError(401, 'unauthenticated')
    const who = await auth.sessionOf(req)
    if (!who) throw httpError(401, 'unauthenticated')
    // consent is the person's own: a session that is looking at somebody else changes nothing
    if (who.viewing) throw httpError(403, 'read_only')
    if (!(await auth.setSharing(who.userId, body.sharing))) throw httpError(401, 'unauthenticated')
    log(JSON.stringify({ event: 'sharing_changed', username: who.username, sharing: body.sharing }))
    send(res, 200, { sharing: body.sharing })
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
    return send(res, 200, { open: false, username: who.username, admin: who.admin, sharing: who.sharing, viewing: who.viewing ? who.viewing.username : null })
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
        else if (path === '/auth/password') await password(req, res)
        else if (path === '/auth/view') await view(req, res)
        else if (path === '/auth/unview') await unview(req, res)
        else if (path === '/auth/sharing') await sharing(req, res)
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
            send(res, err.status, err.field ? { error: err.code, field: err.field } : { error: err.code })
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

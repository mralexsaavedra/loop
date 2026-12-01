/**
 * The admin routes (docs/lan-services.md -> Security -> Admin), mounted by server.js under /admin/ and reached from the
 * page through loop-web's /api/admin/ proxy. They do from the page what scripts/user.js does from a shell, with the
 * same stores and the same rules (user-admin.js):
 *
 *   GET    /admin/users                      200 {users: [{username, hasPassword, admin, sharing, created, owner, self}]}
 *   POST   /admin/users {username}           201 {username}; 400 invalid_username, 409 username_taken
 *   PUT    /admin/users/<name> {username}    200 {username} (rename: only the name changes); 404, 400, 409
 *   DELETE /admin/users/<name> {confirm}     200 {deleted, manual: [folders to remove by hand]}; `confirm` must be the
 *                                            username again (400 confirmation_mismatch); 403 owner_never_deleted for
 *                                            user 1, 403 cannot_delete_self; it cannot be undone
 *   GET    /admin/users/<name>/tokens        200 {tokens: [{id, label, created, lastUsed, revoked}]} (never a token or hash)
 *   POST   /admin/users/<name>/tokens {label} 201 {id, token}: the token is in this one answer and nowhere else
 *   DELETE /admin/tokens/<id>                 204 (also when it was revoked before); 404
 *   POST   /admin/users/<name>/password-link  201 {token, expires}: a one-time link token (password-links.js) the admin
 *                                             hands to that person, who sets their own password with it; it replaces the
 *                                             link that user had; the token is in this one answer and nowhere else
 *   GET    /admin/users/<name>/providers      200 {strava, garmin, garminExpires}: whether each is connected, never a secret
 *   POST   /admin/strava/authorize-url {clientId}  200 {url}: the address the person opens, signed in to THEIR Strava
 *   PUT    /admin/users/<name>/strava {clientId, clientSecret, code}  200 {athlete, scope}: the user's OWN Strava API
 *                                             app; `code` is the code or the whole redirected address. 400
 *                                             invalid_client_id / invalid_client_secret / no_code, 502 strava_refused /
 *                                             strava_no_refresh_token / strava_unreachable; nothing is stored on a failure
 *   DELETE /admin/users/<name>/strava         204 (also when there was none)
 *   PUT    /admin/users/<name>/garmin {apiKey, expires}  204; `expires` is YYYY-MM-DD or ''. 400 invalid_api_key / invalid_expires
 *   DELETE /admin/users/<name>/garmin         204 (also when there was none)
 *
 * Secrets (a client secret, a Garmin key, a token, a link) only travel INTO the service or out ONCE at creation: no
 * route ever answers a stored one.
 *
 * Who: ONLY a signed-in session whose user is an admin (sql/026). Open mode (no password exists, so nobody proved who
 * they are) is 403 login_required; no session 401 unauthenticated; a session that is not an admin 403 forbidden; an
 * admin's session while it views somebody (the coach view) 403 viewing, for every method. A
 * machine token or a run credential is never an admin: this module asks the session service directly. The role is read
 * with the session on every request, so an admin who is turned off loses these routes at once.
 *
 * Same layers as the login routes (auth-routes.js header): Host allowlist (421), the custom header `X-HC-Admin: 1` on
 * every request (403), the Origin check on writes (403 forbidden_origin), `Content-Type: application/json` on a body
 * (415), the 16 KB cap (413), 405 / 404. Bodies take exactly their keys (400 bad_request). Every change is logged as one
 * event with the admin's and the target's username: never a token.
 */
import { httpError, send, isJson, readJson, hostAllowed, hostOfHeader, writeOriginOk } from './http.js'
import { normalizeUsername } from './password.js'
import { OWNER_USER_ID } from '../../../lib/user-paths.mjs'
import { validTokenLabel, issueMachineToken, deleteUserEverywhere, cleanSecret, validStravaClientId, garminExpiry, connectStravaApp } from './user-admin.js'
import { authorizeUrl } from './strava-oauth.js'

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */

const USER_PATH = /^\/admin\/users\/([^/]+)$/
const USER_TOKENS_PATH = /^\/admin\/users\/([^/]+)\/tokens$/
const USER_LINK_PATH = /^\/admin\/users\/([^/]+)\/password-link$/
const USER_PROVIDER_PATH = /^\/admin\/users\/([^/]+)\/(strava|garmin|providers)$/
const TOKEN_PATH = /^\/admin\/tokens\/([1-9][0-9]{0,15})$/

/** The route of a path: its name, the methods it takes and its path parameter. @param {string} path */
function routeOf (path) {
  if (path === '/admin/users') return { name: 'users', methods: ['GET', 'POST'], param: '' }
  let m = USER_PATH.exec(path)
  if (m) return { name: 'user', methods: ['PUT', 'DELETE'], param: m[1] }
  m = USER_TOKENS_PATH.exec(path)
  if (m) return { name: 'userTokens', methods: ['GET', 'POST'], param: m[1] }
  m = USER_LINK_PATH.exec(path)
  if (m) return { name: 'userLink', methods: ['POST'], param: m[1] }
  if (path === '/admin/strava/authorize-url') return { name: 'stravaUrl', methods: ['POST'], param: '' }
  m = USER_PROVIDER_PATH.exec(path)
  if (m) return { name: m[2], methods: m[2] === 'providers' ? ['GET'] : ['PUT', 'DELETE'], param: m[1] }
  m = TOKEN_PATH.exec(path)
  if (m) return { name: 'token', methods: ['DELETE'], param: m[1] }
  return null
}

/** The body, which must be a JSON object with exactly `keys`, all strings. @param {Req} req @param {string[]} keys @returns {Promise<Record<string, string>>} */
async function bodyOf (req, keys) {
  if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
  const body = await readJson(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'bad_request')
  const got = Object.keys(body)
  if (got.length !== keys.length || keys.some((k) => !Object.hasOwn(body, k) || typeof body[k] !== 'string')) throw httpError(400, 'bad_request')
  return body
}

const iso = (/** @type {Date | null} */ at) => (at ? at.toISOString() : null)

/**
 * `providerStatus` looks at the user's credentials again (so a running server notices a change at once) and says what is connected.
 * @param {{ auth: Pick<import('./sessions.js').AuthService, 'isOpen' | 'sessionOf'>,
 *   store: Pick<import('./auth-db.js').AuthStore, 'listUsers' | 'addUser' | 'findUserByUsername' | 'renameUser'>,
 *   tokens: Pick<import('./machine-token-db.js').MachineTokenStore, 'add' | 'listForUser' | 'revoke'>,
 *   credentials: Pick<ReturnType<typeof import('./provider-credentials-db.js').createProviderCredentialStore>, 'connectStrava' | 'setGarmin' | 'remove'>,
 *   providerStatus: (userId: number) => Promise<{ strava: boolean, garmin: boolean, garminExpires: string | null }>,
 *   fetchImpl?: typeof fetch,
 *   links: Pick<import('./password-links.js').PasswordLinks, 'issue'>,
 *   eraser: Pick<ReturnType<typeof import('./user-delete.js').createUserEraser>, 'erase'>,
 *   roots: import('./user-admin.js').Roots | null, rm?: typeof import('node:fs').promises.rm,
 *   allowedHosts?: string[], log?: (line: string) => void, now?: () => number }} options
 */
export function createAdminRoutes ({ auth, store, tokens, links, credentials, providerStatus, fetchImpl = fetch, eraser, roots, rm, allowedHosts = [], log = console.log, now = Date.now }) {
  /** The user a path names, or 404: the name must already be in its stored form (no folding in a path). @param {string} raw */
  async function userOf (raw) {
    let name
    try { name = decodeURIComponent(raw) } catch { throw httpError(404, 'not_found') }
    if (normalizeUsername(name) !== name) throw httpError(404, 'not_found')
    const user = await store.findUserByUsername(name)
    if (!user) throw httpError(404, 'not_found')
    return user
  }

  /** @param {Req} req @param {Res} res @param {{ userId: number, username: string }} admin @param {NonNullable<ReturnType<typeof routeOf>>} route */
  async function dispatch (req, res, admin, route) {
    if (route.name === 'users' && req.method === 'GET') {
      req.resume()
      const users = (await store.listUsers()).map((u) => ({
        username: u.username, hasPassword: u.hasPassword, admin: u.admin, sharing: u.sharing, created: iso(u.createdAt), owner: u.id === OWNER_USER_ID, self: u.id === admin.userId
      }))
      return send(res, 200, { users })
    }
    if (route.name === 'users') {
      const { username: asked } = await bodyOf(req, ['username'])
      const username = normalizeUsername(asked)
      if (username == null) throw httpError(400, 'invalid_username', 'username')
      if (!(await store.addUser(username))) throw httpError(409, 'username_taken', 'username')
      log(JSON.stringify({ event: 'admin_user_added', by: admin.username, username }))
      return send(res, 201, { username })
    }
    if (route.name === 'user' && req.method === 'PUT') {
      const user = await userOf(route.param)
      const { username: asked } = await bodyOf(req, ['username'])
      const to = normalizeUsername(asked)
      if (to == null) throw httpError(400, 'invalid_username', 'username')
      if (to !== user.username) {
        const result = await store.renameUser(user.id, to)
        if (result === 'taken') throw httpError(409, 'username_taken', 'username')
        if (result === 'missing') throw httpError(404, 'not_found')
        log(JSON.stringify({ event: 'admin_user_renamed', by: admin.username, from: user.username, to }))
      }
      return send(res, 200, { username: to })
    }
    if (route.name === 'user') {
      const user = await userOf(route.param)
      const { confirm } = await bodyOf(req, ['confirm'])
      if (user.id === OWNER_USER_ID) throw httpError(403, 'owner_never_deleted')
      if (user.id === admin.userId) throw httpError(403, 'cannot_delete_self')
      if (confirm !== user.username) throw httpError(400, 'confirmation_mismatch', 'confirm')
      const { rows, folders } = await deleteUserEverywhere({ eraser, roots, rm }, user.id)
      if (rows === null) throw httpError(404, 'not_found')
      // a folder that could not be removed (the files folder is read-only in the default install) is the operator's to remove
      const manual = folders.filter((f) => f.status !== 'removed' && f.status !== 'absent').map((f) => f.path)
      log(JSON.stringify({ event: 'admin_user_deleted', by: admin.username, username: user.username, userId: user.id, rows: rows.reduce((n, r) => n + r.rows, 0), manual }))
      return send(res, 200, { deleted: user.username, manual })
    }
    if (route.name === 'userTokens' && req.method === 'GET') {
      req.resume()
      const user = await userOf(route.param)
      const list = (await tokens.listForUser(user.id)).map((t) => ({ id: t.id, label: t.label, created: iso(t.createdAt), lastUsed: iso(t.lastUsedAt), revoked: iso(t.revokedAt) }))
      return send(res, 200, { tokens: list })
    }
    if (route.name === 'userTokens') {
      const user = await userOf(route.param)
      const { label } = await bodyOf(req, ['label'])
      if (!validTokenLabel(label)) throw httpError(400, 'invalid_label', 'label')
      const issued = await issueMachineToken(tokens, user.id, label)
      log(JSON.stringify({ event: 'admin_token_added', by: admin.username, username: user.username, tokenId: issued.id }))
      return send(res, 201, issued)
    }
    if (route.name === 'stravaUrl') {
      const { clientId } = await bodyOf(req, ['clientId'])
      if (!validStravaClientId(clientId)) throw httpError(400, 'invalid_client_id', 'clientId')
      return send(res, 200, { url: authorizeUrl(clientId) })
    }
    if (route.name === 'providers') {
      req.resume()
      const user = await userOf(route.param)
      const { strava, garmin, garminExpires } = await providerStatus(user.id)
      return send(res, 200, { strava, garmin, garminExpires })
    }
    if (route.name === 'strava' || route.name === 'garmin') {
      const provider = route.name
      const user = await userOf(route.param)
      if (req.method === 'DELETE') {
        req.resume()
        const had = await credentials.remove(user.id, provider)
        if (had) log(JSON.stringify({ event: 'admin_provider_removed', by: admin.username, username: user.username, provider }))
      } else if (provider === 'garmin') {
        const body = await bodyOf(req, ['apiKey', 'expires'])
        const apiKey = cleanSecret(body.apiKey)
        if (!apiKey) throw httpError(400, 'invalid_api_key', 'apiKey')
        const expires = garminExpiry(body.expires)
        if (expires === undefined) throw httpError(400, 'invalid_expires', 'expires')
        await credentials.setGarmin(user.id, { apiKey, expires })
        log(JSON.stringify({ event: 'admin_provider_connected', by: admin.username, username: user.username, provider }))
      } else {
        const body = await bodyOf(req, ['clientId', 'clientSecret', 'code'])
        if (!validStravaClientId(body.clientId)) throw httpError(400, 'invalid_client_id', 'clientId')
        const clientSecret = cleanSecret(body.clientSecret)
        if (!clientSecret) throw httpError(400, 'invalid_client_secret', 'clientSecret')
        if (body.code.length > 2048) throw httpError(400, 'no_code', 'code')
        /** @type {Awaited<ReturnType<typeof connectStravaApp>>} */
        let connected
        try {
          connected = await connectStravaApp({ credentials, fetchImpl }, user.id, { clientId: body.clientId, clientSecret, pasted: body.code })
        } catch {
          // the network call to Strava failed: nothing was stored, and no detail that could hold a secret is passed on
          throw httpError(502, 'strava_unreachable')
        }
        if (!connected.ok) {
          log(JSON.stringify({ event: 'admin_provider_connect_failed', by: admin.username, username: user.username, provider, reason: connected.reason }))
          if (connected.reason === 'no_code') throw httpError(400, 'no_code', 'code')
          if (connected.reason === 'store_failed') throw httpError(500, 'internal')
          throw httpError(502, connected.reason === 'refused' ? 'strava_refused' : 'strava_no_refresh_token')
        }
        log(JSON.stringify({ event: 'admin_provider_connected', by: admin.username, username: user.username, provider }))
        // the running server looks at this user's credentials again now, not at their next sync
        await providerStatus(user.id).catch(() => {})
        return send(res, 200, { athlete: connected.athlete, scope: connected.scope })
      }
      await providerStatus(user.id).catch(() => {})
      res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end()
      return
    }
    if (route.name === 'userLink') {
      req.resume()
      const user = await userOf(route.param)
      const { token, expiresAt } = await links.issue(user.id)
      log(JSON.stringify({ event: 'admin_password_link_issued', by: admin.username, username: user.username }))
      return send(res, 201, { token, expires: iso(expiresAt) })
    }
    req.resume()
    const id = Number(route.param)
    if ((await tokens.revoke(id, new Date(now()))) === 'missing') throw httpError(404, 'not_found')
    log(JSON.stringify({ event: 'admin_token_revoked', by: admin.username, tokenId: id }))
    res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end()
  }

  return {
    /** Handles /admin and /admin/*; false for any other path (the caller keeps routing).
     * @param {Req} req @param {Res} res @param {URL} url */
    async handle (req, res, url) {
      const path = url.pathname
      if (path !== '/admin' && !path.startsWith('/admin/')) return false
      try {
        if (!hostAllowed(hostOfHeader(req.headers.host), allowedHosts)) throw httpError(421, 'misdirected')
        if (req.headers['x-hc-admin'] !== '1') throw httpError(403, 'forbidden')
        const route = routeOf(path)
        if (!route) throw httpError(404, 'not_found')
        if (!route.methods.includes(req.method ?? '')) {
          req.resume()
          send(res, 405, { error: 'method_not_allowed' }, { allow: route.methods.join(', ') })
          return true
        }
        if (req.method !== 'GET' && !writeOriginOk(req.headers, allowedHosts)) throw httpError(403, 'forbidden_origin')
        // nobody has proved who they are in open mode: there is no admin to be
        if (await auth.isOpen()) throw httpError(403, 'login_required')
        const who = await auth.sessionOf(req)
        if (!who) throw httpError(401, 'unauthenticated')
        if (!who.admin) throw httpError(403, 'forbidden')
        // a session that is looking at somebody else's page manages nobody: not even a list (server.js already refuses its writes)
        if (who.viewing) throw httpError(403, 'viewing')
        await dispatch(req, res, who, route)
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
          log(JSON.stringify({ event: 'admin_error', message: err?.message ?? String(err) }))
          req.resume()
          send(res, 500, { error: 'internal' })
        }
      }
      return true
    }
  }
}

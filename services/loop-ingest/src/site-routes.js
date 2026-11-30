/**
 * Who is served which file of the site folder (docs/lan-services.md -> How a page is served). loop-web's nginx no
 * longer serves the personal files straight from disk: for the page (`/`, `/index.html`), `/status.json` and the
 * device manuals (`/manuales/<name>.pdf`) it proxies here and OBEYS the answer:
 *
 *   GET /site   with X-HC-Site: 1 and X-HC-Site-Path: <the path nginx matched>, plus the browser's cookie
 *
 * The decision (identify, sessions.js: the same one every other person route asks):
 *
 *   open mode (no user has a password)  200 + X-Accel-Redirect: /_open/<file>            the owner's file, for everybody
 *   a session                           200 + X-Accel-Redirect: /_user/<file>            the owner's file for user 1, users/<id>/<file> for user N
 *   no session, the page                200 + X-Accel-Redirect: /_user/signin.html       the data-free sign-in page (scripts/build-web.mjs)
 *   no session, status.json / a manual  401 {"error":"unauthenticated"}
 *   a user whose page is not built yet  202 + a tiny data-free HTML ("being prepared", it reloads itself) and ONE build request
 *                                       per user per BUILD_REQUEST_INTERVAL_MS; the same tiny page while the sign-in page is missing
 *   a path outside the allowlist        404 (classifySitePath: never a path the client chose into the tree)
 *   the database cannot say             503 {"error":"unavailable"} (nginx falls back only while the open-mode marker exists)
 *
 * The answer to a served file is ONLY the redirect header: no body, no Content-Type, no Cache-Control. nginx's internal
 * locations (services/loop-web/nginx.conf.template) pick the type from the file name and set the security and cache
 * headers: `/_open/` keeps today's (no-cache, no-cache + no-store for status.json), `/_user/` is private + no-store with
 * Vary: Cookie, so another person's page is never served from a cache after a sign-out / sign-in. The service itself
 * never sends a page of anybody's: the only HTML it writes is the constant "being prepared" text below.
 *
 * Same layers as the other page routes (http.js): the Host allowlist (421), the custom header X-HC-Site (403) and GET /
 * HEAD only (405). The user id that reaches a path comes from identify (the database), never from the request.
 *
 * The OPEN-MODE MARKER (createSiteMarker): <site>/.hc-open-mode exists exactly while no user has a password. nginx
 * serves the owner's static files without asking this service only while it exists (service down), so a service that is
 * down in login-required mode can never open the owner's page: no marker, 503.
 */
import fs from 'node:fs'
import path from 'node:path'
import { httpError, send, hostAllowed, hostOfHeader } from './http.js'
import { DEFAULT_USER_ID } from './tenancy.js'

/** The header nginx puts the matched path in. */
export const SITE_PATH_HEADER = 'x-hc-site-path'
/** nginx's internal location for the open-mode files, and for the files of a signed-in person or the sign-in page. */
export const OPEN_PREFIX = '/_open/'
export const USER_PREFIX = '/_user/'
/** The sign-in page, in the site folder's root (scripts/refresh.mjs publishes it next to index.html). */
export const SIGNIN_FILE = 'signin.html'
/** The open-mode marker's file name (site folder root). */
export const OPEN_MARKER = '.hc-open-mode'
/** At most one build request per user per this long, whatever the number of page loads. */
export const BUILD_REQUEST_INTERVAL_MS = 60_000

// the manual publisher's own pattern (lib/profile/profile.mjs MANUAL_FILE_RE): this service does not ship lib/ in every image
const MANUAL_RE = /^\/manuales\/([A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf)$/

/**
 * What a site folder holds and a browser may ask for: the page, status.json and a manual with the publisher's own name
 * pattern. Anything else (traversal, another user's tree, the marker, the sign-in file, a temp file, an encoded or
 * double-slash path) is null. Pure.
 * @param {unknown} sitePath @returns {{ kind: 'page' | 'status' | 'manual', file: string } | null}
 */
export function classifySitePath (sitePath) {
  if (typeof sitePath !== 'string' || sitePath.length > 200) return null
  if (sitePath === '/' || sitePath === '/index.html') return { kind: 'page', file: 'index.html' }
  if (sitePath === '/status.json') return { kind: 'status', file: 'status.json' }
  const m = MANUAL_RE.exec(sitePath)
  // ".." in a manual's name is refused as lib/profile/profile.mjs isManualFile does (the pattern allows dots)
  if (m && !m[1].includes('..')) return { kind: 'manual', file: `manuales/${m[1]}` }
  return null
}

/** The page shown while a page is not there yet. Constant: no data of anybody, no script; its CSP forbids everything but
 * its own inline style. Reloads itself every 10 s, so the sign-in or the first build ends the wait without a click. */
const PREPARING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta http-equiv="refresh" content="10"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>LOOP</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111619;color:#fff;font:16px/1.5 system-ui,sans-serif;text-align:center;padding:16px;box-sizing:border-box}p{margin:.4em 0;color:#b5b6b6}h1{font-size:20px;margin:0}</style></head><body><main><h1>LOOP</h1><p>Your page is being prepared. This page reloads by itself.</p><p>Tu p&aacute;gina se est&aacute; preparando. Esta p&aacute;gina se recarga sola.</p></main></body></html>
`

/**
 * @param {{ identify: (req: import('node:http').IncomingMessage) => Promise<{ userId: number, open?: boolean } | null>, siteDir: string,
 *   requestBuild?: (userId: number) => void, allowedHosts?: string[], now?: () => number, log?: (line: string) => void }} options
 * `identify`: the session's identity ONLY (sessions.js auth.identify; never the run-credential-aware one: a refresh child's token is no way to a page).
 * `requestBuild(userId)`: asks the builder for that user's page (server.js); absent / a no-op where there is no per-user build.
 */
export function createSiteRoutes ({ identify, siteDir, requestBuild = () => {}, allowedHosts = [], now = Date.now, log = console.log }) {
  /** @type {Map<number, number>} */
  const requestedAt = new Map()

  /** @param {string} file */
  const exists = (file) => fs.promises.stat(path.join(siteDir, file)).then((s) => s.isFile(), () => false)

  /** @param {import('node:http').ServerResponse} res @param {string} method */
  function preparing (res, method) {
    res.writeHead(202, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(PREPARING_HTML), 'cache-control': 'no-store', 'retry-after': '10', 'x-content-type-options': 'nosniff' })
    res.end(method === 'HEAD' ? undefined : PREPARING_HTML)
  }

  /** @param {import('node:http').ServerResponse} res @param {string} target */
  function serve (res, target) {
    res.writeHead(200, { 'x-accel-redirect': target, 'content-length': 0 })
    res.end()
  }

  /** @param {number} userId */
  function askBuild (userId) {
    const t = now()
    const last = requestedAt.get(userId)
    if (last !== undefined && t - last < BUILD_REQUEST_INTERVAL_MS) return
    requestedAt.set(userId, t)
    try { requestBuild(userId) } catch (err) { log(JSON.stringify({ event: 'site_build_request_failed', user: userId, message: /** @type {Error} */ (err).message })) }
  }

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function decide (req, res) {
    const header = req.headers[SITE_PATH_HEADER]
    const wanted = classifySitePath(typeof header === 'string' ? header : null)
    if (!wanted) throw httpError(404, 'not_found')
    /** @type {Awaited<ReturnType<typeof identify>>} */
    let who
    try {
      who = await identify(req)
    } catch (err) {
      log(JSON.stringify({ event: 'site_decision_failed', message: /** @type {Error} */ (err).message }))
      throw httpError(503, 'unavailable')
    }
    if (!who) {
      if (wanted.kind !== 'page') throw httpError(401, 'unauthenticated')
      if (!(await exists(SIGNIN_FILE))) return preparing(res, /** @type {string} */ (req.method))
      return serve(res, `${USER_PREFIX}${SIGNIN_FILE}`)
    }
    if (who.open) return serve(res, `${OPEN_PREFIX}${wanted.file}`)
    if (who.userId === DEFAULT_USER_ID) return serve(res, `${USER_PREFIX}${wanted.file}`)
    // another user's tree: the id is the database's integer (assertUserId upstream), the rest is the allowlisted file
    const rel = `users/${who.userId}/${wanted.file}`
    if (wanted.kind === 'page' && !(await exists(rel))) {
      askBuild(who.userId)
      return preparing(res, /** @type {string} */ (req.method))
    }
    return serve(res, `${USER_PREFIX}${rel}`)
  }

  return {
    /** Handles GET / HEAD /site; false for any other path (the caller keeps routing).
     * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {URL} url */
    async handle (req, res, url) {
      if (url.pathname !== '/site') return false
      try {
        if (!hostAllowed(hostOfHeader(req.headers.host), allowedHosts)) throw httpError(421, 'misdirected')
        if (req.headers['x-hc-site'] !== '1') throw httpError(403, 'forbidden')
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          req.resume()
          send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' })
          return true
        }
        req.resume()
        await decide(req, res)
      } catch (thrown) {
        const err = /** @type {Partial<import('./http.js').HttpError> | null | undefined} */ (thrown)
        if (res.headersSent) return true
        if (err && err.status && err.code) send(res, err.status, { error: err.code })
        else {
          log(JSON.stringify({ event: 'site_error', message: err?.message ?? String(err) }))
          send(res, 500, { error: 'internal' })
        }
      }
      return true
    }
  }
}

/**
 * The open-mode marker (see the header): `sync()` makes <siteDir>/.hc-open-mode exist exactly while `isOpen()` says no user
 * has a password. A failing check (the database) changes nothing and never creates it; a site folder that cannot be written
 * is logged, never thrown. `start({ intervalMs })` runs sync on a timer (unref'd) until `stop()`.
 * @param {{ siteDir: string, isOpen: () => Promise<boolean>, log?: (line: string) => void }} options
 */
export function createSiteMarker ({ siteDir, isOpen, log = console.log }) {
  const file = path.join(siteDir, OPEN_MARKER)
  let running = false
  return {
    file,
    async sync () {
      if (running) return
      running = true
      try {
        const open = await isOpen()
        if (open) await fs.promises.writeFile(file, '')
        else await fs.promises.rm(file, { force: true })
      } catch (err) {
        log(JSON.stringify({ event: 'site_marker_failed', message: /** @type {Error} */ (err).message }))
      } finally {
        running = false
      }
    },
    /** @param {{ intervalMs: number }} options */
    start ({ intervalMs }) {
      const timer = setInterval(() => { void this.sync() }, intervalMs)
      timer.unref()
      return { stop: () => clearInterval(timer) }
    }
  }
}

#!/usr/bin/env node
/* The LAN stack the `lan-*` E2E projects run against (playwright.config.mjs `webServer`), the same pieces as a
 * LOOP server (docs/lan-services.md) without Docker:
 *
 *   - a fresh EMPTY Postgres database, created on the server TEST_DATABASE_URL points at (like `npm run test:pg`)
 *     and dropped on exit;
 *   - the data service (services/loop-ingest/src/server.js) in container mode (HC_BUILD=container): it runs the real
 *     migrations, then scripts/refresh.mjs builds the personal page from its own (empty) data into a temporary
 *     HC_SITE_DIR, and POST /sync rebuilds it, exactly like the loop-server image;
 *   - a small front server standing in for loop-web's nginx (services/loop-web/nginx.conf.template): it serves the
 *     published site THE WAY NGINX DOES since T4b (the page, status.json and the manuals are asked of the service's GET /site, whose
 *     X-Accel-Redirect it follows into the same /_open/ and /_user/ file patterns, with the same headers; /users/... and
 *     everything else is a 404; with the service down it falls back to the owner's files only while the open-mode marker
 *     exists, else 503) and proxies EXACTLY the routes nginx proxies, with the same path rewrites, methods and
 *     headers (Host: loop-ingest, X-Forwarded-Host = the browser's Host), so the service's Host / Origin checks
 *     run as in production. Everything else under /api/ is a 404. Each test is its own client, like each phone on a
 *     LAN: the data service rate-limits per client address, so the stand-in connects upstream from a loopback
 *     address of the test's own (CLIENT_HEADER, set by e2e/lan/fixtures.mjs), and strips that header. Only on Linux,
 *     where all of 127/8 reaches the loopback device; elsewhere (macOS configures 127.0.0.1 alone) every test shares
 *     the default address, as before, and a run with many LAN tests can meet the service's rate limits.
 *
 * It listens on 127.0.0.1:E2E_LAN_PORT (default 18290) once the first page is published, and tears everything
 * down (child, database, temporary folders) on SIGINT / SIGTERM. Run by hand to look at the stack in a browser:
 *   TEST_DATABASE_URL=postgres://postgres:x@127.0.0.1:5544/postgres node e2e/lan/stack.mjs */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ROOT, E2E_TZ } from '../paths.mjs';
import { BUILD_LOCK } from '../../scripts/lib/astro-build.mjs';
import { makeDemoData } from '../../scripts/make-demo-data.mjs';

export const LAN_PORT = Number(process.env.E2E_LAN_PORT || 18290);
const SERVICE = path.join(ROOT, 'services', 'loop-ingest');
/** @param {string} msg */
const log = (msg) => console.log(`[e2e-stack] ${msg}`);

/** The pg driver the data service installs (npm --prefix services/loop-ingest ci); the root package has none. */
function pgDriver() {
  return createRequire(path.join(SERVICE, 'package.json'))('pg');
}

/**
 * @param {string} url
 * @param {string} sql
 */
async function admin(url, sql) {
  const client = new (pgDriver().Client)({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** A free TCP port on loopback.
 * @returns {Promise<number>} */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
      srv.close(() => resolve(port));
    });
  });
}

/** @param {number} ms @returns {Promise<void>} */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** `pid` and every process below it (Linux `ps --ppid`): the data service and the page build it runs
 * (scripts/refresh.mjs and its Astro child). They stay in the stack's own process group, so a forced kill of that
 * group (Playwright's webServer escalation) ends them too; stop() walks the tree for the graceful path.
 * @param {number} pid
 * @returns {number[]} */
function processTree(pid) {
  const out = [pid];
  for (let i = 0; i < out.length; i++) {
    let kids = '';
    try {
      kids = execFileSync('ps', ['-o', 'pid=', '--ppid', String(out[i])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (caught) {
      const err = /** @type {{ status?: number | null, stderr?: unknown, code?: string, message?: string }} */ (caught);
      // exit 1 with no output is "no child"; anything else (no ps, a ps without --ppid) means the build children
      // cannot be found and may outlive the stop: say so instead of failing silently
      if (err.status !== 1 || String(err.stderr || '').trim()) log(`cannot list the children of ${out[i]} (${err.code || err.message}): the page build may outlive the stop`);
    }
    for (const k of kids.split(/\s+/).filter(Boolean)) out.push(Number(k));
  }
  return out;
}

/** @param {number} pid */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** SIGTERM the tree, then SIGKILL what is left; resolves once none of it runs.
 * @param {number} pid */
async function stopTree(pid) {
  let tree = processTree(pid);
  for (const p of tree) {
    try { process.kill(p, 'SIGTERM'); } catch {}
  }
  for (let i = 0; i < 50 && tree.some(alive); i++) await wait(100);
  tree = [...new Set([...tree, ...processTree(pid)])].filter(alive);
  for (const p of tree) {
    try { process.kill(p, 'SIGKILL'); } catch {}
  }
  for (let i = 0; i < 20 && tree.some(alive); i++) await wait(100);
}

/** Remove the repo's Astro build lock when the process holding it is gone (a page build killed by stop() never
 * releases it, and every later build would wait 10 minutes for it to go stale). A live holder's lock stays. */
function dropOrphanBuildLock() {
  let holder;
  try {
    holder = Number(fs.readFileSync(BUILD_LOCK, 'utf8').trim());
  } catch {
    return;
  }
  if (!Number.isInteger(holder) || holder <= 0) return;
  try {
    process.kill(holder, 0);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ESRCH') fs.rmSync(BUILD_LOCK, { force: true });
  }
}


/** nginx's /api route for a request: null (no such route: 404), { deny: true } (a method nginx's limit_except
 * refuses: 403), or { path, body, forwardHost, forwardProto }: the upstream path, whether the body is passed on, and whether the
 * browser's Host goes upstream as X-Forwarded-Host (the food / journal / auth blocks; the service checks a write's Origin
 * against it) and the scheme as X-Forwarded-Proto (the auth block: the session cookie's Secure flag). Cookies and Set-Cookie pass untouched. The X-HC-* headers pass through untouched, like nginx's proxy_set_header of the same value.
 * @param {string} method
 * @param {string} pathname
 * @returns {{ deny: true, path?: undefined, body?: undefined, forwardHost?: undefined, forwardProto?: undefined } | { deny?: undefined, path: string, body: boolean, forwardHost?: boolean, forwardProto?: boolean } | null} */
export function upstreamFor(method, pathname) {
  if (pathname === '/api/sync') return method === 'POST' ? { path: '/sync', body: false } : { deny: true };
  if (pathname === '/api/sync/status') return method === 'GET' ? { path: '/sync/status', body: false } : { deny: true };
  if (pathname.startsWith('/api/food/')) {
    return ['GET', 'POST', 'PUT', 'DELETE'].includes(method)
      ? { path: '/food/' + pathname.slice('/api/food/'.length), body: true, forwardHost: true }
      : { deny: true };
  }
  if (pathname.startsWith('/api/auth/')) {
    return ['GET', 'POST'].includes(method)
      ? { path: '/auth/' + pathname.slice('/api/auth/'.length), body: true, forwardHost: true, forwardProto: true }
      : { deny: true };
  }
  // nginx's /api/admin/ block: user management for a signed-in admin (ingest admin-routes.js)
  if (pathname.startsWith('/api/admin/')) {
    return ['GET', 'POST', 'PUT', 'DELETE'].includes(method)
      ? { path: '/admin/' + pathname.slice('/api/admin/'.length), body: true, forwardHost: true }
      : { deny: true };
  }
  if (pathname.startsWith('/api/journal/')) {
    return ['GET', 'PUT'].includes(method)
      ? { path: '/journal/' + pathname.slice('/api/journal/'.length), body: true, forwardHost: true }
      : { deny: true };
  }
  return null;
}

/** The request header naming the test a request belongs to (e2e/lan/fixtures.mjs sets it per browser context). */
export const CLIENT_HEADER = 'x-e2e-client';

/** Whether this host routes every 127/8 address to loopback (Linux), so a test can have an address of its own. */
const PER_CLIENT_ADDRESS = process.platform === 'linux';

/** A stable loopback address (127.x.y.z, never 127.0.0.1) for a client id: Linux routes all of 127/8 to lo.
 * @param {unknown} id */
export function clientAddress(id) {
  let h = 2166136261;
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const x = 1 + (h & 0xff) % 254;
  return `127.${x}.${(h >>> 8) & 0xff}.${1 + ((h >>> 16) & 0xff) % 254}`;
}

/** nginx's server-level headers (services/loop-web/nginx.conf.template), on every response like `add_header … always`. */
export const SECURITY_HEADERS = Object.freeze({
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "frame-ancestors 'none'",
});

/** @type {Record<string, string>} */
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.pdf': 'application/pdf' };

/** The paths of the site folder a browser may ask for (nginx's `= /`, `= /index.html`, `= /status.json` and the manuals regex). */
export const SITE_PATH = /^(?:\/|\/index\.html|\/status\.json|\/manuales\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf)$/;
/** nginx's internal location patterns (the service's X-Accel-Redirect lands there): scope, then the file. */
const INTERNAL_FILE = /^\/_(open|user)\/((?:users\/[0-9]+\/)?(?:index\.html|status\.json|signin\.html))$/;
const INTERNAL_MANUAL = /^\/_(open|user)\/((?:users\/[0-9]+\/)?manuales\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf)$/;
/** The open-mode marker the service keeps in the site folder (src/site-routes.js OPEN_MARKER). */
export const OPEN_MARKER = '.hc-open-mode';

/** What an internal redirect target names, or null (nginx's 404 for an internal location it does not match).
 * @param {unknown} target @returns {{ scope: 'open' | 'user', file: string, manual: boolean } | null} */
export function internalFor(target) {
  if (typeof target !== 'string') return null;
  const m = INTERNAL_FILE.exec(target);
  if (m) return { scope: /** @type {'open' | 'user'} */ (m[1]), file: m[2], manual: false };
  const p = INTERNAL_MANUAL.exec(target);
  return p ? { scope: /** @type {'open' | 'user'} */ (p[1]), file: p[2], manual: true } : null;
}

/** nginx's `$hc_cache` map: open mode keeps the old values, everything else is private + no-store.
 * @param {'open' | 'user'} scope @param {string} file */
export function cacheControlFor(scope, file) {
  if (scope === 'open') return file === 'status.json' ? 'no-cache, no-store' : 'no-cache';
  return 'private, no-store';
}

/** The headers an internal location sets on a served file (nginx's add_header lines there), on top of SECURITY_HEADERS.
 * @param {{ scope: 'open' | 'user', file: string, manual: boolean }} target @returns {Record<string, string>} */
export function internalHeaders({ scope, file, manual }) {
  /** @type {Record<string, string>} */
  const h = { 'cache-control': cacheControlFor(scope, file) };
  if (scope === 'user') h.vary = 'Cookie';
  if (manual) {
    h['content-security-policy'] = "default-src 'none'; object-src 'self'; frame-ancestors 'none'";
    h['content-disposition'] = 'inline';
  }
  return h;
}

/** nginx's `$hc_fallback_uri` map: the open-mode set only. @param {string} pathname */
export const fallbackUri = (pathname) => (pathname === '/' ? '/_open/index.html' : `/_open${pathname}`);

/**
 * Serves what an internal location would: the file of the site folder with its headers, 404 when it is not there.
 * @param {string} siteDir
 * @param {unknown} target the internal URI (X-Accel-Redirect value, or the fallback's)
 * @param {http.ServerResponse} res
 * @param {string} [method]
 */
function serveInternal(siteDir, target, res, method = 'GET') {
  const where = internalFor(target);
  const file = where ? path.join(siteDir, where.file) : null;
  if (!where || !file || !fs.existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  const headers = internalHeaders(where);
  // the page and status.json set one Content-Security-Policy (frame-ancestors only), the manuals their own: a header set earlier loses
  for (const name of Object.keys(headers)) res.removeHeader(name);
  res.writeHead(200, { 'content-type': where.manual ? 'application/pdf' : STATIC_TYPES[path.extname(file)] || 'application/octet-stream', ...headers });
  if (method === 'HEAD') return void res.end();
  // a file gone between the check and the open (it should not: refresh.mjs publishes by rename) ends this response,
  // never the server
  fs.createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
}

/** Asks the service who a page request is for, like nginx's /_hc/site block: GET /site with the cookie and the path, never the
 * browser's Authorization. Resolves { status, headers, body } or rejects when the service does not answer.
 * @param {{ ingestPort: number, req: http.IncomingMessage, pathname: string }} opts
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>} */
function askService({ ingestPort, req, pathname }) {
  /** @type {http.OutgoingHttpHeaders} */
  const headers = { host: 'loop-ingest', 'x-hc-site': '1', 'x-hc-site-path': pathname };
  if (req.headers.cookie) headers.cookie = req.headers.cookie;
  const client = req.headers[CLIENT_HEADER];
  return new Promise((resolve, reject) => {
    const up = http.request({
      host: '127.0.0.1', port: ingestPort, method: 'GET', path: '/site', headers, timeout: 15_000,
      ...(client && PER_CLIENT_ADDRESS ? { localAddress: clientAddress(client) } : {}),
    }, (upRes) => {
      /** @type {Buffer[]} */
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => resolve({ status: /** @type {number} */ (upRes.statusCode), headers: upRes.headers, body: Buffer.concat(chunks) }));
    });
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', reject);
    up.end();
  });
}

/** The page, status.json and the manuals, the way nginx serves them (see the header). @param {string} siteDir @param {number} ingestPort
 * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} pathname */
async function servePage(siteDir, ingestPort, req, res, pathname) {
  // nginx's /_hc/site block: limit_except GET (HEAD included)
  if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden');
  /** @type {{ status: number, headers: http.IncomingHttpHeaders, body: Buffer } | null} */
  let answer;
  try {
    answer = await askService({ ingestPort, req, pathname });
  } catch {
    answer = null;
  }
  // down (no answer) or "cannot decide" (502 / 503 / 504): the owner's files only while the open-mode marker exists, else 503
  if (!answer || [502, 503, 504].includes(answer.status)) {
    if (!fs.existsSync(path.join(siteDir, OPEN_MARKER))) return void res.writeHead(503, { 'content-type': 'text/plain' }).end('service unavailable');
    return serveInternal(siteDir, fallbackUri(pathname), res, req.method);
  }
  const redirect = answer.headers['x-accel-redirect'];
  if (answer.status === 200 && redirect) return serveInternal(siteDir, redirect, res, req.method);
  // anything else (401, 404, 202 "being prepared") goes to the browser as the service said it
  res.writeHead(answer.status, answer.headers);
  res.end(req.method === 'HEAD' ? undefined : answer.body);
}

/** The front server: the published site + nginx's /api proxy rules, upstream = the data service on `ingestPort`.
 * @param {{ siteDir: string, ingestPort: number }} opts */
export function createFront({ siteDir, ingestPort }) {
  return http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const url = new URL(/** @type {string} */ (req.url), 'http://front');
    if (!url.pathname.startsWith('/api/')) {
      // the four page routes ask the service; everything else is nginx's catch-all 404 (/users/..., /signin.html, /_open/..., ...)
      if (SITE_PATH.test(url.pathname)) return void servePage(siteDir, ingestPort, req, res, url.pathname);
      return res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
    const route = upstreamFor(/** @type {string} */ (req.method), url.pathname);
    if (!route) return res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    if (route.deny) return res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden');
    /** @type {http.OutgoingHttpHeaders} */
    const headers = {};
    // what nginx forwards by default (minus hop-by-hop headers) plus its explicit proxy_set_header lines
    for (const [k, v] of Object.entries(req.headers)) {
      if (!['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade'].includes(k)) headers[k] = v;
    }
    headers.host = 'loop-ingest';
    const client = req.headers[CLIENT_HEADER];
    delete headers[CLIENT_HEADER];
    if (route.forwardHost) headers['x-forwarded-host'] = req.headers.host;
    // nginx's $hc_forwarded_proto: https only when the tunnel in front said so, else the scheme this front saw (plain http)
    if (route.forwardProto) headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    // nginx's `proxy_set_header X-HC-Client-Address $remote_addr` (the auth block): always the address this front saw, never the browser's value
    if (route.forwardProto) headers['x-hc-client-address'] = req.socket.remoteAddress ?? '';
    if (!route.body) {
      delete headers['content-length'];
      delete headers['content-type'];
    }
    const up = http.request(
      {
        host: '127.0.0.1',
        port: ingestPort,
        method: req.method,
        path: route.path + url.search,
        headers,
        timeout: 15_000,
        ...(client && PER_CLIENT_ADDRESS ? { localAddress: clientAddress(client) } : {}),
      },
      (upRes) => {
        res.writeHead(/** @type {number} */ (upRes.statusCode), upRes.headers);
        upRes.pipe(res);
      },
    );
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway');
    });
    if (route.body) req.pipe(up);
    else {
      req.resume();
      up.end();
    }
  });
}

/** Runs the operator's user tool (services/loop-ingest/scripts/user.js) against a stack's database: `args` as on its command
 * line, `input` as the piped password. Resolves { code, stdout, stderr }.
 * @param {{ databaseUrl: string }} stack @param {string[]} args @param {string} [input]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>} */
export function runUserScript({ databaseUrl }, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(SERVICE, 'scripts', 'user.js'), ...args], {
      cwd: SERVICE, env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** Start the whole stack; resolves to { baseURL, databaseUrl, stop() } once the first page is published. `onStop(stop)` receives the
 * teardown before anything is created, so a signal during the (long) boot build still cleans up.
 * @param {{ databaseUrl?: string, port?: number, onStop?: (stop: () => Promise<void>) => void }} [opts]
 * @returns {Promise<{ baseURL: string, databaseUrl: string, stop: () => Promise<void> }>} */
export async function startStack({ databaseUrl = process.env.TEST_DATABASE_URL, port = LAN_PORT, onStop = () => {} } = {}) {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL is not set: the LAN E2E stack needs a Postgres it may CREATE DATABASE on');
  // every piece is created after the teardown that removes it exists
  /** @type {string | null} */
  let tmp = null;
  /** @type {string | null} */
  let dbName = null;
  /** @type {Promise<void> | null} */
  let creating = null; // the CREATE DATABASE in flight, which a stop must wait for before its DROP
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  let exited = false;
  /** @type {http.Server | null} */
  let front = null;
  /** @type {Promise<void> | null} */
  let stopping = null;
  /** @type {string} */
  let stackDatabaseUrl;
  const stop = () => (stopping ??= (async () => {
    const server = front;
    if (server) await new Promise((r) => server.close(() => r(undefined)));
    if (child) {
      // the data service AND the page build it may be running, which would otherwise keep writing into the folder
      // removed below
      await stopTree(/** @type {number} */ (child.pid));
      dropOrphanBuildLock();
    }
    // a stop during CREATE DATABASE waits for it: a DROP that ran first would find nothing and the database would stay
    if (creating) await creating.catch(() => {});
    if (dbName) await admin(databaseUrl, `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch((e) => log(`drop failed: ${e.message}`));
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  })());
  onStop(stop);

  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-e2e-'));
    const dirs = { data: path.join(tmp, 'data'), files: path.join(tmp, 'files'), site: path.join(tmp, 'site') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    // a synthetic Apple Health extract ending today (the demo generator, data/demo/README.md), as if the owner's
    // Shortcut had synced: the page then has the health history its Home day stepper and scores need
    const extract = path.join(dirs.data, 'extract');
    fs.mkdirSync(extract, { recursive: true });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: E2E_TZ }).format(new Date());
    for (const [file, text] of Object.entries(makeDemoData({ end: today }))) fs.writeFileSync(path.join(extract, file), text);

    dbName = `loop_e2e_${randomBytes(6).toString('hex')}`;
    creating = admin(databaseUrl, `CREATE DATABASE ${dbName}`);
    await creating;
    if (stopping) throw new Error('stopped during startup');
    const dbUrl = new URL(databaseUrl);
    dbUrl.pathname = `/${dbName}`;
    stackDatabaseUrl = dbUrl.toString();

    const ingestPort = await freePort();
    if (stopping) throw new Error('stopped during startup');
    child = spawn(process.execPath, [path.join(SERVICE, 'src', 'server.js')], {
      cwd: SERVICE,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmp,
        // the same zone as the browser clock (playwright.config.mjs), so the page and the service agree on "today"
        TZ: E2E_TZ,
        PORT: String(ingestPort),
        INGEST_TOKEN: randomBytes(32).toString('hex'),
        DATABASE_URL: dbUrl.toString(),
        HC_BUILD: 'container',
        HC_SITE_DIR: dirs.site,
        HC_DATA_DIR: dirs.data,
        HC_FILES_DIR: dirs.files,
        HC_VERSION: 'e2e',
        HC_REFRESH_MINUTES: '1440',
        TRIGGER_DIR: path.join(tmp, 'trigger'),
        ASTRO_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.once('exit', () => { exited = true; });

    // the boot build publishes status.json with publishedAt (scripts/refresh.mjs); a first build takes ~30-60 s
    const deadline = Date.now() + 240_000;
    const status = path.join(dirs.site, 'status.json');
    for (;;) {
      if (stopping) throw new Error('stopped during startup');
      if (exited) throw new Error('the data service exited during startup (its log is above)');
      if (Date.now() > deadline) throw new Error('no page published within 240 s');
      try {
        if (JSON.parse(fs.readFileSync(status, 'utf8')).publishedAt) break;
      } catch {}
      await wait(500);
    }
    const server = createFront({ siteDir: dirs.site, ingestPort });
    front = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(undefined));
    });
    log(`ready on http://127.0.0.1:${port} (data service :${ingestPort}, database ${dbName})`);
  } catch (err) {
    await stop();
    throw err;
  }
  return { baseURL: `http://127.0.0.1:${port}`, databaseUrl: stackDatabaseUrl, stop };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // registered before the start, so Ctrl-C or Playwright's SIGTERM during the boot build still tears down
  /** @type {(() => Promise<void>) | null} */
  let stop = null;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      if (stop) await stop();
      process.exit(0);
    });
  }
  await startStack({ onStop: (fn) => { stop = fn; } }).catch((err) => {
    console.error(`[e2e-stack] ${err.message}`);
    process.exit(1);
  });
}

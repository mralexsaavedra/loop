/* Static guards for the on-demand refresh wiring (services/loop-web nginx + compose + systemd units,
 * services/loop-ingest compose). They pin the SECURITY boundary: the loop-web server may proxy
 * exactly three exact ingest routes (POST /sync, GET /sync/status, and the Shortcut's bearer-checked
 * POST /ingest/health-auto-export) plus the food log prefix (/api/food/ -> /food/), the journal
 * prefix (/api/journal/ -> /journal/) and the login prefix (/api/auth/ -> /auth/), never a data
 * export endpoint. Since T4b the page, status.json and the manuals are no longer served from disk by their own URL: they are proxied
 * to the service's GET /site and nginx obeys its X-Accel-Redirect into internal locations (the tests pin that, and the fail-closed
 * fallback). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (/** @type {string[]} */ ...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const LOOP_WEB = path.join('services', 'loop-web');
const nginx = read(LOOP_WEB, 'nginx.conf.template');
/** @typedef {{ spec: string, body: string }} Location an nginx `location` block */
const planCompose = read(LOOP_WEB, 'docker-compose.yml');
const pathUnit = read(LOOP_WEB, 'systemd', 'loop-web-refresh.path');
const serviceUnit = read(LOOP_WEB, 'systemd', 'loop-web-refresh.service');
const ingestCompose = read('services', 'loop-ingest', 'docker-compose.yml');

/** `location <spec> { body }` blocks (bodies may hold one nested level, e.g. limit_except; a quoted
 * regex spec may hold braces).
 * @param {string} conf @returns {Location[]} */
function locations(conf) {
  return [...conf.matchAll(/location\s+((?:"[^"]*"|[^{"])+?)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => ({ spec: m[1].trim(), body: m[2] }));
}

test('nginx proxies ONLY /api/sync, /api/sync/status, /ingest/health-auto-export (exact), the /api/food/ + /api/journal/ + /api/auth/ + /api/admin/ prefixes and the internal page decision /_hc/site, to the loop-ingest service over loop-net', () => {
  const proxied = locations(nginx).filter((l) => /proxy_pass\s/.test(l.body));
  assert.deepEqual(proxied.map((l) => l.spec).sort(), ['/api/admin/', '/api/auth/', '/api/food/', '/api/journal/', '= /_hc/site', '= /api/sync', '= /api/sync/status', '= /ingest/health-auto-export']);
  const target = (/** @type {string} */ spec) => /** @type {RegExpExecArray} */ (/proxy_pass\s+([^;]+);/.exec(/** @type {Location} */ (proxied.find((l) => l.spec === spec)).body))[1];
  assert.equal(target('= /api/sync'), 'http://loop-ingest/sync');
  assert.equal(target('= /api/sync/status'), 'http://loop-ingest/sync/status');
  assert.equal(target('= /_hc/site'), 'http://loop-ingest/site');
  assert.match(/** @type {Location} */ (proxied.find((l) => l.spec === '= /api/sync')).body, /limit_except POST/);
  assert.match(/** @type {Location} */ (proxied.find((l) => l.spec === '= /api/sync/status')).body, /limit_except GET/);
  assert.equal((nginx.match(/proxy_pass\s/g) || []).length, 8, 'no other proxy_pass anywhere');
});

test('nginx /api/food/: ingest /food/ only, GET/POST/PUT/DELETE, the body passed, 16 KB cap, the X-HC-Food header forwarded', () => {
  const food = locations(nginx).find((l) => l.spec === '/api/food/');
  assert.ok(food, 'a prefix location for the food log');
  assert.match(food.body, /proxy_pass\s+http:\/\/loop-ingest\/food\/;/);
  assert.match(food.body, /limit_except GET POST PUT DELETE \{ deny all; \}/);
  assert.doesNotMatch(food.body, /proxy_pass_request_body off/, 'writes carry a JSON body');
  assert.match(food.body, /client_max_body_size 16k;/, 'same cap as the service');
  assert.match(food.body, /proxy_set_header X-HC-Food \$http_x_hc_food;/);
  assert.match(food.body, /proxy_set_header Host loop-ingest;/, 'the proxy hop names a host ingest allows');
  assert.match(food.body, /proxy_connect_timeout 5s;/);
  assert.match(food.body, /proxy_read_timeout 15s;/);
  assert.doesNotMatch(food.body, /add_header\s+Access-Control/i, 'never approves a cross-site request');
});

test('nginx /api/journal/: ingest /journal/ only, GET/PUT, 16 KB cap, the X-HC-Journal header forwarded', () => {
  const j = locations(nginx).find((l) => l.spec === '/api/journal/');
  assert.ok(j, 'a prefix location for the journal');
  assert.match(j.body, /proxy_pass\s+http:\/\/loop-ingest\/journal\/;/);
  assert.match(j.body, /limit_except GET PUT \{ deny all; \}/);
  assert.match(j.body, /client_max_body_size 16k;/, 'same cap as the service');
  assert.match(j.body, /proxy_set_header X-HC-Journal \$http_x_hc_journal;/);
  assert.match(j.body, /proxy_set_header Host loop-ingest;/);
  assert.doesNotMatch(j.body, /add_header\s+Access-Control/i, 'never approves a cross-site request');
});

test('nginx /api/auth/: ingest /auth/ only, GET/POST, 16 KB cap, the X-HC-Auth header, the browser scheme and the client address forwarded, cookies never stripped', () => {
  const a = locations(nginx).find((l) => l.spec === '/api/auth/');
  assert.ok(a, 'a prefix location for the login');
  assert.match(a.body, /proxy_pass\s+http:\/\/loop-ingest\/auth\/;/);
  assert.match(a.body, /limit_except GET POST \{ deny all; \}/);
  assert.doesNotMatch(a.body, /proxy_pass_request_body off/, 'login carries a JSON body');
  assert.match(a.body, /client_max_body_size 16k;/, 'same cap as the service');
  assert.match(a.body, /proxy_set_header X-HC-Auth \$http_x_hc_auth;/);
  assert.match(a.body, /proxy_set_header Host loop-ingest;/);
  for (const l of locations(nginx).filter((x) => x.spec !== '/api/auth/')) assert.doesNotMatch(l.body, /X-HC-Client-Address/, `${l.spec} never forwards a client address`);
  assert.match(a.body, /proxy_set_header X-Forwarded-Proto \$hc_forwarded_proto;/, 'ingest reads the scheme only from here');
  assert.match(a.body, /proxy_set_header X-HC-Client-Address \$remote_addr;/, 'ingest keys its per-address login budget on the address nginx saw (set here, so the browser cannot choose it)');
  assert.match(a.body, /limit_req zone=hc_api burst=\d+ nodelay;/, 'rate limited like every proxied route (ingest adds its own per-address / per-username limit)');
  assert.doesNotMatch(a.body, /add_header\s+Access-Control/i, 'never approves a cross-site request');
  // the session cookie must reach ingest and come back: nothing hides or rewrites it anywhere
  const directives = nginx.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(directives, /proxy_hide_header\s+Set-Cookie|proxy_set_header\s+Cookie|proxy_ignore_headers[^;]*Set-Cookie|proxy_cookie_/i);
  // X-Forwarded-Proto: the scheme nginx saw, or https when the tunnel in front said so; never an arbitrary client value
  const map = /map \$http_x_forwarded_proto \$hc_forwarded_proto \{([^}]*)\}/.exec(nginx);
  assert.ok(map, 'a map for the forwarded scheme');
  assert.deepEqual(map[1].split('\n').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean), ['default $scheme;', 'https https;']);
});

test('nginx /api/admin/: ingest /admin/ only, GET/POST/PUT/DELETE, 16 KB cap, the X-HC-Admin header, no CORS', () => {
  const a = locations(nginx).find((l) => l.spec === '/api/admin/');
  assert.ok(a, 'a prefix location for user management');
  assert.match(a.body, /proxy_pass\s+http:\/\/loop-ingest\/admin\/;/);
  assert.match(a.body, /limit_except GET POST PUT DELETE \{ deny all; \}/);
  assert.match(a.body, /client_max_body_size 16k;/, 'same cap as the service');
  assert.match(a.body, /proxy_set_header X-HC-Admin \$http_x_hc_admin;/);
  assert.match(a.body, /proxy_set_header Host loop-ingest;/);
  assert.match(a.body, /limit_req zone=hc_api burst=\d+ nodelay;/);
  assert.doesNotMatch(a.body, /add_header\s+Access-Control/i, 'never approves a cross-site request');
});

test('nginx /api/food/ + /api/journal/ + /api/auth/ + /api/admin/ forward the Host the browser asked for as X-Forwarded-Host (ingest binds the write Origin to it)', () => {
  for (const spec of ['/api/food/', '/api/journal/', '/api/auth/', '/api/admin/']) {
    const l = locations(nginx).find((x) => x.spec === spec);
    assert.match(/** @type {Location} */ (l).body, /proxy_set_header X-Forwarded-Host \$http_host;/, spec);
  }
});

test('nginx: everything else under /api is a 404; data endpoints are never named', () => {
  const api = locations(nginx).find((l) => l.spec === '/api/');
  assert.ok(api, 'a catch-all /api/ location exists');
  assert.match(api.body, /return 404;/);
  const directives = nginx.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(directives, /\/export|\/sync\/strava|\/healthz|\/documents/, 'no data export, Strava pull, health or documents endpoint is ever named');
  // the coach clone's mirror of the server's data root (services/loop-ingest/src/files-export.js): bearer only, never proxied
  for (const route of ['/export/files', '/export/file']) assert.ok(!directives.includes(route), `${route} is never named`);
  const specs = locations(nginx).map((l) => l.spec);
  assert.ok(!specs.some((s) => /^(\^~\s+|~\*?\s+)?\/ingest\/?$/.test(s) || /^(\^~\s+)?\/ingest\//.test(s)), 'no /ingest/ prefix or regex location: other /ingest/* paths stay 404');
  assert.deepEqual(specs.filter((s) => /ingest/.test(s)), ['= /ingest/health-auto-export'], 'the only ingest location is the exact Shortcut route');
});

// The iOS Shortcut posts its payload through loop-web when loop-web is the public entry (behind an
// SSO tunnel that bypasses /ingest/* and /api/sync); ingest checks the bearer itself.
test('nginx = /ingest/health-auto-export: exact, POST only, the body passed with the ingest cap, auth headers forwarded', () => {
  const ingest = locations(nginx).find((l) => l.spec === '= /ingest/health-auto-export');
  assert.ok(ingest, 'an EXACT-match location for the Shortcut upload');
  assert.match(ingest.body, /proxy_pass\s+http:\/\/loop-ingest\/ingest\/health-auto-export;/);
  assert.match(ingest.body, /limit_except POST \{ deny all; \}/);
  assert.doesNotMatch(ingest.body, /proxy_pass_request_body off/, 'the JSON payload is the whole point');
  assert.match(ingest.body, /client_max_body_size 8m;/, 'a Shortcut payload is a few hundred KB');
  const server = read('services', 'loop-ingest', 'src', 'server.js');
  const def = /DEFAULT_MAX_BODY_BYTES = ([\d\s*]+)$/m.exec(server);
  assert.ok(def, 'the ingest default MAX_BODY_BYTES is readable');
  const ingestMax = def[1].split('*').reduce((a, n) => a * Number(n.trim()), 1);
  const capMb = Number(/** @type {RegExpExecArray} */ (/client_max_body_size (\d+)m;/.exec(ingest.body))[1]);
  assert.ok(capMb * 1024 * 1024 <= ingestMax, 'the nginx cap never exceeds the ingest default');
  assert.match(ingest.body, /proxy_set_header Authorization \$http_authorization;/);
  assert.match(ingest.body, /proxy_set_header Automation-Name \$http_automation_name;/);
  assert.match(ingest.body, /proxy_set_header Content-Type \$content_type;/);
  assert.match(ingest.body, /proxy_set_header Host loop-ingest;/);
  assert.match(ingest.body, /proxy_connect_timeout 5s;/);
  assert.match(ingest.body, /proxy_read_timeout 60s;/);
  assert.match(ingest.body, /client_body_buffer_size 1m;/, 'a few-hundred-KB payload stays in memory');
  assert.doesNotMatch(ingest.body, /add_header\s+Access-Control/i);
});

test('nginx = /ingest/health-auto-export: a request without a Bearer token is refused (401) before the body is read', () => {
  const ingest = /** @type {Location} */ (locations(nginx).find((l) => l.spec === '= /ingest/health-auto-export'));
  assert.match(ingest.body, /if \(\$http_authorization !~\* "\^Bearer\\s\+\\S\+"\) \{ return 401; \}/);
  const re = new RegExp(/** @type {RegExpExecArray} */ (/!~\* "([^"]+)"/.exec(ingest.body))[1], 'i');
  for (const ok of ['Bearer abc123', 'bearer  x']) assert.ok(re.test(ok), ok);
  for (const bad of ['', 'Bearer', 'Bearer ', 'Basic abc', 'abc']) assert.ok(!re.test(bad), bad);
});

// Path normalization: an SSO proxy may match its bypass rules (/ingest/*, /api/sync) on the RAW path
// while nginx serves the normalized one (/ingest/%2e%2e/index.html -> the page). Refuse such paths.
test('nginx: a server-level guard refuses dot-segments, encoded dots / slashes / backslashes and // in the raw path (400)', () => {
  const server = nginx.slice(nginx.indexOf('server {'));
  const m = /if \(\$request_uri ~\* "([^"]+)"\) \{ return 400; \}/.exec(server);
  assert.ok(m, 'a $request_uri guard returning 400');
  assert.ok(server.indexOf(m[0]) < server.indexOf('location '), 'before the first location');
  const re = new RegExp(m[1], 'i');
  for (const bad of ['/ingest/%2e%2e/index.html', '/ingest/%2E%2E/status.json', '/ingest/../status.json', '/api/sync/..%2ffood/log',
    '/api/sync/%2F..', '/ingest/x%5c..%5cstatus.json', '//status.json', '/api//food/log', '/api/food/%2e/log', '/ingest/health-auto-export/..']) {
    assert.ok(re.test(bad), bad);
  }
  for (const ok of ['/', '/index.html', '/status.json', '/api/sync', '/api/sync/status', '/api/food/log?date=2026-10-01', '/api/food/products',
    '/api/food/log/42', '/api/food/off?q=a..b%2F%2e//x', '/ingest/health-auto-export']) {
    assert.ok(!re.test(ok), ok);
  }
});

// ---- T4b: each person is served only their own page (the service decides, nginx obeys) -----------------
const stripComments = (/** @type {string} */ conf) => conf.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const SITE_REWRITE = /^\s*set \$hc_site_path \$uri;\s*rewrite \^ \/_hc\/site last;\s*$/;

test('nginx page routes: /, /index.html, /status.json and a manual file are routed to the service decision and never served from disk by their own URL', () => {
  const locs = locations(nginx);
  const routed = locs.filter((l) => SITE_REWRITE.test(l.body));
  assert.deepEqual(routed.map((l) => l.spec).sort(), ['= /', '= /index.html', '= /status.json', '~ "^/manuales/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\\.pdf$"']);
  for (const l of routed) assert.doesNotMatch(l.body, /alias|try_files|root|proxy_pass|add_header/, `${l.spec}: no static serving of its own`);
  // the only locations that read the site folder are internal ones (a browser can never name them)
  for (const l of locs.filter((x) => /\balias\b|try_files/.test(x.body))) assert.match(l.body, /^\s*internal;/m, `${l.spec}: internal`);
  assert.doesNotMatch(stripComments(nginx), /^\s*index\s/m, 'no directory index: nothing is served by a bare directory');
  // everything else (/users/..., /signin.html, the marker, a temp file) is a 404, and a direct /_open/ or /_user/ is internal-only (404)
  const rest = locs.find((l) => l.spec === '/');
  assert.ok(rest, 'a catch-all location /');
  assert.match(rest.body, /^\s*return 404;\s*$/m);
  assert.ok(!locs.some((l) => /^(\^~\s+|~\*?\s+"?\^?)?\/users/.test(l.spec)), '/users is never a location: another user\'s tree is not served');
  assert.doesNotMatch(stripComments(nginx), /autoindex on/);
});

test('nginx /_hc/site: internal, GET only, the browser\'s cookie goes through and its Authorization does not, no body, the path as a header, its own rate budget, gzip off', () => {
  const l = /** @type {Location} */ (locations(nginx).find((x) => x.spec === '= /_hc/site'));
  assert.ok(l, 'the decision location');
  assert.match(l.body, /^\s*internal;/m);
  assert.match(l.body, /limit_except GET \{ deny all; \}/);
  assert.match(l.body, /proxy_pass_request_body off;/);
  assert.match(l.body, /proxy_set_header Host loop-ingest;/, 'the hop names a host ingest allows');
  assert.match(l.body, /proxy_set_header X-HC-Site 1;/);
  assert.match(l.body, /proxy_set_header X-HC-Site-Path \$hc_site_path;/);
  assert.match(l.body, /proxy_set_header Authorization "";/, 'a bearer the browser sends is no identity for a page');
  assert.doesNotMatch(l.body, /proxy_set_header Cookie|proxy_hide_header|proxy_ignore_headers/, 'cookies and the redirect header are never touched');
  assert.match(l.body, /limit_req zone=hc_site burst=\d+ nodelay;/);
  assert.match(l.body, /proxy_connect_timeout 5s;/);
  assert.match(l.body, /proxy_read_timeout 15s;/);
  assert.match(l.body, /proxy_intercept_errors on;/);
  assert.match(l.body, /error_page 502 503 504 = @hc_open_fallback;/);
  assert.doesNotMatch(l.body, /add_header\s+Access-Control/i);
  // the names agree with the service (src/site-routes.js)
  const site = read('services', 'loop-ingest', 'src', 'site-routes.js');
  assert.match(site, /SITE_PATH_HEADER = 'x-hc-site-path'/);
  assert.match(site, /OPEN_PREFIX = '\/_open\/'/);
  assert.match(site, /USER_PREFIX = '\/_user\/'/);
});

/** The internal static locations (the service's redirect lands there). */
const internalFiles = () => locations(nginx).filter((l) => /^~\s+"\^\/_\(\?<hc_scope>/.test(l.spec));

test('nginx internal file locations: only /_open/ and /_user/ with a strict file-name pattern, never directly reachable, never users/ names outside the pattern', () => {
  const files = internalFiles();
  assert.equal(files.length, 2, 'the page-ish files and the manuals');
  for (const l of files) {
    assert.match(l.body, /^\s*internal;/m, l.spec);
    // a literal root: nginx refuses to start with $document_root in an alias ("cannot be used in the alias directive")
    assert.match(l.body, /alias \/usr\/share\/nginx\/html\/\$hc_file;/, l.spec);
    assert.doesNotMatch(l.body, /proxy_pass|try_files|autoindex on/, l.spec);
  }
  const [page, manual] = files.map((l) => new RegExp(/** @type {RegExpExecArray} */ (/^~\s+"([^"]+)"$/.exec(l.spec))[1]));
  for (const ok of ['/_open/index.html', '/_open/status.json', '/_user/index.html', '/_user/signin.html', '/_user/users/2/index.html', '/_user/users/12/status.json']) {
    assert.ok(page.test(ok), ok);
    assert.equal(/** @type {RegExpExecArray} */ (page.exec(ok)).groups?.hc_scope, ok.startsWith('/_open') ? 'open' : 'user');
  }
  for (const ok of ['/_open/manuales/a.pdf', '/_user/manuales/a-b.1.pdf', '/_user/users/2/manuales/a.pdf']) assert.ok(manual.test(ok), ok);
  for (const bad of ['/_user/users/../index.html', '/_user/../index.html', '/_user/users/a/index.html', '/_user/users//index.html', '/_user/users/2/../1/index.html', '/_user/index.html/', '/_user/index.html/x',
    '/_user/.hc-open-mode', '/_user/status.json.tmp', '/_user/.index.html.1.tmp', '/_other/index.html', '/_user/users/2', '/_user/manuales/a.txt', '/_user/manuales/../index.html', '/_user/manuales/a/b.pdf', '/users/2/index.html', '/index.html']) {
    assert.ok(!page.test(bad) && !manual.test(bad), bad);
  }
  // the service builds the names it redirects to out of exactly this vocabulary
  const site = read('services', 'loop-ingest', 'src', 'site-routes.js');
  assert.match(site, /SIGNIN_FILE = 'signin\.html'/);
});

test('nginx internal files: the SAME seven security headers as every served file before T4b, the cache headers from the maps (open mode = exactly the old ones)', () => {
  for (const l of internalFiles()) for (const re of SECURITY_HEADERS) assert.match(l.body, re, `${l.spec}: ${re}`);
  const [page, manual] = internalFiles();
  assert.match(page.body, /add_header Cache-Control \$hc_cache;/);
  assert.match(manual.body, /add_header Cache-Control \$hc_cache always;/);
  assert.match(manual.body, /types \{ \}/);
  assert.match(manual.body, /default_type application\/pdf;/);
  assert.match(manual.body, /add_header Content-Disposition inline always;/);
  assert.match(manual.body, /add_header Content-Security-Policy "default-src 'none'; object-src 'self'; frame-ancestors 'none'" always;/);
  // the maps, evaluated: open mode keeps today's values and no Vary; a session (or the sign-in page) is private + no-store with Vary: Cookie
  const cache = /map "\$hc_scope:\$hc_file" \$hc_cache \{([^}]*)\}/.exec(nginx);
  assert.ok(cache, 'the cache map');
  const rows = [...cache[1].matchAll(/^\s*(?:"([^"]+)"|(default))\s+"([^"]*)";/gm)].map((m) => [m[1] ?? 'default', m[3]]);
  assert.deepEqual(rows, [['default', 'private, no-store'], ['open:status.json', 'no-cache, no-store'], ['~^open:', 'no-cache']]);
  const evalCache = (/** @type {string} */ scope, /** @type {string} */ file) => {
    const key = `${scope}:${file}`;
    const exact = rows.find(([k]) => k === key);
    if (exact) return exact[1];
    const re = rows.find(([k]) => k.startsWith('~') && new RegExp(k.slice(1)).test(key));
    return re ? re[1] : rows.find(([k]) => k === 'default')?.[1];
  };
  assert.equal(evalCache('open', 'index.html'), 'no-cache', 'the page, as before');
  assert.equal(evalCache('open', 'status.json'), 'no-cache, no-store', 'status.json, as before');
  assert.equal(evalCache('open', 'manuales/a.pdf'), 'no-cache', 'a manual, as before');
  for (const file of ['index.html', 'status.json', 'signin.html', 'users/2/index.html', 'users/2/manuales/a.pdf']) assert.equal(evalCache('user', file), 'private, no-store', file);
  const vary = /map \$hc_scope \$hc_vary \{([^}]*)\}/.exec(nginx);
  assert.ok(vary);
  assert.deepEqual([...vary[1].matchAll(/^\s*(\w+)\s+"([^"]*)";/gm)].map((m) => [m[1], m[2]]), [['default', 'Cookie'], ['open', '']]);
});

test('nginx fail closed: with the service down the owner\'s static files are served ONLY while the open-mode marker exists, else 503; the fallback can never reach /_user/', () => {
  const fb = /** @type {Location} */ (locations(nginx).find((l) => l.spec === '@hc_open_fallback'));
  assert.ok(fb, 'the named fallback location');
  const body = fb.body.trim().split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  assert.deepEqual(body, ['if (!-f $document_root/.hc-open-mode) { return 503; }', 'rewrite ^ $hc_fallback_uri last;'], 'the marker test comes first and nothing else is in the way');
  const map = /map \$hc_site_path \$hc_fallback_uri \{([^}]*)\}/.exec(nginx);
  assert.ok(map, 'a map for the fallback target');
  const rows = [...map[1].matchAll(/^\s*(\S+)\s+(\S+);/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, [['default', '/_open$hc_site_path'], ['/', '/_open/index.html']]);
  for (const [, target] of rows) assert.ok(target.startsWith('/_open'), `${target}: the open-mode set only`);
  // the only error_page in the whole file is the page decision's; nothing else mentions the marker or the fallback
  const directives = stripComments(nginx);
  assert.equal((directives.match(/error_page /g) || []).length, 1);
  assert.equal((directives.match(/\.hc-open-mode/g) || []).length, 1);
  assert.equal((directives.match(/@hc_open_fallback/g) || []).length, 2, 'the error_page and its location');
  // the marker's name is the service's (src/site-routes.js OPEN_MARKER)
  assert.match(read('services', 'loop-ingest', 'src', 'site-routes.js'), /OPEN_MARKER = '\.hc-open-mode'/);
});

test('nginx: the sign-in page is only ever reached through the service (signin.html is no location of its own, direct or internal-only)', () => {
  const directives = stripComments(nginx);
  assert.ok(!locations(nginx).some((l) => /signin/.test(l.spec) && !/hc_scope/.test(l.spec)));
  assert.equal((directives.match(/signin\\\.html/g) || []).length, 1, 'named once, inside the internal pattern');
});

test('loop-web compose: nginx template mount, no host-gateway alias and no ingest host port (it proxies over loop-net)', () => {
  assert.doesNotMatch(planCompose, /extra_hosts|host-gateway|host\.docker\.internal|INGEST_PORT/);
  assert.match(planCompose, /\.\/nginx\.conf\.template:\/etc\/nginx\/templates\/default\.conf\.template:ro/);
  assert.match(planCompose, /\.\/site:\/usr\/share\/nginx\/html:ro/, 'still only ./site is served');
});

// INGEST_BIND=127.0.0.1 must never cut loop-web off: nginx reaches ingest over the ingest
// stack's named network by service name, never through the host-published port (host.docker.internal is the
// Docker bridge gateway, which a 127.0.0.1 / LAN-IP publish does not cover).
test('loop-net: the ingest stack names its network, loop-web joins it as external, both with the same HC_INSTANCE-suffixed name', () => {
  const net = (/** @type {string} */ compose) => /^networks:\n {2}default:\n(?:\s+#.*\n)*((?:\s{4}\S.*\n?)+)/m.exec(compose)?.[1] ?? '';
  const NAME = /^\s+name: loop-net\$\{HC_INSTANCE:\+-\$\{HC_INSTANCE\}\}$/m;
  assert.match(net(ingestCompose), NAME, 'loop-ingest names its default network');
  assert.doesNotMatch(net(ingestCompose), /external/, 'loop-ingest creates it');
  assert.match(net(planCompose), NAME, 'loop-web joins the same name');
  assert.match(net(planCompose), /^\s+external: true$/m, 'loop-web never creates it (start order: ingest first)');
});

test('nginx: no host.docker.internal / host port left; one upstream loop-ingest:8088 resolved at run time by Docker DNS', () => {
  const directives = nginx.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(directives, /host\.docker\.internal|INGEST_PORT/);
  const targets = [...directives.matchAll(/proxy_pass\s+([^;]+);/g)].map((m) => m[1]);
  assert.equal(targets.length, 8);
  for (const t of targets) assert.match(t, /^http:\/\/loop-ingest\//, t);
  assert.match(directives, /^resolver 127\.0\.0\.11 valid=\d+s ipv6=off;$/m, 'Docker embedded DNS: a recreated ingest container is followed');
  assert.match(directives, /upstream loop-ingest \{\n\s+zone loop-ingest \d+k;\n\s+server loop-ingest:8088 resolve;\n\s*\}/,
    'resolve: nginx starts and serves the page while ingest is down');
});

test('loop-net rendered by docker compose: plain name by default, the instance suffix for a second install', { skip: spawnSync('docker', ['compose', 'version']).status === 0 ? false : 'docker compose not installed' }, () => {
  const render = (/** @type {string} */ dir, /** @type {Record<string, string>} */ env) => {
    const r = spawnSync('docker', ['compose', '-f', path.join(ROOT, dir, 'docker-compose.yml'), '--project-directory', fs.mkdtempSync(path.join(os.tmpdir(), 'hc-compose-')), 'config', '--format', 'json'],
      { env: { PATH: process.env.PATH, HOME: os.tmpdir(), POSTGRES_USER: 'u', POSTGRES_PASSWORD: 'p', POSTGRES_DB: 'd', INGEST_TOKEN: 't', INGEST_PORT: '8088', ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).networks.default;
  };
  for (const [env, name] of /** @type {Array<[Record<string, string>, string]>} */ ([[{}, 'loop-net'], [{ HC_INSTANCE: 'second' }, 'loop-net-second']])) {
    const ingest = render(path.join('services', 'loop-ingest'), env);
    const web = render(LOOP_WEB, env);
    assert.equal(ingest.name, name);
    assert.ok(!ingest.external, 'ingest creates it');
    assert.equal(web.name, name);
    assert.equal(web.external, true);
  }
});

test('loop-ingest compose bind-mounts the trigger dir', () => {
  assert.match(ingestCompose, /-\s*\.\/trigger:\/trigger/);
  assert.match(ingestCompose, /TRIGGER_DIR:\s*\/trigger/);
});

test('loop-ingest compose: the database volume has an explicit name, independent of the project name', () => {
  assert.match(ingestCompose, /^\s+- loop-db-data:\/var\/lib\/postgresql\/data$/m);
  assert.match(ingestCompose, /^volumes:\n {2}loop-db-data:\n(?:\s+#.*\n)*\s+name: loop-db-data\$\{HC_INSTANCE:\+-\$\{HC_INSTANCE\}\}$/m);
  assert.match(ingestCompose, /^\s+container_name: loop-db\$\{HC_INSTANCE:\+-\$\{HC_INSTANCE\}\}$/m);
});

test('systemd path unit watches the trigger file and starts the refresh service', () => {
  assert.match(pathUnit, /^PathModified=\/path\/to\/loop\/services\/loop-ingest\/trigger\/refresh$/m);
  assert.match(pathUnit, /^Unit=loop-web-refresh\.service$/m);
  assert.match(pathUnit, /^WantedBy=multi-user\.target$/m);
});

test('systemd service: oneshot running refresh.sh from the repo as the repo OWNER (placeholder), waiting for the lock', () => {
  assert.match(serviceUnit, /^Type=oneshot$/m);
  assert.match(serviceUnit, /^User=REPO_OWNER$/m, 'a placeholder the installer must replace, never a hardcoded root');
  assert.doesNotMatch(serviceUnit, /^User=root$/m);
  assert.match(serviceUnit, /^WorkingDirectory=\/path\/to\/loop$/m);
  assert.match(serviceUnit, /^ExecStart=\/path\/to\/loop\/services\/loop-web\/refresh\.sh$/m);
  assert.match(serviceUnit, /^Environment=PLAN_WEB_WAIT_LOCK=1$/m);
  const timeout = Number(/** @type {RegExpExecArray} */ (/^TimeoutStartSec=(\d+)$/m.exec(serviceUnit))[1]);
  assert.ok(timeout >= 900 + 3 * (300 + 900 + 300), 'covers the lock wait + 3 passes of sync/npm ci/generate');
});

test('systemd service is hardened: no new privileges, read-only system and home, writable repo only', () => {
  const directives = serviceUnit.split('\n').map((l) => l.trim());
  for (const line of ['NoNewPrivileges=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'ProtectHome=read-only', 'ReadWritePaths=/path/to/loop',
    'CacheDirectory=loop-web-refresh', 'Environment=npm_config_cache=/var/cache/loop-web-refresh']) {
    assert.ok(directives.includes(line), line);
  }
});

test('systemd service: kernel, control groups, SUID, personality, realtime, namespaces and syscall architecture locked down; files stay world-readable for nginx', () => {
  const directives = serviceUnit.split('\n').map((l) => l.trim());
  for (const line of ['ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectKernelLogs=yes', 'ProtectControlGroups=yes', 'RestrictSUIDSGID=yes',
    'LockPersonality=yes', 'RestrictRealtime=yes', 'RestrictNamespaces=yes', 'SystemCallArchitectures=native', 'UMask=0022']) {
    assert.ok(directives.includes(line), line);
  }
  // nginx in the loop-web container reads ./site as another uid: a stricter umask (0027) would make the page 403
  assert.ok(!directives.some((l) => /^UMask=00[2-7]7$/.test(l)), 'never a umask that hides ./site from other users');
  // node's JIT needs writable + executable memory
  assert.ok(!directives.some((l) => l.startsWith('MemoryDenyWriteExecute=')), 'no MemoryDenyWriteExecute (breaks node)');
});

test('refresh.sh does not override the safe.directory setting (the unit runs as the repo owner)', () => {
  assert.doesNotMatch(read(LOOP_WEB, 'refresh.sh'), /safe\.directory/);
});

test('every error code refresh.sh can write has a human reason in the page copy (es + en)', async () => {
  const { es, en } = await import('../web/src/i18n/sync-templates.mjs');
  const codes = [...read(LOOP_WEB, 'refresh.sh').matchAll(/^\s*fail ([a-z_]+) /gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(codes)].sort(), ['branch', 'build', 'install', 'lock', 'sanity']);
  for (const code of [...codes, 'trigger_write']) {
    assert.ok(/** @type {Record<string, string>} */ (es.errors)[code] && /** @type {Record<string, string>} */ (en.errors)[code], code);
  }
});

test('no personal paths in the tracked loop-web files', () => {
  for (const text of [nginx, planCompose, pathUnit, serviceUnit, read(LOOP_WEB, 'refresh.sh'), read(LOOP_WEB, 'README.md')]) {
    assert.doesNotMatch(text, /\/root\/|\/home\/|\/Users\//);
  }
});

// ---- DNS rebinding: a Host allowlist for EVERY path ----------------------------------------------
const hostsScript = path.join(ROOT, LOOP_WEB, 'hosts.sh');

/** The map block that decides $hc_host_ok, and its regex keys as JS RegExps (PCRE subset). */
function hostMap() {
  const m = /map \$host \$hc_host_ok \{\n([\s\S]*?)\n\}/.exec(nginx);
  assert.ok(m, 'a map $host $hc_host_ok block');
  const regexes = [...m[1].matchAll(/"~([^"]+)"\s+1;/g)].map((x) => new RegExp(x[1]));
  return { body: m[1], regexes };
}
const allowedByMap = (/** @type {string} */ host) => {
  const { body, regexes } = hostMap();
  const literal = [...body.matchAll(/^\s*([a-z0-9.-]+)\s+1;/gm)].map((x) => x[1]);
  return literal.includes(host) || regexes.some((r) => r.test(host));
};

test('nginx: every request is checked against the Host map at SERVER level (421 otherwise), before any location', () => {
  const { body } = hostMap();
  assert.match(body, /default\s+0;/, 'unknown names are refused by default');
  assert.match(body, /^\s*localhost\s+1;/m);
  assert.match(body, /include \/etc\/nginx\/conf\.d\/hc-extra-hosts\.map;/, 'the optional extra names (in conf.d: a tmpfs, the root filesystem is read-only)');
  const server = nginx.slice(nginx.indexOf('server {'));
  const guard = server.indexOf('if ($hc_host_ok = 0) { return 421; }');
  assert.ok(guard > 0, 'server-level guard');
  assert.ok(guard < server.indexOf('location '), 'before the first location, so it covers the page, status.json and /api/*');
});

test('nginx Host map: IP literals (v4, bracketed v6) and localhost pass; any other name (a rebinding domain) does not', () => {
  for (const h of ['192.168.1.10', '10.0.0.5', '127.0.0.1', '[::1]', '[fd00::12]', '[fe80::1:2]', 'localhost']) assert.equal(allowedByMap(h), true, h);
  for (const h of ['evil.example', '192.168.1.10.nip.io', 'a.192.168.1.10', '1.2.3.4.evil.example', '[::1].evil.example', 'localhost.evil.example', '', 'plan.lan']) {
    assert.equal(allowedByMap(h), false, h);
  }
});

test('loop-web compose: PLAN_WEB_EXTRA_HOSTS (empty by default) and the entrypoint script that renders it', () => {
  assert.match(planCompose, /PLAN_WEB_EXTRA_HOSTS:\s*\$\{PLAN_WEB_EXTRA_HOSTS:-\}/);
  assert.match(planCompose, /\.\/hosts\.sh:\/docker-entrypoint\.d\/15-hc-hosts\.sh:ro/);
  assert.ok(fs.statSync(hostsScript).mode & 0o111, 'executable (the nginx entrypoint skips non-executable scripts)');
});

/** @param {string} [value] */
function renderHosts(value) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-hosts-')), 'hosts.map');
  const r = spawnSync('sh', [hostsScript], { env: { PATH: process.env.PATH, HC_HOSTS_MAP: out, ...(value === undefined ? {} : { PLAN_WEB_EXTRA_HOSTS: value }) }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { map: fs.readFileSync(out, 'utf8'), stderr: r.stderr };
}

test('hosts.sh: comma / space separated names, lowercased, one exact map entry each; invalid ones are skipped with a warning', () => {
  assert.equal(renderHosts(undefined).map, '', 'nothing by default');
  assert.equal(renderHosts('').map, '');
  const r = renderHosts(' Plan.Lan, nas.home.arpa  bad_host;x .dot trailing. ~^.*$ ');
  assert.equal(r.map, 'plan.lan 1;\nnas.home.arpa 1;\n');
  for (const bad of ['bad_host;x', '.dot', 'trailing.', '~^.*$']) assert.match(r.stderr, new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('loop-ingest compose passes FOOD_ALLOWED_HOSTS (empty by default) for the same extra names', () => {
  assert.match(ingestCompose, /FOOD_ALLOWED_HOSTS:\s*\$\{FOOD_ALLOWED_HOSTS:-\}/);
});

test('nginx: gzip at SERVER level for the page, status.json, CSS / JS and JSON; never on the proxied ingest routes', () => {
  const server = nginx.slice(nginx.indexOf('server {'));
  const head = server.slice(0, server.indexOf('location '));
  assert.match(head, /^\s*gzip on;/m, 'server-level gzip');
  assert.match(head, /^\s*gzip_vary on;/m, 'Vary: Accept-Encoding for caches');
  assert.match(head, /^\s*gzip_min_length 1024;/m);
  assert.match(head, /^\s*gzip_comp_level 5;/m);
  const types = /^\s*gzip_types ([^;]+);/m.exec(head);
  assert.ok(types, 'gzip_types listed');
  assert.deepEqual(types[1].trim().split(/\s+/).sort(), ['application/javascript', 'application/json', 'text/css'],
    'text/html is always compressed once gzip is on (listing it is a duplicate-MIME warning)');
  assert.doesNotMatch(nginx.slice(0, nginx.indexOf('server {')), /^\s*gzip/m, 'nothing outside the server block');
  // Proxied responses reflect request input (food search, labels) next to stored data: never compress
  // them (a BREACH-style length oracle), and their bodies are small anyway.
  assert.match(head, /#[^\n]*every block that proxies to ingest MUST set `gzip off;`[^\n]*\n\s*gzip on;/, 'the rule is written next to gzip on');
  // every location that proxies (any proxy_pass, however many there are), not a fixed list
  const proxied = locations(nginx).filter((x) => /proxy_pass\s/.test(x.body));
  assert.equal(proxied.length, (nginx.match(/^\s*proxy_pass\s/gm) || []).length, 'every proxy_pass sits in a parsed location');
  for (const l of proxied) assert.match(l.body, /^\s*gzip off;/m, `${l.spec}: gzip off`);
});

// ---- device manuals: /manuales/<file>.pdf (published by refresh.sh, served through the service) --------
test('nginx /manuales/: only a bare .pdf file name is routed (the publisher\'s own pattern), as an inline PDF with nosniff; everything else there is a 404', async () => {
  const locs = locations(nginx);
  const routed = locs.find((l) => /^~\s/.test(l.spec) && l.spec.includes('/manuales/') && SITE_REWRITE.test(l.body));
  assert.ok(routed, 'a regex location that routes the manual files to the service');
  const pattern = /^~\s+"([^"]+)"$/.exec(routed.spec);
  assert.ok(pattern, 'a quoted regex');
  const re = new RegExp(pattern[1]);
  for (const ok of ['/manuales/acme-bike-computer-100-manual-es.pdf', '/manuales/example-ems-suit-7-manual.pdf', '/manuales/A.pdf']) assert.ok(re.test(ok), ok);
  for (const bad of ['/manuales/', '/manuales/x.txt', '/manuales/.x.pdf', '/manuales/a/b.pdf', '/manuales/x.PDF', '/manuales/x.pdf/', '/x/manuales/x.pdf', '/manuales/x.pdfx']) {
    assert.ok(!re.test(bad), bad);
  }
  // nginx and the publisher accept the same file names
  const { MANUAL_FILE_RE } = await import('../lib/profile/profile.mjs');
  assert.equal(pattern[1], `^/manuales/${MANUAL_FILE_RE.source.slice(1)}`);
  const pdf = internalFiles()[1];
  assert.match(pdf.body, /types \{ \}/, 'no extension-based type');
  assert.match(pdf.body, /default_type application\/pdf;/);
  assert.match(pdf.body, /add_header X-Content-Type-Options nosniff always;/);
  assert.match(pdf.body, /add_header Content-Disposition inline always;/);
  assert.match(pdf.body, /add_header Content-Security-Policy "default-src 'none'; object-src 'self'; frame-ancestors 'none'" always;/,
    'a restrictive CSP that still lets the built-in PDF viewer render inline (CSP `sandbox` blocks it)');
  assert.match(pdf.body, /add_header Cache-Control \$hc_cache always;/, 'a location add_header drops the server one: re-added');
  assert.match(pdf.body, /autoindex off;/);
  assert.doesNotMatch(pdf.body, /proxy_pass/);
  assert.match(/** @type {Location} */ (locations(nginx).find((l) => l.spec === '= /_hc/site')).body, /limit_except GET \{ deny all; \}/, 'GET (and HEAD) only');
  const rest = locs.find((l) => l.spec === '/manuales/');
  assert.ok(rest, 'a prefix location (not ^~, so the regex above still wins) for everything else');
  assert.match(rest.body, /return 404;/);
});

test('nginx /manuales/ sits behind the server-level Host and raw-path guards (both precede every location)', () => {
  const server = nginx.slice(nginx.indexOf('server {'));
  const first = server.indexOf('location ');
  assert.ok(server.indexOf('if ($hc_host_ok = 0) { return 421; }') < first);
  assert.ok(server.indexOf('if ($request_uri ~*') < first);
  const re = new RegExp(/** @type {RegExpExecArray} */ (/if \(\$request_uri ~\* "([^"]+)"\)/.exec(server))[1], 'i');
  for (const bad of ['/manuales/../status.json', '/manuales/%2e%2e/index.html', '/manuales//x.pdf', '/manuales/a%2fb.pdf']) assert.ok(re.test(bad), bad);
});

test('the SSO docs keep /manuales/ behind SSO (never in a bypass rule)', () => {
  const readme = read(LOOP_WEB, 'README.md');
  assert.match(readme, /`\/manuales\/`[^\n]*stays behind SSO/);
});

// Security headers on every response: the page writes food and journal entries, so it must not be framed by
// another site (clickjacking), sniffed as another type or leak its URL. nginx drops ALL inherited add_header
// lines in a block that has its own, so every block with an add_header repeats the set.
const SECURITY_HEADERS = [
  /add_header\s+Cross-Origin-Opener-Policy\s+same-origin\s+always;/,
  /add_header\s+Cross-Origin-Resource-Policy\s+same-origin\s+always;/,
  /add_header\s+Permissions-Policy\s+"camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\), usb=\(\)"\s+always;/,
  /add_header\s+X-Content-Type-Options\s+nosniff\s+always;/,
  /add_header\s+X-Frame-Options\s+DENY\s+always;/,
  /add_header\s+Referrer-Policy\s+no-referrer\s+always;/,
  /add_header\s+Content-Security-Policy\s+"[^"]*frame-ancestors 'none'[^"]*"\s+always;/,
];
test('nginx: server_tokens off and the security headers at server level and in every block with its own add_header', () => {
  const directives = nginx.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(directives, /server_tokens\s+off;/);
  const server = directives.slice(directives.indexOf('server {'), directives.search(/^\s*location\s/m));
  for (const re of SECURITY_HEADERS) assert.match(server, re, `server level: ${re}`);
  const withHeaders = locations(nginx).filter((l) => /add_header\s/.test(l.body));
  assert.ok(withHeaders.length >= 2, 'the internal page and manual locations set their own headers');
  for (const l of withHeaders) for (const re of SECURITY_HEADERS) assert.match(l.body, re, `${l.spec}: ${re}`);
});

// ---- Rate limits: the proxied ingest routes only, never the page ---------------------------------
test('nginx limit_req: every proxied location is rate-limited (429), generously, the page decision in its own zone; the static files never are', () => {
  const directives = nginx.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  const zones = Object.fromEntries([...directives.matchAll(/limit_req_zone \$binary_remote_addr zone=(\w+):(\d+)m rate=(\d+)r\/([sm]);/g)]
    .map((m) => [m[1], { perSecond: Number(m[3]) / (m[4] === 'm' ? 60 : 1) }]));
  assert.deepEqual(Object.keys(zones).sort(), ['hc_api', 'hc_ingest', 'hc_site']);
  assert.ok(zones.hc_site.perSecond >= 10, 'a page load plus the freshness polling, per client address');
  assert.ok(zones.hc_api.perSecond >= 5, 'the page polls /api/sync/status and loads several food / journal calls at once');
  assert.ok(zones.hc_ingest.perSecond >= 0.5, 'the Shortcut uploads a few payloads in a row');
  const head = directives.slice(directives.indexOf('server {'), directives.indexOf('location '));
  assert.match(head, /^\s*limit_req_status 429;/m);
  const proxied = locations(nginx).filter((l) => /proxy_pass\s/.test(l.body));
  assert.deepEqual(proxied.map((l) => l.spec).sort(), ['/api/admin/', '/api/auth/', '/api/food/', '/api/journal/', '= /_hc/site', '= /api/sync', '= /api/sync/status', '= /ingest/health-auto-export']);
  for (const l of proxied) {
    const zone = l.spec === '= /ingest/health-auto-export' ? 'hc_ingest' : l.spec === '= /_hc/site' ? 'hc_site' : 'hc_api';
    const m = new RegExp(`limit_req zone=${zone} burst=(\\d+) nodelay;`).exec(l.body);
    assert.ok(m, `${l.spec}: limit_req zone=${zone}`);
    assert.ok(Number(m[1]) >= 10, `${l.spec}: a generous burst`);
  }
  for (const l of locations(nginx).filter((x) => !/proxy_pass\s/.test(x.body))) assert.doesNotMatch(l.body, /limit_req/, `${l.spec} is never limited`);
  assert.doesNotMatch(head, /^\s*limit_req zone/m, 'no server-level limit (it would cover the page)');
});

// ---- Container hardening (both compose files) ----------------------------------------------------
/** The block of one service in a compose file (its indented lines up to the next service or top-level key).
 * @param {string} compose @param {string} name */
function serviceBlock(compose, name) {
  const m = new RegExp(`^  ${name}:\\n((?: {4,}.*\\n|\\s*\\n)+)`, 'm').exec(compose);
  assert.ok(m, `service ${name}`);
  return m[1];
}
/** @type {Array<[string, string, string[], string[]]>} */
const HARDENING = [
  ['loop-web', planCompose, ['/etc/nginx/conf.d', '/var/cache/nginx', '/run', '/tmp'], ['CHOWN', 'SETGID', 'SETUID']],
  ['loop-db', ingestCompose, ['/var/run/postgresql', '/tmp'], ['CHOWN', 'DAC_READ_SEARCH', 'SETGID', 'SETUID']],
  ['loop-ingest', ingestCompose, ['/tmp'], []],
];
test('compose hardening: read-only root fs + tmpfs for the written paths, every capability dropped but the needed ones, no-new-privileges, limits, rotated logs', () => {
  for (const [name, compose, tmpfs, caps] of HARDENING) {
    const b = serviceBlock(compose, name);
    assert.match(b, /^\s+read_only: true$/m, `${name}: read_only`);
    const mounts = [...b.matchAll(/^\s+- (\/[^:\s]+):size=\d+m$/gm)].map((m) => m[1]);
    assert.deepEqual(mounts, tmpfs, `${name}: tmpfs`);
    assert.match(b, /^\s+cap_drop: \[ALL\]$/m, `${name}: cap_drop ALL`);
    const add = /^\s+cap_add: \[([A-Z_, ]+)\]$/m.exec(b);
    assert.deepEqual(add ? add[1].split(/,\s*/) : [], caps, `${name}: cap_add`);
    assert.match(b, /^\s+security_opt: \[no-new-privileges:true\]$/m, `${name}: no-new-privileges`);
    assert.match(b, /^\s+mem_limit: \d+[mg]$/m, `${name}: memory limit`);
    assert.match(b, /^\s+cpus: [\d.]+$/m, `${name}: cpu limit`);
    assert.match(b, /^\s+pids_limit: \d+$/m, `${name}: pids limit`);
  }
  assert.match(ingestCompose, /^x-logging: &logging\n\s+driver: json-file\n\s+options:\n\s+max-size: "10m"\n\s+max-file: "3"$/m);
  for (const name of ['loop-db', 'loop-ingest']) assert.match(serviceBlock(ingestCompose, name), /^\s+logging: \*logging$/m, name);
  assert.match(serviceBlock(planCompose, 'loop-web'), /logging:\n\s+driver: json-file\n\s+options:\n\s+max-size: "10m"\n\s+max-file: "3"/);
});

test('loop-web healthcheck: nginx answers /nginx-health itself (exact, no proxy, inside the Host and raw-path guards)', () => {
  assert.match(serviceBlock(planCompose, 'loop-web'), /healthcheck:\n\s+#.*\n\s+test: \["CMD", "wget", "-q", "-O", "\/dev\/null", "http:\/\/127\.0\.0\.1\/nginx-health"\]/);
  const h = locations(nginx).find((l) => l.spec === '= /nginx-health');
  assert.ok(h, 'location = /nginx-health');
  assert.match(h.body, /return 200 "ok\\n";/);
  assert.doesNotMatch(h.body, /proxy_pass|add_header/);
  assert.equal(allowedByMap('127.0.0.1'), true, 'the healthcheck Host passes the map');
});

// ---- Published ports: optional bind address (Docker-published ports bypass ufw / firewalld) ------
test('compose ports: an optional bind address (INGEST_BIND / PLAN_WEB_BIND); unset, the mapping is exactly the old one', () => {
  assert.match(serviceBlock(ingestCompose, 'loop-ingest'), /^\s+- "\$\{INGEST_BIND:\+\$\{INGEST_BIND\}:\}\$\{INGEST_PORT:\?set INGEST_PORT in services\/loop-ingest\/\.env\}:8088"$/m,
    'INGEST_PORT is required (a missing one fails loudly instead of publishing a random port)');
  assert.match(serviceBlock(planCompose, 'loop-web'), /^\s+- "\$\{PLAN_WEB_BIND:\+\$\{PLAN_WEB_BIND\}:\}\$\{PLAN_WEB_PORT:-8090\}:80"$/m);
  for (const [name, doc] of [['INGEST_BIND', read('services', 'loop-ingest', 'README.md')], ['PLAN_WEB_BIND', read(LOOP_WEB, 'README.md')]]) {
    assert.match(doc, new RegExp(`\\|\\s*\`${name}\`\\s*\\|`), `${name} in its README's variable table`);
  }
  for (const doc of [read(LOOP_WEB, 'README.md'), read('docs', 'guides', 'troubleshooting.md')]) assert.match(doc, /Docker ignores ufw/);
});

test('compose ports: rendered by docker compose, unset = the plain port, a bind address = that address only, no INGEST_PORT = an error', { skip: spawnSync('docker', ['compose', 'version']).status === 0 ? false : 'docker compose not installed' }, () => {
  const render = (/** @type {string} */ dir, /** @type {Record<string, string>} */ env) => spawnSync('docker', ['compose', '-f', path.join(ROOT, dir, 'docker-compose.yml'), '--project-directory', fs.mkdtempSync(path.join(os.tmpdir(), 'hc-compose-')), 'config', '--format', 'json'],
    { env: { PATH: process.env.PATH, HOME: os.tmpdir(), POSTGRES_USER: 'u', POSTGRES_PASSWORD: 'p', POSTGRES_DB: 'd', INGEST_TOKEN: 't', ...env }, encoding: 'utf8' });
  const port = (/** @type {string} */ dir, /** @type {string} */ service, /** @type {Record<string, string>} */ env) => {
    const r = render(dir, env);
    assert.equal(r.status, 0, r.stderr);
    const p = JSON.parse(r.stdout).services[service].ports[0];
    return [p.host_ip ?? '', p.published, p.target];
  };
  const ingest = path.join('services', 'loop-ingest');
  assert.deepEqual(port(ingest, 'loop-ingest', { INGEST_PORT: '8088' }), ['', '8088', 8088]);
  assert.deepEqual(port(ingest, 'loop-ingest', { INGEST_PORT: '8088', INGEST_BIND: '192.168.1.5' }), ['192.168.1.5', '8088', 8088]);
  const missing = render(ingest, {});
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /set INGEST_PORT in services\/loop-ingest\/\.env/);
  assert.deepEqual(port(LOOP_WEB, 'loop-web', {}), ['', '8090', 80]);
  assert.deepEqual(port(LOOP_WEB, 'loop-web', { PLAN_WEB_BIND: '127.0.0.1', PLAN_WEB_PORT: '9000' }), ['127.0.0.1', '9000', 80]);
});

test('loop-web/.env.example documents every variable the compose file reads, all commented out (the defaults apply)', () => {
  const example = read(LOOP_WEB, '.env.example');
  const used = [...new Set([...planCompose.matchAll(/\$\{([A-Z_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(used, ['HC_INSTANCE', 'PLAN_WEB_BIND', 'PLAN_WEB_EXTRA_HOSTS', 'PLAN_WEB_PORT']);
  for (const name of used) assert.match(example, new RegExp(`^# ${name}=`, 'm'), name);
  assert.doesNotMatch(example, /^[A-Z_]+=/m, 'nothing set: an untouched copy changes nothing');
  assert.match(read(LOOP_WEB, 'README.md'), /\.env\.example/);
});

test('systemd service: clock, hostname, devices, address families and capabilities locked down too', () => {
  const directives = serviceUnit.split('\n').map((l) => l.trim());
  for (const line of ['ProtectClock=yes', 'ProtectHostname=yes', 'PrivateDevices=yes', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6']) {
    assert.ok(directives.includes(line), line);
  }
  assert.ok(!directives.some((l) => /^CapabilityBoundingSet=/.test(l)), 'no capability bounding set: root running a clone with directories owned by another user needs CAP_DAC_OVERRIDE');
  assert.ok(!directives.some((l) => /^ExecStart=.*--ignore-scripts/.test(l)), 'npm install scripts stay on (astro / esbuild need them)');
});

test('loop-ingest accepts at least what loop-web forwards on /ingest/health-auto-export, and its default is 8 MB', () => {
  const server = read('services', 'loop-ingest', 'src', 'server.js');
  assert.match(server, /DEFAULT_MAX_BODY_BYTES = 8 \* 1024 \* 1024/);
  const ingest = /** @type {Location} */ (locations(nginx).find((l) => l.spec === '= /ingest/health-auto-export'));
  assert.match(ingest.body, /client_max_body_size 8m;/);
  assert.match(serviceBlock(ingestCompose, 'loop-ingest'), /MAX_BODY_BYTES \(8 MB\)/);
});

// ---- the e2e stand-in (e2e/lan/stack.mjs) mirrors the template: same patterns, same headers, same fallback -------------
test('the e2e stand-in: its page paths, internal patterns, cache values and fallback are the template\'s', async () => {
  const stack = await import('../e2e/lan/stack.mjs');
  const [pageLoc, manualLoc] = locations(nginx).filter((l) => /^~\s+"\^\/_\(\?<hc_scope>/.test(l.spec));
  const toRe = (/** @type {Location} */ l) => new RegExp(/** @type {RegExpExecArray} */ (/^~\s+"([^"]+)"$/.exec(l.spec))[1]);
  for (const [target, expected] of /** @type {Array<[string, { scope: string, file: string, manual: boolean } | null]>} */ ([
    ['/_open/index.html', { scope: 'open', file: 'index.html', manual: false }], ['/_user/users/2/status.json', { scope: 'user', file: 'users/2/status.json', manual: false }],
    ['/_user/signin.html', { scope: 'user', file: 'signin.html', manual: false }], ['/_user/manuales/a.pdf', { scope: 'user', file: 'manuales/a.pdf', manual: true }],
    ['/_user/users/2/../index.html', null], ['/_user/.hc-open-mode', null], ['/index.html', null], ['/users/2/index.html', null], ['/_open/manuales/a.txt', null]])) {
    assert.deepEqual(stack.internalFor(target), expected, target);
    assert.equal(Boolean(expected), toRe(pageLoc).test(target) || toRe(manualLoc).test(target), `${target}: the stand-in and nginx agree`);
  }
  const routed = locations(nginx).filter((l) => SITE_REWRITE.test(l.body)).map((l) => l.spec);
  for (const p of ['/', '/index.html', '/status.json', '/manuales/a.pdf', '/users/2/index.html', '/signin.html', '/x']) {
    const nginxRoutes = routed.some((spec) => spec === `= ${p}` || (spec.startsWith('~') && new RegExp(/** @type {RegExpExecArray} */ (/^~\s+"([^"]+)"$/.exec(spec))[1]).test(p)));
    assert.equal(stack.SITE_PATH.test(p), nginxRoutes, p);
  }
  assert.equal(stack.OPEN_MARKER, '.hc-open-mode');
  assert.match(nginx, new RegExp(`-f \\$document_root/${stack.OPEN_MARKER.replace('.', '\\.')}`));
  for (const file of ['index.html', 'status.json', 'manuales/a.pdf']) {
    // the template's open-scope values, as pinned above
    assert.equal(stack.cacheControlFor('open', file), file === 'status.json' ? 'no-cache, no-store' : 'no-cache');
    assert.equal(stack.cacheControlFor('user', file), 'private, no-store');
  }
  assert.equal(stack.fallbackUri('/'), '/_open/index.html');
  assert.equal(stack.fallbackUri('/status.json'), '/_open/status.json');
  assert.equal(stack.fallbackUri('/manuales/a.pdf'), '/_open/manuales/a.pdf');
  assert.deepEqual(Object.keys(stack.SECURITY_HEADERS).length, 7);
});

test('the e2e stand-in, run against a fake data service: redirects followed into the internal files with their headers, refusals relayed, /users/ and /_open/ 404, fail closed', async () => {
  const stack = await import('../e2e/lan/stack.mjs');
  const http = await import('node:http');
  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-front-site-'));
  fs.mkdirSync(path.join(site, 'users', '2', 'manuales'), { recursive: true });
  fs.mkdirSync(path.join(site, 'manuales'), { recursive: true });
  for (const [rel, text] of Object.entries({ 'index.html': 'OWNER', 'status.json': '{"o":1}', 'signin.html': 'SIGNIN', 'users/2/index.html': 'ANDREA', 'users/2/manuales/m.pdf': '%PDF', 'manuales/m.pdf': '%PDF-owner' })) fs.writeFileSync(path.join(site, rel), text);
  /** What the fake service answers: [status, headers, body] by the cookie. @type {{ log: Array<Record<string, unknown>>, answer: (cookie: string | undefined, p: string) => [number, Record<string, string>, string] }} */
  const fake = { log: [], answer: () => [200, { 'x-accel-redirect': '/_open/index.html' }, ''] };
  const service = http.createServer((req, res) => {
    fake.log.push({ url: req.url, host: req.headers.host, site: req.headers['x-hc-site'], path: req.headers['x-hc-site-path'], cookie: req.headers.cookie, authorization: req.headers.authorization });
    const [status, headers, body] = fake.answer(req.headers.cookie, String(req.headers['x-hc-site-path']));
    res.writeHead(status, headers).end(body);
  });
  await new Promise((r) => service.listen(0, '127.0.0.1', () => r(undefined)));
  const front = stack.createFront({ siteDir: site, ingestPort: /** @type {import('node:net').AddressInfo} */ (service.address()).port });
  await new Promise((r) => front.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (front.address()).port;
  /** @param {string} p @param {{ method?: string, cookie?: string, authorization?: string }} [o] */
  const get = (p, { method = 'GET', cookie, authorization } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(cookie ? { cookie } : {}), ...(authorization ? { authorization } : {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
  /** @type {(p: string, o?: object) => Promise<{ status: number, headers: Record<string, string>, text: string }>} */
  const ask = /** @type {any} */ (get);
  try {
    // open mode: the owner's files with today's headers
    let r = await ask('/');
    assert.deepEqual([r.status, r.text, r.headers['cache-control'], r.headers.vary], [200, 'OWNER', 'no-cache', undefined]);
    for (const [k, v] of Object.entries(stack.SECURITY_HEADERS)) assert.equal(r.headers[k], v, k);
    assert.match(r.headers['content-type'], /^text\/html/);
    // the service saw nginx's hop: Host, the constant header, the path, the cookie, never the browser's Authorization
    r = await ask('/index.html', { cookie: 'hc_session=abc', authorization: 'Bearer nope' });
    assert.deepEqual(fake.log.at(-1), { url: '/site', host: 'loop-ingest', site: '1', path: '/index.html', cookie: 'hc_session=abc', authorization: undefined });
    // a session: the user's tree, private + no-store + Vary: Cookie
    fake.answer = (_c, p) => [200, { 'x-accel-redirect': p === '/' ? '/_user/users/2/index.html' : p === '/status.json' ? '/_user/status.json' : '/_user/users/2/manuales/m.pdf' }, ''];
    r = await ask('/');
    assert.deepEqual([r.text, r.headers['cache-control'], r.headers.vary], ['ANDREA', 'private, no-store', 'Cookie']);
    r = await ask('/manuales/m.pdf');
    assert.deepEqual([r.status, r.headers['content-type'], r.headers['content-disposition'], r.headers['content-security-policy'], r.headers['cache-control']], [200, 'application/pdf', 'inline', "default-src 'none'; object-src 'self'; frame-ancestors 'none'", 'private, no-store']);
    r = await ask('/status.json');
    assert.deepEqual([r.text, r.headers['cache-control']], ['{"o":1}', 'private, no-store']);
    // the service's own refusals and the "being prepared" page reach the browser as said
    fake.answer = () => [401, { 'content-type': 'application/json' }, '{"error":"unauthenticated"}'];
    r = await ask('/status.json');
    assert.deepEqual([r.status, r.text], [401, '{"error":"unauthenticated"}']);
    fake.answer = () => [202, { 'content-type': 'text/html' }, 'preparing'];
    assert.deepEqual([(await ask('/')).status, (await ask('/')).text], [202, 'preparing']);
    // nothing else of the site folder is reachable by URL, and the service is never asked for it
    const before = fake.log.length;
    for (const p of ['/users/2/index.html', '/users/2/', '/signin.html', '/_open/index.html', '/_user/users/2/index.html', '/.hc-open-mode', '/x']) assert.equal((await ask(p)).status, 404, p);
    assert.equal(fake.log.length, before);
    assert.equal((await ask('/', { method: 'POST' })).status, 403);
    assert.equal((await ask('/', { method: 'HEAD' })).status, 202);
    // the service cannot decide (503) or is down: the owner's files only while the marker exists, else 503
    fake.answer = () => [503, {}, '{"error":"unavailable"}'];
    assert.equal((await ask('/')).status, 503);
    fs.writeFileSync(path.join(site, stack.OPEN_MARKER), '');
    r = await ask('/');
    assert.deepEqual([r.status, r.text, r.headers['cache-control']], [200, 'OWNER', 'no-cache']);
    assert.equal((await ask('/status.json')).headers['cache-control'], 'no-cache, no-store');
    assert.equal((await ask('/manuales/m.pdf')).text, '%PDF-owner');
    fs.rmSync(path.join(site, stack.OPEN_MARKER));
    for (const p of ['/', '/status.json', '/manuales/m.pdf']) assert.equal((await ask(p)).status, 503, p);
    await new Promise((r2) => service.close(r2));
    assert.equal((await ask('/')).status, 503, 'service down, no marker: fail closed');
    fs.writeFileSync(path.join(site, stack.OPEN_MARKER), '');
    assert.equal((await ask('/')).text, 'OWNER', 'service down, marker: the owner\'s page');
  } finally {
    await new Promise((r) => front.close(r));
    service.close();
    fs.rmSync(site, { recursive: true, force: true });
  }
});

// The text guards above cannot see a directive nginx itself refuses (`alias $document_root/...` passed all of them and nginx would not
// start). Where an nginx binary exists (HC_NGINX_BIN, or `nginx` on the PATH) the template is parsed by the real thing; elsewhere the
// image smoke test (scripts/image-smoke.sh, CI) is what boots it.
const NGINX_BIN = process.env.HC_NGINX_BIN || (spawnSync('nginx', ['-v']).status === 0 ? 'nginx' : '');
test('the template is a config a real nginx accepts (nginx -t)', { skip: NGINX_BIN ? false : 'no nginx binary here' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-nginx-t-'));
  try {
    let conf = nginx;
    const sub = (/** @type {RegExp} */ re, /** @type {string} */ to) => {
      assert.match(conf, re, 'the template changed shape: update this rendering');
      conf = conf.replace(re, to);
    };
    // only what cannot exist outside the container: the port, the Docker resolver, the upstream's name and the generated hosts map
    sub(/listen 80;/, 'listen 127.0.0.1:18090;');
    sub(/resolver 127\.0\.0\.11[^;]*;/, '');
    sub(/server loop-ingest:8088 resolve;/, 'server 127.0.0.1:18088;');
    fs.writeFileSync(path.join(tmp, 'extra.map'), '');
    sub(/include \/etc\/nginx\/conf\.d\/hc-extra-hosts\.map;/, `include ${path.join(tmp, 'extra.map')};`);
    fs.writeFileSync(path.join(tmp, 'default.conf'), conf);
    fs.writeFileSync(path.join(tmp, 'nginx.conf'), `daemon off; pid ${tmp}/nginx.pid; error_log ${tmp}/error.log; worker_processes 1;
events {}
http { types { text/html html; application/json json; application/pdf pdf; } default_type application/octet-stream; access_log off;
 client_body_temp_path ${tmp}/t1; proxy_temp_path ${tmp}/t2; fastcgi_temp_path ${tmp}/t3; uwsgi_temp_path ${tmp}/t4; scgi_temp_path ${tmp}/t5;
 include ${tmp}/default.conf; }
`);
    const r = spawnSync(NGINX_BIN, ['-t', '-c', path.join(tmp, 'nginx.conf'), '-p', tmp], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
/* Calls the LOOP server's person API as the user this clone is connected as: the food log (/food/*) and the journal
 * (/journal/*). It is how the /food-log skill logs food once the server asks for a sign-in: the page's own session is a
 * browser cookie, a coach clone presents the machine token `npm run connect` saved instead (docs/lan-services.md).
 *
 * Usage: node scripts/person-api.mjs <METHOD> </food/...|/journal/...> [json-body]
 *        npm run person-api -- GET /food/products
 *
 * The server and the token are the sync's (env INGEST_URL / INGEST_TOKEN, else loop-data/server.json, else the clone's
 * services/loop-ingest/.env): the address is the DATA SERVICE's (the one `npm run connect` was given), so paths are
 * `/food/...`, not the page's `/api/food/...`. The body goes to stdout, the status to stderr; exit 0 for a 2xx, 1 for any
 * other answer or a network failure, 2 for a usage error. The token is never printed. Only /food/ and /journal/ paths are
 * accepted: this is not a general client for the token routes. */
import { readBaseUrl, readIngestToken } from './lib/sync-common.mjs';
import { isMain } from './lib/is-main.mjs';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const USAGE = `Usage: node scripts/person-api.mjs <METHOD> </food/...|/journal/...> [json-body]
  METHOD: ${METHODS.join(', ')}; a body only with a write, as one JSON argument`;

/** The request for one call. Throws (a usage error) for anything but a /food/ or /journal/ path on the configured server.
 * @param {{ method: string, path: string, body?: string, base: string, token: string | null }} o
 * @returns {{ url: string, init: { method: string, headers: Record<string, string>, body?: string } }} */
export function buildRequest({ method, path, body, base, token }) {
  const m = String(method || '').toUpperCase();
  if (!METHODS.includes(m)) throw new Error(`unknown method ${JSON.stringify(method)}`);
  const p = String(path || '');
  // a plain absolute path under one of the two prefixes: no scheme, no host, no dot segment (literal or encoded), no control character
  if (!/^\/(food|journal)\/[\x21-\x7e]*$/.test(p) || p.includes('#') || /(^|\/)(\.|%2e)(\.|%2e)?(\/|\?|$)/i.test(p.split('?')[0])) {
    throw new Error('the path must start with /food/ or /journal/');
  }
  /** @type {Record<string, string>} */
  const headers = { 'x-hc-food': '1' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) {
    if (m === 'GET') throw new Error('a GET takes no body');
    try { JSON.parse(body); } catch { throw new Error('the body must be JSON'); }
    headers['content-type'] = 'application/json';
  }
  const url = new URL(p, base.endsWith('/') ? base : `${base}/`);
  if (url.origin !== new URL(base).origin || !/^\/(food|journal)\//.test(url.pathname)) throw new Error('the path must start with /food/ or /journal/');
  return { url: url.toString(), init: { method: m, headers, ...(body !== undefined ? { body } : {}) } };
}

/** @param {string[]} argv
 * @param {{ base: string, token: string | null, fetchImpl?: (url: string, init: any) => Promise<{ status: number, ok: boolean, text: () => Promise<string> }>,
 *   stdout?: (s: string) => void, stderr?: (s: string) => void }} io
 * @returns {Promise<number>} the exit code */
export async function run(argv, { base, token, fetchImpl = fetch, stdout = (s) => process.stdout.write(`${s}\n`), stderr = (s) => process.stderr.write(`${s}\n`) }) {
  const [method, path, body, ...rest] = argv;
  let request;
  try {
    if (!method || !path || rest.length) throw new Error('expected a method, a path and at most one body');
    request = buildRequest({ method, path, body, base, token });
  } catch (err) {
    stderr(`${/** @type {Error} */ (err).message}\n\n${USAGE}`);
    return 2;
  }
  let res;
  let text;
  try {
    res = await fetchImpl(request.url, request.init);
    text = await res.text();
  } catch {
    // the error text is not echoed: nothing of the request (its headers) may reach the output
    stderr(`could not reach the server at ${new URL(base).host}`);
    return 1;
  }
  if (text) stdout(text);
  stderr(`${request.init.method} ${new URL(request.url).pathname} -> ${res.status}`);
  if (res.status === 401) stderr('not signed in: connect this clone as your user with a machine token (on the server: user.js token add <username>; here: npm run connect -- <url>)');
  return res.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  const base = readBaseUrl(process.env);
  const token = readIngestToken(process.env) || null;
  run(process.argv.slice(2), { base, token }).then((code) => { process.exitCode = code; }, () => { process.stderr.write('person-api failed\n'); process.exitCode = 1; });
}

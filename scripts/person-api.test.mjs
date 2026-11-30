/* scripts/person-api.mjs: the coach clone's one way to call the server's person API (/food/*, /journal/*) as the user it is
 * connected as. The request it builds (only those two prefixes, the custom header, the bearer token), and the run with a
 * fake fetch: the body on stdout, the status on stderr, the exit code, and never the token anywhere. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest, run } from './person-api.mjs';

const TOKEN = 'hct_' + 'S'.repeat(43);
const base = 'http://10.0.0.5:8088';

test('buildRequest: /food and /journal paths only, the header every person route needs, the token as a bearer', () => {
  const r = buildRequest({ method: 'get', path: '/food/products?q=rice', base, token: TOKEN });
  assert.equal(r.url, 'http://10.0.0.5:8088/food/products?q=rice');
  assert.equal(r.init.method, 'GET');
  assert.deepEqual(r.init.headers, { 'x-hc-food': '1', authorization: `Bearer ${TOKEN}` });
  assert.equal(r.init.body, undefined);
  const w = buildRequest({ method: 'POST', path: '/journal/day', body: '{"date":"2030-01-01"}', base: base + '/', token: TOKEN });
  assert.equal(w.url, 'http://10.0.0.5:8088/journal/day');
  assert.equal(w.init.headers['content-type'], 'application/json');
  assert.equal(w.init.body, '{"date":"2030-01-01"}');
  // without a token (an install with no login): no Authorization header at all
  assert.equal('authorization' in buildRequest({ method: 'GET', path: '/food/day', base, token: null }).init.headers, false);
});

test('buildRequest refuses anything else: another route, another host, dot segments, an unknown method, a body that is not JSON', () => {
  for (const path of ['/export/raw', '/sync', 'food/day', '/food', 'http://evil.test/food/day', '//evil.test/food/day', '/food/../export/raw', '/food/%2e%2e/export/raw', '/journal/..', '/food/day#x\n']) {
    assert.throws(() => buildRequest({ method: 'GET', path, base, token: TOKEN }), /path/, path);
  }
  assert.throws(() => buildRequest({ method: 'TRACE', path: '/food/day', base, token: TOKEN }), /method/);
  assert.throws(() => buildRequest({ method: 'POST', path: '/food/log', body: '{not json', base, token: TOKEN }), /JSON/);
  assert.throws(() => buildRequest({ method: 'GET', path: '/food/day', body: '{}', base, token: TOKEN }), /body/);
});

/** @param {number} status @param {string} text */
const fakeFetch = (status, text) => {
  /** @type {{ url: string, init: any }[]} */
  const calls = [];
  return { calls, fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => { calls.push({ url, init }); return { status, ok: status >= 200 && status < 300, text: async () => text }; } };
};
const io = () => {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  return { out, err, stdout: (/** @type {string} */ s) => out.push(s), stderr: (/** @type {string} */ s) => err.push(s) };
};

test('run: a 2xx prints the body on stdout and the status on stderr, exit 0; the token is in neither', async () => {
  const f = fakeFetch(200, '{"products":[]}');
  const o = io();
  const code = await run(['GET', '/food/products'], { base, token: TOKEN, fetchImpl: f.fetchImpl, ...o });
  assert.equal(code, 0);
  assert.deepEqual(o.out, ['{"products":[]}']);
  assert.match(o.err.join('\n'), /200/);
  assert.equal(f.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!(o.out.join('') + o.err.join('')).includes(TOKEN));
});

test('run: a 401 exits 1 and says how to connect the clone as the user; a network failure exits 1 without a stack; usage errors exit 2', async () => {
  const o = io();
  assert.equal(await run(['POST', '/food/log', '{"a":1}'], { base, token: TOKEN, fetchImpl: fakeFetch(401, '{"error":"unauthenticated"}').fetchImpl, ...o }), 1);
  assert.match(o.err.join('\n'), /npm run connect/);
  assert.deepEqual(o.out, ['{"error":"unauthenticated"}']);
  const n = io();
  assert.equal(await run(['GET', '/food/day'], { base, token: TOKEN, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); }, ...n }), 1);
  assert.ok(!n.err.join('').includes(TOKEN), 'an error text that carries the token is not echoed');
  const u = io();
  assert.equal(await run(['GET'], { base, token: TOKEN, fetchImpl: fakeFetch(200, '').fetchImpl, ...u }), 2);
  assert.equal(await run(['GET', '/export/raw'], { base, token: TOKEN, fetchImpl: fakeFetch(200, '').fetchImpl, ...u }), 2);
  assert.match(u.err.join('\n'), /Usage/);
});

test('run: a connection that breaks while the answer is read is the same clean network failure (exit 1, no stack, no token)', async () => {
  const o = io();
  const fetchImpl = async () => ({ status: 200, ok: true, text: async () => { throw new Error(`aborted ${TOKEN}`); } });
  assert.equal(await run(['GET', '/food/day'], { base, token: TOKEN, fetchImpl, ...o }), 1);
  assert.match(o.err.join('\n'), /could not reach the server/);
  assert.ok(!(o.out.join('') + o.err.join('')).includes(TOKEN));
});

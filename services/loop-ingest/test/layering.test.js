// Guard: the persistence modules (src/*-db.js) hold the SQL and never call the network; the Strava modules,
// the export handlers and the sync status hold no SQL of their own, they call their *-db.js module.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const SRC = new URL('../src/', import.meta.url)
const source = (/** @type {string} */ file) => readFileSync(new URL(file, SRC), 'utf8')
// a SQL call: pool.query(, client.query(, pool.connect(
const SQL_CALL = /\b(?:pool|client)\.(?:query|connect)\s*\(/

test('no persistence module (src/*-db.js) calls fetch', () => {
  const dbFiles = readdirSync(SRC).filter((f) => f.endsWith('-db.js'))
  assert.ok(dbFiles.length >= 9, dbFiles.join(', '))
  assert.deepEqual(dbFiles.filter((f) => /\bfetch(?:Impl)?\s*\(/.test(source(f))), [])
})

test('the Strava modules, the export handlers and the sync status run no SQL of their own', () => {
  const modules = ['athlete.js', 'hr-zones.js', 'strava.js', 'strava-annotate.js', 'export.js', 'status.js', 'password.js', 'sessions.js', 'auth-routes.js']
  assert.deepEqual(modules.filter((f) => SQL_CALL.test(source(f))), [])
})

test('the routes a person uses ask identify (the login); the bearer-token routes ask machineUserId, never the other way round', () => {
  for (const f of ['food.js', 'journal.js', 'sync-routes.js', 'auth-routes.js']) assert.ok(!/machineUserId|DEFAULT_USER_ID/.test(source(f)), `${f} never names the owner directly`)
  assert.ok(/identify\(req\)/.test(source('food.js')) && /identify\(req\)/.test(source('journal.js')))
  for (const f of ['athlete.js', 'export.js', 'documents.js']) assert.ok(/machineUserId/.test(source(f)) && !/identify/.test(source(f)), f)
  const readers = readdirSync(SRC).filter((f) => f.endsWith('.js') && /requestUserId/.test(source(f)))
  assert.deepEqual(readers, [], 'requestUserId is gone: nothing may act for "whoever asked" without saying how')
})

test('the login never logs or answers a secret: no password, token, hash or cookie value reaches a log call', () => {
  for (const f of ['sessions.js', 'auth-routes.js', 'auth-db.js']) {
    for (const line of source(f).split('\n').filter((l) => /\blog\(/.test(l))) assert.ok(!/password|token|passwordHash|cookie/i.test(line.replace(/'login_[a-z_]+'|event: '[a-z_]+'/g, '')), `${f}: ${line.trim()}`)
  }
})

test('the providers per user: credentials are resolved in provider-sync.js only (the env is the owner\'s there), the store holds SQL and no fetch, and no module names the default user or logs a secret field', () => {
  // the composition layer (server.js) is the only one that names the default user; the credential modules never do
  for (const f of ['provider-sync.js', 'provider-credentials-db.js', 'sync.js', 'garmin-sync.js', 'strava-annotate.js', 'status.js', 'trigger.js', 'user-sync.js']) assert.ok(!/DEFAULT_USER_ID/.test(source(f)), `${f} never names the default user`)
  // the env credentials are read only where the owner's resolution happens (provider-sync.js) or as the single-user default inside the sync factories
  for (const f of readdirSync(SRC).filter((x) => x.endsWith('.js') && !['provider-sync.js', 'sync.js', 'garmin-sync.js', 'garmin.js', 'server.js'].includes(x))) {
    assert.ok(!/STRAVA_CLIENT_SECRET|STRAVA_REFRESH_TOKEN|GARMIN_API_KEY\b/.test(source(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), `${f} does not read a provider credential from the env`)
  }
  assert.deepEqual(['provider-credentials-db.js'].filter((f) => /\bfetch(?:Impl)?\s*\(/.test(source(f))), [])
  assert.deepEqual(['provider-sync.js'].filter((f) => SQL_CALL.test(source(f))), [])
  for (const f of ['provider-sync.js', 'provider-credentials-db.js']) {
    for (const line of source(f).split('\n').filter((l) => /\b(?:log|say)\(/.test(l) && !/^\s*(\*|\/\/)/.test(l))) {
      assert.ok(!/clientSecret|client_secret|apiKey|api_key|refreshToken|refresh_token|creds\b/.test(line), `${f}: ${line.trim()}`)
    }
  }
})

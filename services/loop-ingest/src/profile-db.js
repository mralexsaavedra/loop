/**
 * The page onboarding's storage, with ONE source for the person's identity. The wizard (PUT /food/profile, settings-profile.js
 * validateProfile) sends one document; its identity fields (IDENTITY_KEYS: name, sex, birthdate, heightCm) are
 * stored in the profile document (app_document kind 'profile', sql/012, the same one the coach pushes), and only
 * the onboarding's own fields (weight, activity, sports, goals, targets) in app_profile (sql/011). Both rows are
 * the user's own (sql/019, 021): every function takes the user id first (assertUserId). GET composes the
 * two back into the document the page and `npm run sync` have always read.
 *
 * Writes: one transaction holds both rows. The profile document is changed only when an identity value differs,
 * by merging those keys into it (every other key and the key order kept) at revision + 1, so the coach's next
 * push of an older copy is refused (documents.js) instead of silently undoing the wizard. A first document
 * created concurrently by the coach makes the insert lose: the whole save is retried (MAX_ATTEMPTS).
 *
 * moveIdentityToDocument: an onboarding row saved before this layout holds the identity itself; on start the
 * service moves it into the document (a value the document already has wins; the replaced keys are logged as
 * `kept`, the document's) and strips it from the row. Once;
 * a later start finds nothing to move.
 */
import { assertUserId } from './tenancy.js'

export const IDENTITY_KEYS = Object.freeze(['name', 'sex', 'birthdate', 'heightCm'])
const MAX_ATTEMPTS = 3

/** @typedef {import('./db.js').Pool} Pool @typedef {import('./db.js').PoolClient} PoolClient */
/** A JSON object of profile fields (a stored row's or document's `data`: untrusted beyond being an object).
 * @typedef {Record<string, unknown>} ProfileFields */
/** The page's onboarding document as GET /food/profile answers it: the identity, the own fields, updatedAt (ISO).
 * @typedef {ProfileFields & { updatedAt: string | null }} ComposedProfile */
/** The profile document row as locked for update. @typedef {{ data: ProfileFields }} DocumentRow */

const iso = (/** @type {unknown} */ v) => {
  const d = new Date(/** @type {string | number | Date} */ (v))
  return v == null || Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** {own, identity}: the onboarding's own fields and the identity fields present (undefined dropped). */
/** @param {ProfileFields} data @returns {{ own: ProfileFields, identity: ProfileFields }} */
export function splitProfile (data) {
  /** @type {ProfileFields} */
  const own = {}
  /** @type {ProfileFields} */
  const identity = {}
  // identity in IDENTITY_KEYS order (app_profile is JSONB, which reorders keys): the document gets a stable order
  for (const k of IDENTITY_KEYS) if (data[k] !== undefined) identity[k] = data[k]
  for (const [k, v] of Object.entries(data)) if (v !== undefined && !IDENTITY_KEYS.includes(k)) own[k] = v
  return { own, identity }
}

/** The page's onboarding document: the identity from the profile document, then the row's own fields, updatedAt. */
/** @param {ProfileFields} own @param {ProfileFields | null | undefined} doc @param {unknown} updatedAt
 * @returns {ComposedProfile} */
export function composeProfile (own, doc, updatedAt) {
  /** @type {ProfileFields} */
  const identity = {}
  for (const k of IDENTITY_KEYS) if (doc && doc[k] !== undefined) identity[k] = doc[k]
  return { ...identity, ...own, updatedAt: iso(updatedAt) }
}

/** `doc` with `identity` merged in (existing keys keep their place, new ones go last), or null when nothing changes. */
/** @param {ProfileFields | null | undefined} doc @param {ProfileFields} identity @returns {ProfileFields | null} */
function mergedDocument (doc, identity) {
  const base = doc ?? {}
  const changed = Object.entries(identity).some(([k, v]) => JSON.stringify(base[k]) !== JSON.stringify(v))
  return changed ? { ...base, ...identity } : null
}

/** Writes `data` as the user's profile document inside the open transaction: revision + 1, or the first row (false = lost a race). */
/** @param {PoolClient} client @param {number} userId @param {DocumentRow | null} current @param {ProfileFields} data @returns {Promise<boolean>} */
async function writeDocument (client, userId, current, data) {
  if (current) {
    await client.query(
      "UPDATE app_document SET data = $1, revision = revision + 1, updated_at = now() WHERE user_id = $2 AND kind = 'profile'",
      [JSON.stringify(data), userId])
    return true
  }
  const { rowCount } = await client.query(
    "INSERT INTO app_document (user_id, kind, data, revision) VALUES ($2, 'profile', $1, 1) ON CONFLICT (user_id, kind) DO NOTHING",
    [JSON.stringify(data), userId])
  return rowCount === 1
}

/** Runs `fn` in one transaction: committed when it returns a value, rolled back on undefined (a retry) or a throw.
 * @template T @param {Pool} pool @param {(client: PoolClient) => Promise<T | undefined>} fn
 * @returns {Promise<T | undefined>} */
async function inTransaction (pool, fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    if (result === undefined) {
      await client.query('ROLLBACK')
      return undefined
    }
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** @type {(client: PoolClient, userId: number) => Promise<DocumentRow | null>} */
const lockDocument = async (client, userId) =>
  (await client.query("SELECT data FROM app_document WHERE user_id = $1 AND kind = 'profile' FOR UPDATE", [userId])).rows[0] ?? null

/** @param {Pool} pool */
export function createProfileStore (pool) {
  return {
    /** The user's composed onboarding document, or null before the wizard's first save. */
    /** @param {number} userId @returns {Promise<ComposedProfile | null>} */
    async getProfile (userId) {
      const { rows } = await pool.query(
        `SELECT p.data, p.updated_at, d.data AS doc
         FROM app_profile p LEFT JOIN app_document d ON d.user_id = p.user_id AND d.kind = 'profile'
         WHERE p.user_id = $1`, [assertUserId(userId)])
      const r = rows[0]
      return r ? composeProfile(r.data, r.doc, r.updated_at) : null
    },

    /** Saves a validated wizard document (settings-profile.js validateProfile) across the two rows; returns it composed. */
    /** @param {number} userId @param {import('../../../lib/profile/onboarding.mjs').OnboardingProfile} data @returns {Promise<ComposedProfile>} */
    async putProfile (userId, data) {
      assertUserId(userId)
      const { own, identity } = splitProfile(data)
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const saved = await inTransaction(pool, async (client) => {
          const { rows } = await client.query(
            `INSERT INTO app_profile (user_id, data) VALUES ($2, $1)
             ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
             RETURNING updated_at`,
            [JSON.stringify(own), userId])
          const current = await lockDocument(client, userId)
          const next = mergedDocument(current?.data, identity)
          if (next && !(await writeDocument(client, userId, current, next))) return undefined // lost the first insert: retry
          return composeProfile(own, next ?? current?.data, rows[0].updated_at)
        })
        if (saved) return saved
      }
      throw new Error('profile document kept changing; the onboarding was not saved')
    }
  }
}

/** Moves the identity of a user's onboarding row from before this layout into the profile document. {moved: keys}. */
/** @param {Pool} pool @param {number} userId @param {(line: string) => void} [log] @returns {Promise<{ moved: string[] }>} */
export async function moveIdentityToDocument (pool, userId, log = console.log) {
  assertUserId(userId)
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    /** @type {{ moved: string[], dropped?: string[] } | undefined} */
    const result = await inTransaction(pool, async (client) => {
      const row = (await client.query('SELECT data FROM app_profile WHERE user_id = $1 FOR UPDATE', [userId])).rows[0]
      if (!row) return { moved: [] }
      const { own, identity } = splitProfile(row.data)
      const moved = Object.keys(identity)
      if (!moved.length) return { moved }
      const current = await lockDocument(client, userId)
      const base = current?.data ?? {}
      // a value the profile document already has wins over the old onboarding copy
      const missing = Object.fromEntries(Object.entries(identity).filter(([k]) => base[k] === undefined))
      // the old onboarding values a different document value replaces (named in the log, never their values)
      const dropped = Object.keys(identity).filter((k) => base[k] !== undefined && JSON.stringify(base[k]) !== JSON.stringify(identity[k]))
      const next = mergedDocument(current?.data, missing)
      if (next && !(await writeDocument(client, userId, current, next))) return undefined
      await client.query('UPDATE app_profile SET data = $1 WHERE user_id = $2', [JSON.stringify(own), userId])
      return { moved, dropped }
    })
    if (result) {
      if (result.moved.length) log(JSON.stringify({ event: 'profile_identity_moved', keys: result.moved, kept: result.dropped }))
      return { moved: result.moved }
    }
  }
  throw new Error('profile document kept changing; the identity was not moved')
}

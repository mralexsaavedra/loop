/**
 * The owner's documents under /documents/:kind (sql/012_documents.sql): `plan` (the nutrition plan, was
 * data/nutrition/plan-data.json), `training` (the training program, was data/training/training-data.json) and
 * `profile` (was profile/profile.json).
 *
 *   GET /documents/:kind  -> 200 {kind, document, revision, updatedAt}; before the first save document null,
 *                            revision 0, updatedAt null
 *   PUT /documents/:kind  {revision, document} -> 200 {kind, revision, updatedAt}; 409 {error:
 *                            'revision_conflict', revision} when `revision` is not the stored one (0 = none yet)
 *
 * Security: bearer token only (INGEST_TOKEN, the same checker as /export/* and /ingest), checked before
 * anything else, so an unknown kind or an unavailable group never answers a client without the token. The
 * clients are the coach (`npm run sync` and its push command) and the server's own page build, never the
 * browser, so loop-web's nginx does not proxy /documents/*. Content-Type must be application/json.
 *
 * Validation is STRUCTURAL here (validateDocument: the top-level shape each kind needs, a plan's data categories as
 * lists of objects, no U+0000): the full
 * rules live in lib/ (validateNutrition needs ingredients.json, validateProgram, validateManual), which this
 * image cannot import. The coach runs them before a PUT and the page build runs them again, so a document
 * that passes here but breaks a rule is caught before it reaches the page.
 *
 * The body limit is DOCUMENT_BODY_LIMIT (256 KB): a personal plan is ~36 KB, above the 16 KB of the page
 * routes. Logs carry the shape of a save (kind, revision, bytes), never its content.
 */
import { send, readJson, isJson, httpError, containsNul } from './http.js'
import { machineUserId } from './tenancy.js'

/** @typedef {import('./http.js').HttpError} HttpError */
/** A stored document (documents-db.js): its JSON, revision and last save.
 * @typedef {{ data: unknown, revision: number, updatedAt: string | null }} DocumentRow */
/** The storage the routes need (documents-db.js createDocumentStore; tests pass a fake). put resolves null on a
 * revision conflict.
 * Every method takes the user id first.
 * @typedef {{ get: (userId: number, kind: string) => Promise<DocumentRow | null>, put: (userId: number, kind: string, data: unknown, expected: number) => Promise<DocumentRow | null> }} DocumentStore */

export const DOCUMENT_KINDS = Object.freeze(['plan', 'training', 'profile'])
export const DOCUMENT_BODY_LIMIT = 256 * 1024

const PATH_RE = /^\/documents\/([^/]+)$/
// the INTEGER column's ceiling: a bigger revision can never match, and Postgres would refuse it with a 500
const MAX_REVISION = 2 ** 31 - 1
const METHODS = ['GET', 'PUT']
// the top-level objects each kind cannot do without (lib/load/inputs.mjs, lib/nutrition/macros.mjs,
// lib/training/program.mjs); a profile may be empty
/** @type {Record<string, string[]>} */
const REQUIRED_OBJECTS = { plan: ['data', 'targets', 'dayPlan'], training: ['days'], profile: [] }

/** @type {(v: unknown) => v is Record<string, unknown>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// plan.data: every category a list of item objects, or an object whose every value is such a list -- the cheap
// shape rule of lib/nutrition/macros.mjs dataShapeErrors (this image cannot import lib/; scripts/documents.test.mjs
// pins the two to agree), so a stored plan can never crash the page build's walk over it
/** @param {unknown} v */
const itemList = (v) => Array.isArray(v) && v.every(isObject)
/** @param {object} data */
const planDataOk = (data) => Object.values(data).every((v) => itemList(v) || (isObject(v) && Object.values(v).every(itemList)))

/** The field that breaks the kind's top-level shape ('document' when it is not an object), or null.
 * @param {string} kind one of DOCUMENT_KINDS @param {unknown} doc @returns {string | null} */
export function validateDocument (kind, doc) {
  if (!isObject(doc)) return 'document'
  for (const key of REQUIRED_OBJECTS[kind]) if (!isObject(doc[key])) return key
  if (kind === 'plan' && !planDataOk(/** @type {object} */ (doc.data))) return 'data' // an object: checked above
  return null
}

/** @param {string} field @param {string} [reason] @returns {HttpError} */
function invalid (field, reason) {
  return Object.assign(httpError(400, 'invalid', field), reason ? { reason } : {})
}

/** {revision, document} from a PUT body, or a 400 naming the first bad field.
 * @param {string} kind @param {unknown} body @returns {{ revision: number, document: unknown }} */
function parsePut (kind, body) {
  if (!isObject(body)) throw invalid('document')
  for (const key of Object.keys(body)) if (key !== 'revision' && key !== 'document') throw invalid(key)
  // revision is checked on the next line
  const { revision, document } = /** @type {{ revision: number, document: unknown }} */ (body)
  if (!Number.isInteger(revision) || revision < 0 || revision > MAX_REVISION) throw invalid('revision')
  const field = validateDocument(kind, document)
  if (field) throw invalid(field)
  if (containsNul(document)) throw invalid('document', 'nul_character')
  return { revision, document }
}

/**
 * @param {unknown} thrown an HttpError, or anything else a bug threw (500)
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 * @param {(line: string) => void} log
 */
function sendError (thrown, req, res, log) {
  const err = /** @type {Partial<HttpError> | null | undefined} */ (thrown)
  if (res.headersSent) return
  if (err?.status && err.code) {
    /** @type {{ error: string, field?: string, reason?: string, revision?: number }} */
    const body = { error: err.code }
    if (err.field) body.field = err.field
    if (err.reason) body.reason = err.reason
    if (err.revision != null) body.revision = err.revision
    if (err.status === 413 || err.status === 401) {
      // stop reading an oversized or unauthenticated upload: answer, then drop the connection
      res.on('finish', () => req.destroy())
      send(res, err.status, body, { connection: 'close' })
      return
    }
    req.resume()
    send(res, err.status, body)
    return
  }
  log(JSON.stringify({ event: 'documents_error', message: err?.message ?? String(err) }))
  req.resume()
  send(res, 500, { error: 'internal' })
}

/**
 * @param {{ store: DocumentStore, available?: () => boolean,
 *   checkBearer: (req: import('node:http').IncomingMessage) => boolean | Promise<boolean>, log?: (line: string) => void }} opts
 */
export function createDocumentRoutes ({ store, available = () => true, checkBearer, log = console.log }) {
  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {string} kind */
  async function dispatch (req, res, kind) {
    const userId = machineUserId(req)
    if (req.method === 'GET') {
      req.resume()
      const row = await store.get(userId, kind)
      return send(res, 200, { kind, document: row?.data ?? null, revision: row?.revision ?? 0, updatedAt: row?.updatedAt ?? null })
    }
    if (!isJson(req)) throw httpError(415, 'unsupported_media_type')
    const { revision, document } = parsePut(kind, await readJson(req, DOCUMENT_BODY_LIMIT))
    const saved = await store.put(userId, kind, document, revision)
    if (!saved) {
      const current = await store.get(userId, kind)
      throw Object.assign(httpError(409, 'revision_conflict'), { revision: current?.revision ?? 0 })
    }
    log(JSON.stringify({ event: 'document_saved', kind, revision: saved.revision, bytes: Buffer.byteLength(JSON.stringify(document)) }))
    return send(res, 200, { kind, revision: saved.revision, updatedAt: saved.updatedAt })
  }

  return {
    /** Handles /documents and /documents/*; false for any other path (the caller keeps routing).
     * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {URL} url */
    async handle (req, res, url) {
      const path = url.pathname
      if (path !== '/documents' && !path.startsWith('/documents/')) return false
      try {
        if (!(await checkBearer(req))) throw httpError(401, 'unauthorized')
        const kind = PATH_RE.exec(path)?.[1]
        if (kind === undefined || !DOCUMENT_KINDS.includes(kind)) throw httpError(404, 'not_found')
        if (!available()) throw httpError(503, 'documents_unavailable')
        if (!METHODS.includes(/** @type {string} */ (req.method))) {
          req.resume()
          send(res, 405, { error: 'method_not_allowed' }, { allow: METHODS.join(', ') })
          return true
        }
        await dispatch(req, res, kind)
      } catch (err) {
        sendError(err, req, res, log)
      }
      return true
    }
  }
}

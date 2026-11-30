/**
 * The server's processed data for a coach clone (docs/data-pipeline.md -> Coach as a client): in container mode
 * (HC_BUILD=container, the loop-server image) the server owns the data root (/data) and a clone's `npm run sync`
 * mirrors part of it (scripts/sync-client.mjs).
 *
 *   GET /export/files           -> 200 {files: [{path, size, sha256, mtimeMs}], site: {processedSeq, error, errorSeq}}
 *                                  files sorted by path; site = the last publish in HC_SITE_DIR/status.json (the client
 *                                  waits on processedSeq after its POST /sync; error/errorSeq = a failed build)
 *   GET /export/file?path=<p>   -> 200 the bytes (application/octet-stream, content-length), streamed
 *
 * ALLOWLIST (EXPORT_DIRS): extract/, profile/, foodlog/, files/documents/, files/manuals/ of the data root (files/ is
 * HC_FILES_DIR when set). Never anything else: not cache/ (the document copies: sync-documents owns them, with their
 * local-edit protection), files/import/ (the Health zips), import-work/, import-state.json. Inside the allowlisted
 * folders only regular files whose name is not hidden (.shortcut-cache.json, .sync-state.json) and not a temp, lock
 * or backup file (*.tmp, *.lock, *.bak); symlinks (files and folders) are never followed, listed or served.
 *
 * PER USER (docs/lan-services.md -> Per-user data roots and the page build): the routes serve the TOKEN user's own tree. With
 * `rootsFor(userId)` (server.js passes lib/user-paths.mjs userRoots over the configured roots) each request lists and serves
 * the roots of the user its bearer token belongs to (machineUserId: the env INGEST_TOKEN is user 1, a machine token its
 * user, a refresh child's run credential its run's user): user 1's are the configured data root, files folder and site
 * dir exactly as before, user N's sit under users/<N>/ in each of them. The allowlist below only names folders inside
 * a root, so the reserved `users` folder of user 1's roots is never listed, whatever it holds; a path naming `users/…`
 * is simply not in any allowlisted folder (404), and nothing a user sends picks a root: it comes from the token. The
 * hash cache is per user. Without `rootsFor` (the single-root shape) the one set of roots is user 1's and another
 * user's token is refused 403 user_scope_unsupported, as before.
 *
 * Security: bearer token only (INGEST_TOKEN, the shared checker), checked before anything else; the clients are
 * coach clones, never the browser, so loop-web's nginx never proxies /export/* (scripts/loop-web-config.test.mjs).
 * Mounted only in container mode: outside it the routes are not handled at all, so the server answers the plain
 * 404 of an unknown path (that is how a clone tells a host-mode server apart). GET /export/file serves only a path
 * that is in the manifest at request time (listed again, no hashing): a path with `..`, `.`, an empty segment, a
 * backslash, NUL, a leading `/` or over 1024 characters is 400; anything not listed (a folder, a symlink, a cache
 * file, a file gone since) is 404. The file is opened with O_NOFOLLOW, then proven to be inside its folder
 * (openInside): a regular file, the very inode the listing saw (dev, ino), and at the listed place with no symlink
 * below the data root / files folder (the kernel's /proc/self/fd/<fd> path; a component lstat walk without /proc),
 * so a folder swapped for a symlink between the listing and the open is 404, never served. The manifest opens each
 * file the same way before hashing it, so it never carries the size or sha256 of a file outside the allowlist.
 * The data root and the files folder themselves may be bind mounts or symlinks (their real path is the reference).
 *
 * sha256 is cached per path, keyed by (size, mtimeMs): a manifest polled every 2 s by a waiting client stats the
 * files but hashes only what changed. Logs carry counts and byte sizes, never a path (document names are
 * personal) nor any content; a listed file the manifest could not open is one `export_file_skipped` line per reason
 * ({code, count}: EACCES, ELOOP, ENOENT, not_file, changed, outside). A line names `user` only for a user other than the owner.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { writeJson } from './http.js'
import { DEFAULT_USER_ID, isInstallOwner, machineUserId, USER_SCOPE_UNSUPPORTED } from './tenancy.js'

export const EXPORT_DIRS = Object.freeze(['extract', 'profile', 'foodlog', 'files/documents', 'files/manuals'])
export const MAX_EXPORT_PATH = 1024
const MAX_DEPTH = 8
const SKIPPED_SUFFIXES = ['.tmp', '.lock', '.bak']
const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

/** Where the allowlisted folders live: the data root, and the files folder (HC_FILES_DIR; null = <dataDir>/files).
 * @typedef {{ dataDir: string, filesDir?: string | null }} ExportRoots */
/** One user's roots: the above plus the site dir whose status.json reports their last build.
 * @typedef {{ dataDir: string, filesDir?: string | null, siteDir: string }} UserRoots */
/** A listed file: its export path, absolute path, the real base it lives under, its path relative to that base and
 * the real location openInside expects. @typedef {{ path: string, abs: string, base: string, rel: string, expected: string }} ListedFile */
/** A manifest entry: the listed file + the inode, size and mtime it had (sha256 when hashed).
 * @typedef {ListedFile & { dev: number, ino: number, size: number, mtimeMs: number, sha256?: string }} ExportFile */
/** Called with a skip reason (an errno code, not_file, changed, outside). @typedef {(code: string) => void} OnSkip */
/** Called with the absolute path before each open (tests: swap a folder). @typedef {((abs: string) => unknown) | null} BeforeOpen */

/** Whether a file or folder name inside an allowlisted folder can be exported (not hidden, temp, lock, backup).
 * @param {string} name */
export function exportableName (name) {
  return !name.startsWith('.') && !SKIPPED_SUFFIXES.some((s) => name.endsWith(s))
}

/** Why `p` can never be an export path (a short reason), or null when its syntax is acceptable.
 * @param {unknown} p */
export function exportPathError (p) {
  if (typeof p !== 'string' || p === '') return 'empty'
  if (p.length > MAX_EXPORT_PATH) return 'too_long'
  if (p.includes('\0')) return 'nul'
  if (p.includes('\\')) return 'backslash'
  if (p.startsWith('/')) return 'absolute'
  if (p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return 'segment'
  return null
}

/** The allowlisted folder `p` lives in, or null. @param {string} p */
export function exportDirOf (p) {
  return EXPORT_DIRS.find((d) => p.startsWith(`${d}/`)) ?? null
}

/** The absolute folder of an allowlisted dir: files/* under `filesDir` (HC_FILES_DIR), the rest under `dataDir`.
 * @param {string} dir @param {ExportRoots} roots */
function absDir (dir, { dataDir, filesDir }) {
  return dir.startsWith('files/') ? path.join(filesDir ?? path.join(dataDir, 'files'), dir.slice('files/'.length)) : path.join(dataDir, dir)
}

/**
 * The sha256 cache: get(file, stat, handle) -> hex, re-hashing only when size or mtimeMs changed; the bytes are read
 * from the already verified `handle` (openInside), never by path. `onHash` (tests) sees each hash.
 * @param {{ onHash?: (file: string) => void }} [opts]
 */
export function createHashCache ({ onHash = (_file) => {} } = {}) {
  /** @type {Map<string, { size: number, mtimeMs: number, sha256: string }>} */
  const entries = new Map()
  return {
    /** @param {string} file @param {fs.Stats} st @param {fs.promises.FileHandle} handle @returns {Promise<string>} */
    async get (file, st, handle) {
      const hit = entries.get(file)
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.sha256
      onHash(file)
      const hash = createHash('sha256')
      // exactly the stat'ed size, the bytes GET /export/file would send
      if (st.size > 0) await pipeline(handle.createReadStream({ start: 0, end: st.size - 1, autoClose: false }), hash)
      const sha256 = hash.digest('hex')
      entries.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256 })
      return sha256
    },
    /** Drops the entries of files no longer listed. @param {Set<string>} files */
    keep (files) {
      for (const f of entries.keys()) if (!files.has(f)) entries.delete(f)
    }
  }
}

/** @typedef {ReturnType<typeof createHashCache>} HashCache */

/** Appends the exportable files under `absRoot` (export path `rel`) to `out`; listExportFiles fills in base, rel, expected.
 * @param {string} absRoot @param {string} rel @param {number} depth @param {ListedFile[]} out */
async function walk (absRoot, rel, depth, out) {
  let entries
  try {
    entries = await fs.promises.readdir(absRoot, { withFileTypes: true })
  } catch (err) {
    // a folder that vanished, became a file or a symlink loop while the walk ran (a swap): nothing to list there
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(/** @type {string} */ (/** @type {NodeJS.ErrnoException} */ (err).code))) return
    throw err
  }
  for (const e of entries) {
    if (!exportableName(e.name)) continue
    const abs = path.join(absRoot, e.name)
    const r = `${rel}/${e.name}`
    // Dirent types come from lstat: a symlink is neither a file nor a directory here, so it is skipped (never
    // descended into). A folder swapped for a symlink DURING the walk can still be read through: openInside is
    // what keeps such a file out of the manifest and the download.
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH) await walk(abs, r, depth + 1, out)
    } else if (e.isFile()) {
      out.push(/** @type {ListedFile} */ ({ path: r, abs })) // base, rel, expected: set by listExportFiles
    }
  }
}

/** The real (symlink-free) path of the base an allowlisted dir lives in, and the dir relative to it.
 * @param {string} dir @param {ExportRoots} roots */
function baseOf (dir, { dataDir, filesDir }) {
  if (dir.startsWith('files/')) return { base: filesDir ?? path.join(dataDir, 'files'), sub: dir.slice('files/'.length) }
  return { base: dataDir, sub: dir }
}

const PROC_FD = '/proc/self/fd'

/**
 * Opens a listed file and proves the opened file IS inside its allowlisted folder: O_NOFOLLOW (the last component is
 * no symlink), a regular file, and its real location equals `expected` (the real base + the relative path, no
 * symlink anywhere below the base). On Linux the location is the kernel's own (readlink of /proc/self/fd/<fd>, which
 * cannot be raced); without /proc (`fdDir` missing) a portable fallback lstat-walks every component from the base
 * (each a real folder, no symlink) and requires the final one to be the opened inode (dev, ino). `want` (dev, ino),
 * when given, must match too. Returns {handle, st} or null (closed) for anything else.
 * @param {{ abs: string, expected: string, base: string, rel: string, want?: { dev: number, ino: number } | null,
 *   fdDir?: string, beforeOpen?: BeforeOpen, onSkip?: OnSkip }} opts
 * @returns {Promise<{ handle: fs.promises.FileHandle, st: fs.Stats } | null>}
 */
export async function openInside ({ abs, expected, base, rel, want = null, fdDir = PROC_FD, beforeOpen = null, onSkip = (_code) => {} }) {
  if (beforeOpen) await beforeOpen(abs)
  let handle
  try {
    handle = await fs.promises.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  } catch (err) {
    const code = /** @type {string} */ (/** @type {NodeJS.ErrnoException} */ (err).code)
    if (['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EISDIR'].includes(code)) {
      onSkip(code)
      return null
    }
    throw err
  }
  let ok = false
  try {
    const st = await handle.stat()
    if (!st.isFile()) { onSkip('not_file'); return null }
    if (want && (st.dev !== want.dev || st.ino !== want.ino)) { onSkip('changed'); return null }
    let real = null
    try {
      real = await fs.promises.readlink(`${fdDir}/${handle.fd}`)
    } catch {}
    if (real !== null) {
      if (real !== expected) { onSkip('outside'); return null }
    } else {
      // portable fallback: every folder below the base is a real folder, and the path leads to the opened inode
      let cur = base
      const segs = rel.split('/')
      for (let i = 0; i < segs.length; i += 1) {
        cur = path.join(cur, segs[i])
        let ls
        try {
          ls = await fs.promises.lstat(cur)
        } catch {
          onSkip('outside')
          return null
        }
        if (ls.isSymbolicLink() || (i < segs.length - 1 ? !ls.isDirectory() : ls.dev !== st.dev || ls.ino !== st.ino)) {
          onSkip('outside')
          return null
        }
      }
    }
    ok = true
    return { handle, st }
  } finally {
    if (!ok) await handle.close().catch(() => {})
  }
}

/**
 * Every exportable file: [{path, abs, expected, base, rel, dev, ino, size, mtimeMs, sha256?}] sorted by path. With
 * `cache` each file is opened through openInside (a file reached through a swapped folder is left out) and gets its
 * sha256; without it only the listing (GET /export/file's membership check, which opens and verifies itself). An
 * allowlisted folder that is itself a symlink, or missing, contributes nothing.
 * @param {ExportRoots & { cache?: HashCache | null, fdDir?: string, beforeOpen?: BeforeOpen, onSkip?: OnSkip }} opts
 * @returns {Promise<ExportFile[]>}
 */
export async function listExportFiles ({ dataDir, filesDir = null, cache = null, fdDir = PROC_FD, beforeOpen = null, onSkip = (_code) => {} }) {
  /** @type {ListedFile[]} */
  const found = []
  for (const dir of EXPORT_DIRS) {
    const abs = absDir(dir, { dataDir, filesDir })
    let st
    try {
      st = await fs.promises.lstat(abs)
    } catch {
      continue
    }
    if (!st.isDirectory()) continue
    // the base (the data root, or the files folder) may be a bind mount or a symlink by design: its real path is the
    // reference; nothing below it may be a symlink
    const { base, sub } = baseOf(dir, { dataDir, filesDir })
    let realBase
    try {
      realBase = await fs.promises.realpath(base)
    } catch {
      continue
    }
    const before = found.length
    await walk(abs, dir, 1, found)
    for (const f of found.slice(before)) {
      f.rel = path.posix.join(sub, f.path.slice(dir.length + 1))
      f.base = realBase
      f.expected = path.join(realBase, f.rel)
    }
  }
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  /** @type {ExportFile[]} */
  const out = []
  for (const f of found) {
    if (!cache) {
      let st
      try {
        st = await fs.promises.lstat(f.abs)
      } catch {
        continue // removed while listing
      }
      if (!st.isFile()) continue
      out.push({ ...f, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) })
      continue
    }
    const opened = await openInside({ ...f, fdDir, beforeOpen, onSkip })
    if (!opened) continue
    try {
      const { st, handle } = opened
      /** @type {ExportFile} */
      const entry = { ...f, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }
      entry.sha256 = await cache.get(f.abs, st, handle)
      out.push(entry)
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }
  if (cache) cache.keep(new Set(out.map((f) => f.abs)))
  return out
}

/** {processedSeq, error, errorSeq} of <siteDir>/status.json (0 / null when it is missing or broken).
 * @param {string} siteDir */
export function readSiteStatus (siteDir) {
  /** @type {any} untrusted JSON, each field checked below */
  let s = null
  try {
    s = JSON.parse(fs.readFileSync(path.join(siteDir, 'status.json'), 'utf8'))
  } catch {}
  /** @type {(n: unknown) => number | null} */
  const seq = (n) => (Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0 ? /** @type {number} */ (n) : null)
  return {
    processedSeq: seq(s?.processedSeq) ?? 0,
    error: typeof s?.error === 'string' ? s.error : null,
    errorSeq: typeof s?.error === 'string' ? seq(s?.errorSeq) : null
  }
}

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */

/**
 * @param {ExportRoots & { available: () => boolean, siteDir: string, checkBearer: (req: Req) => boolean | Promise<boolean>,
 *   rootsFor?: ((userId: number) => UserRoots) | null,
 *   hashCache?: HashCache | null, log?: (line: string) => void, fdDir?: string, beforeOpen?: BeforeOpen }} opts
 */
export function createFilesExportRoutes ({ available, dataDir, filesDir = null, siteDir, checkBearer, rootsFor = null, hashCache = null, log = console.log, fdDir = PROC_FD, beforeOpen = null }) {
  /** One hash cache per user (its keep() forgets what a listing did not name, so a shared one would thrash). @type {Map<number, HashCache>} */
  const caches = new Map()
  /** @param {number} userId @returns {HashCache} */
  const cacheOf = (userId) => {
    if (hashCache) return hashCache
    let c = caches.get(userId)
    if (!c) { c = createHashCache(); caches.set(userId, c) }
    return c
  }
  /** @param {Res} res @param {number} status @param {string} error @param {import('node:http').OutgoingHttpHeaders} [extra] */
  const fail = (res, status, error, extra = {}) => writeJson(res, status, { error }, { ...NO_STORE, ...extra })

  /** The `user` field of a log line: only for a user other than the owner (the owner's lines are what they always were). @param {number} userId */
  const who = (userId) => (userId !== DEFAULT_USER_ID ? { user: userId } : {})

  /** @param {Req} req @param {Res} res @param {UserRoots} roots @param {number} userId */
  async function manifest (req, res, roots, userId) {
    req.resume()
    // a listed file the manifest could not open (unreadable, swapped for a symlink, outside its folder) is left
    // out: one line per reason, the code and a count only (a path names a personal document)
    /** @type {Map<string, number>} */
    const skipped = new Map()
    const onSkip = (/** @type {string} */ code) => skipped.set(code, (skipped.get(code) ?? 0) + 1)
    const files = await listExportFiles({ dataDir: roots.dataDir, filesDir: roots.filesDir ?? null, cache: cacheOf(userId), fdDir, beforeOpen, onSkip })
    for (const [code, count] of skipped) log(JSON.stringify({ event: 'export_file_skipped', code, count, ...who(userId) }))
    const body = { files: files.map(({ path: p, size, sha256, mtimeMs }) => ({ path: p, size, sha256, mtimeMs })), site: readSiteStatus(roots.siteDir) }
    log(JSON.stringify({ event: 'export_files', count: files.length, bytes: files.reduce((n, f) => n + f.size, 0), ...who(userId) }))
    writeJson(res, 200, body, NO_STORE)
  }

  /** @param {Req} req @param {Res} res @param {UserRoots} roots @param {URL} url @param {number} userId */
  async function file (req, res, roots, url, userId) {
    req.resume()
    const values = url.searchParams.getAll('path')
    const p = values.length === 1 ? values[0] : null
    if (exportPathError(p)) return fail(res, 400, 'invalid_path')
    if (!exportDirOf(/** @type {string} */ (p))) return fail(res, 404, 'not_found') // a string: exportPathError
    const listed = (await listExportFiles({ dataDir: roots.dataDir, filesDir: roots.filesDir ?? null })).find((f) => f.path === p)
    if (!listed) return fail(res, 404, 'not_found')
    // the opened file must be the listed inode AND sit at the listed place (no folder swapped for a symlink since)
    const opened = await openInside({ ...listed, want: { dev: listed.dev, ino: listed.ino }, fdDir, beforeOpen })
    if (!opened) return fail(res, 404, 'not_found')
    const { handle, st } = opened
    try {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, ...NO_STORE })
      if (st.size > 0) {
        // exactly the size announced: a file growing meanwhile can never send more than content-length
        await pipeline(handle.createReadStream({ start: 0, end: st.size - 1, autoClose: false }), res)
      } else {
        res.end()
      }
      log(JSON.stringify({ event: 'export_file', bytes: st.size, ...who(userId) }))
    } finally {
      await handle.close().catch(() => {})
    }
  }

  return {
    /** Handles GET /export/files and /export/file in container mode; false for anything else (the caller routes on).
     * @param {Req} req @param {Res} res @param {URL} url */
    async handle (req, res, url) {
      const route = url.pathname === '/export/files' ? manifest : url.pathname === '/export/file' ? file : null
      if (!route || !available()) return false
      /** @type {number | null} */
      let acting = null
      try {
        if (!(await checkBearer(req))) {
          req.resume()
          fail(res, 401, 'unauthorized')
          return true
        }
        // the roots of the TOKEN's user (never a client's choice); without `rootsFor` there is one set of roots, user 1's,
        // which another user's token never reads
        const userId = machineUserId(req)
        acting = userId
        if (!rootsFor && !isInstallOwner(req)) {
          req.resume()
          fail(res, 403, USER_SCOPE_UNSUPPORTED)
          return true
        }
        if (req.method !== 'GET') {
          req.resume()
          fail(res, 405, 'method_not_allowed', { allow: 'GET' })
          return true
        }
        const roots = rootsFor ? rootsFor(userId) : { dataDir, filesDir, siteDir }
        if (route === manifest) await manifest(req, res, roots, userId)
        else await file(req, res, roots, url, userId)
      } catch (err) {
        // the code only: an fs message carries the path
        log(JSON.stringify({ event: 'export_files_error', code: /** @type {{ code?: string } | null | undefined} */ (err)?.code ?? null, ...(acting !== null ? who(acting) : {}) }))
        if (!res.headersSent) fail(res, 500, 'internal')
        else res.destroy()
      }
      return true
    }
  }
}

/**
 * Shared stand-ins for the login tests: an in-memory auth store with the contract of src/auth-db.js, a cheap
 * scrypt setting (the real one costs ~0.2 s per hash) and the open-mode identity the pre-login route tests pass.
 */
import { createHash } from 'node:crypto'
import { DEFAULT_USER_ID } from '../src/tenancy.js'

/** scrypt parameters cheap enough for a test (the stored string carries them, so verification follows). */
export const FAST_SCRYPT = { N: 1024, r: 8, p: 1, keylen: 32, saltLen: 16 }

/** What `identify` answers in open mode: the routes act as user 1 without a session (the pre-login behaviour). */
export const openIdentify = async () => ({ userId: DEFAULT_USER_ID, username: null, open: true })

/** @typedef {{ id: number, username: string, passwordHash: string | null, createdAt: Date, admin: boolean, sharing: boolean }} MemUser */
/** @typedef {{ userId: number, createdAt: Date, lastSeenAt: Date, expiresAt: Date, viewingUserId?: number | null }} MemSession */

/** In-memory auth store. `users` / `sessions` (keyed by the hex of the token hash) are exposed for assertions. */
export function memoryAuthStore () {
  /** @type {MemUser[]} */
  const users = [{ id: 1, username: 'owner', passwordHash: null, createdAt: new Date('2030-01-01T00:00:00Z'), admin: true, sharing: false }]
  /** @type {Map<string, MemSession>} */
  const sessions = new Map()
  const key = (/** @type {Buffer} */ h) => h.toString('hex')
  const calls = { anyPassword: 0 }
  return {
    users,
    sessions,
    calls,
    /** @param {string} username */
    async addUser (username) {
      if (users.some((u) => u.username === username)) return null
      const user = { id: Math.max(...users.map((u) => u.id)) + 1, username, passwordHash: null, createdAt: new Date(), admin: false, sharing: false }
      users.push(user)
      return { id: user.id }
    },
    /** @param {string} username */
    async findUserByUsername (username) {
      const u = users.find((x) => x.username === username)
      return u ? { id: u.id, username: u.username, passwordHash: u.passwordHash, admin: u.admin, sharing: u.sharing } : null
    },
    /** @param {number} userId @param {boolean} admin @returns {Promise<'ok' | 'last' | 'missing'>} */
    async setAdmin (userId, admin) {
      const u = users.find((x) => x.id === userId)
      if (!u) return 'missing'
      if (!admin && u.admin && users.filter((x) => x.admin).length === 1) return 'last'
      u.admin = admin
      if (!admin) for (const sess of sessions.values()) if (sess.userId === userId) sess.viewingUserId = null
      return 'ok'
    },
    /** @param {number} userId @param {boolean} sharing */
    async setSharing (userId, sharing) {
      const u = users.find((x) => x.id === userId)
      if (u) u.sharing = sharing
      if (u && !sharing) for (const sess of sessions.values()) if (sess.viewingUserId === userId) sess.viewingUserId = null
      return !!u
    },
    /** @param {number} userId @param {string} username */
    async renameUser (userId, username) {
      const u = users.find((x) => x.id === userId)
      if (!u) return 'missing'
      if (users.some((x) => x.username === username)) return 'taken'
      u.username = username
      return 'ok'
    },
    async anyPassword () { calls.anyPassword++; return users.some((u) => u.passwordHash != null) },
    /** @param {number} userId @param {string} hash */
    async setPassword (userId, hash) {
      const u = users.find((x) => x.id === userId)
      if (!u) return false
      u.passwordHash = hash
      for (const [k, s] of sessions) if (s.userId === userId) sessions.delete(k)
      return true
    },
    async listUsers () { return users.map((u) => ({ id: u.id, username: u.username, hasPassword: u.passwordHash != null, admin: u.admin, sharing: u.sharing, createdAt: u.createdAt })) },
    /** @param {{ tokenHash: Buffer, userId: number, now: Date, expiresAt: Date }} s */
    async insertSession ({ tokenHash, userId, now, expiresAt }) {
      sessions.set(key(tokenHash), { userId, createdAt: now, lastSeenAt: now, expiresAt })
    },
    /** @param {Buffer} tokenHash @param {Date} now */
    async findSession (tokenHash, now) {
      const s = sessions.get(key(tokenHash))
      if (!s || s.expiresAt <= now) return null
      const u = users.find((x) => x.id === s.userId)
      if (!u) return null
      const v = s.viewingUserId == null ? undefined : users.find((x) => x.id === s.viewingUserId)
      const viewing = v && v.sharing && u.admin && v.id !== u.id ? { userId: v.id, username: v.username } : null
      return { userId: u.id, username: u.username, admin: u.admin, sharing: u.sharing, lastSeenAt: s.lastSeenAt, viewing }
    },
    /** @param {Buffer} tokenHash @param {number | null} userId @param {Date} now */
    async setViewing (tokenHash, userId, now) {
      const s = sessions.get(key(tokenHash))
      if (!s || s.expiresAt <= now) return false
      s.viewingUserId = userId
      return true
    },
    /** @param {Buffer} tokenHash @param {Date} now */
    async touchSession (tokenHash, now) {
      const s = sessions.get(key(tokenHash))
      if (s) s.lastSeenAt = now
    },
    /** @param {Buffer} tokenHash */
    async deleteSession (tokenHash) { return sessions.delete(key(tokenHash)) },
    /** @param {Date} now */
    async deleteExpired (now) {
      let n = 0
      for (const [k, s] of sessions) if (s.expiresAt <= now) { sessions.delete(k); n++ }
      return n
    }
  }
}

/** sha-256 of a presented cookie token the way sessions.js stores it. @param {string} token */
export const hashOfToken = (token) => createHash('sha256').update(Buffer.from(token, 'base64url')).digest()

/** In-memory password-link store with the contract of src/password-link-db.js, over a memoryAuthStore's users and sessions.
 * `links` (keyed by user id) is exposed for assertions. @param {ReturnType<typeof memoryAuthStore>} auth */
export function memoryLinkStore (auth) {
  /** @type {Map<number, { tokenHash: Buffer, expiresAt: Date }>} */
  const links = new Map()
  return {
    links,
    /** @param {{ userId: number, tokenHash: Buffer, now: Date, expiresAt: Date }} link */
    async replace ({ userId, tokenHash, expiresAt }) { links.set(userId, { tokenHash, expiresAt }) },
    /** @param {Buffer} tokenHash @param {Date} now */
    async isLive (tokenHash, now) { return [...links.values()].some((l) => l.tokenHash.equals(tokenHash) && l.expiresAt > now) },
    /** @param {Buffer} tokenHash @param {Date} now @param {string} passwordHash */
    async redeem (tokenHash, now, passwordHash) {
      for (const [userId, l] of links) {
        if (!l.tokenHash.equals(tokenHash) || l.expiresAt <= now) continue
        links.delete(userId)
        const u = auth.users.find((x) => x.id === userId)
        if (!u) return null
        await auth.setPassword(userId, passwordHash)
        return { userId, username: u.username }
      }
      return null
    },
    /** @param {Date} now */
    async deleteExpired (now) {
      let n = 0
      for (const [k, l] of links) if (l.expiresAt <= now) { links.delete(k); n++ }
      return n
    }
  }
}

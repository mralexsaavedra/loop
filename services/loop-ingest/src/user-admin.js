/**
 * The user operations the user script (scripts/user.js) and the admin routes (admin-routes.js) share, so a rule is
 * written once: what a token label may be, how a token is issued, and the order of a delete (the rows in one
 * transaction first, the folders only after it committed). Nothing here prints, prompts or answers HTTP.
 */
import { newMachineToken, hashMachineToken } from './machine-tokens.js'
import { assertRoots, removeUserFolders } from './user-delete.js'
import { OWNER_USER_ID } from '../../../lib/user-paths.mjs'

/** The longest label of a machine token. */
export const TOKEN_LABEL_MAX = 64

/** A label is shown in a list, one line per token: at most TOKEN_LABEL_MAX characters, no control character. @param {unknown} label @returns {label is string} */
export function validTokenLabel (label) {
  // eslint-disable-next-line no-control-regex
  return typeof label === 'string' && label.length <= TOKEN_LABEL_MAX && !/[\u0000-\u001f\u007f]/.test(label)
}

/**
 * Issues a machine token for the user: only its hash is stored; the token is returned ONCE, to be shown once.
 * @param {Pick<import('./machine-token-db.js').MachineTokenStore, 'add'>} tokens @param {number} userId @param {string} label a validTokenLabel
 * @returns {Promise<{ id: number, token: string }>}
 */
export async function issueMachineToken (tokens, userId, label) {
  if (!validTokenLabel(label)) throw new RangeError(`a label is at most ${TOKEN_LABEL_MAX} characters, without control characters`)
  const token = newMachineToken()
  const { id } = await tokens.add({ userId, tokenHash: hashMachineToken(token), label })
  return { id, token }
}

/** @typedef {{ dataDir: string, filesDir?: string | null, siteDir: string }} Roots */

/**
 * Deletes a user and everything of theirs: every row in ONE transaction (user-delete.js), and only after it committed
 * the user's folders under the roots. The owner of the install (user 1) is refused, and so is a root that cannot be
 * used, BEFORE anything is deleted. `rows` is null when the user was already gone (nothing was deleted here).
 * @param {{ eraser: Pick<ReturnType<typeof import('./user-delete.js').createUserEraser>, 'erase'>, roots: Roots | null, rm?: typeof import('node:fs').promises.rm }} deps
 * `roots` null: no folder is configured here, only the rows go
 * @param {number} userId
 * @returns {Promise<{ rows: { table: string, rows: number }[] | null, folders: Awaited<ReturnType<typeof removeUserFolders>> }>}
 */
export async function deleteUserEverywhere ({ eraser, roots, rm }, userId) {
  if (userId === OWNER_USER_ID) throw new Error('the owner of the install (user 1) is never deleted')
  if (roots) assertRoots(roots)
  const rows = await eraser.erase(userId)
  if (rows === null || !roots) return { rows, folders: [] }
  return { rows, folders: await removeUserFolders(roots, userId, rm ? { rm } : {}) }
}

/* Where each USER's data lives on the server's disk: the single source of the per-user path rule (PURE path math, no
 * fs: lib/fs-boundary.test.mjs). The server (services/loop-ingest: the page build's child, the files export) and the
 * tests use it; a clone of a LOOP server never does: it mirrors one user's data into its own flat data root.
 *
 *   userRoots({ dataDir, filesDir, siteDir }, userId) -> the same three roots for that user
 *
 *   user 1 (OWNER_USER_ID: the owner of an install that existed before multi-user) keeps the roots exactly as
 *   configured (HC_DATA_DIR, HC_FILES_DIR, HC_SITE_DIR): an upgrade changes nothing on disk;
 *   user N (any other id) gets the SAME layout (lib/paths.mjs) one level down, under the reserved folder `users`:
 *     data root   <HC_DATA_DIR>/users/<N>/        (extract/, profile/, foodlog/, cache/, import-state.json, ...)
 *     files       <files folder>/users/<N>/       (import/, manuals/, documents/); the files folder is HC_FILES_DIR,
 *                                                  else <HC_DATA_DIR>/files (user 1's), not user N's data root
 *     site        <HC_SITE_DIR>/users/<N>/        (index.html, status.json, manuales/)
 *
 * `users` is RESERVED at those three roots: it is never user 1's data. User 1's export, mirror and build only name
 * their own folders (extract, profile, foodlog, files/documents, files/manuals, import, manuals, ...), so the
 * users/ tree is never reached from user 1; isReservedRootName lets a walker that lists a root skip it.
 *
 * A user id is a positive safe integer (userIdOf): it comes from the database or the login, never from a client's
 * path fragment, and nothing else is ever put into a path. */
import path from 'node:path';

/** The owner of an install that existed before multi-user: services/loop-ingest/src/tenancy.js DEFAULT_USER_ID. */
export const OWNER_USER_ID = 1;
/** The reserved folder name, at the data root, the files folder and the site dir, that holds every other user's tree. */
export const USERS_DIR = 'users';

/** A user id: a positive safe integer, else a TypeError. @param {unknown} userId @returns {number} */
export function userIdOf(userId) {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 1) {
    throw new TypeError(`a user id (positive integer) is required, got ${typeof userId === 'number' ? userId : typeof userId}`);
  }
  return userId;
}

/** Whether a name directly under a data root, files folder or site dir is the reserved per-user folder.
 * @param {string} name */
export function isReservedRootName(name) {
  return name === USERS_DIR;
}

/** `<root>/users/<id>` for another user, `root` itself for the owner. @param {string} root @param {number} id */
const under = (root, id) => (id === OWNER_USER_ID ? root : path.join(root, USERS_DIR, String(id)));

/**
 * The roots of one user (see the header). `filesDir` null = the files folder is <dataDir>/files (lib/paths.mjs):
 * user 1 keeps null, so the result of user 1 is the input.
 * @param {{ dataDir: string, filesDir?: string | null, siteDir: string }} base
 * @param {number} userId
 * @returns {{ dataDir: string, filesDir: string | null, siteDir: string }}
 */
export function userRoots({ dataDir, filesDir = null, siteDir }, userId) {
  const id = userIdOf(userId);
  if (id === OWNER_USER_ID) return { dataDir, filesDir, siteDir };
  return { dataDir: under(dataDir, id), filesDir: under(filesDir ?? path.join(dataDir, 'files'), id), siteDir: under(siteDir, id) };
}

/** The page build's output folder of a user (HC_BUILD_DIR): user 1's is `buildDir`, user N's a sibling
 * `<name>-users/<N>`, so two users' builds never share a folder. @param {string} buildDir @param {number} userId */
export function userBuildDir(buildDir, userId) {
  const id = userIdOf(userId);
  return id === OWNER_USER_ID ? buildDir : path.join(path.dirname(buildDir), `${path.basename(buildDir)}-${USERS_DIR}`, String(id));
}

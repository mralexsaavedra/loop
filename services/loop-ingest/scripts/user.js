#!/usr/bin/env node
/**
 * The operator's user tool (LOOP has no self sign-up: people are created here, docs/lan-services.md -> Security).
 *
 *   node scripts/user.js add <username>           creates a user with NO password (it cannot sign in yet)
 *   node scripts/user.js set-password <username>  sets the user's password (and ends every session of that user)
 *   node scripts/user.js list                     usernames, whether a password is set, created date
 *   node scripts/user.js rename <old> <new>       renames a user (only the name: sessions, tokens and data stay theirs)
 *   node scripts/user.js delete <username> [--confirm <username>] [--dry-run]   deletes a user and EVERYTHING of theirs (see below)
 *   node scripts/user.js token add <username> [label]  issues a machine token for that user (shown ONCE, on stdout)
 *   node scripts/user.js token list <username>    id, label, created, last used, revoked (never a token or a hash)
 *   node scripts/user.js token revoke <id>        revokes a token at once (the next request with it is a 401)
 *   node scripts/user.js strava <username> --client-id <id>   connects that user's own Strava API app and account (see below)
 *   node scripts/user.js strava <username> --remove           removes their Strava credentials (the stored refresh token too)
 *   node scripts/user.js garmin <username> [--expires YYYY-MM-DD]   stores that user's Garmin API key (read without echo)
 *   node scripts/user.js garmin <username> --remove           removes their Garmin key
 *
 * In the loop-server image (docker/.env gives it the database settings):
 *     docker compose exec loop-server node services/loop-ingest/scripts/user.js list
 *     docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password andrea
 *
 * The password is NEVER an argument (a shell history or a process list would keep it): on a terminal it is asked
 * twice without echo; with a piped stdin it is the whole input minus one trailing newline
 * (`printf '%s' "$PW" | docker compose exec -T loop-server node ... set-password andrea`). It is never printed or
 * logged, and neither is any hash. A machine token (the Shortcut / Health Auto Export upload, a coach clone) is 32 random
 * bytes the database keeps only as a SHA-256: `token add` prints it once, alone, on stdout (everything else it says goes
 * to stderr, so `TOKEN=$(... token add andrea phone)` captures just the token); nothing can show it again, a lost one is
 * revoked and replaced. 12 to 256 characters; usernames are lowercase [a-z0-9._-], 1 to 64.
 * Providers per user (docs/lan-services.md -> Strava and Garmin per user): `strava` prints the authorize URL of the given
 * client id (the user's OWN Strava API app: an app may be limited to one athlete), reads the client secret and then the code
 * Strava's redirect carries (or the whole redirected address) the same way a password is read, exchanges the code and stores the
 * app and the refresh token for THAT user; `garmin` reads the key the same way. Neither secret nor code is ever an argument,
 * printed or logged; piped, `strava` takes two lines (the client secret, then the code or redirected address) and `garmin` the
 * key (trailing blank lines are ignored). The refresh token and the credential row are stored in ONE transaction: both or neither. A running server picks the change up at that user's next Sync or its next scheduled pull. The env values
 * (STRAVA_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN, GARMIN_API_KEY) stay the OWNER's (user 1) and are used only by them.
 * `rename` changes only `app_user.username` (sessions, tokens, provider credentials and data are keyed by the user's id, so they
 * keep working; a signed-in person is simply shown under the new name). `delete` removes the user and every row of theirs in ONE
 * transaction (a failure rolls it all back), then their folders `users/<id>/` under the data root and the site folder, and under
 * the files folder when it is writable (it is read-only in the default install: its path is printed to remove by hand, the exit
 * code stays 0). It can NOT be undone: dump the database first. The owner (user 1) is never deleted. It must be confirmed: on a
 * terminal the username typed again at a prompt, otherwise `--confirm <username>` (the exact name); a missing or wrong
 * confirmation is exit 2 and changes nothing. `--dry-run` lists the rows per table and the folders and deletes nothing. The
 * tables are the list the import uses (`IMPORT_TABLES`, src/import-install.js), so a later per-user table is never left behind.
 * Setting the first password ends the open single-user mode: from then on the page needs a login (the running
 * server notices within a couple of seconds). Exit 0 = done, 1 = failed, 2 = bad usage.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAuthStore } from '../src/auth-db.js'
import { createMachineTokenStore } from '../src/machine-token-db.js'
import { createProviderCredentialStore } from '../src/provider-credentials-db.js'
import { garminKeyExpires } from '../src/garmin.js'
import { authorizeUrl, extractCode, exchangeCode } from './strava-auth.js'
import { TOKEN_LABEL_MAX, validTokenLabel, issueMachineToken, deleteUserEverywhere } from '../src/user-admin.js'
import { createAuthService } from '../src/sessions.js'
import { OPEN_MARKER } from '../src/site-routes.js'
import { normalizeUsername, validPassword, PASSWORD_MIN, PASSWORD_MAX } from '../src/password.js'
import { createUserEraser, assertRoots } from '../src/user-delete.js'
import { userRoots, OWNER_USER_ID } from '../../../lib/user-paths.mjs'

export const USAGE = `Usage: node scripts/user.js <command>

  add <username>            create a user without a password
  set-password <username>   set the password (asked twice on a terminal, or the piped stdin); ends that user's sessions
  list                      usernames, whether a password is set, created date, admin, shares
  admin <username> on|off   make a user an admin (manages users from the page, views the people who share), or stop it;
                            the only admin cannot be turned off
  share <username> on|off   that user's consent to be viewed, read-only, by the admins (they can change it in their profile)
  rename <old> <new>        rename a user: only the name changes, their sessions, tokens and data keep working
  delete <username> [--confirm <username>] [--dry-run]
                            delete a user and EVERY row and folder of theirs: it cannot be undone (dump the database first).
                            Asks for the username again on a terminal; piped or scripted, --confirm <username> (the exact name).
                            --dry-run lists the rows per table and the folders and deletes nothing. The owner (user 1) is never deleted
  token add <username> [label]   issue a machine token for that user: printed once, alone, on stdout (label: up to 64 characters)
  token list <username>          the user's tokens: id, label, created, last used, revoked (never a token or a hash)
  token revoke <id>              revoke a token at once
  strava <username> --client-id <id>   connect the user's OWN Strava API app: prints the authorize URL, then asks (without echo)
                                       the client secret and the code (or the whole redirected address); piped: two lines
  strava <username> --remove           remove the user's Strava credentials and refresh token
  garmin <username> [--expires YYYY-MM-DD]   store the user's Garmin API key (asked without echo; piped: the whole input)
  garmin <username> --remove           remove the user's Garmin key
  -h, --help                this help

Usernames: lowercase letters, digits, dot, underscore, dash (1-64). Passwords: ${PASSWORD_MIN}-${PASSWORD_MAX} characters, never an argument; neither is a client secret, an authorization code or a Garmin key.`


/** A usage failure: exit 2, the message is safe to print (it never holds an argument). */
class UsageError extends Error {}

/**
 * The hidden-input reader of one terminal session: raw mode, one character at a time, Enter or Ctrl-D ends an entry,
 * Backspace deletes, Ctrl-C aborts. Characters that arrive after an entry's line ending (a pasted two-line answer, or
 * a chunk that holds the end of one answer and the start of the next) are kept for the next prompt, never dropped.
 * The prompt goes to stderr so stdout stays clean; nothing typed is ever written back.
 * @param {import('node:tty').ReadStream} stdin @param {NodeJS.WritableStream} stderr
 * @returns {(prompt: string) => Promise<string>}
 */
function hiddenPrompter (stdin, stderr) {
  let pending = ''
  return (prompt) => new Promise((resolve, reject) => {
    stderr.write(prompt)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let text = ''
    let finished = false
    const done = (/** @type {() => void} */ settle) => {
      finished = true
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      stderr.write('\n')
      settle()
    }
    /** @param {string} chunk */
    function consume (chunk) {
      const chars = [...chunk]
      for (let i = 0; i < chars.length && !finished; i++) {
        const ch = chars[i]
        const rest = () => { pending = chars.slice(i + 1).join('') }
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          // a CR LF pair is one line ending
          if (ch === '\r' && chars[i + 1] === '\n') i++
          rest()
          return done(() => resolve(text))
        }
        if (ch === '\u0003') { pending = ''; return done(() => reject(new Error('aborted'))) }
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1)
        else text += ch
      }
    }
    /** @param {string} chunk */
    function onData (chunk) { consume(chunk) }
    const carried = pending
    pending = ''
    stdin.on('data', onData)
    if (carried) consume(carried)
  })
}

/**
 * A visible one-line prompt (the terminal echoes what is typed: a username is not a secret): the text up to the first line ending.
 * The prompt goes to stderr so stdout stays clean. @param {import('node:tty').ReadStream} stdin @param {NodeJS.WritableStream} stderr
 * @returns {(prompt: string) => Promise<string>}
 */
function linePrompter (stdin, stderr) {
  return (prompt) => new Promise((resolve) => {
    stderr.write(prompt)
    stdin.setEncoding('utf8')
    stdin.resume()
    let text = ''
    const finish = (/** @type {string} */ answer) => {
      stdin.removeListener('data', onData)
      stdin.removeListener('end', onEnd)
      stdin.pause()
      resolve(answer)
    }
    const onData = (/** @type {string} */ chunk) => {
      text += chunk
      const at = text.search(/[\r\n]/)
      if (at >= 0) finish(text.slice(0, at))
    }
    const onEnd = () => finish(text)
    stdin.on('data', onData)
    stdin.on('end', onEnd)
  })
}

/** The whole of a piped stdin, minus one trailing line ending. @param {NodeJS.ReadableStream} stdin @returns {Promise<string>} */
async function readPiped (stdin) {
  /** @type {Buffer[]} */
  const chunks = []
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

/** @param {Date | null} at @returns {string} */
const stamp = (at) => (at ? at.toISOString().slice(0, 19) + 'Z' : '-')

/**
 * `token add | list | revoke`. The token is the ONLY thing `add` writes to stdout; the confirmation goes to stderr.
 * @param {string[]} args after `token` @param {import('../src/auth-db.js').AuthStore} store
 * @param {import('../src/machine-token-db.js').MachineTokenStore | null} tokens @param {{ out: (line: string) => void, stderr: NodeJS.WritableStream }} io
 * @returns {Promise<number>}
 */
async function tokenCommand ([sub, ...args], store, tokens, { out, stderr }) {
  if (sub !== 'add' && sub !== 'list' && sub !== 'revoke') throw new UsageError('token needs add, list or revoke')
  if (!tokens) throw new Error('run needs a pool or a token store')
  if (sub === 'revoke') {
    // a safe positive integer only: Number() of a longer id would round to its neighbour and revoke the wrong token
    const id = args.length === 1 && /^[1-9][0-9]{0,15}$/.test(args[0]) ? Number(args[0]) : NaN
    if (!Number.isSafeInteger(id)) throw new UsageError('token revoke takes one argument: the token id (see token list)')
    const done = await tokens.revoke(id, new Date())
    if (done === 'missing') {
      stderr.write(`no token ${id}\n`)
      return 1
    }
    out(done === 'revoked' ? `token ${id} revoked: the next request with it is refused` : `token ${id} was already revoked`)
    return 0
  }
  if (sub === 'list' ? args.length !== 1 : args.length < 1 || args.length > 2) throw new UsageError(sub === 'list' ? 'token list takes one argument: the username' : 'token add takes the username and an optional label')
  const username = normalizeUsername(args[0])
  if (username == null) throw new UsageError('a username is lowercase letters, digits, dot, underscore or dash, 1 to 64 characters')
  const user = await store.findUserByUsername(username)
  if (!user) {
    stderr.write(`no user ${username}: create it first with add ${username}\n`)
    return 1
  }
  if (sub === 'list') {
    out('id\tlabel\tcreated\tlast used\trevoked')
    for (const t of await tokens.listForUser(user.id)) out(`${t.id}\t${t.label || '-'}\t${stamp(t.createdAt)}\t${stamp(t.lastUsedAt)}\t${stamp(t.revokedAt)}`)
    return 0
  }
  const label = args[1] ?? ''
  // a label is shown in `token list`, one line per token: printable, no tab or newline
  if (!validTokenLabel(label)) throw new UsageError(`a label is at most ${TOKEN_LABEL_MAX} characters, without control characters`)
  const { id, token } = await issueMachineToken(tokens, user.id, label)
  stderr.write(`token ${id} for ${username}${label ? ` (${label})` : ''}: shown once below, store it now (it cannot be shown again; revoke it with token revoke ${id})\n`)
  out(token)
  return 0
}

const USERNAME_RULE = 'a username is lowercase letters, digits, dot, underscore or dash, 1 to 64 characters'

/**
 * `admin <username> on|off` and `share <username> on|off`: the two flags of sql/026. `admin` refuses to leave the install
 * without an admin; `share` is the user's consent to the coach view, set here by the operator on their behalf.
 * @param {'admin' | 'share'} command @param {string[]} args @param {import('../src/auth-db.js').AuthStore} store
 * @param {{ out: (line: string) => void, stderr: NodeJS.WritableStream }} io @returns {Promise<number>}
 */
async function flagCommand (command, args, store, { out, stderr }) {
  if (args.length !== 2 || (args[1] !== 'on' && args[1] !== 'off')) throw new UsageError(`${command} takes two arguments: the username, then on or off`)
  const username = normalizeUsername(args[0])
  if (username == null) throw new UsageError(USERNAME_RULE)
  const on = args[1] === 'on'
  const user = await store.findUserByUsername(username)
  if (!user) {
    stderr.write(`no user ${username}\n`)
    return 1
  }
  if (command === 'share') {
    if (!(await store.setSharing(user.id, on))) {
      stderr.write(`no user ${username}\n`)
      return 1
    }
    out(on ? `${username} now shares their page with the admins (the coach view, read-only)` : `${username} no longer shares their page; an open coach view of it ends at its next request`)
    return 0
  }
  const result = await store.setAdmin(user.id, on)
  if (result === 'missing') {
    stderr.write(`no user ${username}\n`)
    return 1
  }
  if (result === 'last') {
    stderr.write(`${username} is the only admin; make another user an admin first. Nothing changed\n`)
    return 1
  }
  out(on ? `${username} is now an admin: they can manage users and view the people who share` : `${username} is no longer an admin`)
  return 0
}

/**
 * `rename <old> <new>`: both names are folded like every username; only `app_user.username` changes.
 * @param {string[]} args after `rename` @param {import('../src/auth-db.js').AuthStore} store @param {{ out: (line: string) => void, stderr: NodeJS.WritableStream }} io
 * @returns {Promise<number>}
 */
async function renameCommand (args, store, { out, stderr }) {
  if (args.length !== 2) throw new UsageError('rename takes two arguments: the current username and the new one')
  const from = normalizeUsername(args[0])
  const to = normalizeUsername(args[1])
  if (from == null || to == null) throw new UsageError(USERNAME_RULE)
  const user = await store.findUserByUsername(from)
  if (!user) {
    stderr.write(`no user ${from}\n`)
    return 1
  }
  if (from === to) {
    stderr.write(`user ${from} already has that name; nothing changed\n`)
    return 1
  }
  const result = await store.renameUser(user.id, to)
  if (result === 'taken') {
    stderr.write(`user ${to} already exists; nothing changed\n`)
    return 1
  }
  if (result === 'missing') {
    stderr.write(`no user ${from}\n`)
    return 1
  }
  out(`renamed ${from} to ${to} (id ${user.id})`)
  return 0
}

/** @typedef {{ dataDir: string, filesDir?: string | null, siteDir: string }} Roots */

/**
 * `delete <username> [--confirm <username>] [--dry-run]` (see the header). The order is fixed: the user and the owner are checked
 * first (nothing is asked for a stranger), then the dry run (needs no confirmation), then the confirmation, then ONE transaction
 * for the rows, and only after it committed the folders. Output holds counts and paths, never a value of a row.
 * @param {string[]} args after `delete` @param {import('../src/auth-db.js').AuthStore} store
 * @param {{ eraser: ReturnType<typeof createUserEraser>, roots: Roots | null, rm: typeof fs.promises.rm | undefined,
 *   stdin: NodeJS.ReadableStream & { isTTY?: boolean }, stderr: NodeJS.WritableStream, out: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function deleteCommand (args, store, { eraser, roots, rm, stdin, stderr, out }) {
  let dryRun = false
  /** @type {string | null} */
  let confirm = null
  /** @type {string[]} */
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--dry-run') dryRun = true
    else if (a === '--confirm') {
      const v = args[++i]
      if (v === undefined) throw new UsageError('--confirm needs the username')
      confirm = v
    } else if (a.startsWith('--confirm=')) confirm = a.slice('--confirm='.length)
    else if (a.startsWith('-')) throw new UsageError('delete: unknown option')
    else positional.push(a)
  }
  if (positional.length !== 1) throw new UsageError('delete takes one argument: the username')
  const username = normalizeUsername(positional[0])
  if (username == null) throw new UsageError(USERNAME_RULE)
  const user = await store.findUserByUsername(username)
  if (!user) {
    stderr.write(`no user ${username}\n`)
    return 1
  }
  if (user.id === OWNER_USER_ID) {
    stderr.write(`user ${username} is the owner of the install (user 1): it is never deleted\n`)
    return 1
  }
  // an install always keeps an admin (sql/026): the page's user management would have nobody left to use it
  if (user.admin && (await store.listUsers()).filter((u) => u.admin).length === 1) {
    stderr.write(`user ${username} is the only admin: make another user an admin first (admin <username> on); nothing changed\n`)
    return 1
  }
  if (roots) {
    try {
      assertRoots(roots)
    } catch (err) {
      stderr.write(`${/** @type {Error} */ (err).message}; nothing changed\n`)
      return 1
    }
  }
  const folders = roots
    ? Object.values(userRoots(roots, user.id)).filter((p) => typeof p === 'string')
    : []

  if (dryRun) {
    out(`user ${username} (id ${user.id}): rows that would be deleted, per table`)
    for (const { table, rows } of await eraser.count(user.id)) out(`${table}\t${rows}`)
    out('folders that would be removed:')
    if (folders.length === 0) out('(no data, files or site folder is configured here)')
    for (const folder of folders) out(`${folder}${await fs.promises.lstat(folder).then(() => '', () => ' (not there)')}`)
    out('dry run: nothing deleted')
    return 0
  }

  if (confirm === null) {
    if (!stdin.isTTY) {
      stderr.write(`delete needs a confirmation: add --confirm ${username} (the exact username), or run it on a terminal; nothing changed\n`)
      return 2
    }
    const tty = /** @type {import('node:tty').ReadStream} */ (/** @type {unknown} */ (stdin))
    confirm = await linePrompter(tty, stderr)(`Type the username again to delete ${username} and ALL their data (this cannot be undone): `)
  }
  if (confirm !== user.username) {
    stderr.write('the confirmation does not match the username; nothing changed\n')
    return 2
  }

  // the rows in one transaction, then (only after it committed) the folders: the one order user-admin.js keeps
  const { rows: removed, folders: folderResults } = await deleteUserEverywhere({ eraser, roots, rm }, user.id)
  if (removed === null) {
    stderr.write(`no user ${username}\n`)
    return 1
  }
  const withRows = removed.filter((r) => r.rows > 0)
  out(`deleted user ${username} (id ${user.id}): ${withRows.reduce((n, r) => n + r.rows, 0)} rows in ${withRows.length} tables, and the user`)
  if (!roots) {
    out('no data, files or site folder is configured here: no folder was removed')
    return 0
  }
  let code = 0
  for (const f of folderResults) {
    if (f.status === 'removed') out(`removed ${f.path}`)
    else if (f.status !== 'absent') {
      stderr.write(`could not remove the ${f.kind} folder (${f.status === 'refused' ? 'refused' : f.error}): remove it by hand: ${f.path}\n`)
      // the files folder is read-only in the default install: the rows are gone and the operator removes it; any other failure is not "done"
      if (f.kind !== 'files' || f.status === 'refused') code = 1
    }
  }
  return code
}

const SECRET_MAX = 4096

/** A pasted secret value: trimmed, then non-blank, bounded, no whitespace or control character inside. @param {string} value @returns {string | null} */
function cleanSecret (value) {
  const v = value.trim()
  return v.length >= 1 && v.length <= SECRET_MAX && !/[\s\u0000-\u001f\u007f]/.test(v) ? v : null
}

/**
 * `strava | garmin <username> ...` (see the header). Secrets are read from the terminal without echo or from the piped stdin,
 * never from an argument; nothing secret is printed. Messages never hold an argument.
 * @param {'strava' | 'garmin'} provider @param {string[]} args after the command
 * @param {import('../src/auth-db.js').AuthStore} store
 * @param {{ credentials: Pick<ReturnType<typeof createProviderCredentialStore>, 'connectStrava' | 'setGarmin' | 'remove'>,
 *   fetchImpl: typeof fetch,
 *   stdin: NodeJS.ReadableStream & { isTTY?: boolean }, stderr: NodeJS.WritableStream, out: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function providerCommand (provider, args, store, { credentials, fetchImpl, stdin, stderr, out }) {
  let remove = false
  /** @type {string | null} */
  let clientId = null
  /** @type {string | null} */
  let expiresArg = null
  /** @type {string[]} */
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--remove') remove = true
    else if (provider === 'strava' && a === '--client-id') {
      const v = args[++i]
      if (v === undefined) throw new UsageError('--client-id needs a value')
      clientId = v
    } else if (provider === 'strava' && a.startsWith('--client-id=')) clientId = a.slice('--client-id='.length)
    else if (provider === 'garmin' && a === '--expires') {
      const v = args[++i]
      if (v === undefined) throw new UsageError('--expires needs a date')
      expiresArg = v
    } else if (provider === 'garmin' && a.startsWith('--expires=')) expiresArg = a.slice('--expires='.length)
    else if (a.startsWith('-')) throw new UsageError(`${provider}: unknown option`)
    else positional.push(a)
  }
  if (positional.length !== 1) throw new UsageError(`${provider} takes one argument: the username (a secret is never an argument)`)
  const username = normalizeUsername(positional[0])
  if (username == null) throw new UsageError('a username is lowercase letters, digits, dot, underscore or dash, 1 to 64 characters')
  if (remove && (clientId !== null || expiresArg !== null)) throw new UsageError(`${provider} --remove takes no other option`)
  if (!remove && provider === 'strava' && (clientId === null || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId))) throw new UsageError('strava needs --client-id <id>: the id of the Strava API app (letters, digits, dash, underscore)')
  /** @type {string | null} */
  let expires = null
  if (expiresArg !== null) {
    expires = garminKeyExpires({ GARMIN_API_KEY_EXPIRES: expiresArg })
    if (!expires) throw new UsageError('--expires is a calendar date, YYYY-MM-DD')
  }

  const user = await store.findUserByUsername(username)
  if (!user) {
    stderr.write(`no user ${username}: create it first with add ${username}\n`)
    return 1
  }
  const label = provider === 'strava' ? 'Strava' : 'Garmin'
  if (remove) {
    const had = await credentials.remove(user.id, provider)
    out(had ? `${label} ${provider === 'strava' ? 'removed' : 'key removed'} for ${username}` : `${username} had no ${label} ${provider === 'strava' ? 'credentials' : 'key'} stored`)
    return 0
  }

  const tty = /** @type {import('node:tty').ReadStream} */ (/** @type {unknown} */ (stdin))
  if (provider === 'garmin') {
    const raw = stdin.isTTY ? await hiddenPrompter(tty, stderr)('Garmin API key: ') : await readPiped(stdin)
    const apiKey = cleanSecret(raw)
    if (!apiKey) throw new UsageError('the Garmin key is blank, too long or contains whitespace')
    await credentials.setGarmin(user.id, { apiKey, expires })
    out(`Garmin key stored for ${username}${expires ? ` (expires ${expires})` : ''}`)
    return 0
  }

  // strava: the URL first (the secret is not needed to open it), then the two secrets
  out(`1. Signed in to the Strava account of ${username}, open this URL and authorize:`)
  out(authorizeUrl(/** @type {string} */ (clientId)))
  out('2. The browser lands on a localhost page that will NOT load: that is expected. Copy the "code" value from its address bar (or the whole address).')
  /** @type {string} */
  let secretRaw
  /** @type {string} */
  let pasted
  if (stdin.isTTY) {
    const ask = hiddenPrompter(tty, stderr)
    secretRaw = await ask('Client secret: ')
    pasted = await ask('Paste the code (or the whole redirected URL): ')
  } else {
    // trailing blank lines (a final extra newline) are not input
    const lines = (await readPiped(stdin)).split(/\r?\n/)
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
    if (lines.length !== 2) throw new UsageError('piped input is two lines: the client secret, then the authorization code (or the whole redirected URL)')
    ;[secretRaw, pasted] = lines
  }
  const clientSecret = cleanSecret(secretRaw)
  if (!clientSecret) throw new UsageError('the client secret is blank, too long or contains whitespace')
  const code = extractCode(pasted)
  if (!code) {
    stderr.write('no authorization code found in that input; nothing stored\n')
    return 1
  }
  const exchanged = await exchangeCode({ clientId: /** @type {string} */ (clientId), clientSecret, code, fetchImpl })
  if (!exchanged.ok) {
    stderr.write(exchanged.noRefreshToken
      ? 'Strava answered without a refresh token; nothing stored: run this again with a fresh code\n'
      : `Strava refused the code (${exchanged.status}); nothing stored. A code is single-use and short-lived: run this again with a fresh one\n`)
    return 1
  }
  // the refresh token and the credential row in ONE transaction: both or neither (an orphan token would outlive a failed connect)
  try {
    await credentials.connectStrava(user.id, { clientId: /** @type {string} */ (clientId), clientSecret }, exchanged.refreshToken)
  } catch {
    // no message of the driver here: a one-line failure that can never hold a secret
    stderr.write('could not store the Strava connection; nothing changed: run this again with a fresh code\n')
    return 1
  }
  const athlete = [exchanged.athlete?.firstname, exchanged.athlete?.lastname].filter(Boolean).join(' ')
  out(`Strava connected for ${username}${athlete ? ` (Strava athlete ${athlete})` : ''}; granted scopes: ${exchanged.scope ?? '(not reported)'}`)
  out('A running server picks it up at that user\'s next Sync or its next scheduled pull.')
  return 0
}

/**
 * Runs one command. `io` is injectable for the tests (`store` replaces the database one, so they need no database);
 * the entry point passes the real pool.
 * @param {string[]} argv the arguments after the script name
 * @param {{ pool?: import('../src/db.js').Queryable, store?: import('../src/auth-db.js').AuthStore, tokenStore?: import('../src/machine-token-db.js').MachineTokenStore, stdin: NodeJS.ReadableStream & { isTTY?: boolean }, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream,
 *   params?: import('../src/password.js').ScryptParams, siteDir?: string | null,
 *   credentialStore?: Pick<ReturnType<typeof createProviderCredentialStore>, 'connectStrava' | 'setGarmin' | 'remove'>,
 *   fetchImpl?: typeof fetch, eraser?: ReturnType<typeof createUserEraser>, roots?: Roots | null, rm?: typeof fs.promises.rm }} io
 * `roots`: the data root, files folder and site folder (`delete` removes the user's folders in them); `eraser`: the rows of `delete`.
 * `siteDir`: the site folder (container mode); `set-password` removes its open-mode marker (src/site-routes.js).
 * @returns {Promise<number>} the exit code
 */
export async function run (argv, { pool, store: injected, tokenStore: injectedTokens, stdin, stdout, stderr, params, siteDir = null, credentialStore, fetchImpl = fetch, eraser, roots = null, rm }) {
  const out = (/** @type {string} */ line) => stdout.write(line + '\n')
  try {
    const [command, ...rest] = argv
    if (command === undefined || command === '-h' || command === '--help') {
      out(USAGE)
      return command === undefined ? 2 : 0
    }
    if (!injected && !pool) throw new Error('run needs a pool or a store')
    const store = injected ?? createAuthStore(/** @type {import('../src/db.js').Queryable} */ (pool))
    if (command === 'list') {
      if (rest.length) throw new UsageError('list takes no arguments')
      const users = await store.listUsers()
      out('username\tpassword\tcreated\tadmin\tshares')
      for (const u of users) out(`${u.username}\t${u.hasPassword ? 'set' : 'not set'}\t${u.createdAt.toISOString().slice(0, 10)}\t${u.admin ? 'yes' : 'no'}\t${u.sharing ? 'yes' : 'no'}`)
      return 0
    }
    if (command === 'rename') return await renameCommand(rest, store, { out, stderr })
    if (command === 'admin' || command === 'share') return await flagCommand(command, rest, store, { out, stderr })
    if (command === 'delete') {
      if (!eraser && !pool) throw new Error('run needs a pool or an eraser')
      return await deleteCommand(rest, store, { eraser: eraser ?? createUserEraser(/** @type {import('../src/db.js').Pool} */ (pool)), roots, rm, stdin, stderr, out })
    }
    if (command === 'token') return await tokenCommand(rest, store, injectedTokens ?? (pool ? createMachineTokenStore(pool) : null), { out, stderr })
    if (command === 'strava' || command === 'garmin') {
      const db = /** @type {import('../src/db.js').Queryable | undefined} */ (pool)
      if (!credentialStore && !db) throw new Error('run needs a pool or a credential store')
      return await providerCommand(command, rest, store, {
        credentials: credentialStore ?? createProviderCredentialStore(/** @type {import('../src/db.js').Queryable} */ (db)),
        fetchImpl, stdin, stderr, out
      })
    }
    if (command !== 'add' && command !== 'set-password') throw new UsageError('unknown command')
    // exactly one argument, the username: a password given here is refused without being echoed
    if (rest.length !== 1) throw new UsageError(`${command} takes one argument: the username (the password is never an argument)`)
    const username = normalizeUsername(rest[0])
    if (username == null) throw new UsageError('a username is lowercase letters, digits, dot, underscore or dash, 1 to 64 characters')

    if (command === 'add') {
      const added = await store.addUser(username)
      if (!added) {
        stderr.write(`user ${username} already exists\n`)
        return 1
      }
      out(`created user ${username} (id ${added.id}) without a password: run set-password ${username} so they can sign in`)
      return 0
    }

    // set-password: the user is checked FIRST, so a missing user is never hidden behind a password complaint (and no
    // prompt is shown for a user that does not exist)
    if (!(await store.findUserByUsername(username))) {
      stderr.write(`no user ${username}: create it first with add ${username}\n`)
      return 1
    }
    const tty = /** @type {import('node:tty').ReadStream} */ (/** @type {unknown} */ (stdin))
    /** @type {string} */
    let password
    if (stdin.isTTY) {
      const ask = hiddenPrompter(tty, stderr)
      password = await ask(`New password for ${username}: `)
      const again = await ask('Again: ')
      if (again !== password) {
        stderr.write('the two passwords differ; nothing changed\n')
        return 1
      }
    } else {
      password = await readPiped(stdin)
    }
    if (!validPassword(password)) {
      stderr.write(`a password needs ${PASSWORD_MIN} to ${PASSWORD_MAX} characters; nothing changed\n`)
      return 2
    }
    const wasOpen = !(await store.anyPassword())
    const auth = createAuthService({ store, log: () => {}, ...(params ? { params } : {}) })
    if (!(await auth.setPassword(username, password))) {
      stderr.write(`no user ${username}: create it first with add ${username}\n`)
      return 1
    }
    // A password exists now, so the open-mode marker must not: the server removes it within seconds, but one that is down or
    // cannot reach the database would leave nginx serving the owner's files to anybody (docs/lan-services.md -> How a page is served).
    if (siteDir) {
      try {
        await fs.promises.rm(path.join(siteDir, OPEN_MARKER), { force: true })
      } catch (err) {
        stderr.write(`could not remove ${path.join(siteDir, OPEN_MARKER)} (${/** @type {Error} */ (err).message}): remove it by hand, or the page stays open while the server is down\n`)
      }
    }
    out(`password set for ${username}; their open sessions were ended`)
    if (wasOpen) out('this is the first password: the page now needs a login (a running server notices within a couple of seconds)')
    return 0
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`${err.message}\n\n${USAGE}\n`)
      return 2
    }
    const code = /** @type {{ code?: string }} */ (err).code
    // the tables of sql/016 + 023 are missing: the server of this version has not started against this database yet
    if (code === '42P01' || code === '42703') stderr.write('the database has no login tables yet: start the server of this version once (it migrates), then retry\n')
    else stderr.write(`failed: ${/** @type {Error} */ (err).message}\n`)
    return 1
  }
}

/**
 * The folder roots `run` gets: only for `delete` (the command is the FIRST argument, exactly as `run` reads it), so no other
 * command comes to depend on the server's build settings; `config` is not even called for them.
 * @param {string[]} argv the arguments after the script name @param {string} siteDir
 * @param {() => { dataDir: string, filesDir: string | null }} config the server's buildConfig
 * @returns {Roots | null}
 */
export function rootsFor (argv, siteDir, config) {
  if (argv[0] !== 'delete') return null
  const { dataDir, filesDir } = config()
  return { dataDir, filesDir, siteDir }
}

async function main () {
  const { databaseConfig, buildConfig } = await import('../src/server.js')
  const database = databaseConfig(process.env)
  if (!database) {
    process.stderr.write('database settings missing: set DATABASE_URL, or DB_HOST + POSTGRES_USER + POSTGRES_PASSWORD + POSTGRES_DB (the loop-server container has them)\n')
    return 1
  }
  const { createPool } = await import('../src/db.js')
  const pool = createPool(database, { log: () => {} })
  try {
    // the server's own default (src/builder.js DEFAULT_SITE_DIR); outside the container the folder has no marker and nothing happens
    const siteDir = String(process.env.HC_SITE_DIR ?? '').trim() || '/site'
    const roots = rootsFor(process.argv.slice(2), siteDir, () => buildConfig(process.env))
    return await run(process.argv.slice(2), { pool, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, siteDir, roots })
  } finally {
    await pool.end()
  }
}

// Only when run as the entry point: importing it (tests) has no side effects.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }, (err) => {
    process.stderr.write(`failed: ${err.message}\n`)
    process.exitCode = 1
  })
}

#!/usr/bin/env node
/**
 * The operator's user tool (LOOP has no self sign-up: people are created here, docs/lan-services.md -> Security).
 *
 *   node scripts/user.js add <username>           creates a user with NO password (it cannot sign in yet)
 *   node scripts/user.js set-password <username>  sets the user's password (and ends every session of that user)
 *   node scripts/user.js list                     usernames, whether a password is set, created date
 *
 * In the loop-server image (docker/.env gives it the database settings):
 *     docker compose exec loop-server node services/loop-ingest/scripts/user.js list
 *     docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password andrea
 *
 * The password is NEVER an argument (a shell history or a process list would keep it): on a terminal it is asked
 * twice without echo; with a piped stdin it is the whole input minus one trailing newline
 * (`printf '%s' "$PW" | docker compose exec -T loop-server node ... set-password andrea`). It is never printed or
 * logged, and neither is any hash. 12 to 256 characters; usernames are lowercase [a-z0-9._-], 1 to 64.
 * Setting the first password ends the open single-user mode: from then on the page needs a login (the running
 * server notices within a couple of seconds). Exit 0 = done, 1 = failed, 2 = bad usage.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAuthStore } from '../src/auth-db.js'
import { createAuthService } from '../src/sessions.js'
import { normalizeUsername, validPassword, PASSWORD_MIN, PASSWORD_MAX } from '../src/password.js'

export const USAGE = `Usage: node scripts/user.js <command>

  add <username>            create a user without a password
  set-password <username>   set the password (asked twice on a terminal, or the piped stdin); ends that user's sessions
  list                      usernames, whether a password is set, created date
  -h, --help                this help

Usernames: lowercase letters, digits, dot, underscore, dash (1-64). Passwords: ${PASSWORD_MIN}-${PASSWORD_MAX} characters, never an argument.`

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

/** The whole of a piped stdin, minus one trailing line ending. @param {NodeJS.ReadableStream} stdin @returns {Promise<string>} */
async function readPiped (stdin) {
  /** @type {Buffer[]} */
  const chunks = []
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

/**
 * Runs one command. `io` is injectable for the tests (`store` replaces the database one, so they need no database);
 * the entry point passes the real pool.
 * @param {string[]} argv the arguments after the script name
 * @param {{ pool?: import('../src/db.js').Queryable, store?: import('../src/auth-db.js').AuthStore, stdin: NodeJS.ReadableStream & { isTTY?: boolean }, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream,
 *   params?: import('../src/password.js').ScryptParams }} io
 * @returns {Promise<number>} the exit code
 */
export async function run (argv, { pool, store: injected, stdin, stdout, stderr, params }) {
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
      out('username\tpassword\tcreated')
      for (const u of users) out(`${u.username}\t${u.hasPassword ? 'set' : 'not set'}\t${u.createdAt.toISOString().slice(0, 10)}`)
      return 0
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

async function main () {
  const { databaseConfig } = await import('../src/server.js')
  const database = databaseConfig(process.env)
  if (!database) {
    process.stderr.write('database settings missing: set DATABASE_URL, or DB_HOST + POSTGRES_USER + POSTGRES_PASSWORD + POSTGRES_DB (the loop-server container has them)\n')
    return 1
  }
  const { createPool } = await import('../src/db.js')
  const pool = createPool(database, { log: () => {} })
  try {
    return await run(process.argv.slice(2), { pool, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr })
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

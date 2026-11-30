#!/usr/bin/env node
/**
 * The operator's tool to move ANOTHER LOOP install into this one as a person (docs/guides/several-people.md -> Moving
 * another install in as a person). The logic is src/import-install.js; this is the command line.
 *
 *   SOURCE_DATABASE_URL=postgres://... node scripts/import-install.js --as <username> [--source-data <dir>] [--with-providers] [--dry-run]
 *
 * In the loop-server image (docker/.env gives it the target database settings; the source database is the other install's
 * dump restored into a scratch database of the same Postgres, the guide shows the commands):
 *     docker compose exec loop-server sh -c 'SOURCE_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$DB_HOST:5432/import_scratch" \
 *       node services/loop-ingest/scripts/import-install.js --as andrea --source-data <the other install's data, outside this install's data and files folders> --dry-run'
 *
 * The source database URL holds a password, so it is an environment variable, never an argument of any command (not even of
 * `docker compose exec -e`, which shows in the process list): it is built INSIDE the container, from the container's own variables. The source is opened
 * read-only. Only the source's user 1 is imported, into the EXISTING user `--as` (create it with user.js add), which must have
 * no data; both installs must be on the same migrations; everything is written in ONE transaction (any failure writes nothing);
 * the sessions, the password, the machine tokens and the source server's run state are never imported; the provider accounts
 * and the Strava refresh token only with --with-providers. It cannot be undone except by restoring this install's backup.
 * Exit 0 = done (or the dry run is clean), 1 = refused or failed (nothing written), 2 = bad usage.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Refusal, importInstall, openSourcePool, plural } from '../src/import-install.js'
import { normalizeUsername } from '../src/password.js'

export const USAGE = `Usage: SOURCE_DATABASE_URL=<url> node scripts/import-install.js --as <username> [options]

  --as <username>        the existing user of this install that receives the data (it must have no data; create it with user.js add)
  --source-data <dir>    the other install's data folder: copied into that user's folders (its files/ folder into their files folder)
  --with-providers       also move the Strava app, the Garmin key and the Strava refresh token (stop the other install first)
  --dry-run              read both databases, check everything and print the counts; write nothing
  -h, --help             this help

SOURCE_DATABASE_URL (an environment variable, never an argument: it holds a password) is the other install's database, restored from
its dump into a scratch database; it is opened read-only. This install is the one DATABASE_URL (or DB_HOST + POSTGRES_USER +
POSTGRES_PASSWORD + POSTGRES_DB) names. In the container, set it inside \`sh -c '...'\` from the container's own variables (never as a
\`docker compose exec -e\` argument): the guide has the exact command. Only the other install's user 1 is imported; both installs must be on the same migrations.
Never imported: sessions, the password, machine tokens, the other server's sync state. The tool never overwrites files and never
follows a symlink. It cannot be undone: back up this install first (the guide, "Moving another install in as a person").`

/** A usage failure: exit 2, the message is safe to print (it never holds an argument value). */
class UsageError extends Error {}

/**
 * @param {string[]} argv
 * @returns {{ help: true } | { help: false, username: string, sourceData: string | null, withProviders: boolean, dryRun: boolean }}
 */
function parse (argv) {
  /** @type {string | null} */
  let username = null
  /** @type {string | null} */
  let sourceData = null
  let withProviders = false
  let dryRun = false
  for (let n = 0; n < argv.length; n++) {
    const arg = argv[n]
    if (arg === '-h' || arg === '--help') return { help: true }
    if (arg === '--with-providers') withProviders = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--as' || arg === '--source-data') {
      const value = argv[n + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`)
      n++
      if (arg === '--as') {
        const name = normalizeUsername(value)
        if (name == null) throw new UsageError('a username is lowercase letters, digits, dot, underscore or dash, 1 to 64 characters')
        username = name
      } else sourceData = value
    } else if (arg.startsWith('-')) throw new UsageError('unknown option')
    else throw new UsageError('no arguments besides the options')
  }
  if (username == null) throw new UsageError('--as <username> is required')
  return { help: false, username, sourceData, withProviders, dryRun }
}

const KIND = { natural: 'same keys', remap: 'new ids', providers: 'with --with-providers', skip: 'not imported' }

/** @param {number} bytes */
const size = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`)

/**
 * Runs the tool. `io` is injectable for the tests: `pool` (this install's database), `openSource` (default: the read-only pool of
 * SOURCE_DATABASE_URL), `roots` (the server's data folders; the entry point reads them from the environment like the server).
 * @param {string[]} argv the arguments after the script name
 * @param {{ env: Record<string, string | undefined>, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream,
 *   pool?: import('../src/db.js').Pool, openSource?: (url: string) => import('../src/db.js').Pool,
 *   roots?: { dataDir: string, filesDir?: string | null, siteDir: string } | null }} io
 * @returns {Promise<number>} the exit code
 */
export async function run (argv, { env, stdout, stderr, pool, openSource = (url) => openSourcePool(url), roots = null }) {
  const out = (/** @type {string} */ line) => stdout.write(line + '\n')
  /** @type {import('../src/db.js').Pool | null} */
  let source = null
  try {
    const args = parse(argv)
    if (args.help) {
      out(USAGE)
      return 0
    }
    const url = String(env.SOURCE_DATABASE_URL ?? '').trim()
    if (!url) throw new UsageError('SOURCE_DATABASE_URL is not set (the other install\'s database: an environment variable, never an argument)')
    if (!pool) throw new Error('run needs the target pool')
    source = openSource(url)
    const result = await importInstall({ source, target: pool, username: args.username, withProviders: args.withProviders, dryRun: args.dryRun, sourceData: args.sourceData, roots })

    out(args.dryRun ? 'dry run: nothing is written' : `imported into ${args.username} (id ${result.userId})`)
    out('table\tcopy\trows')
    for (const t of result.tables) out(`${t.table}\t${KIND[t.mode]}\t${t.rows ?? '-'}`)
    let moved = 0
    for (const t of result.tables) moved += t.rows ?? 0
    const copied = result.tables.filter((t) => t.rows !== null).length
    if (result.files) {
      let n = 0
      let bytes = 0
      /** @type {{ path: string, reason: string }[]} */
      const skipped = []
      for (const f of result.files) {
        n += f.files
        bytes += f.bytes
        skipped.push(...f.skipped)
        out(`files ${f.name}: ${plural(f.files, 'file')} (${size(f.bytes)}) ${args.dryRun ? 'would go' : 'copied'} to ${f.to}`)
      }
      out(`files: ${plural(n, 'file')}, ${size(bytes)}${skipped.length ? `, skipped ${skipped.length}` : ''}`)
      for (const k of skipped) out(`skipped: ${k.path} (${k.reason})`)
    }
    out(args.dryRun
      ? `dry run: would import ${plural(moved, 'row')} in ${plural(copied, 'table')} into ${args.username} (id ${result.userId}); nothing was written`
      : `imported ${plural(moved, 'row')} in ${plural(copied, 'table')} into ${args.username} (id ${result.userId}); next: set their password (user.js set-password ${args.username})`)
    return 0
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`${err.message}\n\n${USAGE}\n`)
      return 2
    }
    if (err instanceof Refusal) {
      stderr.write(`refused: ${err.message}\nnothing was written\n`)
      return 1
    }
    stderr.write(`failed: ${/** @type {Error} */ (err).message}\n`)
    return 1
  } finally {
    if (source) await source.end().catch(() => {})
  }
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
    const { dataDir, filesDir, siteDir } = buildConfig(process.env)
    return await run(process.argv.slice(2), { env: process.env, stdout: process.stdout, stderr: process.stderr, pool, roots: { dataDir, filesDir, siteDir } })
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

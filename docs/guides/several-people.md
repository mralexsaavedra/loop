> **English** · [Español](several-people.es.md)

# Several people on one server

One LOOP server can serve several people. Each person has their own login, their own data, their own page, their own
machine tokens (for the iOS Shortcut and the coach clone) and their own Strava and Garmin connection; nobody sees
anyone else's data. You manage everybody from the server's command line: there is no sign-up form. Commands assume a
server installed from the images ([`README.md` → Setup](../../README.md#setup)), run in the folder holding its
`docker-compose.yml`. Everything is done with one tool, `services/loop-ingest/scripts/user.js`, run inside the
`loop-server` container.

## What changes when you set the first password

Until somebody has a password, the server behaves as it always did (**open mode**): everybody who reaches the page acts
as the first user, with no login. An upgrade changes nothing until you set a first password. Once any user has a
password, open mode ends: every person must sign in, and the page of a signed-out visitor is a sign-in page with no
data in it. The existing data belongs to user 1, whose username is `owner` (`list` below shows it): set that password first, with
the server running, and open mode ends within a couple of seconds.

```sh
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password owner
```

Update `loop-web` and `loop-server` together (both images move with `HC_VERSION`, [`upgrading.md`](upgrading.md)): the
new page service asks a route an older server does not have.

## Add a person

Run each step and look at what it prints.

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js list
docker compose exec loop-server node services/loop-ingest/scripts/user.js add maria
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password maria
```

- `list` prints the usernames, whether a password is set and the creation date.
- `add` creates the user **without** a password (it cannot sign in yet). A username is lowercase letters, digits, dot,
  underscore or dash, 1 to 64 characters.
- `set-password` asks for the password twice without echoing it (12 to 256 characters). It is never an argument. Run
  the same command later to **reset** a password: it also ends every open session of that person.
- With a piped input (no terminal), the password is the whole input minus one trailing newline:
  `printf '%s' "$PW" | docker compose exec -T loop-server node services/loop-ingest/scripts/user.js set-password maria`.

Tell the person the page address (`http://<server-ip>:8090`), their username and their password.

## Give a person a machine token

The iOS Shortcut upload and a coach clone do not use the password: they send a machine token that belongs to one person.
The server's `INGEST_TOKEN` stays the first user's token. For anybody else:

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js token add maria phone
docker compose exec loop-server node services/loop-ingest/scripts/user.js token list maria
docker compose exec loop-server node services/loop-ingest/scripts/user.js token revoke <id>
```

- `token add <username> [label]` prints the token once, alone, on standard output (the rest goes to standard error).
  Nothing can show it again: store it now, and revoke and replace a lost one.
- `token list` shows each token's id, label, dates and whether it is revoked (never a token). `token revoke <id>` ends
  a token at once.
- **The Shortcut**: use that token in the `Authorization` header (`Bearer <token>`) instead of the `INGEST_TOKEN`
  ([`docs/ios-shortcut.md`](../ios-shortcut.md)).
- **The coach clone** (on that person's computer, in their own clone): `npm run connect -- http://<server-ip>:8088`,
  and paste that token when it asks. `npm run sync` then mirrors that person's own data
  ([`docs/data-pipeline.md` → Coach as a client](../data-pipeline.md#coach-as-a-client-of-a-loop-server)).

## Connect their Strava and Garmin

Each person uses their **own** Strava API app (a client id and a client secret; an app may be limited to one athlete)
and their own Garmin key. The values in the server's `.env` (`STRAVA_*`, `GARMIN_API_KEY`) belong to the first user
only; nobody else ever uses them.

```sh
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js strava maria --client-id <their app's id>
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js garmin maria --expires YYYY-MM-DD
```

- `strava` prints an authorize URL: the person opens it signed in to **their** Strava account and authorizes. The
  browser then lands on a `localhost` page that does not load, which is expected: copy the `code` value from the
  address bar (or the whole address). The command asks, without echo, for the client secret and then for that code.
  Their Strava app must list `localhost` as its authorization callback domain. A code is single-use and short-lived:
  if Strava refuses it, run the command again with a fresh one.
- `garmin` asks for the key without echo. `--expires` is optional: the date Garmin shows for the key, so the page can
  warn a week before.
- To disconnect: the same command with `--remove` (`strava maria --remove`, `garmin maria --remove`).
- The server picks the change up at that person's next **Sync** or scheduled pull.

## What each person sees

- Only their own page, after signing in; the profile sheet has the sign-out button. A visitor who is not signed in
  gets the sign-in page, with no data.
- A new person's first page says **being prepared** (and reloads itself every 10 seconds) until its first build, which
  the server requests when they first open it (at most one request a minute).
- Their own food log, journal, settings, sync status, Strava and Garmin. Nothing is shared between people.

## Where their files live

The first user does not move: their data root, files folder and site folder stay exactly where they were. Every other
person gets the same layout one level down, in `users/<id>/` under each of the three roots: the data root
(`HC_DATA_DIR`), the files folder (`HC_FILES_DIR`, or `files/` under the data root) and the site folder
(`HC_SITE_DIR`). Back them up as you did before: the `users/` folders are inside them. Details:
[`docs/lan-services.md` → The page and its data routes](../lan-services.md#the-page-and-its-data-routes).

## Check that it worked

- `list` shows the person with a password set.
- Sign in at `http://<server-ip>:8090` as that person: you see the sign-in sheet, then their page (or "being prepared"
  the first time, until the build finishes).
- `docker compose exec loop-server ls -a /site` must **not** list `.hc-open-mode` after the first password.
- `curl -s -o /dev/null -w '%{http_code}\n' http://<server-ip>:8090/users/2/index.html` prints `404`: another person's
  folder is never reachable by URL.
- After their Strava or Garmin step, press **Sync** in their page: [troubleshooting](troubleshooting.md) if a source
  stays empty.

## What is not there

- **No self sign-up**, and no password reset from the page: the operator does it with the tool.
- **No "connect Strava" button** in the page: the operator connects it with `strava` and `garmin` above.
- **No command to delete a user** in this tool (it has `add`, `set-password`, `list`, `token` and the provider
  commands only). To stop somebody signing in, reset their password to one nobody knows and revoke their tokens.
- A host-mode install (the services run from a clone) does not support passwords or several people: use the images.

## Security notes

- Passwords, client secrets, authorization codes and Garmin keys are **never** arguments, so no shell history or process
  list keeps them; the tool asks for them without echo or reads them from a piped input.
- A machine token is stored only as a hash; it is shown once.
- The login is limited per client address and per username: too many wrong passwords answer `429` for a while
  ([troubleshooting](troubleshooting.md)).
- The provider secrets sit in the database in clear, like the Strava refresh token always did: protect your backups.
- While the data service is down, a login-required install answers `503` instead of serving a page, by design.

The reference for all of this is [`docs/lan-services.md`](../lan-services.md) (login, machine tokens, how a page is
served, providers per user) and [`services/loop-ingest/README.md`](../../services/loop-ingest/README.md).

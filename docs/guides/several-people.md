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

## Moving another install in as a person

If somebody already runs their own LOOP install (for example a second install made with `HC_INSTANCE`), you can move it
into this server as a new person: their database rows, their files and, if you want, their Strava and Garmin connection.
The tool is `services/loop-ingest/scripts/import-install.js`. It reads the other install's **database dump** (restored into
a scratch database of this server's Postgres, never touched) and, optionally, its data folder. It **cannot be undone**
except by restoring this server's backup, so follow the steps in order.

1. **Back up both installs first** ([`upgrading.md`](upgrading.md#before-you-start-back-up-the-database)): a custom-format
   dump (`-Fc`) of each database, kept until you are sure. Both installs must run the **same version** (the tool refuses
   otherwise): update the older one first.
2. **Stop the other install** (`docker compose stop` in its folder), so nothing is written while you copy it and, if you
   move the Strava connection too, two installs never rotate the same refresh token.
3. **Create the person here** if they do not exist yet: `docker compose exec loop-server node services/loop-ingest/scripts/user.js add maria`.
   They must have no data of their own.
4. **Restore the other install's dump into a scratch database** of this server's Postgres (`other.dump` is the OTHER install's dump
   from step 1: copy it into this folder's `backups/` first):

   ```sh
   docker compose exec loop-db sh -c 'createdb -U "$POSTGRES_USER" import_scratch'
   docker compose exec -T loop-db sh -c 'pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d import_scratch' < backups/other.dump
   ```

5. **Copy the other install's data folder** (optional: the person's extract, profile, food log and cache; the page is not
   copied, it is built when they first sign in). `loop-server-other` is the other install's container (a stopped one
   works); the folder must land in `import-staging` inside this server's data volume (the only place inside it the tool accepts as a source; files copied with `docker cp` belong to root, so they are handed to the server's own user from the HOST: the container cannot change owners, not even as root). If the other install's data has a `files/` folder, delete it from `./other-data` first (this server's files folder is read-only):

   ```sh
   docker cp loop-server-other:/data ./other-data
   docker cp ./other-data loop-server:/data/import-staging
   sudo chown -R "$(docker compose exec -T loop-server id -u)" \
     "$(docker inspect loop-server --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')/import-staging"
   ```

6. **Dry run**: it reads both databases, checks everything and prints the rows per table and what would be copied; it
   writes nothing. A password with characters such as `@` or `/` must be URL-encoded in the address.

   ```sh
   docker compose exec loop-server sh -c 'SOURCE_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$DB_HOST:5432/import_scratch" node services/loop-ingest/scripts/import-install.js --as maria --source-data /data/import-staging --dry-run'
   ```

7. **Do it**: the same command without `--dry-run` (add `--with-providers` to move their Strava app, Garmin key and
   Strava refresh token too). It ends with `imported … rows in … tables into maria`.

   ```sh
   docker compose exec loop-server sh -c 'SOURCE_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$DB_HOST:5432/import_scratch" node services/loop-ingest/scripts/import-install.js --as maria --source-data /data/import-staging'
   ```

8. **Set their password and check**: `set-password maria` as above, sign in as them, and compare a few numbers (the food
   log of a day, the number of rides) with the other install. Their page says **being prepared** until its first build.
9. **Clean up**: drop the scratch database and remove the copied folder.

   ```sh
   docker compose exec loop-db sh -c 'dropdb -U "$POSTGRES_USER" import_scratch'
   docker compose exec loop-server rm -rf /data/import-staging
   ```

What the tool does, and what it never does:

- It imports **only the other install's first user**, into the existing person `--as`, in **one transaction**: if
  anything fails nothing is written. Food products, recipes and log entries get new ids and keep their links; everything
  else keeps its keys under the person's new id. Nobody else's rows, and none of the first user's here, are touched.
- It never moves sessions, the password, machine tokens (issue new ones with `token add`) or the other server's sync
  state. The Strava and Garmin connection moves only with `--with-providers`.
- It refuses, and writes nothing, when the two installs are on different versions, when the source has data of a second
  person, when the person already has data, or when a folder it would copy into is not empty. It copies files only
  (never a symbolic link), lists what it skipped and why, and never overwrites.
- If the files folder is mounted read-only (the default `docker-compose.yml` does that for the owner's `files/`), the
  tool cannot create the person's files folder and stops before writing anything: leave `files/` out of the copied folder
  and add the person's Health export and manuals afterwards.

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

## Renaming or removing a person

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js rename maria maria2
docker compose exec -T loop-db sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > backups/before-delete.dump
docker compose exec loop-server node services/loop-ingest/scripts/user.js delete maria --dry-run
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js delete maria
```

- `rename` changes only the username. Their sessions, tokens, Strava and Garmin connections and data stay as they are, so a
  person who is signed in is simply shown under the new name. A name that is already taken is refused.
- `delete` removes the person and **everything** of theirs: every row in the database, then their folders `users/<id>/`
  under the data root, the site folder and the files folder. **A delete cannot be undone.** Dump the database first (the
  second command above) and keep the dump until you are sure.
- `delete --dry-run` prints how many rows each table holds for that person and which folders it would remove, and deletes
  nothing. Look at it first.
- On a terminal, `delete` asks you to type the username again. With no terminal, add `--confirm maria` (the exact
  username); without it, or with a different name, nothing is deleted.
- The files folder is read-only in the default install, so its `users/<id>/` folder may not be removable: the tool
  prints its path, you remove it by hand, and the exit code is still 0.
- The first user (the owner of the install) is never deleted, and an unknown username is refused.
- If the database part fails, nothing is deleted at all: the rows come back and no folder is touched.
- You can delete a person while the server is running, also while their page is being built: the server does not start a
  build that was waiting for them, and removes what a build in progress leaves behind.

## From the page: the People sheet, password links and the coach view

Since 1.12.0 the install's first user is its **admin**, and most of the above can be done from the page instead of a
shell.

- **People.** The admin opens their profile → **People** → **Manage**. There they add a person, rename or delete one,
  create machine tokens (shown once: copy it then), and connect that person's own Strava (their client id, then the
  authorisation link, then the client secret and the code) and Garmin key.
- **Password link.** In a person's panel, **Password link** makes a link that works once and for 48 hours. Send it to
  them; they open it and choose their own password. A new link cancels the previous one.
- **Coach view.** Each person can turn on **Share with my coach** in their profile (off by default). The admin then
  sees **View their page** in that person's panel: the page opens read-only under a banner with a **Back to my page**
  button. Nothing can be changed while viewing, and the person can turn sharing off at any time, which ends the view.
- Another admin: `user.js admin <username> on` (and `off`; the only admin cannot be turned off). Sharing for someone
  who asked you to: `user.js share <username> on`.

The person who runs the install can always read the database: the sharing switch is about what the page shows and to
whom, not a barrier against the operator.

## What is not there

- **No self sign-up**: an admin adds each person. A forgotten password is a new password link from the admin (or
  `set-password`).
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

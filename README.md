# Homework

A two-person household chore tracker. Runs on a Mac, used from both phones as
a home-screen web app.

Tick off who did what each day, leave notes per chore, and see how many chores
each person logged over a week or a month.

## How it works

The phones hold the real working copy in **IndexedDB**. The app opens instantly
and stays fully usable with no network — closed laptop, out of the house, plane
mode, doesn't matter. The Mac is a **sync hub and backup**, never something the
UI waits on.

Sync is last-write-wins per key. Every row carries a client timestamp, and both
phones converge on the same answer regardless of the order changes arrive in.

Notes are keyed `(day, chore, person)` — each person owns their own note, so two
people writing at the same time can never overwrite each other. No merge needed.

## Running it

Nothing to install. Python 3.13 (Homebrew) plus the standard library.

```sh
python3.13 server.py               # http://localhost:8787
HOMEWORK_PORT=9000 python3.13 server.py
```

It runs at login via launchd and restarts itself if it ever dies:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sasank.homework.plist
launchctl print   gui/$(id -u)/com.sasank.homework      # status
launchctl kickstart -k gui/$(id -u)/com.sasank.homework # restart after a code change
launchctl bootout gui/$(id -u)/com.sasank.homework      # stop for good
```

Logs go to `~/Library/Logs/homework.log`.

## Reaching it from the phones

Over Tailscale, so it works from anywhere and not just the home Wi-Fi:

```sh
tailscale serve --bg 8787
```

That publishes `https://<your-machine>.<your-tailnet>.ts.net` (the CLI prints
the exact URL). It needs
**HTTPS Certificates** enabled for the tailnet in the admin console
(Settings → DNS). Real HTTPS is also what lets the service worker register,
which is what makes the home-screen icon open offline.

> **Do not change that URL once you are using the app.** IndexedDB is scoped to
> the exact origin. A different scheme, host, or port is a different, empty
> database — your history would look like it vanished.

Add to Home Screen on each phone. That matters beyond convenience: WebKit
deletes site data after 7 days without interaction, and home-screen web apps are
exempt from that cap. Safari tabs are not.

## Household setup

People and chores come from `seed.json`, which is gitignored — this repo is
public, so real names stay out of it:

```sh
cp seed.example.json seed.json   # then edit
```

It is read only when the database is empty. After that, people and categories
live in SQLite and sync like any other row. Without the file, the app falls back
to generic placeholders. `color` must be `blue` or `amber`.

## Layout

```
server.py              stdlib HTTP + SQLite; sync endpoints and static files
static/
  index.html           app shell
  app.js               views, rendering, the trends chart
  db.js                IndexedDB — the only thing the UI reads or writes
  sync.js              background push/pull; the UI never awaits it
  styles.css           light mode by choice
  sw.js                caches the shell for offline launch
scripts/
  make_icons.py        regenerates the app icons (stdlib PNG writer)
  test_sync.py         merge/conflict tests against a running server
  backup.sh            nightly snapshot to the repo and iCloud Drive
  com.sasank.homework.plist         the server agent
  com.sasank.homework-backup.plist  the 03:00 backup agent
```

## Tests

```sh
python3.13 scripts/test_sync.py http://127.0.0.1:8787
```

Covers last-write-wins, stale writes losing, ties, both people claiming the same
chore, cursor behaviour, and per-person note isolation.

Prefer a scratch database so tests never touch real data:

```sh
HOMEWORK_DB=/tmp/demo.db HOMEWORK_PORT=8788 python3.13 server.py
python3.13 scripts/test_sync.py http://127.0.0.1:8788
```

## Backups

Runs nightly at 03:00 via launchd, writing to two places:

```
./backups/homework-YYYY-MM-DD.db.gz                    (gitignored)
~/Library/Mobile Documents/com~apple~CloudDocs/Homework Backups/
```

Two destinations on purpose — the repo copy shares a disk with the original, so
it is worthless if the laptop dies. iCloud is the copy that survives that. The
30 most recent snapshots are kept in each.

```sh
./scripts/backup.sh                                     # run one now
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sasank.homework-backup.plist
```

Uses SQLite's `.backup`, not `cp` — the server runs in WAL mode, where a plain
file copy can catch a torn database.

If a phone ever loses its local copy (Clear Website Data, app offloaded), it
re-syncs from here. That is the whole reason the hub earns its keep.

## Design notes

- **Every chore counts as 1.** Trends report how many each person logged and
  stop there — no scores, no percentage splits, no comparison framing.
- Tapping a person card filters the whole trends view to just their chores.
- Tapping a chore under *By chore* opens a day-by-day history with the notes
  from that period.
- Categories and people live in SQLite, not in code, so renaming or adding one
  is a data change.

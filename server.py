#!/usr/bin/env python3
"""Homework - a two-person chore tracker.

Stdlib only: http.server + sqlite3. No dependencies, no build step.

The phones hold the authoritative working copy in IndexedDB and stay usable
with no network at all. This process is a sync hub and a backup: it merges
changes from both phones with last-write-wins per key and hands back anything
the caller hasn't seen yet.

    python3 server.py            # http://localhost:8787
    HOMEWORK_PORT=9000 python3 server.py
"""

import json
import mimetypes
import os
import posixpath
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(ROOT, "static")
DB_PATH = os.environ.get("HOMEWORK_DB", os.path.join(ROOT, "homework.db"))
PORT = int(os.environ.get("HOMEWORK_PORT", "8787"))
HOST = os.environ.get("HOMEWORK_HOST", "0.0.0.0")

# Seed rows are written once, into an empty database. After that people and
# categories live in SQLite and sync like anything else, so renaming one is a
# data change, not a code change.
#
# Real household names come from seed.json, which is gitignored -- this repo is
# public. See seed.example.json. Without that file these placeholders are used.
SEED_PATH = os.environ.get("HOMEWORK_SEED", os.path.join(ROOT, "seed.json"))

DEFAULT_SEED = {
    "people": [
        {"id": "person-1", "name": "Person One", "initials": "P1",
         "color": "blue", "sort_order": 0},
        {"id": "person-2", "name": "Person Two", "initials": "P2",
         "color": "amber", "sort_order": 1},
    ],
    "categories": [
        {"id": "cooking", "name": "Cooking", "icon": "\U0001F373", "sort_order": 0},
        {"id": "dishes", "name": "Dishes", "icon": "\U0001F37D", "sort_order": 1},
        {"id": "bathroom", "name": "Bathroom", "icon": "\U0001F6BF", "sort_order": 2},
    ],
}


def load_seed():
    try:
        with open(SEED_PATH, encoding="utf-8") as fh:
            seed = json.load(fh)
    except FileNotFoundError:
        return DEFAULT_SEED
    except ValueError as exc:
        # Better to stop than to silently seed a household with placeholders.
        raise SystemExit("%s is not valid JSON: %s" % (SEED_PATH, exc))
    return {
        "people": seed.get("people") or DEFAULT_SEED["people"],
        "categories": seed.get("categories") or DEFAULT_SEED["categories"],
    }

SCHEMA = """
CREATE TABLE IF NOT EXISTS people (
    id         TEXT PRIMARY KEY,
    name       TEXT    NOT NULL,
    initials   TEXT    NOT NULL,
    color      TEXT    NOT NULL,
    sort_order INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
    id         TEXT PRIMARY KEY,
    name       TEXT    NOT NULL,
    icon       TEXT    NOT NULL,
    sort_order INTEGER NOT NULL,
    active     INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
);

-- One row per (day, chore, person). Unchecking sets checked=0 rather than
-- deleting: a tombstone is what lets the other phone learn about the undo.
CREATE TABLE IF NOT EXISTS claims (
    day         TEXT    NOT NULL,          -- YYYY-MM-DD, local calendar date
    category_id TEXT    NOT NULL,
    person_id   TEXT    NOT NULL,
    checked     INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,          -- client clock, ms since epoch
    PRIMARY KEY (day, category_id, person_id)
);

-- Each person keeps their own note per chore per day. Both are shown together,
-- but only one person ever writes to a given row, so plain last-write-wins can
-- never lose the other's text -- no merge needed.
CREATE TABLE IF NOT EXISTS notes (
    day         TEXT    NOT NULL,
    category_id TEXT    NOT NULL,
    person_id   TEXT    NOT NULL,
    body        TEXT    NOT NULL,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (day, category_id, person_id)
);

CREATE INDEX IF NOT EXISTS idx_claims_updated ON claims(updated_at);
CREATE INDEX IF NOT EXISTS idx_notes_updated  ON notes(updated_at);
CREATE INDEX IF NOT EXISTS idx_claims_day     ON claims(day);
"""


def now_ms():
    return int(time.time() * 1000)


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def migrate(conn):
    """Notes gained a chore, then an owner. Park rows from any older shape aside
    rather than guessing who wrote them -- nothing is deleted."""
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(notes)").fetchall()]
    if cols and "person_id" not in cols:
        for n in range(1, 100):
            name = "notes_legacy_%d" % n
            if not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
            ).fetchone():
                conn.execute("ALTER TABLE notes RENAME TO %s" % name)
                print("migrated: previous notes preserved in %s" % name)
                break


def init_db():
    conn = connect()
    try:
        migrate(conn)
        conn.executescript(SCHEMA)
        seed = load_seed()
        ts = now_ms()
        if not conn.execute("SELECT 1 FROM people LIMIT 1").fetchone():
            for p in seed["people"]:
                conn.execute(
                    "INSERT INTO people (id, name, initials, color, sort_order, updated_at)"
                    " VALUES (?, ?, ?, ?, ?, ?)",
                    (p["id"], p["name"], p["initials"], p["color"], p["sort_order"], ts),
                )
        if not conn.execute("SELECT 1 FROM categories LIMIT 1").fetchone():
            for c in seed["categories"]:
                conn.execute(
                    "INSERT INTO categories (id, name, icon, sort_order, active, updated_at)"
                    " VALUES (?, ?, ?, ?, 1, ?)",
                    (c["id"], c["name"], c["icon"], c["sort_order"], ts),
                )
        conn.commit()
    finally:
        conn.close()


# --- sync ------------------------------------------------------------------
#
# Last-write-wins per primary key, decided by the client-supplied updated_at.
# Both phones are NTP-synced so the clocks agree closely enough; the only case
# this gets wrong is two edits to the same chore on the same day within the
# skew window, where either answer is defensible anyway.


def pull(conn, since):
    """Everything touched strictly after `since`."""
    def rows(sql):
        return [dict(r) for r in conn.execute(sql, (since,)).fetchall()]

    return {
        "people": rows("SELECT * FROM people WHERE updated_at > ? ORDER BY sort_order"),
        "categories": rows("SELECT * FROM categories WHERE updated_at > ? ORDER BY sort_order"),
        "claims": rows("SELECT * FROM claims WHERE updated_at > ? ORDER BY updated_at"),
        "notes": rows("SELECT * FROM notes WHERE updated_at > ? ORDER BY updated_at"),
    }


def push(conn, payload):
    """Merge a client's changes. Returns how many rows actually won."""
    applied = 0

    for c in payload.get("claims") or []:
        cur = conn.execute(
            "SELECT updated_at FROM claims WHERE day=? AND category_id=? AND person_id=?",
            (c["day"], c["category_id"], c["person_id"]),
        ).fetchone()
        if cur and cur["updated_at"] >= int(c["updated_at"]):
            continue  # ours is newer or a tie -- keep it, so merges converge
        conn.execute(
            "INSERT INTO claims (day, category_id, person_id, checked, updated_at)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT(day, category_id, person_id) DO UPDATE SET"
            "   checked=excluded.checked, updated_at=excluded.updated_at",
            (c["day"], c["category_id"], c["person_id"],
             1 if c.get("checked") else 0, int(c["updated_at"])),
        )
        applied += 1

    for n in payload.get("notes") or []:
        cur = conn.execute(
            "SELECT updated_at FROM notes WHERE day=? AND category_id=? AND person_id=?",
            (n["day"], n["category_id"], n["person_id"]),
        ).fetchone()
        if cur and cur["updated_at"] >= int(n["updated_at"]):
            continue
        conn.execute(
            "INSERT INTO notes (day, category_id, person_id, body, updated_at)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT(day, category_id, person_id) DO UPDATE SET"
            "   body=excluded.body, updated_at=excluded.updated_at",
            (n["day"], n["category_id"], n["person_id"], n.get("body") or "",
             int(n["updated_at"])),
        )
        applied += 1

    for c in payload.get("categories") or []:
        cur = conn.execute("SELECT updated_at FROM categories WHERE id=?", (c["id"],)).fetchone()
        if cur and cur["updated_at"] >= int(c["updated_at"]):
            continue
        conn.execute(
            "INSERT INTO categories (id, name, icon, sort_order, active, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(id) DO UPDATE SET name=excluded.name, icon=excluded.icon,"
            "   sort_order=excluded.sort_order, active=excluded.active,"
            "   updated_at=excluded.updated_at",
            (c["id"], c["name"], c.get("icon") or "", int(c.get("sort_order") or 0),
             1 if c.get("active", 1) else 0, int(c["updated_at"])),
        )
        applied += 1

    conn.commit()
    return applied


class Handler(BaseHTTPRequestHandler):
    server_version = "Homework/1.0"
    protocol_version = "HTTP/1.1"

    # --- plumbing ---

    def _send(self, code, body=b"", ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj).encode("utf-8"), "application/json",
                   {"Cache-Control": "no-store"})

    def _error(self, code, message):
        self._json({"error": message}, code)

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > 8 * 1024 * 1024:
            raise ValueError("payload too large")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def log_message(self, fmt, *args):
        # One tidy line per request; the default is noisy and unformatted.
        print("%s  %s" % (time.strftime("%H:%M:%S"), fmt % args))

    # --- routes ---

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            return self._json({"ok": True, "now": now_ms()})

        if path == "/api/changes":
            qs = parse_qs(parsed.query)
            try:
                since = int((qs.get("since") or ["0"])[0])
            except ValueError:
                return self._error(400, "since must be an integer")
            conn = connect()
            try:
                data = pull(conn, since)
            finally:
                conn.close()
            data["now"] = now_ms()
            return self._json(data)

        if path.startswith("/api/"):
            return self._error(404, "no such endpoint")

        return self._serve_static(path)

    do_HEAD = do_GET

    def do_POST(self):
        if urlparse(self.path).path != "/api/changes":
            return self._error(404, "no such endpoint")
        try:
            payload = self._read_json()
        except ValueError as exc:
            return self._error(400, "bad JSON: %s" % exc)

        try:
            since = int(payload.get("since") or 0)
        except (TypeError, ValueError):
            return self._error(400, "since must be an integer")

        conn = connect()
        try:
            applied = push(conn, payload)
            # Push and pull in one round trip so a toggle costs a single
            # request and the client lands on a consistent cursor.
            data = pull(conn, since)
        except (KeyError, TypeError, ValueError) as exc:
            conn.rollback()
            return self._error(400, "bad change payload: %s" % exc)
        finally:
            conn.close()

        data["applied"] = applied
        data["now"] = now_ms()
        return self._json(data)

    # --- static files ---

    def _serve_static(self, path):
        rel = "index.html" if path == "/" else unquote(path.lstrip("/"))
        # Normalise then confirm containment, so ../ can't escape static/.
        target = os.path.normpath(os.path.join(STATIC_DIR, posixpath.normpath(rel)))
        if not target.startswith(STATIC_DIR + os.sep) and target != STATIC_DIR:
            return self._error(403, "forbidden")
        if not os.path.isfile(target):
            return self._error(404, "not found")

        ctype, _ = mimetypes.guess_type(target)
        ctype = ctype or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"

        with open(target, "rb") as fh:
            body = fh.read()

        # Code and markup revalidate on every load (cheap: they 304 when
        # unchanged). The service worker owns offline caching, so a long
        # max-age here would only strand the phones on a stale build.
        # Icons are content-addressed by name and effectively never change.
        cache = ("max-age=31536000, immutable"
                 if target.startswith(os.path.join(STATIC_DIR, "icons"))
                 else "no-cache")
        self._send(200, body, ctype, {"Cache-Control": cache})


def main():
    init_db()
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    try:
        httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        if exc.errno == 48:
            print("Port %d is already in use -- Homework may already be running.\n"
                  "  lsof -ti :%d | xargs kill    # to stop it" % (PORT, PORT))
            raise SystemExit(1)
        raise
    httpd.daemon_threads = True
    print("Homework serving on http://%s:%d  (db: %s)" % (HOST, PORT, DB_PATH))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()

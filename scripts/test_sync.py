#!/usr/bin/env python3
"""Exercises the sync endpoint's last-write-wins merge against a live server.

    python3 scripts/test_sync.py [base_url]
"""

import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787"
DAY = "2099-01-15"   # far future so it can't collide with real data
failures = []


def post(payload):
    req = urllib.request.Request(
        BASE + "/api/changes",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.load(resp)


def get(since=0):
    with urllib.request.urlopen("%s/api/changes?since=%d" % (BASE, since), timeout=5) as resp:
        return json.load(resp)


def claim(person, checked, ts, category="cooking"):
    return {"day": DAY, "category_id": category, "person_id": person,
            "checked": checked, "updated_at": ts}


def find(rows, person, category="cooking"):
    for r in rows:
        if r["day"] == DAY and r["person_id"] == person and r["category_id"] == category:
            return r
    return None


def check(label, actual, expected):
    ok = actual == expected
    print("%s %s (got %r, want %r)" % ("PASS" if ok else "FAIL", label, actual, expected))
    if not ok:
        failures.append(label)


print("--- last-write-wins merge ---")

post({"since": 0, "claims": [claim("tester-a", 1, 1000)]})
check("claim is stored", find(get(0)["claims"], "tester-a")["checked"], 1)

# A stale write must lose, whichever order it arrives in -- this is what keeps
# two phones from flip-flopping a chore forever.
post({"since": 0, "claims": [claim("tester-a", 0, 500)]})
check("older write is rejected", find(get(0)["claims"], "tester-a")["checked"], 1)

post({"since": 0, "claims": [claim("tester-a", 0, 2000)]})
check("newer write wins", find(get(0)["claims"], "tester-a")["checked"], 0)

# Equal timestamps must resolve the same way on both peers or they diverge.
post({"since": 0, "claims": [claim("tester-a", 1, 2000)]})
check("tie keeps incumbent", find(get(0)["claims"], "tester-a")["checked"], 0)

print("\n--- both people can claim the same chore ---")
post({"since": 0, "claims": [claim("tester-b", 1, 3000)]})
rows = get(0)["claims"]
check("first person row intact", find(rows, "tester-a")["checked"], 0)
check("second person row added", find(rows, "tester-b")["checked"], 1)

print("\n--- cursor only returns new work ---")
now = post({"since": 0, "claims": []})["now"]
check("nothing new after cursor", len(get(now)["claims"]), 0)
post({"since": 0, "claims": [claim("tester-a", 1, now + 500, category="dishes")]})
check("new change appears", len(get(now)["claims"]), 1)

print("\n--- notes are per person, per chore ---")

def note(person, body, ts, category="cooking"):
    return {"day": DAY, "category_id": category, "person_id": person,
            "body": body, "updated_at": ts}

def find_note(rows, person, category="cooking"):
    for r in rows:
        if r["day"] == DAY and r["person_id"] == person and r["category_id"] == category:
            return r
    return None

post({"since": 0, "notes": [note("tester-b", "cooked chicken", 1000)]})
post({"since": 0, "notes": [note("tester-a", "cooked rice", 1000)]})
rows = get(0)["notes"]
# The whole point: one person writing must never disturb the other's note.
check("person B note stands alone", find_note(rows, "tester-b")["body"], "cooked chicken")
check("person A note stands alone", find_note(rows, "tester-a")["body"], "cooked rice")

post({"since": 0, "notes": [note("tester-a", "stale", 500)]})
check("older note rejected", find_note(get(0)["notes"], "tester-a")["body"], "cooked rice")

post({"since": 0, "notes": [note("tester-a", "cooked rice and dal", 2000)]})
rows = get(0)["notes"]
check("own note updates", find_note(rows, "tester-a")["body"], "cooked rice and dal")
check("B untouched by A edit", find_note(rows, "tester-b")["body"], "cooked chicken")

post({"since": 0, "notes": [note("tester-a", "washed up", 1000, category="dishes")]})
rows = get(0)["notes"]
check("notes are per chore", find_note(rows, "tester-a", "dishes")["body"], "washed up")
check("cooking note unaffected", find_note(rows, "tester-a")["body"], "cooked rice and dal")

print("\n--- malformed input ---")
try:
    post({"since": 0, "claims": [{"day": DAY}]})
    check("incomplete claim is rejected", "accepted", "rejected")
except urllib.error.HTTPError as exc:
    check("incomplete claim is rejected", exc.code, 400)

print("\n%s" % ("ALL PASSED" if not failures else "FAILED: %s" % ", ".join(failures)))
sys.exit(1 if failures else 0)

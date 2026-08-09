#!/bin/bash
# Snapshot the chore database to the repo AND to iCloud Drive.
#
# Two destinations on purpose: the repo copy is convenient, but it lives on the
# same disk as the original, so it is worthless if the laptop dies. iCloud is
# the copy that actually survives that.
#
# Uses sqlite3's .backup rather than cp: the server runs in WAL mode, where a
# plain file copy can capture a torn database with recent writes stranded in
# the -wal file.
#
#   ./scripts/backup.sh

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB="${HOMEWORK_DB:-$ROOT/homework.db}"
LOCAL_DIR="${BACKUP_DIR:-$ROOT/backups}"
ICLOUD_DIR="${ICLOUD_BACKUP_DIR:-$HOME/Library/Mobile Documents/com~apple~CloudDocs/Homework Backups}"
KEEP="${KEEP:-30}"

if [ ! -f "$DB" ]; then
    echo "no database at $DB -- nothing to back up" >&2
    exit 0
fi

STAMP="$(date +%Y-%m-%d)"
mkdir -p "$LOCAL_DIR"

# Snapshot once, then copy, so both destinations hold a byte-identical file.
TMP="$(mktemp -t homework-backup)"
trap 'rm -f "$TMP" "$TMP.gz"' EXIT
sqlite3 "$DB" ".backup '$TMP'"
gzip -f "$TMP"

write_to() {
    # Plain cp, deliberately: `install` writes a temp file and renames it,
    # which fails with EPERM on iCloud Drive's CloudDocs filesystem.
    cp -f "$TMP.gz" "$1/homework-$STAMP.db.gz" && chmod 644 "$1/homework-$STAMP.db.gz"
}

write_to "$LOCAL_DIR"
echo "repo:   $LOCAL_DIR/homework-$STAMP.db.gz"

# Losing iCloud shouldn't abort the local snapshot, but it must be loud --
# the off-machine copy is the one that survives the laptop dying.
if mkdir -p "$ICLOUD_DIR" 2>/dev/null && write_to "$ICLOUD_DIR" 2>/dev/null; then
    echo "icloud: $ICLOUD_DIR/homework-$STAMP.db.gz"
else
    echo "WARNING: could not write the iCloud copy to $ICLOUD_DIR" >&2
    echo "         Only the on-disk copy exists, which dies with the laptop." >&2
fi

# Keep the most recent $KEEP snapshots in each location.
prune() {
    [ -d "$1" ] || return 0
    ls -1t "$1"/homework-*.db.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
        rm -f "$old" && echo "pruned $(basename "$old") from $(basename "$1")"
    done
}
prune "$LOCAL_DIR"
prune "$ICLOUD_DIR"

#!/bin/sh
set -eu
umask 077

dest=/backups
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$dest/.rcr-$stamp.dump.tmp"
dump="$dest/rcr-$stamp.dump"

mkdir -p "$dest"
pg_isready -q
pg_dump --format=custom --compress=9 --no-owner --file="$tmp"
pg_restore --list "$tmp" >/dev/null
mv "$tmp" "$dump"
sha256sum "$dump" > "$dump.sha256"

retention="${BACKUP_RETENTION_DAYS:-30}"
case "$retention" in *[!0-9]*|'') echo "BACKUP_RETENTION_DAYS invalido" >&2; exit 2;; esac
find "$dest" -type f \( -name 'rcr-*.dump' -o -name 'rcr-*.dump.sha256' \) \
  -mtime "+$retention" -delete

echo "[backup] creada $dump y verificada por pg_restore --list"

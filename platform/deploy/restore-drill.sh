#!/bin/sh
set -eu

dump="${1:-$(find /backups -maxdepth 1 -type f -name 'rcr-*.dump' | sort | tail -n 1)}"
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "[restore-drill] no hay copia que ensayar" >&2
  exit 2
fi
if [ -f "$dump.sha256" ]; then
  (cd "$(dirname "$dump")" && sha256sum -c "$(basename "$dump").sha256")
else
  echo "[restore-drill] falta $dump.sha256" >&2
  exit 2
fi

drill="rcr_restore_drill_$(date -u +%Y%m%d%H%M%S)_$$"
trap 'PGDATABASE=postgres dropdb --if-exists "$drill" >/dev/null 2>&1 || true' EXIT INT TERM
PGDATABASE=postgres createdb "$drill"
pg_restore --dbname="$drill" --exit-on-error --no-owner --no-privileges "$dump"

version="$(PGDATABASE="$drill" psql -Atqc 'SELECT COALESCE(max(version),0) FROM schema_migrations')"
tenants="$(PGDATABASE="$drill" psql -Atqc 'SELECT count(*) FROM tenants')"
problems="$(PGDATABASE="$drill" psql -Atqc "
  SELECT count(*) FROM pg_class c
   WHERE c.relnamespace='public'::regnamespace
     AND c.relkind IN ('r','p')
     AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid
                  AND a.attname='tenant_id' AND a.attnum>0 AND NOT a.attisdropped)
     AND NOT c.relrowsecurity")"
if [ "$version" -lt 1 ] || [ "$problems" -ne 0 ]; then
  echo "[restore-drill] restauracion invalida: schema=$version tablas_sin_rls=$problems" >&2
  exit 1
fi
echo "[restore-drill] OK · $(basename "$dump") · esquema $version · $tenants clientes · RLS presente"

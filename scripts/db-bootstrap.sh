#!/usr/bin/env bash
# Creates OGE roles/databases. Passwords are generated and stored ONLY in macOS Keychain (service "oge").
# Idempotent. Run inside pixi env: pixi run bash scripts/db-bootstrap.sh
set -euo pipefail
CODE_DIR="$(cd "$(dirname "$0")/.." && pwd)"; PSQL=(bash "$CODE_DIR/scripts/pg.sh" psql -d postgres -v ON_ERROR_STOP=1 -q)
kc_get(){ /usr/bin/security find-generic-password -s oge -a "$1" -w 2>/dev/null || true; }
ensure_pw(){ local acct="$1" pw; pw="$(kc_get "$acct")"; if [ -z "$pw" ]; then pw="$(openssl rand -base64 33 | tr -d '/+=\n' | cut -c1-40)"; printf 'add-generic-password -s oge -a %s -w %s\n' "$acct" "$pw" | /usr/bin/security -i >/dev/null; fi; printf '%s' "$pw"; }
OWNER_PW="$(ensure_pw pg/oge_owner)"; APP_PW="$(ensure_pw pg/oge_app)"; BK_PW="$(ensure_pw pg/oge_backup)"
"${PSQL[@]}" <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='oge_owner') THEN CREATE ROLE oge_owner LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='oge_app') THEN CREATE ROLE oge_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS; END IF;
  -- Read-only backup role (ADR-013): BYPASSRLS so pg_dump sees all tenants; no write grants anywhere.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='oge_backup') THEN CREATE ROLE oge_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS; END IF;
END \$\$;
ALTER ROLE oge_owner PASSWORD '$OWNER_PW' NOSUPERUSER NOBYPASSRLS CREATEDB;
ALTER ROLE oge_app PASSWORD '$APP_PW' NOSUPERUSER NOBYPASSRLS;
ALTER ROLE oge_backup PASSWORD '$BK_PW' NOSUPERUSER BYPASSRLS;
SQL
for db in oge_dev oge_test; do
  "${PSQL[@]}" -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 || "${PSQL[@]}" -c "CREATE DATABASE $db OWNER oge_owner"
  bash "$CODE_DIR/scripts/pg.sh" psql -d "$db" -v ON_ERROR_STOP=1 -q -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pgcrypto; REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO oge_app, oge_backup; ALTER SCHEMA public OWNER TO oge_owner; GRANT pg_read_all_data TO oge_backup;"
done
echo "bootstrap ok (roles: oge_owner, oge_app; dbs: oge_dev, oge_test; secrets in Keychain service=oge)"

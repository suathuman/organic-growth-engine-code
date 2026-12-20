#!/usr/bin/env bash
# OGE local PostgreSQL control (ADR-009). Loopback only, no autostart, data on MENTIS SSD.
set -euo pipefail
CODE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT_DIR="$(dirname "$CODE_DIR")"
export PGDATA="${OGE_PGDATA:-$PROJECT_DIR/daten/pgdata}"
RUN_DIR="${OGE_PGRUN:-$PROJECT_DIR/daten/run}"
PORT="${OGE_PGPORT:-55432}"
LOG="$PROJECT_DIR/daten/logs/postgres.log"
mkdir -p "$RUN_DIR" "$(dirname "$LOG")"; chmod 700 "$RUN_DIR"  # C1: socket dir owner-only
case "${1:-status}" in
  init)
    [ -e "$PGDATA/PG_VERSION" ] && { echo "already initialised: $PGDATA"; exit 0; }
    # C1: no trust auth even for a fresh cluster — superuser password comes from Keychain (create it first: scripts/pg-auth-harden.ts).
    SUPER_PW="$(/usr/bin/security find-generic-password -s oge -a pg/oge_super -w 2>/dev/null)" || { echo "missing keychain:oge/pg/oge_super" >&2; exit 1; }
    initdb -D "$PGDATA" -U oge_super --auth-local=scram-sha-256 --auth-host=scram-sha-256 --pwfile=<(printf '%s\n' "$SUPER_PW") -E UTF8 --locale=C >/dev/null
    cat >> "$PGDATA/postgresql.conf" <<CONF
# --- OGE overrides ---
listen_addresses = '127.0.0.1'
port = $PORT
unix_socket_directories = '$RUN_DIR'
unix_socket_permissions = 0700
password_encryption = 'scram-sha-256'
log_statement = 'none'
max_connections = 100
CONF
    echo "initialised $PGDATA";;
  start) pg_ctl -D "$PGDATA" -l "$LOG" -w start;;
  stop)  pg_ctl -D "$PGDATA" -m fast -w stop;;
  status) pg_ctl -D "$PGDATA" status || true;;
  psql) shift; PGPASSWORD="$(/usr/bin/security find-generic-password -s oge -a pg/oge_super -w)" psql -w -h "$RUN_DIR" -p "$PORT" -U oge_super "$@";;
  *) echo "usage: pg.sh init|start|stop|status|psql"; exit 2;;
esac

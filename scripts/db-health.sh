#!/bin/sh
pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" || exit 1
# Metrics must never block initial migrations or change readiness.
free=$(df -Pk "$PGDATA" | awk 'NR==2 {print 100-$5}')
case "$free" in ''|*[!0-9]*) exit 0 ;; esac
psql -XqAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT to_regclass('backup_control')" |
  grep -qx backup_control || exit 0
PGOPTIONS='-c statement_timeout=1000' psql -XqAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  UPDATE backup_control SET measured_at=now(), database_free_percent=$free
  WHERE measured_at IS NULL OR measured_at<now()-interval '45 seconds'" || exit 0

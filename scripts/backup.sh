#!/bin/sh
# Runs only in the optional postgres client container. Never accepts paths or shell commands from RPC.
set -eu
umask 077
sql() { psql -X -qAt -v ON_ERROR_STOP=1 -c "$1"; }

while ! sql "SELECT singleton FROM backup_control" >/dev/null 2>&1; do sleep 15; done
# A single Compose worker owns this row. Resume a dump interrupted by a restart.
sql "UPDATE backup_control SET state='requested' WHERE state='running'"
while :; do
  sql "UPDATE backup_control SET heartbeat=now()"
  claimed=$(sql "UPDATE backup_control SET state='running' WHERE state='requested' OR
    (state IN ('ready','idle') AND (completed_at IS NULL OR completed_at < now()-interval '24 hours')) RETURNING state")
  if [ "$claimed" = running ]; then
    path="/backups/spektr-$(date -u +%Y%m%dT%H%M%S%NZ).dump"
    if pg_dump -Fc --no-owner --no-acl -f "$path.part" && pg_restore --list "$path.part" >/dev/null &&
       mv "$path.part" "$path"; then
      sql "UPDATE backup_control SET state='ready', completed_at=now(), heartbeat=now()"
    else
      sql "UPDATE backup_control SET state='failed',heartbeat=now();
        INSERT INTO server_logs(level,event,message) VALUES('error','backup.failed','PostgreSQL backup failed')"
    fi
  fi
  sleep 30
done

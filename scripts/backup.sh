#!/bin/sh
set -eu
umask 077
keep=${BACKUP_KEEP:-0}
case "$keep" in ''|*[!0-9]*|??????*) echo 'Invalid BACKUP_KEEP' >&2; exit 1 ;; esac
sql() { psql -X -qAt -v ON_ERROR_STOP=1 -c "$1"; }

heartbeat() {
  free=$(df -Pk /backups | awk 'NR==2 {print 100-$5}')
  case "$free" in ''|*[!0-9]*) free=NULL ;; esac
  sql "UPDATE backup_control SET heartbeat=now(), backup_free_percent=$free"
}

rotate() {
  [ "$keep" -gt 0 ] || return 0
  find /backups -maxdepth 1 -regextype posix-extended -type f \
    -regex '/backups/spektr-[0-9]{8}T[0-9]{15}Z[.]dump' -print |
    LC_ALL=C sort -r | tail -n "+$((keep + 1))" |
    while IFS= read -r archive; do
      [ "$archive" = "$path" ] || rm -- "$archive"
    done
}

dump() {
  pg_dump -Fc --no-owner --no-acl -f "$path.part" &&
    pg_restore --list "$path.part" >/dev/null &&
    mv "$path.part" "$path"
}

while ! sql "SELECT singleton FROM backup_control" >/dev/null 2>&1; do sleep 15; done
sql "UPDATE backup_control SET state='requested' WHERE state='running'"
while :; do
  heartbeat
  claimed=$(sql "UPDATE backup_control SET state='running',retry_at=NULL WHERE state='requested' OR
    (state='failed' AND (retry_at IS NULL OR retry_at<=now())) OR
    (state IN ('ready','idle') AND (completed_at IS NULL OR completed_at < now()-interval '24 hours')) RETURNING state")
  if [ "$claimed" = running ]; then
    path="/backups/spektr-$(date -u +%Y%m%dT%H%M%S%NZ).dump"
    dump &
    job=$!
    while kill -0 "$job" 2>/dev/null; do
      sleep 5
      heartbeat
    done
    if wait "$job"; then
      sql "UPDATE backup_control SET state='ready', completed_at=now(), heartbeat=now()"
      rotate || echo 'Backup rotation failed' >&2
    else
      rm -f -- "$path.part"
      sql "UPDATE backup_control SET state='failed',heartbeat=now(),retry_at=now()+interval '15 minutes';
        INSERT INTO server_logs(level,event,message) VALUES('error','backup.failed','PostgreSQL backup failed')"
    fi
  fi
  sleep 30
done

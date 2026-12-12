import type { SqlConnection } from './session-locks.ts';
import { lockSql } from './lock-keys.js';

export function lockMembershipPublication(client: SqlConnection, accountName: string) {
  return client.query(`SELECT pg_advisory_xact_lock(${lockSql.snapshot})`, [accountName]);
}

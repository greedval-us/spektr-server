import type { Pool } from 'pg';
import { membershipCapture } from '../../../config/membership-filters.js';
import { membershipPage, type Membership } from '../domain/membership.ts';
import type { MembershipReader } from '../ports/memberships.ts';

type MembershipRow = Omit<Membership, 'chatId'> & {
  chatId: string | null;
  telegram_user_id: string;
  synced_at: Date;
  paused: boolean | null;
  scenarioId: string | null;
  scenarioName: string | null;
};

export function createMembershipReader(pool: Pool): MembershipReader {
  return async (query = { accountName: '' }) => {
    const { accountName, userId, beforeId, size, search, kind, capture } = membershipPage(query);
    const result = await pool.query<MembershipRow>(`
      SELECT s.synced_at, s.telegram_user_id, page.*
      FROM telegram_membership_snapshots s
      LEFT JOIN LATERAL (
        SELECT m.chat_id AS "chatId", m.title, m.username, m.kind, c.paused,
          p.id AS "scenarioId", p.name AS "scenarioName"
        FROM telegram_memberships m
        LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=s.telegram_user_id
        LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
        WHERE m.account = s.account AND ($3::bigint IS NULL OR m.chat_id < $3)
          AND ($5 = '' OR strpos(lower(concat_ws(chr(10), m.title, '@' || m.username, m.chat_id::text, p.name)
            COLLATE pg_catalog.pg_c_utf8), lower($5 COLLATE pg_catalog.pg_c_utf8)) > 0)
          AND ($6 = '' OR m.kind = $6)
          AND ($7 = '' OR ($7 = '${membershipCapture.default}' AND c.account IS NULL)
            OR ($7 = '${membershipCapture.paused}' AND c.paused)
            OR ($7 = '${membershipCapture.scenario}' AND c.scenario_id IS NOT NULL))
        ORDER BY m.chat_id DESC LIMIT $4
      ) page ON true
      WHERE s.account = $1 AND ($2::bigint IS NULL OR s.telegram_user_id = $2)
      ORDER BY page."chatId" DESC`, [accountName, userId ?? null, beforeId || null, size + 1, search, kind, capture]);
    // LEFT JOIN keeps the snapshot even when this page has no memberships.
    const snapshot = result.rows[0];
    const memberships = result.rows.slice(0, size).flatMap(row => {
      const { chatId, title, username, kind, paused, scenarioId, scenarioName } = row;
      if (chatId === null) return [];
      return [{
        chatId, title, username, kind, ...(paused && { paused }),
        ...(scenarioId && { scenarioId, scenarioName: scenarioName ?? '' }),
      }];
    });
    return {
      memberships,
      ...(snapshot && { snapshotUserId: snapshot.telegram_user_id }),
      nextBeforeId: result.rows.length > size ? memberships.at(-1)?.chatId ?? '' : '',
      syncedAt: snapshot?.synced_at.toISOString() ?? '',
    };
  };
}

import { isValidAccountName } from '../../../../config/index.js';
import { failure } from '../../../../errors.js';
import { isNegativeId } from '../../../../validation.js';

/** @import { Membership } from '../../domain/membership.ts' */
/** @typedef {Omit<import('../../ports/memberships.ts').MembershipDetails, 'membership'>} ChatDetails */
/** @typedef {{chat_id: string, title: string, username: string, kind: Membership['kind'], details: ChatDetails | null, updated_at: Date}} CardRow */

/** @param {CardRow | undefined} row */
function card(row) {
  if (!row) throw failure('NOT_FOUND', 'Membership not found.');
  const { chat_id: chatId, title, username, kind, details, updated_at: updatedAt } = row;
  return { membership: { chatId, title, username, kind }, ...details, updatedAt: updatedAt.toISOString() };
}

/** @param {import('pg').Pool} pool */
export function createMembershipDetailsStore(pool) {
  /** @param {string} accountName @param {string} chatId @param {string} [userId] */
  async function read(accountName, chatId, userId) {
    if (!isValidAccountName(accountName) || !isNegativeId(chatId)) {
      throw failure('INVALID_ARGUMENT', 'Invalid membership.');
    }
    /** @type {import('pg').QueryResult<CardRow>} */
    const result = await pool.query(`
      SELECT m.chat_id, m.title, m.username, m.kind,
        CASE WHEN m.details_user_id = s.telegram_user_id THEN m.details END AS details,
        CASE WHEN m.details_user_id = s.telegram_user_id THEN m.details_updated_at ELSE s.synced_at END AS updated_at
      FROM telegram_memberships m JOIN telegram_membership_snapshots s ON s.account = m.account
      WHERE m.account = $1 AND m.chat_id = $2 AND ($3::bigint IS NULL OR s.telegram_user_id = $3)`,
    [accountName, chatId, userId ?? null]);
    return card(result.rows[0]);
  }

  /** @param {string} accountName @param {string} userId @param {ChatDetails & {membership: Membership}} input */
  async function save(accountName, userId, { membership, ...details }) {
    const { chatId, title, username, kind } = membership;
    /** @type {import('pg').QueryResult<CardRow>} */
    const result = await pool.query(`
      UPDATE telegram_memberships m
      SET title = $4, username = $5, kind = $6, details = $7, details_user_id = s.telegram_user_id,
        details_updated_at = clock_timestamp()
      FROM telegram_membership_snapshots s
      WHERE m.account = $1 AND m.chat_id = $2 AND s.account = m.account AND s.telegram_user_id = $3
      RETURNING m.chat_id, m.title, m.username, m.kind, m.details, m.details_updated_at AS updated_at`,
    [accountName, chatId, userId, title, username, kind, details]);
    return card(result.rows[0]);
  }

  return { read, save };
}

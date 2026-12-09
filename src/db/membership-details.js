import { validateAccountName } from '../config/index.js';

function checkMembership(accountName, chatId) {
  try {
    validateAccountName(accountName);
    if (typeof chatId !== 'string' || !/^-[1-9]\d{0,18}$/.test(chatId) || BigInt(chatId) < -9223372036854775808n) {
      throw new Error();
    }
  } catch {
    throw Object.assign(new Error('Invalid membership.'), { code: 'INVALID_ARGUMENT' });
  }
}

function card(row) {
  if (!row) throw Object.assign(new Error('Membership not found.'), { code: 'NOT_FOUND' });
  const { chat_id: chatId, title, username, kind, details, updated_at: updatedAt } = row;
  return { membership: { chatId, title, username, kind }, ...details, updatedAt: updatedAt.toISOString() };
}

export function createMembershipDetailsStore(pool) {
  async function read(accountName, chatId, userId) {
    checkMembership(accountName, chatId);
    const result = await pool.query(`
      SELECT m.chat_id, m.title, m.username, m.kind,
        CASE WHEN m.details_user_id = s.telegram_user_id THEN m.details END AS details,
        CASE WHEN m.details_user_id = s.telegram_user_id THEN m.details_updated_at ELSE s.synced_at END AS updated_at
      FROM telegram_memberships m JOIN telegram_membership_snapshots s ON s.account = m.account
      WHERE m.account = $1 AND m.chat_id = $2 AND ($3::bigint IS NULL OR s.telegram_user_id = $3)`,
    [accountName, chatId, userId ?? null]);
    return card(result.rows[0]);
  }

  async function save(accountName, userId, { membership, ...details }) {
    const { chatId, title, username, kind } = membership;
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

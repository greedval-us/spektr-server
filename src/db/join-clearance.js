// Shared by assignment and session status queries. Both use alias a for telegram_accounts.
export const clearance = `coalesce((
  SELECT c.status = 'succeeded' OR c.joins_resumed_at IS NOT NULL
  FROM telegram_cleanup_runs c WHERE c.account = a.account ORDER BY c.id DESC LIMIT 1
), true)`;

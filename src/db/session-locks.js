const keyHash = 'hashtextextended(current_schema() || $1::text, 0)';

// Hold locks across Telegram calls without holding a database transaction open.
export async function withSessionLocks(pool, run) {
  const client = await pool.connect();
  const acquired = [];
  let discard = false;
  async function lock(key, shared = false) {
    const suffix = shared ? '_shared' : '';
    const result = await client.query(`SELECT pg_try_advisory_lock${suffix}(${keyHash}) AS locked`, [key]);
    if (!result.rows[0].locked) throw Object.assign(new Error('Operation in progress'), { code: 'ABORTED' });
    acquired.push({ key, suffix });
  }
  try {
    return await run(client, lock);
  } finally {
    for (const { key, suffix } of acquired.reverse()) {
      try { await client.query(`SELECT pg_advisory_unlock${suffix}(${keyHash})`, [key]); }
      catch { discard = true; }
    }
    client.release(discard);
  }
}

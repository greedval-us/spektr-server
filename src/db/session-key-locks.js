// All active MTProto keys on this server share one PostgreSQL connection.
// Session-level advisory locks are released by PostgreSQL if that connection dies.
export function createSessionKeyLocks(pool) {
  let connection;
  let tail = Promise.resolve();

  function serialize(operation) {
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  }

  function releaseConnection(state, lost = false) {
    if (connection !== state) return;
    connection = undefined;
    state.client.off('error', state.onLoss);
    state.client.off('end', state.onLoss);
    state.client.release(lost);
    if (lost) for (const onLost of state.keys.values()) onLost();
    state.keys.clear();
  }

  async function query(state, sql, key) {
    try {
      return await state.client.query(sql, [key]);
    } catch (error) {
      releaseConnection(state, true);
      throw error;
    }
  }

  return (key, onLost) => serialize(async () => {
    if (!connection) {
      const client = await pool.connect();
      const state = { client, keys: new Map(), onLoss: () => releaseConnection(state, true) };
      connection = state;
      client.once('error', state.onLoss);
      client.once('end', state.onLoss);
    }
    const state = connection;
    if (state.keys.has(key)) return null;
    const { rows } = await query(state,
      "SELECT pg_try_advisory_lock(hashtextextended('spektr-mtproto:' || $1::text, 0)) AS locked", key);
    if (state !== connection) throw new Error('Session lock connection lost.');
    if (!rows[0].locked) {
      if (!state.keys.size) releaseConnection(state);
      return null;
    }
    state.keys.set(key, onLost);
    let released = false;
    return () => serialize(async () => {
      if (released || connection !== state) return;
      released = true;
      await query(state, "SELECT pg_advisory_unlock(hashtextextended('spektr-mtproto:' || $1::text, 0))", key);
      state.keys.delete(key);
      if (!state.keys.size) releaseConnection(state);
    });
  });
}

interface CheckedOutConnection {
  query(sql: string): Promise<unknown>;
  discard(): void;
}

// The caller owns the connection and its session-level advisory locks.
// Never borrow a different pooled client for BEGIN, COMMIT or ROLLBACK.
export async function transactionOnClient<T>(client: CheckedOutConnection, action: () => Promise<T>): Promise<T> {
  try {
    await client.query('BEGIN');
    const result = await action();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original failure and never return a bad session to the pool.
      client.discard();
    }
    throw error;
  }
}

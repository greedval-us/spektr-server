export function createMembershipDetailsReader({ monitor, store, now }) {
  const requests = new Map();
  const retryAt = new Map();

  async function read(accountName, chatId, userId, online, checkCurrent) {
    const cached = await store.read(accountName, chatId, userId);
    checkCurrent();
    if (!online || now() < (retryAt.get(userId) ?? 0)) return { ...cached, source: 'cached' };
    retryAt.delete(userId);
    let details;
    try {
      details = await monitor.targetAccount(accountName).getMembershipDetails(chatId);
    } catch (error) {
      checkCurrent();
      if (error.retryAfterSeconds > 0) retryAt.set(userId, now() + error.retryAfterSeconds * 1000);
      // Membership can disappear while Telegram is responding, e.g. during session cleanup.
      const latest = await store.read(accountName, chatId, userId);
      checkCurrent();
      return { ...latest, source: 'cached' };
    }
    checkCurrent();
    const saved = await store.save(accountName, userId, details);
    checkCurrent();
    return { ...saved, source: 'live' };
  }

  return function get(accountName, chatId, userId, online, checkCurrent) {
    const key = JSON.stringify([accountName, chatId, userId, online]);
    if (requests.has(key)) return requests.get(key);
    const request = read(accountName, chatId, userId, online, checkCurrent).finally(() => requests.delete(key));
    requests.set(key, request);
    return request;
  };
}

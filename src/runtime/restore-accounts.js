import { telegramConfig } from '../config/telegram.js';

export async function restoreAccounts(accounts, sessions, signal) {
  const remaining = accounts.values();
  async function worker() {
    for (const accountName of remaining) {
      if (signal.aborted) return;
      try {
        await sessions.connect({ accountName });
      } catch (error) {
        if (!signal.aborted) console.warn(`Не удалось подключить ${accountName} (${error.code ?? 'UNAVAILABLE'})`);
      }
    }
  }
  // Bound simultaneous MTProto handshakes while the API already accepts requests.
  await Promise.all(Array.from({ length: Math.min(telegramConfig.maxConcurrentRestores, accounts.length) }, worker));
}

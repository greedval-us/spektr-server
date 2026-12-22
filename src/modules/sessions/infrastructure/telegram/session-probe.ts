import { Api } from 'teleproto';
import type { RuntimeEntry } from '../../../../telegram/types.ts';
import type { SupervisionConfig } from '../../../../config/supervision.ts';
import { telegramRpc } from '../../../../config/telegram.js';
import { safeError } from '../../../../telegram/group-errors.js';
import { authorizationLost } from './session-identity.js';

type Result = 'online' | 'offline' | 'login_required';

// A quiet chat says nothing about connection health. Probe only idle transports,
// through the same per-account rate limiter as every other Telegram request.
export async function probeSession(entry: RuntimeEntry, config: SupervisionConfig): Promise<Result> {
  const { client, health } = entry;
  if (client.updates.authorizationError) return 'login_required';
  if (!client.connected || entry.closing) return 'offline';
  if (health?.stalled) entry.reader?.wake();
  if (!health) return 'online';
  const recent = () => health.waiting || Date.now() - health.lastRequest < config.probeMs;
  if (recent()) return 'online';
  const redundant = Symbol('probe superseded by account activity');
  const check = () => {
    if (client.updates.authorizationError || entry.closing || !client.connected || recent()) throw redundant;
  };
  try {
    const send = () => client.invoke(new Api.updates.GetState(), undefined, telegramRpc);
    await (client.withDispatchCheck ? client.withDispatchCheck(check, send) : send());
    health.request();
  } catch (error) {
    if (error === redundant) {
      if (client.updates.authorizationError) return 'login_required';
      return client.connected && !entry.closing ? 'online' : 'offline';
    }
    if (authorizationLost(error)) return 'login_required';
    const failure = safeError(error);
    if (failure.code === 'RESOURCE_EXHAUSTED') {
      if (failure.retryAfterSeconds) health.wait(failure.retryAfterSeconds * 1000);
      return 'online';
    }
    if (failure.code !== 'UNAVAILABLE' && failure.code !== 'DEADLINE_EXCEEDED') return 'online';
    if (++health.probeFailures >= config.maxFailures) return 'offline';
  }
  return 'online';
}

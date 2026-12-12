import { createMembershipPublisher } from '../modules/sessions/infrastructure/membership-publisher.ts';
import { createMembershipReader } from '../modules/sessions/infrastructure/membership-reader.ts';

export { lockMembershipPublication } from '../modules/sessions/infrastructure/membership-publisher.ts';

export function createMembershipStore(pool, options) {
  return { ...createMembershipPublisher(pool, options), list: createMembershipReader(pool) };
}

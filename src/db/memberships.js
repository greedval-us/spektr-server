// @ts-check
import { applyMembershipSnapshot } from '../modules/targets/memberships.ts';
import { createMembershipPublisher } from '../modules/sessions/infrastructure/membership-publisher.ts';
import { createMembershipReader } from '../modules/sessions/infrastructure/membership-reader.ts';

export { lockMembershipPublication } from './membership-lock.ts';

/** @param {import('pg').Pool} pool @param {import('../modules/sessions/infrastructure/membership-publisher.ts').Notifications} [options] */
export function createMembershipStore(pool, options) {
  return { ...createMembershipPublisher(pool, applyMembershipSnapshot, options), list: createMembershipReader(pool) };
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { JoinCandidates } from '../src/modules/targets/domain/join-candidates.ts';

const account = (accountName, options) => ({
  accountName, acceptsJoins: true, atCapacity: false, restricted: false, paced: false, ...options,
});
const target = (status = 'pending', owner = null) => ({ id: '1', account: owner, status });

test('queue uses the load order unless a prior assignment is still eligible', () => {
  const candidates = new JoinCandidates([
    account('paused', { acceptsJoins: false }), account('busy', { paced: true }),
    account('free'), account('existing'),
  ]);
  assert.deepEqual(candidates.joinAccounts, ['free', 'existing']);
  assert.equal(candidates.canCheckNewTargets, true);
  assert.deepEqual(candidates.assign(target()), { id: '1', accountName: 'free', previousAccount: null, readOnly: false });
  assert.equal(candidates.assign(target('assigned', 'existing')).accountName, 'existing');
  assert.equal(candidates.assign(target('assigned', 'paused')).accountName, 'free');
  assert.equal(candidates.assign(target('assigned', 'offline')).accountName, 'free');
  assert.equal(candidates.assign(target('joining', 'offline')), null);
  assert.equal(candidates.assign(target('joining', 'existing')).accountName, 'existing');
});

test('approval checks stay with the original applicant even when all writers are paced', () => {
  const candidates = new JoinCandidates([
    account('full', { atCapacity: true }), account('restricted', { restricted: true }),
    account('reader', { acceptsJoins: false }), account('busy', { paced: true }),
  ]);
  assert.equal(candidates.canCheckNewTargets, false);
  assert.equal(candidates.assign(target()), null);
  assert.deepEqual(candidates.approvalAccounts, ['full', 'restricted', 'reader', 'busy']);
  for (const name of candidates.approvalAccounts) {
    assert.deepEqual(candidates.assign(target('awaiting_approval', name)),
      { id: '1', accountName: name, previousAccount: name, readOnly: true });
  }
  assert.equal(candidates.assign(target('awaiting_approval', null)), null);
  assert.equal(candidates.assign(target('awaiting_approval', 'offline')), null);
});

test('only a usable reader can inspect an unassigned target without a writer', () => {
  const blocked = [account('full', { atCapacity: true }), account('restricted', { restricted: true })];
  for (const rows of [[], blocked]) {
    const candidates = new JoinCandidates(rows);
    assert.equal(candidates.canCheckNewTargets, false);
    assert.equal(candidates.assign(target()), null);
  }
  const readers = new JoinCandidates([...blocked, account('paused', { acceptsJoins: false })]);
  assert.equal(readers.canCheckNewTargets, true);
  assert.deepEqual(readers.assign(target()), { id: '1', accountName: 'paused', previousAccount: null, readOnly: true });
});

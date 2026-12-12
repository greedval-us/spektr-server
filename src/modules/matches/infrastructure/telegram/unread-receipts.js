// @ts-check
import { Api, utils } from 'teleproto';
import { acknowledgeDiscussion } from './discussion-receipts.js';

/** @param {import('../../../../telegram/types.ts').Invoke} invoke @param {Api.TypeInputPeer} peer @param {number | undefined} topicId @param {number} maxId */
export async function acknowledgeHistory(invoke, peer, topicId, maxId) {
  if (topicId) {
    return acknowledgeDiscussion(invoke, { peer, msgId: topicId, readMaxId: maxId }, false);
  }
  const receipt = peer instanceof Api.InputPeerChannel
    ? new Api.channels.ReadHistory({ channel: utils.getInputChannel(peer), maxId })
    : new Api.messages.ReadHistory({ peer, maxId });
  if (await invoke(receipt) === false) throw new Error('Telegram did not acknowledge this page.');
}

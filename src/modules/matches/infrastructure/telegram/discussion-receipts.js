// @ts-check
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { Api } from 'teleproto';
import { rpcErrorName } from '../../../../telegram/group-errors.js';

const visitorRestrictions = new Set(['CHANNEL_PRIVATE', 'USER_NOT_PARTICIPANT', 'CHAT_FORBIDDEN']);

/** @param {unknown} error */
export function isVisitorRestriction(error) {
  return visitorRestrictions.has(rpcErrorName(error));
}

/** @param {unknown} error */
export function isMissingPost(error) {
  const name = rpcErrorName(error);
  return name === 'MSG_ID_INVALID' || name === 'TOPIC_ID_INVALID';
}

/** @param {Invoke} invoke @param {{peer:Api.TypeInputPeer, msgId:number, readMaxId:number}} receipt @param {boolean} [allowVisitorRestriction] */
export async function acknowledgeDiscussion(invoke, receipt, allowVisitorRestriction) {
  try {
    const read = await invoke(new Api.messages.ReadDiscussion(receipt));
    if (read === false) throw new Error('Telegram did not acknowledge the discussion thread.');
  } catch (error) {
    if (!allowVisitorRestriction || !isVisitorRestriction(error)) throw error;
  }
}

import { Api } from 'teleproto';

const visitorRestrictions = new Set(['CHANNEL_PRIVATE', 'USER_NOT_PARTICIPANT', 'CHAT_FORBIDDEN']);

export function isVisitorRestriction(error) {
  return visitorRestrictions.has(error?.errorMessage);
}

export function isMissingPost(error) {
  return error?.errorMessage === 'MSG_ID_INVALID' || error?.errorMessage === 'TOPIC_ID_INVALID';
}

export async function acknowledgeDiscussion(invoke, receipt, allowVisitorRestriction) {
  try {
    const read = await invoke(new Api.messages.ReadDiscussion(receipt));
    if (read === false) throw new Error('Telegram did not acknowledge the discussion thread.');
  } catch (error) {
    if (!allowVisitorRestriction || !isVisitorRestriction(error)) throw error;
  }
}

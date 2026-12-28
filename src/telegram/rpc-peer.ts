import { Api, utils } from 'teleproto';
import { isNegativeId } from '../validation.js';
import { rpcErrorName } from './group-errors.js';
import type { TelegramConnection } from './types.ts';

type PeerFailure = { chatId: string; stage: 'resolve' | 'membership' | 'read' };
const failures = new WeakMap<object, PeerFailure>();
export const rpcPeer = (error: unknown) => error instanceof Object ? failures.get(error) : undefined;

function inputFor(request: Api.AnyRequest) {
  // A vector failure cannot be attributed to any individual channel.
  if (request instanceof Api.channels.GetChannels) return request.id.length === 1 ? request.id[0] : undefined;
  if (request instanceof Api.channels.GetParticipant) {
    return request.participant instanceof Api.InputPeerSelf ? request.channel : undefined;
  }
  if (request instanceof Api.channels.GetFullChannel || request instanceof Api.channels.GetMessages ||
      request instanceof Api.updates.GetChannelDifference) return request.channel;
  if (request instanceof Api.messages.GetHistory || request instanceof Api.messages.GetDiscussionMessage ||
      request instanceof Api.messages.GetReplies || request instanceof Api.messages.GetForumTopics) return request.peer;
}

export function tagPeerFailure(client: Pick<TelegramConnection, 'entityCache'>, request: Api.AnyRequest, error: unknown) {
  if (!(error instanceof Object) || failures.has(error)) return;
  const input = inputFor(request);
  if (!(input instanceof Api.InputChannel || input instanceof Api.InputPeerChannel)) return;
  const chatId = utils.getPeerId(new Api.PeerChannel({ channelId: input.channelId }));
  if (!isNegativeId(chatId)) return;
  const stage = request instanceof Api.channels.GetChannels ? 'resolve' :
    request instanceof Api.channels.GetParticipant || request instanceof Api.channels.GetFullChannel ? 'membership' : 'read';
  failures.set(error, { chatId, stage });
  if (rpcErrorName(error) !== 'CHANNEL_INVALID' || !client.entityCache?.has(chatId)) return;
  // Never drop a newer peer learned while the failed request was queued.
  const current = client.entityCache.get(chatId);
  if (current instanceof Api.InputPeerChannel && utils.getPeerId(current) === chatId &&
      String(current.accessHash) === String(input.accessHash)) client.entityCache.delete(chatId);
}

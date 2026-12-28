// @ts-check
/** @import { StoredItem, StoredPage, Labels } from './feed-rows.ts' */
/** @import { MatchFeedRequest } from '../../../../../.cache/grpc/spektr/v1/MatchFeedRequest.js' */
import { createHash } from 'node:crypto';
import { matchKinds } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { discussionLinks, telegramPost } from '../../domain/telegram-links.ts';

// The SQL revision can change on every capture. Only a change to the sorted
// visible names should invalidate clients. PostgreSQL text cannot contain NUL.
/** @param {readonly string[]} labels */
function labelsVersion(labels) {
  const hash = createHash('sha256');
  for (const name of labels) hash.update(name).update('\0');
  return hash.digest('base64url');
}

/** @param {StoredItem} row */
function messageChatKind({ kind, chatKind, sourceKind }) {
  // For comments the membership join describes the parent channel, not the chat.
  if (kind !== matchKinds.message) return;
  if (chatKind === 'channel' || chatKind === 'group' || chatKind === 'supergroup' || chatKind === 'user') return chatKind;
  if (sourceKind === 'channel' || sourceKind === 'group') return sourceKind;
}

/** @param {StoredItem} row */
function feedItem(row) {
  const { author, avatarSession, avatarSender, chatId, messageId, chatKind, sourceUsername, sourceKind, discussion,
    sentAt, detectedAt, viewed, ...item } = row;
  const peerKind = messageChatKind(row);
  let postUrl = '';
  let commentUrl = '';
  if (item.kind === matchKinds.comment) {
    ({ postUrl, commentUrl } = discussionLinks(discussion, chatId, messageId, sourceUsername));
  } else if (['channel', 'supergroup', 'channel_or_supergroup'].includes(chatKind ?? '') || sourceKind === 'channel' || sourceUsername) {
    postUrl = telegramPost(chatId, messageId, sourceUsername);
  }
  return {
    ...item, ...(peerKind && { chatKind: peerKind }),
    ...(avatarSession && { avatarSession }), ...(avatarSession && avatarSender && { avatarSender }),
    ...(author && { author: { ...author, senderId: avatarSender || '', messageId } }),
    detectedAt: detectedAt ? new Date(detectedAt).toISOString() : '', ...(viewed != null && { viewed }),
    sentAt: new Date(sentAt).toISOString(), postUrl, commentUrl,
  };
}

/** @param {StoredPage} page @param {Labels | undefined} previous @returns {Labels} */
export function resolveLabels(page, previous) {
  // Resolve against the version passed to SQL, even if another request replaced the cache.
  const collections = page.collections ?? previous?.collections;
  if (!collections) throw failure('INTERNAL');
  const version = page.collections || !previous ? labelsVersion(collections) : previous.labelsVersion;
  return { version: page.version, collections, indexed: page.indexed, labelsVersion: version };
}

/** @param {StoredPage} page @param {Labels} labels @param {MatchFeedRequest} request */
export function feedPage(page, { collections: labels, labelsVersion: version }, request) {
  if (page.has_more && !page.items.length) throw failure('OUT_OF_RANGE');
  const items = page.items.map(feedItem);
  const collections = request.knownCollectionsVersion === version ? [] : labels;
  return { items, nextBeforeId: page.has_more ? itemCursor(items.at(-1)) ?? '' : '', collections,
    ...(request.knownCollectionsVersion !== undefined && { collectionsVersion: version }) };
}

/** @param {{ id?: string, sortKey?: string } | undefined} item */
export function itemCursor(item) {
  return item?.sortKey === undefined ? item?.id : JSON.stringify([item.id, item.sortKey]);
}

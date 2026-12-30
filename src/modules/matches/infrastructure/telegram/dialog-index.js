// @ts-check
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { Api, helpers, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { discussionHead } from './discussion-post.ts';

/** @typedef {Api.messages.Dialogs | Api.messages.DialogsSlice} DialogPage */
/** @typedef {Map<string, Api.TypeChat | Api.User>} DialogEntities */
/** @typedef {{ offsetPeer: Api.TypeInputPeer, offsetId: number, offsetDate: number }} DialogCursor */

/** @param {Api.TypeMessage | undefined} message */
export function messageDate(message) {
  return message && 'date' in message ? message.date ?? 0 : 0;
}

/** @param {DialogPage} page */
function dialogEntities(page) {
  /** @type {DialogEntities} */
  const entities = new Map();
  for (const chat of page.chats) entities.set(utils.getPeerId(chat), chat);
  for (const user of page.users) {
    if (user instanceof Api.User) entities.set(utils.getPeerId(user), user);
  }
  return entities;
}

// Deleted users and minimal entities may not provide a usable pagination peer.
/** @param {DialogPage} page @param {DialogEntities} entities */
function nextOffset(page, entities) {
  for (let i = page.dialogs.length - 1; i >= 0; i--) {
    const dialog = page.dialogs[i];
    if (!(dialog instanceof Api.Dialog) || dialog.pinned) continue;
    const peerId = utils.getPeerId(dialog.peer);
    const entity = entities.get(peerId);
    if (!entity) continue;
    let offsetPeer;
    try {
      offsetPeer = utils.getInputPeer(entity);
    } catch {
      continue;
    }
    const offsetId = dialog.topMessage;
    const message = page.messages.find(m => m.id === offsetId && m.peerId && utils.getPeerId(m.peerId) === peerId);
    return { key: peerId + ':' + offsetId, cursor: { offsetPeer, offsetId, offsetDate: messageDate(message) } };
  }
}

class DialogPagination {
  /** @type {DialogCursor} */
  cursor = { offsetPeer: new Api.InputPeerEmpty(), offsetId: 0, offsetDate: 0 };
  excludePinned = false;
  #total = 0;
  #unchangedPages = 0;
  stalled = false;
  /** @type {Map<string, {dialog: Api.Dialog, entity: Api.TypeChat | Api.User | undefined, topDate: number, head: ReturnType<typeof discussionHead>, skipThread: boolean}>} */
  rows = new Map();
  /** @type {Set<string>} */
  #offsets = new Set();

  /** @param {DialogPage} page */
  accept(page) {
    const previousSize = this.rows.size;
    const entities = dialogEntities(page);
    /** @type {Map<string, Api.TypeMessage>} */
    const messages = new Map();
    for (const m of page.messages) {
      if (m.peerId) messages.set(utils.getPeerId(m.peerId) + ':' + m.id, m);
    }
    for (const dialog of page.dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      const id = utils.getPeerId(dialog.peer);
      const previous = this.rows.get(id);
      if (!previous || dialog.topMessage >= previous.dialog.topMessage) {
        const top = messages.get(id + ':' + dialog.topMessage);
        this.rows.set(id, { dialog, entity: entities.get(id) ?? previous?.entity,
          topDate: messageDate(top), head: discussionHead(top),
          // The latest dialog entry can be a service message or a post
          // without a thread. This says nothing about earlier publications.
          skipThread: !!top && (!(top instanceof Api.Message) || !top.post || !top.replies?.comments) });
      }
    }
    if (!(page instanceof Api.messages.DialogsSlice)) return false;
    // Pages can overlap. A smaller count after excluding pins is not a new total.
    this.#total = Math.max(this.#total, page.count);
    if (this.#total > 0 && this.rows.size === this.#total) return false;
    // A busy peer can keep changing topMessage without moving past this page.
    // Allow overlap (especially when dropping pins), then yield for a fresh sweep.
    this.#unchangedPages = this.rows.size === previousSize ? this.#unchangedPages + 1 : 0;
    const next = nextOffset(page, entities);
    if (next) {
      if (this.#offsets.has(next.key) || this.#unchangedPages >= 3) {
        this.stalled = true;
        return false;
      }
      this.#offsets.add(next.key);
      this.cursor = next.cursor;
    } else if (this.excludePinned) {
      // The server reports more rows but none can supply a usable cursor.
      this.stalled = true;
      return false;
    }
    // A pinned-only first page needs a second request from the beginning.
    this.excludePinned = true;
    return true;
  }
}

/** @param {Invoke} invoke @param {number} firstLimit */
export async function readDialogIndex(invoke, firstLimit) {
  const pagination = new DialogPagination();
  let limit = firstLimit;
  while (true) {
    // Omitting folderId includes the main list and the archive.
    const page = await invoke(new Api.messages.GetDialogs({
      ...pagination.cursor, excludePinned: pagination.excludePinned, limit, hash: helpers.returnBigInt(0),
    }));
    if (!('dialogs' in page) || !page.dialogs.length || !pagination.accept(page)) return pagination;
    limit = unreadSchedule.pageSize;
  }
}

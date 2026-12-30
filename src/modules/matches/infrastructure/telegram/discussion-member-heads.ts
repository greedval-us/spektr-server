import { Api, utils } from 'teleproto';
import { isVisitorRestriction } from './discussion-receipts.js';
import type { Invoke } from '../../../../telegram/types.ts';
import type { DiscussionSweep } from './types.ts';
import type { unreadDialogs } from './unread-dialogs.js';

type Dialogs = Awaited<ReturnType<typeof unreadDialogs>>;
type Pair = { channelId: string; groupId: string; peer: Api.TypeInputPeer; valid: () => boolean };

// Recheck a stale GetDialogs index in one request. The dialog's last ID
// wakes a normal read, never acknowledges a message or a thread.
export class MemberHeads {
  #offset = 0;

  async changed(dialogs: Pick<Dialogs,'readable'|'tops'|'stalled'>, sweep: DiscussionSweep,
    enabled: (channel: string, group: string) => boolean, invoke: (valid: () => boolean) => Invoke) {
    const pairs: Pair[] = [];
    if (dialogs.stalled) return [];
    for (const [channelId, entry] of sweep.links) {
      const { groupId, group, protectedChat } = entry.linked;
      const peer = dialogs.readable.get(groupId);
      const source = dialogs.readable.get(channelId);
      if (!(source instanceof Api.Channel) || !source.broadcast || !source.hasLink || source.left ||
          source.min || source.noforwards || source.bannedRights?.viewMessages || source.accessHash == null) continue;
      if (!group || group.left || group.min || protectedChat || group.noforwards || group.bannedRights?.viewMessages ||
          entry.expires <= performance.now() || !dialogs.readable.has(channelId) || !dialogs.tops.has(groupId) ||
          !(peer instanceof Api.Channel) || !peer.megagroup || peer.left || peer.min || peer.noforwards ||
          peer.accessHash == null || peer.bannedRights?.viewMessages || !enabled(channelId,groupId)) continue;
      pairs.push({ channelId, groupId, peer: utils.getInputPeer(peer),
        valid: () => sweep.links.get(channelId) === entry && entry.expires > performance.now() &&
          dialogs.readable.get(groupId) === peer && dialogs.readable.get(channelId) === source && enabled(channelId, groupId) });
    }
    if (pairs.length < 2) return [];
    const start = this.#offset % pairs.length;
    const batch = [...pairs.slice(start), ...pairs.slice(0,start)].slice(0,32);
    this.#offset = (start + batch.length) % pairs.length;
    const valid = () => batch.every(p => p.valid());
    let response;
    try {
      response = await invoke(valid)(new Api.messages.GetPeerDialogs({peers:batch.map(p => p.peer)}));
    } catch (error) {
      if (isVisitorRestriction(error)) return [];
      throw error;
    }
    if (!valid()) return [];
    const tops = new Map(response.dialogs.filter(d => d instanceof Api.Dialog).map(d => [utils.getPeerId(d.peer),d.topMessage]));
    return batch.filter(p => (tops.get(p.groupId) ?? 0) > dialogs.tops.get(p.groupId)!).map(p => p.channelId);
  }
}

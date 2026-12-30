// Aggregates only. Message IDs, post ages, traffic and RTTs are synthetic.
// [dialogs, guest discussions, multi-root discussions] per account, deliberately left unbalanced.
import assert from 'node:assert/strict';
import { Api, utils } from 'teleproto';

export const multiThreadReaders = [[79,55,15],[76,54,12],[89,54,13],[90,53,13],[81,49,14],[82,49,13],[85,48,16],
  [38,19,2],[39,19,3],[37,18,2],[34,17,1],[33,16,0],[32,14,5]];

export const multiThreadDuration = 52 * 60_000;
export const multiThreadEpoch = 6 * 86400;

// Spread the 109 multi-root discussions and 76 unavailable
// top posts across the entire inventory. Telegram can still return group history.
export function multiThreadDiscussion(source, index, multiple, stats) {
  const rank = multiple ? (stats.multi++ * 47 % 109) : 109 + (stats.single++ * 137 % 356);
  const unavailable = (index * 193 % 465) < 76;
  const branches = rank < 35 ? 6 : rank < 43 ? 3 : rank < 109 ? 2 : 1;
  const latest = unavailable ? 8 : 9;
  const roots = new Map();
  const fromId = utils.getPeer(source.entity);
  for (let n = 0; n < branches; n++) {
    const post = latest - n;
    const date = multiThreadEpoch - n * 86400 - (unavailable ? 3600 : 0);
    roots.set(post, new Api.Message({peerId:source.peerId, fromId, id:50+post, date, message:'root',
      fwdFrom:new Api.MessageFwdHeader({date,fromId,channelPost:post,savedFromPeer:fromId,savedFromMsgId:post})}));
  }
  function lookup(post, method) {
    if (post === 9 && unavailable) {
      stats.invalid[method]++;
      throw Object.assign(new Error('MSG_ID_INVALID'), {code:400, errorMessage:'MSG_ID_INVALID'});
    }
    assert.ok(roots.has(post), 'unexpected thread');
    return roots.get(post);
  }
  return {
    rank, roots, lookup, posts:[], ordinary:new Set(),
    previous:[...roots].map(([postId,root]) => ({postId,rootId:root.id,postDate:root.date})),
    byRoot:new Map([...roots.values()].map(root=>[root.id,root])),
    postAt(i) { return this.posts[i] ?? latest - (i % branches); },
    dialogPost() {
      // Counters belong to the latest post only. Replies to older posts
      // and unrelated group messages must not change this signal.
      let replies=0, maxId;
      for (let i=0; i<source.count; i++) {
        if (this.ordinary.has(i) || this.postAt(i)!==9) continue;
        replies++;
        maxId=source.idAt(i);
      }
      return new Api.Message({id:9,peerId:fromId,date:multiThreadEpoch,post:true,message:'post',
        ...(!unavailable && {replies:new Api.MessageReplies({comments:true,channelId:source.group.id,replies,maxId})})});
    },
  };
}

// Only a subset of discussions produces matches. The server still reads
// ordinary group messages. Assume one unrelated message every five minutes.
export function multiThreadTraffic(source, index, burst) {
  if (!source.fixture) return [{at:burst ? 0 : (index * 977 % (multiThreadDuration/1000)) * 1000, count:1 + index % 7}];
  const {rank, roots} = source.fixture;
  const times = [];
  for (let at=(index*1237%300)*1000;at<multiThreadDuration;at+=300000) times.push({at,count:1});
  if (rank >= 120) return times;
  // 377 post threads across 120 active discussions, with median 1, P95 12 and maximum 56.
  let offset = rank < 35 ? rank*6 : rank < 43 ? 210+(rank-35)*3 : rank < 109 ? 234+(rank-43)*2 : 366+rank-109;
  for (const post of roots.keys()) {
    const key = offset++ * 73 % 377;
    const volume = key < 190 ? 1 : key < 300 ? 2 + key % 3 : key < 358 ? 5 + key % 7 :
      key < 370 ? 12 : key === 376 ? 56 : 13 + key % 13;
    const waves = Math.ceil(volume / 4);
    for (let n = 0; n < waves; n++) {
      const at = burst ? 0 : Math.floor((n + (key * 977 % 1800) / 1800) * multiThreadDuration / waves / 1000) * 1000;
      times.push({at, count:Math.min(4,volume-n*4), post});
    }
  }
  return times;
}

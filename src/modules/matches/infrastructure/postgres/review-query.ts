import type { ReviewFilter } from '../../../../../.cache/grpc/spektr/v1/ReviewFilter.js';
import { isNegativeId, isPositiveId } from '../../../../contracts/validation.js';
import { failure } from '../../../../errors.js';
import { statuses } from '../../domain/review.ts';

function validDay(value: string) {
  if (!value) return true;
  const stamp = Date.parse(value);
  return /^[1-9]\d{3}-\d\d-\d\d$/.test(value) && Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(value);
}

export function reviewFilter(input: ReviewFilter) {
  const { account = '', source = '', start = '', end = '', status = '', tag = '', favorites = false,
    grouping = '', thread = '', senderId = '' } = input;
  if (senderId !== '' && !isPositiveId(senderId) && !isNegativeId(senderId)) throw failure('INVALID_ARGUMENT');
  if (![account, source, tag, thread].every(value => value.length <= 120 && !value.includes('\0')) ||
      !validDay(start) || !validDay(end) || (start && end && start > end) ||
      (status && !statuses.has(status)) || !['', 'copies', 'post'].includes(grouping)) throw failure('INVALID_ARGUMENT');
  return { account, source, start, end, status, tag, favorites, grouping, thread, senderId };
}

const thread = (alias: string) => `coalesce(${alias}.message_details#>>'{discussion,channelId}' || ':' ||
  (${alias}.message_details#>>'{discussion,postId}'), ${alias}.chat_id::text || ':' || ${alias}.message_id::text)`;

export function reviewQuery(index: number, grouping: string) {
  const filter = '$' + index + '::jsonb';
  const field = (name: string) => '(' + filter + "->>'" + name + "')";
  const lower = (value: string) => `lower((${value}) COLLATE pg_catalog.pg_c_utf8)`;
  const source = lower(field('source'));
  const conditions = `
    AND (${field('senderId')}='' OR coalesce(c.message_details#>>'{sender,id}', c.sender_id::text)=${field('senderId')})
    AND (${field('account')}='' OR c.account=${field('account')})
    AND (${field('source')}='' OR c.chat_id::text=${field('source')} OR
      c.message_details#>>'{discussion,channelId}'=${field('source')} OR
      strpos(${lower("c.message_details#>>'{chat,title}'")}, ${source})>0 OR
      strpos(${lower("'@' || (c.message_details#>>'{chat,username}')")}, ${source})>0)
    AND (${field('thread')}='' OR ${thread('c')}=${field('thread')})
    AND (${field('start')}='' OR c.sent_at >= nullif(${field('start')},'')::date::timestamp AT TIME ZONE 'UTC')
    AND (${field('end')}='' OR c.sent_at < (nullif(${field('end')},'')::date+1)::timestamp AT TIME ZONE 'UTC')
    AND (${field('status')}='' OR coalesce(w.status,'new')=${field('status')})
    AND (${field('tag')}='' OR ${lower('w.tag')}=${lower(field('tag'))})
    AND (${field('favorites')}='false' OR w.favorite)`;
  const key = grouping === 'post' ? thread('s') : "s.chat_id::text || ':' || s.message_id::text";
  const grouped = `SELECT max(s.id) AS id, count(*)::int AS copies,
    string_agg(DISTINCT s.account, ', ' ORDER BY s.account) AS accounts`;
  return {
    conditions, grouped, key,
    fields: `'review', json_build_object('entry', json_build_object('id',p.id::text,
      'revision',coalesce(w.revision,0)::text,'status',coalesce(w.status,'new'),'tag',coalesce(w.tag,''),
      'note',coalesce(w.note,''),'favorite',coalesce(w.favorite,false)),
      'previousMatch',p.message_details ? 'unmatchedEdit',
      'editedAt',coalesce(p.message_details->>'unmatchedEdit',p.message_details->>'editedAt',''), 'original', coalesce(o.body,''),
      'thread',${thread('p')}, 'sourceId',p.chat_id::text,
      'copies',${grouping ? 'g.copies' : '1'},'accounts',${grouping ? 'g.accounts' : 'p.account'}),`,
    joins: `LEFT JOIN match_reviews w ON w.capture_id=p.id AND w.viewer=$7
      LEFT JOIN match_originals o ON o.capture_id=p.id ${grouping ? 'JOIN grouped g ON g.id=p.id' : ''}`,
  };
}

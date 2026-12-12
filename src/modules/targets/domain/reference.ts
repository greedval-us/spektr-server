import type { ParsedReference } from './target.ts';
import { maxReferenceCodeUnits } from '../../../contracts/limits.js';
import { isPublicUsername } from '../../../contracts/telegram.js';

const inviteHash = /^[a-z0-9_-]{1,128}$/i;
const numericReference = /^[\d-]+$/;
const webLink = /^(?:https?:\/\/)?(?:t\.me|telegram\.(?:me|dog))\/([^?#]+?)\/?(\?[^#]*)?(?:#.*)?$/i;
const joinLink = /^tg:(?:\/\/)?join\?([^#]+)(?:#.*)?$/i;

function invalidReference() {
  return Object.assign(new Error('Invalid Telegram group reference.'), { code: 'INVALID_ARGUMENT' });
}

function username(value: string): ParsedReference {
  if (!isPublicUsername(value)) throw invalidReference();
  return { kind: 'username', value: value.toLowerCase() };
}

function invite(value: string, explicit = false): ParsedReference {
  // Telegram also uses t.me/+number for phone contacts. Numeric peer IDs
  // and MTProto access hashes cannot be imported as group invitations.
  if (!inviteHash.test(value) || (!explicit && numericReference.test(value))) throw invalidReference();
  return { kind: 'invite_hash', value };
}

export function formatInviteLink(hash: string) {
  return (numericReference.test(hash) ? 'https://t.me/joinchat/' : 'https://t.me/+') + hash;
}

export function parseTargetReference(reference: unknown): ParsedReference {
  if (typeof reference !== 'string' || reference.length > maxReferenceCodeUnits) throw invalidReference();
  const text = reference.trim();
  if (!text || /\s/.test(text)) throw invalidReference();
  if (text.startsWith('@')) return username(text.slice(1));
  if (text.startsWith('+')) return invite(text.slice(1));

  const web = webLink.exec(text);
  if (web) {
    const [, path = '', query] = web;
    if (path.startsWith('+')) return invite(path.slice(1));
    if (path.startsWith('joinchat/')) return invite(path.slice('joinchat/'.length), true);
    if (path === 'joinchat' || query) throw invalidReference();
    return username(path);
  }

  const app = joinLink.exec(text);
  if (app) {
    const params = new URLSearchParams(app[1] ?? '');
    if (params.size !== 1 || !params.has('invite')) throw invalidReference();
    return invite(params.get('invite') ?? '', true);
  }

  return invite(text);
}

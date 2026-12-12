import { failure } from '../../../errors.js';
import { positiveId } from '../../../request-validation.js';
import { isRulePriority } from '../../../validation.js';
import { phraseKey } from '../domain/index.js';

/** @param {unknown} id @returns {string | null} */
export function optionalId(id) {
  return id === undefined || id === '' ? null : positiveId(id);
}

function text(value) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) throw failure('INVALID_ARGUMENT');
  return value;
}

export function catalogName(value) {
  const trimmed = text(value).trim().normalize('NFC');
  if (!trimmed) throw failure('INVALID_ARGUMENT');
  return trimmed;
}

export function requireKind(kind) {
  if (kind !== 'phrase' && kind !== 'sender') throw failure('INVALID_ARGUMENT');
}

export function saveId(id, version) {
  const existing = optionalId(id);
  if (!existing && version !== undefined && version !== '') throw failure('INVALID_ARGUMENT');
  return existing;
}

export function prepareRule({ id, version, kind, value, priority = 0, comment = '', collectionId }) {
  requireKind(kind);
  const existing = saveId(id, version);
  if (!isRulePriority(priority)) throw failure('INVALID_ARGUMENT');
  const normalized = kind === 'phrase' ? catalogName(value) : positiveId(value);
  return {
    id: existing, kind, value: normalized, key: kind === 'phrase' ? phraseKey(normalized) : null,
    priority, comment: text(comment), collectionId: optionalId(collectionId),
  };
}

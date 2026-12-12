// @ts-check
import { isCatalogText, canonicalName } from '../../../contracts/text.js';
import { failure } from '../../../errors.js';
import { positiveId } from '../../../request-validation.js';
import { isRulePriority } from '../../../validation.js';
import { phraseKey } from '../domain/index.js';

/** @param {unknown} id @returns {string | null} */
export function optionalId(id) {
  return id === undefined || id === '' ? null : positiveId(id);
}

/** @param {unknown} value */
function text(value) {
  if (!isCatalogText(value)) throw failure('INVALID_ARGUMENT');
  return value;
}

/** @param {unknown} value */
export function catalogName(value) {
  const trimmed = canonicalName(text(value));
  if (!trimmed) throw failure('INVALID_ARGUMENT');
  return trimmed;
}

/** @param {unknown} kind @returns {asserts kind is 'phrase' | 'sender'} */
export function requireKind(kind) {
  if (kind !== 'phrase' && kind !== 'sender') throw failure('INVALID_ARGUMENT');
}

/** @param {unknown} id @param {unknown} version */
export function saveId(id, version) {
  const existing = optionalId(id);
  if (!existing && version !== undefined && version !== '') throw failure('INVALID_ARGUMENT');
  return existing;
}

/**
 * @param {{ id?: string, version?: string, kind?: string, value?: string, priority?: number,
 *   comment?: string, collectionId?: string }} input
 */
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

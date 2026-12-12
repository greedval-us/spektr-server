const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** @param {string} text */
export function phraseKey(text) {
  return text.normalize('NFC').toLowerCase().normalize('NFC');
}

// A folded grapheme may be longer (İ) or shorter (е + ◌̈) than the original.
/** @param {string} text */
export function originalOffsets(text) {
  const starts = [];
  const ends = [];
  for (const { segment, index } of graphemes.segment(text)) {
    const key = phraseKey(segment);
    const positional = key.length === segment.length && key === segment.toLowerCase();
    for (let i = 0; i < key.length; i++) {
      starts.push(positional ? index + i : index);
      ends.push(positional ? index + i + 1 : index + segment.length);
    }
  }
  return { starts, ends };
}

const minimumStemLength = 4;
const boundary = String.raw`[\p{L}\p{N}\p{M}_]`;
const words = new RegExp(`(?<!${boundary})[а-яё]{${minimumStemLength},}(?!${boundary})`, 'gu');

/** @param {string} key */
export function russianStem(key) {
  if (!/^[а-яё]+$/u.test(key)) return null;
  const stem = key.replace(/[аяоеьй]$/u, '');
  return stem.length >= minimumStemLength ? stem : null;
}

/** @param {string} body */
export function russianWords(body) {
  return body.matchAll(words);
}

/** @param {unknown} value @returns {value is string} */
export function isCatalogText(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
}

/** @param {string} value */
export function canonicalName(value) {
  return value.trim().normalize('NFC');
}

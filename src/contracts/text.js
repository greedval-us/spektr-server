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

/** @param {unknown} value @returns {value is string} */
export function isCatalogText(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
}

/** @param {string} value */
export function canonicalName(value) {
  return value.trim().normalize('NFC');
}

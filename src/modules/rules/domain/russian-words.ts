const minimumStemLength = 4;
const boundary = String.raw`[\p{L}\p{N}\p{M}_]`;
const words = new RegExp(`(?<!${boundary})[а-яё]{${minimumStemLength},}(?!${boundary})`, 'gu');

export function russianStem(key: string) {
  if (!/^[а-яё]+$/u.test(key)) return null;
  const stem = key.replace(/[аяоеьй]$/u, '');
  return stem.length >= minimumStemLength ? stem : null;
}

export function russianWords(body: string) {
  return body.matchAll(words);
}

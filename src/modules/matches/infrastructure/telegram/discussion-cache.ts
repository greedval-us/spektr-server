// Map order is the age of the last update. Refreshing an existing key moves it to the end.
export function remember<T>(entries: Map<string, T>, key: string, value: T, limit: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size <= limit) return;
  const oldest = entries.keys().next();
  if (!oldest.done) entries.delete(oldest.value);
}

// Dialog activity changes page order, and the previous cursor may no longer
// be present. Compare numeric Telegram IDs once per item before rotating.
export function rotateChats<T>(items: Iterable<T>, after: string | null, idOf: (item: T) => string): T[] {
  const ordered = Array.from(items, item => ({ item, id: BigInt(idOf(item)) }));
  ordered.sort((a, b) => a.id > b.id ? -1 : a.id < b.id ? 1 : 0);
  const cursor = BigInt(after ?? 0);
  const start = ordered.findIndex(row => row.id < cursor);
  const queue = start > 0 ? ordered.slice(start).concat(ordered.slice(0, start)) : ordered;
  return queue.map(row => row.item);
}

export function decimal(value) {
  // Teleproto decodes TL longs as BigInteger. IDs and file sizes must keep their precision.
  return value == null ? null : String(value);
}

export function tlType(className, prefix) {
  if (!className?.startsWith(prefix)) return null;
  const type = className.slice(prefix.length);
  return type ? type[0].toLowerCase() + type.slice(1) : null;
}

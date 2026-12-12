/** @param {unknown} value */
export function decimal(value) {
  // Teleproto decodes TL longs as BigInteger. IDs and file sizes must keep their precision.
  return value == null ? null : String(value);
}

/** @param {string | undefined | null} className @param {string} prefix */
export function tlType(className, prefix) {
  if (!className?.startsWith(prefix)) return null;
  const type = className.slice(prefix.length);
  return type ? type.charAt(0).toLowerCase() + type.slice(1) : null;
}

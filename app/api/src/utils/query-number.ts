/** A whole number from the address, or `otherwise` when it is missing or isn't one. Each route keeps its own least and most. */
export function queryNumber<T>(url: URL, name: string, otherwise: T): number | T {
  const text = url.searchParams.get(name)?.trim();
  const n = text ? Number(text) : NaN;
  if (!Number.isInteger(n)) return otherwise;
  // SQLite refuses a LIMIT or OFFSET too big for its own integers.
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(Number.MIN_SAFE_INTEGER, n));
}

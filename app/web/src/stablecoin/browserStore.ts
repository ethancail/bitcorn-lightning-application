// localStorage for the rail's own notes (pendingStore.ts, unclearTries.ts). When
// the browser has no room, or doesn't allow it, the value is kept in memory, so
// the page still remembers for as long as it is open.

const memory = new Map<string, string>();

export function load(key: string): string | null {
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    memory.delete(key);
  } catch {
    memory.set(key, value);
  }
}

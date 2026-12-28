// Which pages may ask this window for anything: the same rule as the node API's
// isPrivateOrigin (app/api/src/index.ts), written for a browser (no node:net).

function ipv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

export function isPrivateOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  // An origin and nothing more; "null" (sandboxed or file pages) does not parse.
  if (url.origin !== origin || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
  const host = url.hostname;
  if (host === "localhost" || host.endsWith(".local")) return true;
  if (host.startsWith("[")) {
    // URL has already normalised it: ::1, or a first group fc00 to fdff.
    return host === "[::1]" || /^\[f[cd][0-9a-f]{2}:/.test(host);
  }
  const ip = ipv4(host);
  if (!ip) return false;
  const [a, b] = ip;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) // Tailscale
  );
}

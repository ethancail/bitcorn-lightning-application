// Is an address on the US Treasury's (OFAC's) list of blocked persons? The same source
// and the same rules as the app's own check (app/api/src/stablecoin/sanctions.ts,
// Ethan's R-100): OFAC's own file, only a complete one replaces the last good copy, and
// after 7 days without a good read the answer is "can't check", never "fine".
export const OFAC_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredList { addresses: string[]; checkedAt: number }
export type Screened = "clear" | "recipient_listed" | "own_wallet_listed" | "list_unavailable";

export function screen(list: StoredList | null, now: number, own: string, recipient: string | null): Screened {
  const age = list ? now - list.checkedAt : -1;
  if (!list || age < 0 || age > MAX_AGE_MS) return "list_unavailable";
  if (list.addresses.includes(own.toLowerCase())) return "own_wallet_listed";
  if (recipient && list.addresses.includes(recipient.toLowerCase())) return "recipient_listed";
  return "clear";
}

/** Longer than anything matched below, so nothing is lost between two pieces. */
const CARRY = 128;

/** Every 0x address in OFAC's file, in small letters. Throws unless the file is complete. */
export async function readSdnFile(chunks: AsyncIterable<Uint8Array>): Promise<string[]> {
  const decoder = new TextDecoder();
  const addresses = new Set<string>();
  let expected: number | null = null;
  let entries = 0;
  let carry = "";
  for await (const chunk of chunks) {
    const text = carry + decoder.decode(chunk, { stream: true });
    const count: RegExpExecArray | null = expected === null ? /<Record_Count>\s*(\d+)\s*<\/Record_Count>/.exec(text) : null;
    if (count) expected = Number(count[1]);
    for (const m of text.matchAll(/0x[0-9a-f]{40}/gi)) addresses.add(m[0].toLowerCase());
    for (const m of text.matchAll(/<\/sdnEntry>/g)) if (m.index + m[0].length > carry.length) entries++;
    carry = text.slice(-CARRY);
  }
  if (expected === null || entries !== expected) throw new Error(`the file has ${entries} entries but says ${expected ?? "nothing"}`);
  if (addresses.size === 0) throw new Error("no 0x addresses in the file");
  return [...addresses].sort();
}

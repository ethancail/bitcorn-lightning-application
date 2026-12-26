// A name a member gives to an address: what it may be made of, and when two are the same name to the eye. The member's node keeps the names, and
// anything on the farm's network can change them there. So this window compares the name with what it remembers itself (`recall` in money.ts).
// The app's API and page have a copy of this file (README.md); this is the source.

export const NAME_MAX = 40;

/**
 * The name as it is kept and shown, or null when it can't be one. Plain letters, accents included, numbers and a few signs: with every alphabet
 * allowed, two names could look the same and be different. Nowhere in it something that reads as an address (0x90F7, or Ox90F7 with a letter O):
 * that could be the right one, over the wrong one. "Oxford" and "10x20 Storage" are names.
 */
export function cleanName(typed: string): string | null {
  const name = typed.normalize("NFKC").replace(/[\u2018\u2019\u02bc\u0060\u00b4]/g, "'").replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ").trim();
  const plain = name.normalize("NFD").replace(/\p{M}/gu, "");
  if (name.length > NAME_MAX || /\p{M}/u.test(name) || /^0x|(?<!\d)0x[a-z0-9]|(?<![a-z0-9])ox[a-z0-9]*\d/i.test(plain)) return null;
  return /^[A-Za-z0-9 .,'&()/#+-]+$/.test(plain) && /[A-Za-z0-9]/.test(plain) ? name : null;
}
/** Already as it is kept. */
export const isName = (x: unknown): x is string => typeof x === "string" && cleanName(x) === x;

/** What is left of a name when capitals, accents, spaces, signs and letters that look alike no longer count. */
export const nameKey = (name: string): string =>
  name.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/[1i]/g, "l").replace(/0/g, "o").replace(/rn/g, "m").replace(/vv/g, "w").replace(/cl/g, "d");
export const sameName = (a: string, b: string): boolean => nameKey(a) === nameKey(b);

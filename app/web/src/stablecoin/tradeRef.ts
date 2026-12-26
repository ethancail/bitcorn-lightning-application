// One payment, one reference: new for each payment a member means to make, and
// used again only when the wallet is asked again for that same one
// (unclearTries.ts; its second half, when the note has changed). Two payments with
// the same note, or none, used to share it, and couldn't be told apart on the chain.
//
// With a note, the first half is still the note's own code (the start of its
// keccak256), so whoever knows the words can check them against the payment. The
// words themselves are kept only in this browser, while it isn't known whether the
// payment went (unclearTries.ts). The rest is random.
//
// crypto.getRandomValues, because this page is plain HTTP and browsers keep
// randomUUID and crypto.subtle for secure pages (wagmi.ts).

import { keccak256, toBytes, type Hex } from "viem";

export function newTradeRef(note = ""): Hex {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  const words = note.trim();
  return words ? `0x${keccak256(toBytes(words)).slice(2, 34)}${random.slice(32)}` : `0x${random}`;
}

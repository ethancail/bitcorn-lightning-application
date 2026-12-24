// guards: money, integrity, consent-text
// catches: two payments sharing a reference; a second try for a payment that may
// have gone getting a new one, so it passes for another payment; and a try that
// surely didn't go wiping out an earlier one that may have.

import { beforeEach, expect, it } from "vitest";
import {
  forgetListed, refFor, stoppedWaiting, tryAsked, tryEnded, tryToLookFor, unclearTries, type TryEnd,
} from "./unclearTries";

const ME = "02" + "a".repeat(64);
const PAY = { recipient: "0x" + "Ab".repeat(20), amountUnits: 100_000_000n, note: "Invoice 1042" };

/** The wallet is asked; `end` undefined: the page never hears how it ended. */
function attempt(p = PAY, end?: TryEnd) {
  const ref = refFor(ME, p);
  tryAsked(ME, ref, p);
  if (end) tryEnded(ME, ref, end);
  stoppedWaiting();
  return ref;
}

beforeEach(() => localStorage.clear());

it("every new payment has a reference of its own, with the same note or none", () => {
  const refs = [PAY, PAY, { ...PAY, note: "" }, { ...PAY, note: "" }].map((p) => attempt(p, "sent"));
  expect(new Set(refs).size).toBe(4);
  for (const r of refs) expect(r).toMatch(/^0x[0-9a-f]{64}$/);
  expect(refs[0].slice(0, 34)).toBe(refs[1].slice(0, 34)); // the note's own code
  expect(refs[2].slice(0, 34)).not.toBe(refs[3].slice(0, 34));
});

it("a payment that may have gone keeps its reference until the list has it; another payment never gets it", () => {
  const first = attempt();
  expect(refFor(ME, { ...PAY, recipient: PAY.recipient.toLowerCase() })).toBe(first);
  for (const other of [{ ...PAY, amountUnits: 1n }, { ...PAY, note: "Invoice 1043" }, { ...PAY, recipient: "0x" + "c".repeat(40) }]) {
    expect(refFor(ME, other)).not.toBe(first);
  }
  forgetListed(ME, new Set([first]));
  expect(unclearTries(ME)).toEqual([]);
  expect(refFor(ME, PAY)).not.toBe(first);
});

it("a later try that surely didn't go leaves the earlier one unclear; one that went makes the next payment new", () => {
  const first = attempt();
  attempt(PAY, "not_sent");
  expect(unclearTries(ME)).toHaveLength(1);
  expect(refFor(ME, PAY)).toBe(first);
  attempt(PAY, "sent");
  expect(unclearTries(ME)).toHaveLength(1); // the first may have gone as well
  expect(refFor(ME, PAY)).not.toBe(first);
});

it("a payment is unclear once the page stops waiting, not while the wallet is open; a late no clears it", () => {
  const ref = refFor(ME, PAY);
  tryAsked(ME, ref, PAY);
  expect(unclearTries(ME)).toEqual([]);
  stoppedWaiting();
  expect(unclearTries(ME)).toHaveLength(1);
  tryEnded(ME, ref, "not_sent");
  expect(unclearTries(ME)).toEqual([]);
});

it("the member is told of a try for the same address and amount however old, and of any other for a day", () => {
  attempt();
  const [tried] = unclearTries(ME);
  const later = tried.asked_at + 40 * 86_400_000;
  expect(tryToLookFor([tried], PAY, later)).toBe(tried);
  expect(tryToLookFor([tried], null, later)).toBeUndefined();
  expect(tryToLookFor([tried], null, tried.asked_at + 1000)).toBe(tried);
});

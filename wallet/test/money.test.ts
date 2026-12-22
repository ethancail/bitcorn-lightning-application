// guards: money, consent-text
// catches: a payment going out with a fee, amount or address other than the one shown, or going out twice
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "viem";
import type { Prepared } from "../src/account.ts";
import { Failure } from "../src/failure.ts";
import { afterSending, approve, figures, findSent, noteSent, parseAmount, parseRecipient, type Quote } from "../src/money.ts";
import { build, describe, type Action } from "../src/policy.ts";
import { FAILURES, failureText } from "../src/words.ts";

const BOB = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const shown: Quote = { fee: 4_625_000n, net: 1_845_375_000n };

test("the figures on screen are the ones in the operation", () => {
  const pay: Action = { kind: "pay", recipient: BOB, amount: 1_850_000_000n, tradeRef: `0x${"00".repeat(32)}` };
  const read = describe(build(pay, "0x1111111111111111111111111111111111111111"));
  assert.ok(read.kind === "pay");
  assert.deepEqual(figures(read, shown), { leaves: "1,850.00", receives: "1,845.375", fee: "4.625", rate: "0.25", to: BOB });
  assert.equal(figures({ ...read, amount: 1_000_000n }, { fee: 2_500n, net: 997_500n }).fee, "0.0025"); // never "0.00"
});

/** Runs approve() with the fee it will find each time it looks. */
async function run(quotes: Quote[]) {
  const steps: string[] = [];
  const outcome = await approve(shown, {} as Prepared, {
    quote: async () => quotes.shift()!,
    sign: async () => { steps.push("signed"); return { op: {} as never, hash: "0x01" }; },
    sending: () => { steps.push("sending"); },
    submit: async () => { steps.push("sent"); return "0x02" as Hex; },
  }).then(() => "ok", (e: Failure) => e.code);
  return [outcome, ...steps];
}
test("a fee that changed stops the payment: before signing, and after it", async () => {
  const higher: Quote = { fee: 18_500_000n, net: 1_831_500_000n };
  assert.deepEqual(await run([shown, shown]), ["ok", "signed", "sending", "sent"]);
  assert.deepEqual(await run([higher]), ["fee_changed"]);
  assert.deepEqual(await run([shown, higher]), ["fee_changed", "signed"]);
});

test("a payment that left, or may have, is never sent again; one that moved nothing can be", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) } as unknown as Storage;
  noteSent(store, "ref", "0x01", "sending");
  assert.equal(findSent(store, "ref")?.done, false);
  noteSent(store, "ref", "0x01", "done");
  assert.equal(findSent(store, "ref")?.done, true);
  noteSent(store, "ref", "0x01", "nothing_moved");
  assert.equal(findSent(store, "ref"), undefined);
  // Silence is never "it failed".
  assert.equal(afterSending(new Failure("reverted")).code, "reverted");
  for (const err of [new Failure("offline"), new Failure("send_unsure"), new Failure("sponsor_down"), new Error("x")]) assert.equal(afterSending(err).code, "unsure");
});

test("a mistyped address or amount is refused, not guessed at", () => {
  assert.equal(parseRecipient(` ${BOB.toLowerCase()} `), BOB);
  assert.equal(parseAmount("1,850.50"), 1_850_500_000n);
  assert.throws(() => parseRecipient(BOB.replace("9bf6EB", "9bf6Eb")), Failure); // one letter's case
  for (const bad of ["1,5", "1.2345678", "0", "-5", "1e6", ""]) assert.throws(() => parseAmount(bad), Failure, bad);
});

test("every failure says whether money left, and never says it didn't when it might have", () => {
  for (const code of Object.keys(FAILURES) as (keyof typeof FAILURES)[]) {
    assert.match(failureText(code), /Nothing was sent\.|No money left your wallet\.|may have been sent\.|It went through once\./, code);
  }
  for (const code of ["unsure", "send_unsure", "already_unsure"] as const) assert.match(failureText(code), /may have been sent\..*Don't pay again/, code);
});

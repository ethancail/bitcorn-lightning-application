// guards: money, consent-text
// catches: a payment going out with a fee, amount or address other than the one shown, or going out twice
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, http, type Hex } from "viem";
import { DOLLAR, LIMITS } from "../server/limits.ts";
import { settle, submit, type Client, type Prepared, type Server } from "../src/account.ts";
import { MAINNET_ON, NETWORK, storeName } from "../src/config.ts";
import { Failure } from "../src/failure.ts";
import * as money from "../src/money.ts";
import {
  afterSending, approve, asFarAsKnown, assertNewRef, assertPossible, cents, doubled, figures, findSent, hasNoCapitals, isAllCapitals, knowsAll, noteArrived, noteDoubt, noteEnd, noteTold, noUpTo, openElsewhere, parseAmount, parseRecipient, putBack, readQuote, recall, RECENT_MS, stillKnown, takeBack, unsettled, writeDown, type MoneyAction, type Quote, type SentRecord,
} from "../src/money.ts";
import { build, describe, type Action } from "../src/policy.ts";
import type { Sent, Status } from "../src/protocol.ts";
import { FAILURES, failureText } from "../src/words.ts";

const BOB = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const shown: Quote = { fee: 4_625_000n, net: 1_845_375_000n };

test("the figures on screen are the ones in the operation", () => {
  const pay: Action = { kind: "pay", recipient: BOB, amount: 1_850_000_000n, tradeRef: `0x${"00".repeat(32)}` };
  const read = describe(build(pay, "0x1111111111111111111111111111111111111111"));
  assert.ok(read.kind === "pay");
  // In cents: the fee rounded up, what they get rounded down.
  assert.deepEqual(figures(read, shown), { leaves: "1,850.00", receives: "1,845.37", fee: "4.63", rate: "0.25", to: BOB });
  assert.equal(figures({ ...read, amount: 1_000_000n }, { fee: 2_500n, net: 997_500n }).fee, "0.01"); // never "0.00"
  assert.equal(figures(read, { fee: 0n, net: read.amount }).fee, "0.00");
  // An amount that isn't whole cents: every figure exact.
  assert.deepEqual(Object.values(figures({ ...read, amount: 1_234_567n }, { fee: 3_086n, net: 1_231_481n })).slice(0, 3), ["1.234567", "1.231481", "0.003086"]);
});

// catches: figures in cents that don't add up, a fee that looks smaller than it is, or more money shown than they get or than there is
test("in cents, what they get and the fee make up what leaves, over many amounts and rates", () => {
  const units = (s: string) => parseAmount(s === "0.00" ? "0.000001" : s) - (s === "0.00" ? 1n : 0n);
  for (const bps of [0n, 1n, 25n, 30n, 99n, 100n]) for (let c = 1n; c < 3_000_000n; c = c * 3n / 2n + 1n) {
    const amount = c * 10_000n;
    const fee = (amount * bps) / 10_000n;
    const f = figures({ kind: "pay", recipient: BOB, amount, tradeRef: "0x01" }, { fee, net: amount - fee });
    const [leaves, gets, costs] = [f.leaves, f.receives, f.fee].map(units);
    assert.ok(leaves === amount && gets + costs === leaves && costs >= fee && gets <= amount - fee && costs - fee < 10_000n, `${c} ${bps}`);
  }
  assert.deepEqual([cents(9_999n), cents(12_345_678n), cents(12_345_678n, true)], ["0.00", "12.34", "12.35"]);
});

// catches: a member asked to approve a payment that our server will turn down for its size; and the same limit put in the way of moving their own money out
test("a payment larger than one may be is named before anybody is asked anything; money moved out has no such limit", async () => {
  const most = BigInt(LIMITS.dollars.aPayment * DOLLAR);
  const asked: string[] = [];
  const client = { readContract: async ({ functionName }: { functionName: string }) => { asked.push(functionName); return functionName === "paused" ? false : functionName === "currentWindowVolume" ? 0n : most * 1000n; } } as unknown as Client;
  const check = (kind: "pay" | "send", amount: bigint) => assertPossible(client, "0x1111111111111111111111111111111111111111", { kind, recipient: BOB, amount, tradeRef: "0x01" } as MoneyAction);
  await assert.rejects(check("pay", most + 1n), { code: "over_payment_cap" });
  assert.deepEqual(asked, []);
  await check("pay", most);
  await check("send", most * 1000n);
});

const SENT: Sent = { hash: "0x01", sender: BOB, nonce: "0x5", block: "0x1", until: 0 };
/** Runs approve() with the fee it will find each time it looks. */
async function run(quotes: Quote[]) {
  const steps: string[] = [];
  const outcome = await approve(shown, {} as Prepared, {
    quote: async () => quotes.shift()!,
    sign: async () => { steps.push("signed"); return { op: {} as never, sent: SENT }; },
    sending: async () => { steps.push("sending"); },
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

const memory = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) } as unknown as Storage;
};
/** In a browser that puts a record on the disk before anything leaves, and can read it, unless it is said. */
const takeUp = (store: Storage, asked: Parameters<typeof money.takeUp>[1], onDisk = true) => money.takeUp(store, asked, onDisk);
const askedBefore = (store: Storage, asked: Parameters<typeof money.askedBefore>[1], read = true) => money.askedBefore(store, asked, read);
const KEPT = storeName("bitcorn-wallet-sent");
const pay = (tradeRef: string, over: Partial<MoneyAction> = {}) => ({ kind: "pay", recipient: BOB, amount: 5n, tradeRef, ...over }) as MoneyAction;
const asks = (tradeRef: string, over = {}) => ({ id: "r1", address: BOB, recipient: BOB, amount: "5", tradeRef: tradeRef as Hex, ...over }) as const;
const EVE = "0x2222222222222222222222222222222222222222";
test("one reference is one payment: a second tab can't take it, or erase the first one's record", async () => {
  const store = memory();
  const other = { ...SENT, hash: "0x02" as Hex };
  // At once, the same reference in small letters and in capitals.
  assert.deepEqual(await Promise.all([writeDown(store, pay("0xab"), SENT, null), writeDown(store, pay("0xAB"), other, null)]), [true, false]);
  await noteEnd(store, other.hash, null);
  assert.equal(findSent(store, asks("0xAB"))?.hash, SENT.hash);
  await noteEnd(store, SENT.hash, "0x99");
  assert.deepEqual([findSent(store, asks("0xab"))?.txHash, await writeDown(store, pay("0xab"), other, null)], ["0x99", false]);
  // While another tab is at the list, this one waits its turn.
  let leave = () => {};
  const inside = navigator.locks.request(KEPT, () => new Promise<void>((done) => { leave = done; }));
  const waiting = writeDown(store, pay("0xef"), other, null);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(findSent(store, asks("0xef")), undefined);
  leave();
  await inside;
  assert.equal(await waiting, true);
  // One that moved nothing, and can't any more, can be paid again.
  assert.equal(await writeDown(store, pay("0xcd"), other, null), true);
  await noteEnd(store, other.hash, "reverted");
  assert.equal(await writeDown(store, pay("0xcd"), SENT, null), true);
});

// catches: "nothing was sent" said about a payment or a send that another window of the wallet, or the same request loaded again, then still sends
test("once a page is told that nothing was sent, no request that had it can send it; asked for anew, it can go", async () => {
  const send = { kind: "send", recipient: BOB, amount: 5n } as MoneyAction;
  for (const [what, asked] of [[pay("0xab"), (id: string) => asks("0xAB", { id })], [send, (id: string) => ({ id, address: BOB, recipient: BOB, amount: "5" }) as const]] as const) {
    const store = memory();
    for (const id of ["one", "two"]) assert.equal(await takeUp(store, asked(id)), true);
    assert.equal(await takeBack(store, asked("one")), undefined);
    // The same request again, as Safari posts it when the member goes back to this page.
    assert.equal(await takeUp(store, asked("one")), false);
    await assert.rejects(writeDown(store, what, SENT, "one"), { code: "withdrawn" });
    if (what.kind === "pay") await assert.rejects(writeDown(store, what, SENT, "two"), { code: "withdrawn" });
    assert.equal(await takeUp(store, asked("three")), true);
    assert.equal(await writeDown(store, what, SENT, "three"), true);
    // It has left now: a "no" is answered with that, and takes nothing back.
    assert.equal((await takeBack(store, asked("three")))?.hash, SENT.hash);
    assert.equal(await takeUp(store, asked("three")), true);
  }
});

// catches: a window that was still loading when the page was told that nothing was sent, sending it after all; and a forgotten window's no stopping a newer try
test("a no holds for every request made before it, one still loading too, and for none made after it", async () => {
  const [one, two, three] = [1, 2, 3].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  const store = memory();
  assert.equal(await takeUp(store, two), true);
  assert.equal(await takeBack(store, two), undefined);
  assert.equal(noUpTo(store, two), 2);
  assert.equal(await takeUp(store, one), false); // asked first, loaded last
  await assert.rejects(writeDown(store, pay("0xab"), SENT, "r1"), { code: "withdrawn" });
  assert.equal(await takeUp(store, three), true);
  for (const late of [one, two]) assert.equal(await takeBack(store, late), undefined); // they were over already
  assert.equal(noUpTo(store, one), 2);
  assert.equal(await writeDown(store, pay("0xab"), SENT, "r3"), true);
  // One that is open when an older one says no is over too, and the page hears so.
  const other = memory();
  for (const r of [one, two]) await takeUp(other, r);
  await takeBack(other, one);
  assert.equal(noUpTo(other, one), 2);
  await assert.rejects(writeDown(other, pay("0xab"), SENT, "r2"), { code: "withdrawn" });
});

// catches: a window whose stored data was cleared while it was open, sending what another window's no called unsent
test("a request that nothing here knows of any more can't send: its data was cleared while it was open", async () => {
  const [one, two] = [1, 2].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  let store = memory();
  await takeUp(store, one);
  store = memory(); // cleared
  await takeUp(store, two);
  assert.equal(await takeBack(store, two), undefined);
  await assert.rejects(writeDown(store, pay("0xab"), SENT, "r1"), { code: "withdrawn" });
  assert.equal(await writeDown(store, pay("0xab"), SENT, null), true); // the member's own, for no page
});

// catches: "nothing was sent" said for every request there was, by a window whose memory of them was cleared while it was open
test("a window whose data was cleared while it was open doesn't speak for the others any more", async () => {
  const [one, two, three] = [1, 2, 3].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  const store = memory();
  await takeUp(store, one);
  await takeUp(store, two);
  await takeBack(store, two);
  assert.deepEqual([one, two].map((r) => stillKnown(store, r)), [true, true]); // its own no doesn't take its memory away
  // Cleared, and used again since. What came before that is gone, whoever writes there now.
  const cleared = memory();
  await takeUp(cleared, three);
  await takeBack(cleared, two);
  assert.deepEqual([one, two, three].map((r) => stillKnown(cleared, r)), [false, false, true]);
});

// catches: "nothing was sent" said in one window of a payment that another one has open, and can still send
test("a window knows whether another one can still send the same payment, and then doesn't say that nothing was sent", async () => {
  const [one, two] = [1, 2].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  const store = memory();
  await takeUp(store, one);
  assert.equal(openElsewhere(store, one), false);
  await takeUp(store, two);
  await takeUp(store, asks("0xcd", { id: "r9" })); // another payment
  assert.deepEqual([one, two].map((r) => openElsewhere(store, r)), [true, true]);
  await takeBack(store, two);
  assert.deepEqual([one, two].map((r) => openElsewhere(store, r)), [false, false]);
  for (const code of Object.keys(FAILURES) as (keyof typeof FAILURES)[]) assert.doesNotMatch(failureText(code, "elsewhere") + failureText(code, "forgotten"), /Nothing was sent\.|No money left/, code);
});

// catches: a saved name that something on the farm's network pointed at another address, taken for the person this member paid before
test("a name is held against what left this browser under it, however it is written now; a payment that moved nothing teaches it nothing", async () => {
  const store = memory();
  const leaves = (hash: Hex, over: Partial<MoneyAction>, name?: string) => writeDown(store, pay(`${hash}ab`, over), { ...SENT, hash }, null, name);
  assert.deepEqual(recall(store, BOB, "Dave's Elevator"), { is: "new" });
  await leaves("0x01", {}, "Dave's Elevator");
  await noteEnd(store, "0x01", "0x99");
  assert.deepEqual([recall(store, BOB, "Dave's Elevator"), recall(store, BOB)], [{ is: "known", as: "Dave's Elevator" }, { is: "known", as: "Dave's Elevator" }]);
  for (const name of ["Dave's Elevator", "DAVES ELEVATOR", "Daves E1evator", "Davé's Elevator", "Clave's Elevator"]) assert.deepEqual(recall(store, EVE, name), { is: "moved", before: BOB }, name);
  assert.deepEqual([recall(store, EVE, "Dave's Seed"), recall(store, EVE)], [{ is: "new" }, { is: "new" }]);
  await leaves("0x02", { recipient: EVE }, "Dave's Elevator");
  await noteEnd(store, "0x02", "reverted");
  assert.deepEqual(recall(store, EVE, "Dave's Elevator"), { is: "moved", before: BOB });
  // The member checked it and paid the new one: from then on the old one is the odd one out.
  await leaves("0x03", { recipient: EVE }, "Dave's Elevator");
  assert.deepEqual(recall(store, BOB, "Dave's Elevator"), { is: "moved", before: EVE });
});

// catches: "same address as last time" said of the first real payment to somebody, because of one with test money; or such a payment looked up, or answered for, on the wrong network
test("what left on the other network says nothing here", async () => {
  const store = memory();
  await takeUp(store, asks("0xab"));
  await writeDown(store, pay("0xab"), SENT, "r1", "Dave");
  const other = memory();
  // As this browser kept it when the switch stood the other way.
  for (const name of ["bitcorn-wallet-sent", "bitcorn-wallet-turns"]) other.setItem(MAINNET_ON ? name : `${name}-main`, store.getItem(storeName(name))!);
  assert.deepEqual([recall(store, EVE, "Dave").is, money.unsettled(store).length], ["moved", 1]);
  assert.deepEqual([recall(other, EVE, "Dave").is, money.unsettled(other).length, findSent(other, asks("0xab"))], ["new", 0, undefined]);
  assert.equal(await askedBefore(other, asks("0xab")), null);
});

// catches: money that came in taken for a payment to that address, so that a saved name or an address looks known when nothing was ever paid there; and the same request bringing it in twice
test("money brought in is told by its request alone, and says nothing about whom this browser has paid", async () => {
  const store = memory();
  const collect = { kind: "collect", from: BOB, amount: 5n, validBefore: 1n, nonce: "0x0a", signature: "0x" } as const;
  const asked = { id: "in", address: SENT.sender } as const;
  await takeUp(store, asked);
  assert.equal(await writeDown(store, collect, SENT, "in"), true);
  assert.equal(await writeDown(store, collect, { ...SENT, hash: "0x02" }, "in"), false);
  // USDC says it arrived: the member is told once, and the same request loaded again still knows of it.
  await noteArrived(store, SENT.hash);
  assert.deepEqual([unsettled(store).length, findSent(store, asked)?.arrived], [0, true]);
  await noteEnd(store, SENT.hash, "0x99");
  assert.equal(findSent(store, asked)?.txHash, "0x99");
  assert.equal(findSent(store, { ...asked, id: "other" }), undefined);
  assert.deepEqual(recall(store, BOB), { is: "new" });
  assert.equal(findSent(store, { id: "in", address: SENT.sender, recipient: BOB, amount: "5" }), undefined);
});

// catches: a debt called paid because an earlier, different payment had the same reference
test("only the same wallet, address and amount is the same payment; an empty reference is nobody's", async () => {
  const store = memory();
  await writeDown(store, pay("0xab"), SENT, null);
  assert.equal(findSent(store, asks("0xab"))?.hash, SENT.hash);
  for (const other of [{ address: EVE }, { recipient: EVE }, { amount: "49" }]) assert.equal(findSent(store, asks("0xab", other)), undefined);
  assertNewRef(store, "0xcd");
  assert.throws(() => assertNewRef(store, "0xAB"), { code: "reference_used" });
  assert.throws(() => assertNewRef(store, `0x${"00".repeat(32)}`), { code: "no_reference" });
});

// catches: Safari posting the same request again on a reload, and the money being asked for, and sent, a second time
test("the same request again is what already left, however it ended; a new request for the same send is a new one", async () => {
  const send = { kind: "send", recipient: BOB, amount: 5n } as MoneyAction;
  const asked = (id: string) => ({ id, address: BOB, recipient: BOB, amount: "5" }) as const;
  for (const end of [null, "0x99", "reverted", "never_ran"] as const) {
    const store = memory();
    for (const id of ["r1", "r2"]) await takeUp(store, asked(id));
    assert.equal(await writeDown(store, send, SENT, "r1"), true);
    if (end) await noteEnd(store, SENT.hash, end);
    assert.equal(findSent(store, asked("r1"))?.hash, SENT.hash, String(end));
    assert.equal(await writeDown(store, send, { ...SENT, hash: "0x02" }, "r1"), false, String(end));
    assert.equal(findSent(store, asked("r2")), undefined);
    assert.equal(await writeDown(store, send, { ...SENT, hash: "0x02" }, "r2"), true);
  }
  // A payment that moved nothing answers only its own request. Asked for anew it can go, and then that is what the first one is told.
  const store = memory();
  for (const id of ["r1", "r2"]) await takeUp(store, asks("0xab", { id }));
  await writeDown(store, pay("0xab"), SENT, "r1");
  await noteEnd(store, SENT.hash, "reverted");
  assert.deepEqual([findSent(store, asks("0xab"))?.ended, findSent(store, asks("0xab", { id: "r2" }))], ["reverted", undefined]);
  await writeDown(store, pay("0xab"), { ...SENT, hash: "0x02" }, "r2");
  assert.equal(findSent(store, asks("0xab"))?.hash, "0x02");
});

// catches: a send forgotten on a reload, or a payment nobody has settled dropped to make room, and then paid twice
test("what left is remembered until the network settles it, sends included, however much comes after", async () => {
  const store = memory();
  const send = { kind: "send", recipient: BOB, amount: 5n } as MoneyAction;
  assert.equal(await writeDown(store, pay("0xab"), SENT, null), true);
  assert.equal(await writeDown(store, send, { ...SENT, hash: "0x02" }, null), true);
  const settled = Array.from({ length: 3000 }, (_, i) => ({ ...SENT, hash: `0xf${i}`, id: null, ref: `0xf${i}`, recipient: BOB, amount: "1", txHash: "0x99" }) as SentRecord);
  store.setItem(KEPT, JSON.stringify([...JSON.parse(store.getItem(KEPT)!), ...settled]));
  assert.equal(await writeDown(store, send, { ...SENT, hash: "0x03" }, null), true);
  assert.deepEqual(unsettled(store).map((r) => r.hash), ["0x01", "0x02", "0x03"]);
  assert.ok(JSON.parse(store.getItem(KEPT)!).length < 3000);
  await noteEnd(store, "0x02", "0x98");
  assert.deepEqual(unsettled(store).map((r) => r.hash), ["0x01", "0x03"]);
});

test("after a send, nothing is said to have failed until the network's record says so", async () => {
  const outcome = async (answer: Failure | null, state: Status | null) => {
    const server = {
      send: async () => { if (answer) throw answer; return { hash: "0x01" }; },
      status: async () => { if (!state) throw new Failure("offline"); return state; },
    } as unknown as Server;
    return submit(server, {} as never, SENT, 0).then(() => "sent", (e: Failure) => afterSending(e).code);
  };
  const [ran, reverted]: Status[] = [true, false].map((success) => ({ state: "done", success, txHash: "0x99" }));
  const [waiting, never]: Status[] = [{ state: "waiting", block: SENT.block }, { state: "never" }];
  const unclear = [null, new Failure("send_unsure"), new Failure("sponsor_down"), new Failure("offline"), new Failure("bug")];
  for (const answer of unclear) {
    assert.deepEqual(await Promise.all([ran, reverted, never, waiting, null].map((s) => outcome(answer, s))), ["sent", "reverted", "never_ran", "unsure", "unsure"], answer?.code);
  }
  // Even a clear no gets one look: what ran may have been this very payment.
  assert.deepEqual(await Promise.all([ran, waiting].map((s) => outcome(new Failure("would_fail"), s))), ["sent", "would_fail"]);
});

// catches: "too many requests from here" told as something about the fee, or as the end of a payment that may be on its way
test("a question refused for being one too many says to try again, and nothing about what was asked", async () => {
  const fetchFn = async () => new Response(JSON.stringify({ error: "limit_source" }), { status: 429, headers: { "content-type": "application/json" } });
  const client = createPublicClient({ chain: NETWORK.chain, transport: http("https://wallet.test/rpc", { retryCount: 0, fetchFn }) }) as Client;
  await assert.rejects(readQuote(client, { kind: "pay", recipient: BOB, amount: 5n, tradeRef: "0x01" }), { code: "limit_source" });
  const server = { status: async () => { throw new Failure("limit_source"); } } as unknown as Server;
  await assert.rejects(settle(server, SENT, 0), { code: "unsure" });
});

const send = (over: Partial<MoneyAction> = {}) => ({ kind: "send", recipient: BOB, amount: 5n, ...over }) as MoneyAction;
const collect = { kind: "collect", from: BOB, amount: 5n, validBefore: 1n, nonce: "0x0a", signature: "0x" } as const;
const like = (over = {}) => ({ sender: SENT.sender, recipient: BOB, amount: "5", into: false, ...over }) as const;
/** As if everything in it had left so long ago. */
const ago = (store: Storage, ms: number) => store.setItem(KEPT, JSON.stringify((JSON.parse(store.getItem(KEPT)!) as SentRecord[]).map((r) => ({ ...r, at: r.at! - ms }))));

// catches: the same money sent twice because the node's page lost the answer, was closed or is open at another address, and the wallet, which knew, kept still (review C, 1); and a weekly bill warned of
test("the same money to the same address within three days is told of, whatever is known of the first; after that it is a bill that comes again", async () => {
  for (const [what, into] of [[send(), false], [pay("0xab"), false], [collect, true]] as const) {
    const store = memory();
    await writeDown(store, what, SENT, null);
    assert.equal(doubled(store, like({ into }))?.hash, SENT.hash); // on its way
    await noteEnd(store, SENT.hash, "0x99");
    await noteTold(store, SENT.hash);
    assert.equal(doubled(store, like({ into }))?.txHash, "0x99"); // it went, and this window said so
    for (const other of [{ recipient: EVE }, { amount: "6" }, { sender: EVE }, { into: !into }]) assert.equal(doubled(store, like({ into, ...other })), undefined);
    ago(store, RECENT_MS - 60_000);
    assert.ok(doubled(store, like({ into })));
    ago(store, 120_000);
    assert.equal(doubled(store, like({ into })), undefined);
  }
  assert.ok(RECENT_MS >= 86_400_000 && RECENT_MS < 6 * 86_400_000); // a second try on the same day; and no bill of every week, paid a day early
  const store = memory();
  await writeDown(store, send(), SENT, null);
  await noteEnd(store, SENT.hash, "never_ran");
  assert.equal(doubled(store, like()), undefined);
});

// catches: two windows open with the same money, each approved without a word of the other
test("another one like it that left since the member was shown this one: it isn't sent before they are told", async () => {
  for (const what of [send(), collect]) {
    const store = memory();
    assert.equal(await writeDown(store, what, SENT, null, undefined, null), true);
    assert.equal(await writeDown(store, what, { ...SENT, hash: "0x02" }, null, undefined, null), false);
    assert.equal(await writeDown(store, what, { ...SENT, hash: "0x02" }, null, undefined, SENT.hash), true);
  }
});

// catches: the same money sent a second time because the first one's answer was lost, and the wallet told of it only once, on a screen before (review A, 1)
test("a move whose end wasn't known is told of again each time the same one is asked for, however late, until the member has dealt with it", async () => {
  for (const [what, into] of [[send(), false], [pay("0xab"), false], [collect, true]] as const) {
    const store = memory();
    await writeDown(store, what, SENT, null);
    ago(store, 30 * 86_400_000);
    await noteDoubt(store, [SENT.hash]);
    assert.equal(doubled(store, like({ into }))?.hash, SENT.hash);
    // Finding out how it ended, on the way to something else, is not dealing with it.
    await noteEnd(store, SENT.hash, "0x99");
    for (let i = 0; i < 3; i++) assert.equal(doubled(store, like({ into }))?.txHash, "0x99");
    for (const other of [{ recipient: EVE }, { amount: "6" }, { sender: EVE }, { into: !into }]) assert.equal(doubled(store, like({ into, ...other })), undefined);
    // Approving another one with it on screen is; so is asking after this very one.
    const [asked, approved] = [memory(), store];
    asked.setItem(KEPT, store.getItem(KEPT)!);
    await noteTold(asked, SENT.hash);
    await writeDown(approved, what.kind === "pay" ? pay("0xcd") : what, { ...SENT, hash: "0x02" }, null);
    ago(approved, 30 * 86_400_000);
    for (const s of [asked, approved]) assert.equal(doubled(s, like({ into })), undefined);
  }
  // One that moved nothing isn't told of.
  const store = memory();
  await writeDown(store, send(), SENT, null);
  await noteDoubt(store, [SENT.hash]);
  await noteEnd(store, SENT.hash, "reverted");
  assert.equal(doubled(store, like()), undefined);
});

// catches: "this hasn't gone" said by a browser that doesn't know, because its data was cleared or that window never loaded
test("asked for again, the wallet says that it hasn't gone only when it remembers being asked before", async () => {
  for (const asked of [(id: string, nth: number) => asks("0xab", { id, nth }), (_: string, nth: number) => ({ id: "same", address: BOB, nth }) as const]) {
    const store = memory();
    assert.equal(askedBefore(store, asked("r1", 1)), null);
    await takeUp(store, asked("r1", 1));
    assert.equal(askedBefore(store, asked("r2", 2)), true);
    assert.equal(askedBefore(memory(), asked("r2", 2)), false);
    await takeBack(store, { recipient: BOB, amount: "5", ...asked("r1", 1) } as Parameters<typeof takeBack>[1]);
    assert.equal(askedBefore(store, asked("r3", 3)), null); // a new try after a certain no
    // Its data was cleared: a no since then doesn't make it know of the first one.
    const cleared = memory();
    await takeUp(cleared, asked("r2", 2));
    await takeBack(cleared, { recipient: BOB, amount: "5", ...asked("r2", 2) } as Parameters<typeof takeBack>[1]);
    assert.equal(askedBefore(cleared, asked("r3", 3)), false);
  }
  // The page hears that with every no, one about a try that the network turned down too.
  const heard = (before: boolean | null) => ([{ type: "cancelled" }, { type: "failed", code: "reverted" }, { type: "sent", txHash: "0x99", userOpHash: "0x01" }] as const).map((a) => "noMemory" in asFarAsKnown(a, before));
  assert.deepEqual([heard(false), heard(true), heard(null)], [[true, true, false], [false, false, false], [false, false, false]]);
});

// catches: "this payment hasn't gone" said by a wallet that has no note of a request in between, which can have sent it (review G, 4); and said to be unknown of a payment it knows all of
test("the screen knows that a request in between is missing, and not only the first one", async () => {
  const [one, two, three] = [1, 2, 3].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  const store = memory();
  // The second sent it, and the data was cleared. The first one's window loads only now.
  await takeUp(store, one);
  assert.deepEqual([askedBefore(store, three), money.missesOne(store, three)], [true, true]);
  await takeUp(store, two);
  assert.deepEqual([one, two, three].map((r) => money.missesOne(store, r)), [false, false, false]);
  // Money moved out has one note, however often it is asked for.
  const move = { id: "m1", address: BOB, nth: 3 };
  await takeUp(store, { ...move, nth: 1 });
  assert.equal(money.missesOne(store, move), false);
});

// catches: "this payment hasn't gone" said, and the money sent a second time, by a browser that died and forgot what it had just sent (review F, 1)
test("a browser that died has back what it sent; where that may be lost, the wallet says that it doesn't know", async () => {
  const [one, two] = [1, 2].map((nth) => asks("0xab", { id: `r${nth}`, nth }));
  const TURNS = storeName("bitcorn-wallet-turns");
  /** Taken up, sent, and the browser dies: the note of the request is on the disk, and what localStorage was told after that isn't. */
  const died = async (onDisk: boolean) => {
    const before = memory();
    await takeUp(before, one, onDisk);
    await writeDown(before, pay("0xab"), SENT, "r1");
    const after = memory();
    after.setItem(TURNS, before.getItem(TURNS)!);
    return { after, record: money.recordOf(before, SENT.hash)! };
  };
  const { after, record } = await died(true);
  assert.equal(findSent(after, two), undefined);
  assert.deepEqual(await putBack(after, [record]), [record]);
  assert.equal(findSent(after, two)?.hash, SENT.hash);
  assert.equal((await takeBack(after, two))?.hash, SENT.hash);
  assert.equal(await writeDown(after, pay("0xab"), { ...SENT, hash: "0x02" }, null), false);
  // How it ended is known here, and the record on the disk doesn't undo that.
  await noteEnd(after, SENT.hash, "never_ran");
  assert.deepEqual([await putBack(after, [record]), findSent(after, one)?.ended], [[], "never_ran"]);

  // No record can have come back: the disk can't be read now, or none was put there.
  assert.equal(askedBefore((await died(true)).after, two, false), false);
  assert.equal(askedBefore((await died(false)).after, two), false);
  assert.equal(askedBefore(memory(), one, false), null); // the very first time there is nothing to have lost
  // Nor does a page loaded again, with a disk now, make that good.
  const without = (await died(false)).after;
  await takeUp(without, one);
  assert.deepEqual([askedBefore(without, two), money.isSureOf(without, one)], [false, false]);
  // One that turns out to have been open before, with data that was cleared: nobody is sure of that payment any more, and of others they are.
  const cleared = memory();
  for (const r of [one, asks("0xcd", { id: "r9", nth: 1 })]) await takeUp(cleared, r);
  await money.notSureOf(cleared, one);
  assert.deepEqual([askedBefore(cleared, two), askedBefore(cleared, asks("0xcd", { id: "r10", nth: 2 }))], [false, true]);
});

// catches: "nothing was sent" said at once, without the node's list, by a browser that can have missed or lost a request that sent it
test("the wallet answers for every request only when it has a note of each, all of them taken up when a record was sure to reach the disk", async () => {
  /** Requests by their number, and whether that browser had a disk then. */
  const knows = async (...taken: [nth: number, onDisk: boolean][]) => {
    const store = memory();
    for (const [i, [nth, onDisk]] of taken.entries()) await takeUp(store, asks("0xab", { id: `r${i}`, nth }), onDisk);
    await takeUp(store, asks("0xcd", { id: "other", nth: 2 }));
    await takeBack(store, asks("0xab", { id: `r${taken.length - 1}`, nth: taken.at(-1)![0] }));
    return knowsAll(store, asks("0xab"), noUpTo(store, asks("0xab")));
  };
  assert.deepEqual(await Promise.all([knows([1, true]), knows([1, true], [3, true], [2, true])]), [true, true]);
  // One that never loaded, or was lost; one without a disk; and one number twice, of which one had none.
  assert.deepEqual(await Promise.all([knows([2, true]), knows([1, true], [3, true]), knows([1, false], [2, true]), knows([1, true], [2, false], [2, true])]), [false, false, false, false]);
});

test("a mistyped address or amount is refused, not guessed at", () => {
  assert.equal(parseRecipient(` ${BOB.toLowerCase()} `), BOB);
  assert.equal(parseAmount("1,850.50"), 1_850_500_000n);
  assert.deepEqual([parseRecipient(`${BOB},\n`), parseRecipient(` .${BOB}`)], [BOB, BOB]); // what came along when it was copied
  assert.throws(() => parseRecipient(BOB.replace("F7", "F,7")), Failure);
  assert.throws(() => parseRecipient(BOB.replace("9bf6EB", "9bf6Eb")), Failure); // one letter's case
  // With no capitals nothing can show a wrong letter, nor all in capitals: it is taken, and the member is told.
  const capitals = `0x${BOB.slice(2).toUpperCase()}`;
  assert.deepEqual([parseRecipient(capitals), parseRecipient(capitals.replace("0x", "0X"))], [BOB, BOB]);
  assert.deepEqual([BOB.toLowerCase(), BOB, BOB.slice(0, -1).toLowerCase(), `0x${"1".repeat(40)}`, capitals].map((a) => hasNoCapitals(a) || isAllCapitals(a)), [true, false, false, true, true]);
  for (const bad of ["1,5", "1.2345678", "0", "-5", "1e6", ""]) assert.throws(() => parseAmount(bad), Failure, bad);
});

test("every failure says whether money left, and never says it didn't when it might have", () => {
  /** The only ones about no money at all: making a wallet, and typing the 12 words. */
  const aside = ["passkey_same_device", "passkey_wrong_type", "wrong_word", "words_typo", "words_unknown", "setup_failed"];
  for (const code of Object.keys(FAILURES) as (keyof typeof FAILURES)[]) {
    if (aside.includes(code)) { assert.equal(FAILURES[code].sent, "aside"); continue; }
    assert.match(failureText(code), /Nothing was sent( for this one)?\.|No money left your wallet\.|It moves no money\.|may have been sent\.|It went through once\./, code);
  }
  for (const code of ["unsure", "send_unsure"] as const) assert.match(failureText(code), /^Don't send it again yet\. .*we don't know if it went through\. .*may have been sent\./, code);
});

// catches: a payment that ran a minute after it was agreed never being found, because only the first blocks are searched; and one that never ran left at "we don't know", because
// a slow node is asked everything twice
test("the network's record is searched to its end before anything is said", async () => {
  const asked: Hex[] = [];
  const server = { status: async ({ block }: Sent) => { asked.push(block); return block === "0x3" ? { state: "done", success: true, txHash: "0x99" } : { state: "waiting", block: `0x${Number(block) + 1}` }; } } as unknown as Server;
  assert.equal(await settle(server, SENT, 0), "0x99");
  assert.deepEqual(asked, ["0x1", "0x2", "0x3"]);
  asked.length = 0;
  const never = { status: async ({ block }: Sent) => { asked.push(block); return block === "0x1" ? { state: "waiting", block: "0x2" } : { state: "never" }; } } as unknown as Server;
  await assert.rejects(settle(never, SENT, 0), { code: "never_ran" });
  assert.deepEqual(asked, ["0x1", "0x2"]);
});

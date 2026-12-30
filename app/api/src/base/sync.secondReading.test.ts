// guards: integrity, protocol, money
// The sync's second reading (migration 095), driven through the real runOneTick
// over a made-up chain: what is on it, and what the Base node that answers has.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

const memDb = new Database(":memory:");
const migrate = (...files: string[]) => {
    for (const f of files) memDb.exec(fs.readFileSync(path.resolve(__dirname, "../db/migrations", f), "utf8"));
};
vi.mock("../db", () => ({ db: memDb }));

type Log = { block_number: number; tx_hash: string; log_index: number; block_timestamp?: unknown; decoded: Record<string, string> };
const ROUTER = "0x" + "a1".repeat(20);
const chain = { id: 84532, router: ROUTER, deployBlock: 1_000_000, tip: 1_050_000, logs: [] as Log[] };
/** What the node that answers the search says, when that isn't what is on the chain. */
let answer: ((logs: Log[]) => Log[]) | null = null;
let answersFor: string | null = null;
/** A search that finds more than this many fails, as a Worker out of time does. */
let mostPerSearch = Infinity;
let asked: Array<[number, number]> = [];

vi.mock("./workerClient", () => ({
    fetchContractInfo: async () => ({
        chain_id: chain.id, settlement_router_address: chain.router, settlement_router_deploy_block: chain.deployBlock,
        usdc_token_address: null, current_fee_bps: 25, is_paused: false, as_of_block_number: chain.tip, rpc_status: "ok",
    }),
    fetchFeeRecipient: async () => ROUTER,
    fetchUsdcBalance: async () => { throw new Error("no wallet here"); },
    fetchSettledEvents: async (from: number, to: number) => {
        asked.push([from, to]);
        const logs = chain.logs.filter((l) => l.block_number >= from && l.block_number <= to);
        if (logs.length > mostPerSearch) throw new Error("Worker HTTP 503");
        return {
            event: "Settled", contract: answersFor ?? chain.router, from_block: from, to_block: to,
            logs: answer ? answer(logs) : logs, decode_errors: [], as_of_block_number: chain.tip,
        };
    },
    BaseWorkerError: Error,
}));

const { ENV } = await import("../config/env");
const { runOneTick, __resetTickFlagForTests } = await import("./sync");
const { getContractState, getSyncCursor, getSyncPlace, sumSettlementFees, upsertContractState } = await import("./store");

const hash = (n: number) => "0x" + String(n).padStart(64, "0");
const payment = (n: number, block: number, logIndex: number, amount = "1000000"): Log => ({
    block_number: block, tx_hash: hash(n), log_index: logIndex,
    decoded: { sender: "0x" + "11".repeat(20), recipient: "0x" + "22".repeat(20), trade_ref: hash(n), amount, fee: "2500" },
});
const rows = () =>
    (memDb.prepare("SELECT tx_hash, block_number, log_index, amount_units, missing_since FROM base_settlement_event ORDER BY tx_hash, log_index").all() as Array<Record<string, any>>)
        .map((r) => ({ n: Number(r.tx_hash), block: r.block_number, log: r.log_index, amount: r.amount_units, missing: r.missing_since != null }));

/** The sync's minutes, at Base's five blocks a second. The treasury's: no wallet needed. */
async function minutes(n: number) {
    for (let i = 0; i < n; i++) {
        chain.tip += 300;
        vi.advanceTimersByTime(60_000);
        await runOneTick(() => "treasury");
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_800_000_000_000 });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const t of ["base_settlement_event", "base_contract_state_cache", "base_sync_cursor"]) memDb.exec(`DROP TABLE IF EXISTS ${t}`);
    migrate("043_member_base_wallet.sql", "044_base_sync_cursor.sql", "046_base_settlement_event.sql", "047_base_contract_state_cache.sql", "053_base_sync_cursor_attempt_success.sql");
    Object.assign(chain, { id: 84532, router: ROUTER, deployBlock: 1_000_000, tip: 1_050_000, logs: [] });
    ENV.baseChainId = 84532;
    answer = answersFor = null;
    mostPerSearch = Infinity;
    asked = [];
    __resetTickFlagForTests();
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});
const updated = () => migrate("095_base_sync_second_reading.sql", "105_base_settlement_block_time.sql");

// Catches: a payment missing from the list for good, because the Base node that
// answered the search was a little behind; and a promise made before it is found.
it("a payment the first reading missed is found when its block is 30 minutes old, and is promised only then", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4)];
    answer = () => [];
    await minutes(1);
    expect(getSyncPlace().readTo).toBeGreaterThan(block);
    answer = null;

    await minutes(27);
    expect(rows()).toEqual([]);
    expect(getSyncPlace().completeTo).toBeLessThan(block);
    await minutes(35);
    expect(rows()).toMatchObject([{ n: 1, block }]);
    expect(getSyncPlace().completeTo).toBeGreaterThan(block);
});

// Catches: one payment stored as two, and counted twice, when the chain drops its
// block and it comes back in another one with other log indexes. Two in one transaction.
it("a payment that comes back in another block is still one row, at its new block", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4), payment(1, block, 5, "7000000")];
    await minutes(1);
    expect(rows()).toHaveLength(2);

    chain.logs = [payment(1, chain.tip - 50, 5), payment(1, chain.tip - 50, 6, "7000000")];
    const later = chain.tip - 50;
    await minutes(1);
    const moved = [
        { n: 1, block: later, log: 5, amount: "1000000", missing: false },
        { n: 1, block: later, log: 6, amount: "7000000", missing: false },
    ];
    expect(rows()).toEqual(moved);
    await minutes(65);
    expect(rows()).toEqual(moved);
});

const madeAt = () => (memDb.prepare("SELECT block_made_at FROM base_settlement_event ORDER BY tx_hash").all() as Array<{ block_made_at: number | null }>).map((r) => r.block_made_at);

// Catches: a payment dated by when this node read it, or by the block it was in before, as if that were its time.
it("a payment has the time of the block it is in now, and none while the Worker doesn't give it", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    const at = 1_799_990_000;
    chain.logs = [payment(1, block, 4)]; // a Worker from before this
    await minutes(1);
    expect(madeAt()).toEqual([null]);

    // The second reading fills it in, and an answer without one takes nothing away.
    chain.logs = [{ ...payment(1, block, 4), block_timestamp: at }];
    await minutes(65);
    expect(madeAt()).toEqual([at * 1000]);
    const read = (log: Log) => {
        chain.logs = [log];
        memDb.exec("UPDATE base_sync_cursor SET complete_to_block = 1000000");
        return minutes(10);
    };
    await read(payment(1, block, 4));
    expect(madeAt()).toEqual([at * 1000]);

    // In another block, that one's time or none.
    await read(payment(1, block - 9, 4));
    expect(rows()).toMatchObject([{ block: block - 9 }]);
    expect(madeAt()).toEqual([null]);
    await read({ ...payment(1, block - 9, 4), block_timestamp: at - 2 });
    expect(madeAt()).toEqual([(at - 2) * 1000]);
});

// Catches: milliseconds or rubbish from the Worker stored as a payment's time.
it("what can't be a time in seconds is stored as none, and the payment all the same", async () => {
    updated();
    await minutes(1);
    const odd = [1_799_990_000_000, "1799990000", 0, -5, 1.5, null, 1_799_990_000];
    chain.logs = odd.map((block_timestamp, i) => ({ ...payment(i + 1, chain.tip + 200, i), block_timestamp }));
    await minutes(1);
    expect(madeAt()).toEqual([null, null, null, null, null, null, 1_799_990_000_000]);
});

// Catches: a true payment overwritten, and gone for good, by another one of the same
// transaction: one through another router. The other one stands at the stored one's log
// index here, which the table holds only once, so it also catches a sync stopped by that.
it.each([
    ["of the router before", ""],
    ["from before the update, which doesn't say its router", "UPDATE base_settlement_event SET chain_id = NULL, router_address = NULL"],
])("a stored payment %s is kept when its transaction has one through the new router", async (_, asStored) => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4, "9000000")];
    await minutes(1);
    memDb.exec(asStored);

    chain.router = "0x" + "b2".repeat(20);
    chain.deployBlock = block - 50;
    chain.logs = [payment(1, block + 10, 4)];
    await minutes(70);
    expect(rows().map((r) => r.amount)).toEqual(["9000000", "1000000"]);
    expect(getSyncPlace().completeTo).toBeGreaterThan(block + 10);
});

// Catches: money history deleted, or a promise resting on an answer that lacks a
// payment we know of. The answer may be at fault, so it is asked again for ten minutes.
it("a stored payment that the second reading doesn't find stays, marked, and holds the promise for ten minutes", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4), payment(2, block, 5)];
    await minutes(1);
    chain.logs = [payment(2, block, 5)]; // 1 was dropped, and never came back
    let held = 0;
    for (let i = 0; i < 75; i++) {
        await minutes(1);
        if (rows()[0].missing && getSyncPlace().completeTo < block) held += 1;
    }
    expect(rows()).toMatchObject([{ n: 1, block, missing: true }, { n: 2, block, missing: false }]);
    expect(held).toBe(10);
    expect(getSyncPlace().completeTo).toBeGreaterThan(block);
});

/** The same payment as `p`, by every word of it, in another transaction. */
const under = (n: number, p: Log): Log => ({ ...p, tx_hash: hash(n) });
const counted = () => { const { settlementCount, feeUnits } = sumSettlementFees(undefined, memDb); return [settlementCount, feeUnits]; };

// Catches: one payment counted twice in the fee totals, when the chain drops its block
// and a bundler packs it again, or the member speeds it up. Both rows stay stored.
it("a payment that comes back under another hash is counted once, when the second reading has missed the old one", async () => {
    updated();
    await minutes(1);
    chain.logs = [payment(1, chain.tip + 200, 4)];
    await minutes(1);
    chain.logs = [under(9, payment(1, chain.tip - 50, 2))];
    await minutes(70);
    expect(rows()).toMatchObject([{ n: 1, missing: true }, { n: 9, missing: false }]);
    expect(counted()).toEqual([1, 2500n]);
});

// Catches: the same, for one stored before migration 095 that came back under its own
// hash. A transaction is in one block, so the old row needs no mark.
it("a payment from before the update, back in another block, is counted once", async () => {
    updated();
    await minutes(1);
    chain.logs = [payment(1, chain.tip + 200, 4)];
    await minutes(1);
    memDb.exec("UPDATE base_settlement_event SET chain_id = NULL, router_address = NULL");
    chain.logs = [payment(1, chain.tip - 50, 2)];
    await minutes(1);
    expect(rows()).toHaveLength(2);
    expect(counted()).toEqual([1, 2500n]);
});

// Catches: a real payment left out of the totals because another looks just like it.
// Before v1.18.55 the reference came from the note alone, and was all zeros without one.
it.each([
    ["both on the chain", hash(1), 0, 0],
    ["the first not found again, and no reference to tell them by", hash(0), 1, 0],
    ["the first not found again, and a reference that a third has too", hash(1), 1, 1],
])("two payments alike in every word are both counted: %s", async (_, trade_ref, dropped, more) => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    const alike = (n: number, at: number): Log => { const p = payment(n, at, 4); return { ...p, decoded: { ...p.decoded, trade_ref } }; };
    chain.logs = [alike(1, block), alike(2, block + 10), ...(more ? [alike(3, block + 20)] : [])];
    await minutes(1);
    chain.logs = chain.logs.slice(dropped);
    await minutes(70);
    expect(rows().map((r) => r.missing)).toEqual([dropped === 1, false, ...(more ? [false] : [])]);
    expect(counted()[0]).toBe(2 + more);
});

it("one that only the answer lacked is found by asking again, and its mark goes", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4)];
    await minutes(1);
    answer = () => [];
    for (let i = 0; i < 75 && !rows()[0].missing; i++) await minutes(1);
    expect(rows()[0].missing).toBe(true);
    expect(getSyncPlace().completeTo).toBeLessThan(block);
    answer = null;
    await minutes(1);
    expect(rows()).toMatchObject([{ n: 1, missing: false }]);
    expect(getSyncPlace().completeTo).toBeGreaterThan(block);
});

// Catches: a promise, or a payment called missing, for blocks that the Base node which
// answers doesn't have: an hour behind, it leaves out what it hasn't seen.
it("while Base's provider has fallen back behind a block, that block isn't promised and its payment isn't called missing", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = [payment(1, block, 4), payment(2, block, 5)];
    answer = (logs) => logs.filter((l) => l.tx_hash !== hash(1)); // the first reading misses 1
    await minutes(25);

    chain.tip = block - 12_000;
    answer = (logs) => logs.filter((l) => l.block_number <= chain.tip);
    await minutes(38);
    expect(chain.tip).toBeLessThan(block);
    expect(rows()).toMatchObject([{ n: 2, missing: false }]);
    expect(getSyncPlace().completeTo).toBeLessThan(block);

    answer = null;
    await minutes(40);
    expect(rows()).toMatchObject([{ n: 1, missing: false }, { n: 2, missing: false }]);
});

// Catches: the payments of another network, or of a new router, skipped for good
// because the old one's place was kept.
it.each([
    ["network", 1, () => { ENV.baseChainId = chain.id = 8453; }],
    ["router", 2, () => { chain.router = "0x" + "b2".repeat(20); }],
])("another %s starts both readings anew, at run %i; the rows stay and aren't called missing", async (_, atRun, move) => {
    updated();
    chain.logs = [payment(1, 1_049_000, 4)];
    await minutes(70);
    const before = getSyncPlace();
    __resetTickFlagForTests(); // a restart, nothing moved
    await minutes(1);
    expect(getSyncPlace().readTo).toBeGreaterThan(before.readTo);
    expect(getSyncPlace().completeTo).toBeGreaterThanOrEqual(before.completeTo);

    move();
    chain.deployBlock = 1_040_000;
    chain.logs = [payment(2, 1_041_000, 1)];
    await minutes(atRun - 1);
    asked = [];
    await minutes(1);
    expect(asked[0][0]).toBe(1_040_000);
    expect(getSyncPlace()).toMatchObject({ chainId: ENV.baseChainId, routerAddress: chain.router });
    await minutes(70);
    expect(rows()).toMatchObject([{ n: 1, missing: false }, { n: 2, missing: false }]);
});

// Catches: a full first sync at every run, and the page's sentence with it, while the
// Worker's servers name the old and the new router in turn.
it("a router that only every other run names changes nothing, and nothing of it is stored", async () => {
    updated();
    chain.logs = [payment(1, 1_049_000, 4)];
    await minutes(70);
    const { completeTo } = getSyncPlace();
    asked = [];
    for (let i = 0; i < 10; i++) {
        chain.router = i % 2 ? ROUTER : "0x" + "b2".repeat(20);
        chain.logs = i % 2 ? [payment(1, 1_049_000, 4)] : [payment(2, chain.tip + 200, 1)];
        await minutes(1);
        expect(getSyncPlace()).toMatchObject({ routerAddress: ROUTER });
        expect(getContractState()!.settlementRouterAddress).toBe(ROUTER);
        expect(Date.now() - getSyncCursor().lastSuccessAt).toBeLessThan(3 * 60_000);
    }
    expect(getSyncPlace().completeTo).toBeGreaterThanOrEqual(completeTo);
    expect(rows()).toMatchObject([{ n: 1, missing: false }]);
    expect(asked.length).toBeLessThan(20);
});

// Catches: rows of another router stored, and its blocks counted as read, when the
// Worker is moved between two calls of one tick.
it("an answer for another router is not stored and moves nothing", async () => {
    updated();
    await minutes(1);
    const before = getSyncPlace();
    chain.logs = [payment(1, chain.tip + 200, 4)];
    answersFor = "0x" + "b2".repeat(20);
    await minutes(1);
    expect(rows()).toEqual([]);
    expect(getSyncPlace()).toEqual(before);
});

// Catches: an update that forgets a node's place, or that vouches for a history
// which was only ever read once.
it("the first start after the update: the place is kept, and the history is read once more, ten parts a run", async () => {
    // Months of history, as the version before left it, with one payment missed.
    Object.assign(chain, { tip: 3_000_000, logs: [payment(1, 1_500_000, 4), payment(2, 2_000_000, 7)] });
    upsertContractState({ settlementRouterAddress: ROUTER, currentFeeBps: 25, isPaused: false, feeRecipientAddress: ROUTER, asOfBlockNumber: 2_999_900, asOfAt: Date.now() });
    memDb.prepare(
        `INSERT INTO base_settlement_event (block_number, tx_hash, log_index, sender_address, recipient_address, amount_units, fee_units, trade_ref, settled_at, discovered_at)
         VALUES (1500000, ?, 4, ?, ?, '1000000', '2500', ?, 5, 5)`,
    ).run(hash(1), "0x" + "11".repeat(20), "0x" + "22".repeat(20), hash(1));
    memDb.exec("UPDATE base_sync_cursor SET last_synced_block_number = 2999900, last_success_at = 77, last_synced_at = 77");
    updated();
    expect(getSyncCursor()).toMatchObject({ lastSyncedBlockNumber: 2_999_900, lastSuccessAt: 77 });
    expect(getSyncPlace()).toMatchObject({ routerAddress: ROUTER, completeTo: 0 });

    await minutes(1);
    expect(asked[0][0]).toBe(2_999_901);
    expect(asked).toHaveLength(11);
    expect(getSyncPlace().completeTo).toBe(1_099_999);
    await minutes(60);
    expect(rows()).toMatchObject([{ n: 1, missing: false }, { n: 2, missing: false }]);
    expect(getSyncPlace().completeTo).toBeGreaterThan(chain.tip - 20_000);
});

// Catches: a node's whole history read anew after the update, by every node at once,
// because Base's provider was a few minutes behind at that moment.
it("the first start after the update keeps the place when Base's provider is a little behind it", async () => {
    upsertContractState({ settlementRouterAddress: ROUTER, currentFeeBps: 25, isPaused: false, feeRecipientAddress: ROUTER, asOfBlockNumber: chain.tip, asOfAt: Date.now() });
    memDb.prepare("UPDATE base_sync_cursor SET last_synced_block_number = ?, last_success_at = 77, last_synced_at = 77").run(chain.tip + 600);
    updated();
    await minutes(1);
    expect(getSyncPlace().readTo).toBe(1_050_600);
    expect(getSyncCursor().lastSuccessAt).toBeGreaterThan(0);
});

it("a place from another network, kept by the version before, is given up when it can't be this chain's", async () => {
    memDb.exec("UPDATE base_sync_cursor SET last_synced_block_number = 9000000, last_success_at = 77, last_synced_at = 77");
    chain.logs = [payment(1, 1_010_000, 4)];
    updated();
    await minutes(1);
    expect(rows()).toMatchObject([{ n: 1 }]);
    expect(getSyncPlace().readTo).toBe(chain.tip - 64);
});

// Catches: a first sync that asks the Worker for its whole history twice.
it("a first sync reads what is old already once, and only the newest part again", async () => {
    chain.tip = 3_000_000;
    updated();
    await minutes(1);
    expect(getSyncPlace().completeTo).toBeGreaterThan(chain.tip - 120_000);
    asked = [];
    await minutes(70);
    const again = asked.filter(([from]) => from <= 3_000_000);
    expect(Math.min(...again.map(([from]) => from))).toBeGreaterThan(3_000_000 - 120_000);
});

// Catches: everybody's list standing still for good, because a stranger put many cheap events
// into a few blocks and the same search over them fails every time; the second reading stuck
// there while the first gets through; and a payment skipped or stored twice by smaller steps.
it("a stretch too crowded for one search is read in smaller ones, by both readings, each payment once", async () => {
    updated();
    await minutes(1);
    const block = chain.tip + 200;
    chain.logs = Array.from({ length: 200 }, (_, i) => payment(i + 1, block + Math.floor(i / 10), i % 10));
    chain.logs.push(payment(201, block + 400, 0));
    mostPerSearch = 25;
    let place = getSyncPlace();
    for (let i = 0; i < 120; i++) {
        await minutes(1);
        const now = getSyncPlace();
        expect(now.readTo).toBeGreaterThanOrEqual(place.readTo);
        expect(now.completeTo).toBeGreaterThanOrEqual(place.completeTo);
        place = now;
    }
    expect(place.readTo).toBe(chain.tip - 64);
    expect(place.completeTo).toBeGreaterThan(block + 400);
    expect(rows().map((r) => r.n)).toEqual(chain.logs.map((l) => Number(l.tx_hash)));
});

// Catches: a Worker in trouble asked many times more by every node, because a failed search is
// tried again in the same run.
it("while every search fails, a run asks once for each reading, as it always did", async () => {
    updated();
    await minutes(40);
    mostPerSearch = -1;
    for (let i = 0; i < 60; i++) {
        asked = [];
        await minutes(1);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.length).toBeLessThanOrEqual(2);
    }
});

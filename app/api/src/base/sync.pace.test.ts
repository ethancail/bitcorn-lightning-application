// guards: money, logic
// catches: an old fee, pause, router or payment list given to somebody who opens the page after
// hours; and a node that asks the Worker every minute while nobody looks (5,808 requests a day
// on 2026-12-26, of the 100,000 that all nodes share).
//
// The real loop and the real routes on a made-up clock, with a stand-in for the Worker.
import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-sync-pace-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.COINBASE_WORKER_URL = "http://worker.test";
process.env.BASE_CHAIN_ID = "84532";

const T0 = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const NODE = "02" + "cd".repeat(32);
const WALLET = "0x" + "a1".repeat(20);
const ROUTER = "0x" + "b2".repeat(20);
const NEW_ROUTER = "0x" + "c3".repeat(20);

/** The Worker and Base, at five blocks a second. */
const now = { router: ROUTER, deployBlock: 1_000_000, fee: 25, paused: false, payments: [] as number[], hangs: false, asked: 0 };
const blockAt = (at: number) => 1_050_000 + Math.floor(((at - T0) / 1000) * 5);
const ref = (at: number) => "0x" + String(at).padStart(64, "0");

async function worker(url: string, init?: RequestInit): Promise<Response> {
    now.asked += 1;
    if (now.hangs) return new Promise(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const tip = blockAt(Date.now());
    const body = (): unknown => {
        switch (new URL(url).pathname) {
            case "/base/contract-info":
                return {
                    chain_id: 84532, settlement_router_address: now.router, settlement_router_deploy_block: now.deployBlock, usdc_token_address: null,
                    current_fee_bps: now.fee, is_paused: now.paused, as_of_block_number: tip, rpc_status: "ok",
                };
            case "/base/contract-state":
                return { result: ROUTER, as_of_block_number: tip };
            case "/base/balance":
                return { balance_raw: String(1_000_000 * now.payments.length), as_of_block_number: tip };
            default: {
                const { from_block, to_block } = JSON.parse(String(init?.body));
                const logs = now.payments.filter((at) => blockAt(at) >= from_block && blockAt(at) <= to_block).map((at) => ({
                    block_number: blockAt(at), tx_hash: ref(at), log_index: 1,
                    decoded: { sender: ROUTER, recipient: WALLET, trade_ref: ref(at), amount: "1000000", fee: "2500" },
                }));
                return { contract: now.router, logs, decode_errors: [], as_of_block_number: tip };
            }
        }
    };
    return new Response(JSON.stringify(body()), { status: 200 });
}

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let sync: typeof import("./sync");

beforeAll(async () => {
    for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    ({ handleRequest } = await import("../index"));
    sync = await import("./sync");
    (await import("../db/migrate")).runMigrations();
}, 60_000);

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: T0 });
    vi.stubGlobal("fetch", worker);
    Object.assign(now, { router: ROUTER, deployBlock: 1_000_000, fee: 25, paused: false, payments: [], hangs: false });
    const { db } = await import("../db");
    db.exec(`DELETE FROM base_settlement_event; DELETE FROM base_contract_state_cache; DELETE FROM base_usdc_balance_cache;
        UPDATE base_sync_cursor SET last_synced_block_number = 0, last_synced_at = 0, last_attempt_at = 0, last_success_at = 0,
            complete_to_block = 0, chain_id = NULL, router_address = NULL;
        INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, '${NODE}', 'regtest', 'member', 0);
        INSERT OR REPLACE INTO member_base_wallet (id, member_pubkey, wallet_address, registered_at, is_active) VALUES (1, '${NODE}', '${WALLET}', 1, 1);
        INSERT OR REPLACE INTO subscription_local_token (id, member_pubkey, jwt, scope, issued_at, expires_at, fetched_at, updated_at)
            VALUES (1, '${NODE}', 'a.b.c', 'full', ${T0}, ${T0 + 1000 * HOUR}, ${T0}, ${T0});`);
    sync.__resetTickFlagForTests();
    sync.startBaseSyncLoop({ getNodeRole: () => "member", runImmediately: false });
    await vi.advanceTimersByTimeAsync(8 * HOUR); // the night
    now.asked = 0;
});
afterEach(() => {
    sync.stopBaseSyncLoop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** One question, and how long the answer took. */
function get(what: string): Promise<{ body: any; took: number }> {
    const began = Date.now();
    const req = Object.assign(new PassThrough(), {
        method: "GET", url: `/api/stablecoin/${what}`, headers: { host: "192.168.1.5:3101" }, socket: { remoteAddress: "192.168.1.9" },
    }) as unknown as http.IncomingMessage;
    return new Promise((resolve, reject) => {
        const res = {
            setHeader() {}, getHeader() {}, writeHead: () => res,
            end: (c: unknown) => resolve({ body: JSON.parse(String(c)), took: Date.now() - began }),
        } as unknown as http.ServerResponse;
        handleRequest(req, res).catch(reject);
    });
}
/** What the page asks every 15 s: these two at once, then the balance and the list. */
async function look() {
    const asking = (async () => {
        const [state, cursor] = await Promise.all([get("contract-state"), get("sync-cursor")]);
        const [balance, list] = [await get("balance"), await get("settlements?limit=50")];
        return { state, cursor, balance, list };
    })();
    await vi.advanceTimersByTimeAsync(15_000);
    return asking;
}

it("whoever opens the page after a night gets the fee, the pause, the balance and the payments of now", async () => {
    now.payments = [Date.now() - 40_000];
    Object.assign(now, { fee: 50, paused: true });
    const { state, cursor, balance, list } = await look();
    expect(state.body).toMatchObject({ current_fee_bps: 50, is_paused: true });
    expect(cursor.body.staleness_label).toBe("fresh");
    expect(balance.body.balance_units_raw).toBe("1000000");
    expect(list.body.settlements).toHaveLength(1);
    expect(state.took).toBeLessThan(3_000);
});

it("when the Worker hangs, the answer comes all the same and doesn't call itself fresh", async () => {
    now.hangs = true;
    await vi.advanceTimersByTimeAsync(4 * HOUR);
    const { state, cursor } = await look();
    expect(cursor.body.staleness_label).toBe("very_stale");
    expect(Math.max(state.took, cursor.took)).toBeLessThan(10_000);
});

// A payment through the old one never shows in the list.
it("a router that was moved in the night is the one to pay through half a minute after the page opens", async () => {
    now.router = NEW_ROUTER;
    await look();
    await look();
    expect((await look()).state.body.settlement_router_address).toBe(NEW_ROUTER);
});

it("while the page is open a payment shows as fast as with a run a minute, and the node never looks behind", async () => {
    const shown = new Map<string, number>();
    for (let i = 0; i < 240; i++) {
        if (i % 7 === 0) now.payments.push(Date.now() + 1_000 * (i % 15));
        const { cursor, list } = await look();
        expect(cursor.body.staleness_label).toBe("fresh");
        for (const s of list.body.settlements) if (!shown.has(s.trade_ref)) shown.set(s.trade_ref, Date.now() - 15_000);
    }
    const settled = now.payments.filter((at) => at < Date.now() - 2 * 60_000);
    // 13 s until it is 64 blocks deep, a minute until the next run, 15 s until the page asks.
    expect(Math.max(...settled.map((at) => (shown.get(ref(at)) ?? Infinity) - at))).toBeLessThan(90_000);
    expect(now.asked).toBeLessThan(60 * 4);
});

it("while nobody looks, a day takes less than a tenth of the requests that a run a minute took", async () => {
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(now.asked).toBeGreaterThan(0);
    expect(now.asked).toBeLessThan(5_808 / 10);
});

// Catches: the promise about past payments (complete_to) days away instead of hours, because
// the loop sleeps between the parts of a history that is only partly read a second time.
it("what is half read goes on every minute, also while nobody looks", async () => {
    const { db } = await import("../db");
    const { getSyncPlace } = await import("./store");
    now.deployBlock = 500_000;
    db.exec("UPDATE base_sync_cursor SET complete_to_block = 0"); // a node from before migration 095
    await vi.advanceTimersByTimeAsync(30 * 60_000); // 69 parts, ten a run
    expect(getSyncPlace().completeTo).toBeGreaterThan(1_190_000 - 100_000);
});

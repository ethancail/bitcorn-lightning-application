// Treasury-only rail fee-revenue aggregate.
//
// Serves GET /api/admin/rail/fee-revenue. Treasury-gated at the route
// (assertTreasury), on the same pattern as GET /api/admin/subscription/revenue.
//
// ─── WHY THIS LIVES ON THE TREASURY AND NOT UNDER /api/stablecoin/* ───────
//
// The /api/stablecoin/* block is deliberately NOT role-gated (index.ts, "Member
// identity is the local node's pubkey via getNodeInfo(); same trust model as
// the subscription endpoints"). Putting a treasury-only route in there would
// break that stated model, so this one sits under /api/admin/ where the
// role gate already belongs.
//
// ─── WHAT THE NUMBER IS, EXACTLY ─────────────────────────────────────────
//
// TOTAL FEES CHARGED BY THE ROUTER, and — verified against the contract, not
// assumed — fees that were DELIVERED, not merely accrued:
//
//   SettlementRouter._settle() performs `safeTransferFrom(sender, feeRecipient,
//   fee)` and only THEN `emit Settled(...)`. SafeERC20 reverts on a failed
//   transfer, and EVM atomicity means a revert rolls back the whole call — so
//   no Settled event is ever emitted for a settlement whose fee transfer
//   failed. A Settled event with fee > 0 therefore PROVES the fee reached
//   whatever address was `feeRecipient` in that block. (When feeBps is 0 the
//   contract skips the transfer entirely under `if (fee > 0)`, so the
//   implication holds vacuously: no fee, nothing to deliver.)
//
// The earlier framing of this figure as "accrued, not realized" was WRONG and
// is corrected here. What survives of that caveat is narrower and still real:
//
//   1. SWEEPS ARE NOT TRACKED. This is cumulative delivery, not a balance. The
//      recipient's current holdings are lower by whatever has been swept out,
//      and higher by any unrelated deposit. Reading balanceOf() would be the
//      wrong number for both reasons — see the 2026-08-04 fee-recipient
//      decision, which is why this reads transfer history instead.
//
//   2. ATTRIBUTION IS TO THE ROUTER, NOT TO AN ADDRESS. `setFeeRecipient` is
//      onlyOwner and can move where fees go. base_settlement_event has no
//      per-event recipient column, so a historical fee cannot be attributed to
//      the address that received it — only to the router that charged it. The
//      moment the recipient is changed (the 2026-08-04 decision records a flip
//      condition for a second multisig), all_time will span two destinations.
//      Hence the deliberate wording: fees CHARGED BY THE ROUTER.
//
//      Fixing that needs FeeRecipientUpdated ingestion, which needs a Worker
//      EVENT_ALLOWLIST entry (it currently allows only Settled, FeeBpsUpdated,
//      Paused, Unpaused) plus a table plus a join. Out of scope here; the
//      response is worded so it does not claim what it cannot know.
//
// `fee_recipient_address` in the response is the CURRENT recipient, from the
// contract-state cache. It answers "where do fees go now?", NOT "where did
// these fees go?" — do not let a future edit imply otherwise.

import type { IncomingMessage, ServerResponse } from "http";
import { getContractState, getSyncCursor, sumSettlementFees, type SettlementFeeTotals } from "../base/store";
import { classifyRailStaleness, railStalenessSeconds } from "./staleness";
import { formatUsdcUnits } from "./handlers";
import type { RailFeeRevenueResponse, RailFeeTotals } from "./types";

const JSON_CT = { "Content-Type": "application/json" };

const USDC_DECIMALS = 6;

/**
 * The window is a length of TIME. It used to be 43,200 blocks, a day at one
 * block in 2 s; Base now makes five a second (its Denim upgrade, 2026), and the
 * "24h" figure covered 2.4 hours. Never turn blocks into time here.
 *
 * It goes by when the settlement's block was made. Where that isn't known (stored
 * before migration 105, or the Worker doesn't give it) it goes by when THIS NODE READ
 * the settlement, which is later: after the node was off, or on a first sync, by days.
 * The figure can say too much then, never too little. `untimed_count` says how many
 * of the counted ones are such, and with any the panel says "seen by this node since".
 */
const WINDOW_MS = 24 * 60 * 60 * 1000;

function toTotals(t: SettlementFeeTotals): RailFeeTotals {
    return {
        // Raw base units are the contract; the *_human strings are a courtesy.
        fee_units_raw: t.feeUnits.toString(),
        gross_units_raw: t.grossUnits.toString(),
        // THE ONLY TRUNCATION POINT. Summing happened in BigInt (store.ts,
        // sumSettlementFees); formatting happens once, here, on the total. Never
        // format per row and add — formatUsdcUnits truncates to 2dp, so at the
        // launch fee of 25 bps every settlement under $4 has a sub-cent fee that
        // would silently become 0.00 before it was ever added.
        fee_human: formatUsdcUnits(t.feeUnits, USDC_DECIMALS),
        gross_human: formatUsdcUnits(t.grossUnits, USDC_DECIMALS),
        settlement_count: t.settlementCount,
    };
}

/** Pure core, exported for tests: no req/res, no clock of its own. */
export function buildRailFeeRevenue(nowMs: number): RailFeeRevenueResponse {
    const cursor = getSyncCursor();
    const state = getContractState();

    // The 24h count back from the CURSOR's last success, not from now. The data
    // only extends as far as we have indexed, so counting back from now would
    // silently yield an empty window whenever sync lags. How old the anchor is, is
    // exactly what the freshness block below reports. It is when the last good run
    // began, so what that run itself brought in counts too: after a long one the
    // window is 24h and the length of the run.
    const toBlock = cursor.lastSyncedBlockNumber;
    const fromAt = Math.max(0, cursor.lastSuccessAt - WINDOW_MS);

    const allTime = sumSettlementFees();
    // A never-synced node has no settlements, so the query matches nothing —
    // correct, and the never_synced label is what stops the client rendering that
    // as a meaningful zero.
    const window = sumSettlementFees(fromAt);

    return {
        all_time: toTotals(allTime),
        last_24h: {
            ...toTotals(window),
            from_at: fromAt,
            untimed_count: window.untimedCount,
            from_block: window.firstBlock ?? toBlock,
            to_block: toBlock,
        },
        // ⚠ SHIPS IN THE SAME PAYLOAD ON PURPOSE. SUM(fee) === 0 means
        // "genuinely zero" only when the cursor is fresh; under never_synced it
        // means "nothing was ever looked at". Returning the numbers without the
        // confidence would let a client render the second as the first, which is
        // the single worst thing this surface could do while the rail is quiet.
        freshness: {
            last_synced_block_number: cursor.lastSyncedBlockNumber,
            last_success_at: cursor.lastSuccessAt,
            staleness_seconds: railStalenessSeconds(cursor.lastSuccessAt, nowMs),
            staleness_label: classifyRailStaleness(cursor.lastSuccessAt, nowMs),
        },
        basis: "delivered",
        // CURRENT recipient only — see the header note on attribution.
        fee_recipient_address: state?.feeRecipientAddress ?? null,
        currency: "USDC",
        decimals: USDC_DECIMALS,
    };
}

// GET /api/admin/rail/fee-revenue
export function handleRailFeeRevenue(_req: IncomingMessage, res: ServerResponse): void {
    const payload = buildRailFeeRevenue(Date.now());
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(payload));
}

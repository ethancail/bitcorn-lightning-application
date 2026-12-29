// guards: logic
// catches: the wrong connection offered for closing (or the treasury's own), and peers ranked in the wrong order
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-ranking-"));
process.env.DB_DIR = TMP;
const TREASURY = "02" + "1".repeat(64);
process.env.TREASURY_PUBKEY = TREASURY;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const s = vi.hoisted(() => ({ metrics: [] as any[] }));
vi.mock("./treasury-channel-metrics", () => ({ getChannelMetrics: () => s.metrics }));
(await import("../db/migrate")).runMigrations();
const { getRotationCandidates } = await import("./treasury-rotation");
const { getPeerScores } = await import("./treasury-peer-scoring");

/** A channel that forwards and earns; `over` says what is different about it. */
const channel = (channel_id: string, over: object = {}) => ({
  channel_id, peer_pubkey: "03" + channel_id.padEnd(64, "0"), is_active: true, capacity_sats: 2_000_000, local_sats: 1_000_000,
  forwarded_volume_sats: 500_000, forwarded_fees_sats: 1_000, rebalance_costs_sats: 0, net_fees_sats: 1_000, roi_ppm: 1_000, payback_days: 100, ...over,
});

it("offers for closing what loses money, then what is idle, then what earns too slowly, and nothing else", () => {
  const losing = { roi_ppm: -100, net_fees_sats: -100 };
  s.metrics = [
    channel("earns"),
    channel("slow", { payback_days: 400 }),
    channel("idle", { forwarded_volume_sats: 0, payback_days: null }),
    channel("loses", losing),
    channel("loses-most", { roi_ppm: -5_000, net_fees_sats: -5_000 }),
    channel("offline", { ...losing, is_active: false }),
    channel("own", { ...losing, peer_pubkey: TREASURY }),
  ];
  expect(getRotationCandidates().map((c) => c.channel_id)).toEqual(["loses-most", "loses", "idle", "slow"]);
});

it("ranks a peer by what its channels earn on the money in them, less when some are offline", () => {
  const [big, half, small] = ["03" + "b".repeat(64), "03" + "c".repeat(64), "03" + "d".repeat(64)];
  s.metrics = [
    // 3,000,000 sats at 1,000 ppm and 1,000,000 at 5,000: 2,000 on the whole, not the plain average of 3,000.
    channel("b1", { peer_pubkey: big, local_sats: 3_000_000, roi_ppm: 1_000 }),
    channel("b2", { peer_pubkey: big, local_sats: 1_000_000, roi_ppm: 5_000 }),
    // 4,200 on both, but one of the two is offline: half of it.
    channel("c1", { peer_pubkey: half, roi_ppm: 4_200 }),
    channel("c2", { peer_pubkey: half, roi_ppm: 4_200, is_active: false }),
    // Nothing of ours in it: no yield to speak of, and no division by zero.
    channel("d1", { peer_pubkey: small, local_sats: 0, roi_ppm: 0 }),
  ];
  expect(getPeerScores().map((p) => [p.peer_pubkey, p.peer_score])).toEqual([[half, 2_100], [big, 2_000], [small, 0]]);
});

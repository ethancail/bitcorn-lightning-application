// guards: integrity
import { describe, expect, it } from "vitest";
import {
  MANUAL_KV_KEY,
  MANUAL_METRIC_KEYS,
  loadManualHistory,
  upsertManualEntries,
  type ManualValues,
} from "../../src/valuation/manualStore";

function mockKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  } as unknown as KVNamespace;
}

describe("MANUAL_METRIC_KEYS", () => {
  it("lists exactly the 9 manual-entry metrics", () => {
    expect(MANUAL_METRIC_KEYS).toEqual([
      "mvrv", "puell", "sopr", "reserve_risk",
      "nvt", "hash_ribbons", "difficulty_ribbon", "miner_outflows", "hodl_waves",
    ]);
  });
});

/** Unix seconds at UTC midnight of a YYYY-MM-DD date — where every entry is stored. */
const midnight = (date: string) => Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000);

describe("upsertManualEntries + loadManualHistory", () => {
  it("writes one row per metric at UTC midnight of the date", async () => {
    const kv = mockKV();
    const values: ManualValues = {
      mvrv: 2.1, puell: 0.4, sopr: 1.008, reserve_risk: 0.003,
      nvt: 85.4, hash_ribbons: 1.02, difficulty_ribbon: 0.023, miner_outflows: 1500, hodl_waves: 0.15,
    };
    await upsertManualEntries(kv, "2026-04-17", values);

    const history = await loadManualHistory(kv);
    expect(Object.keys(history)).toEqual(MANUAL_METRIC_KEYS);
    for (const k of MANUAL_METRIC_KEYS) {
      expect(history[k]).toEqual([{ timestamp: midnight("2026-04-17"), value: values[k] }]);
    }
  });

  it("a second upsert on the same date replaces the value in place, adding no row", async () => {
    const kv = mockKV();
    await upsertManualEntries(kv, "2026-04-17", { mvrv: 1 });
    await upsertManualEntries(kv, "2026-04-17", { mvrv: 2 });
    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([{ timestamp: midnight("2026-04-17"), value: 2 }]);
  });

  it("keeps each series sorted by date when an earlier date is entered later", async () => {
    const kv = mockKV();
    await upsertManualEntries(kv, "2026-04-17", { mvrv: 3 });
    await upsertManualEntries(kv, "2026-04-15", { mvrv: 1 });
    await upsertManualEntries(kv, "2026-04-16", { mvrv: 2 });
    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([
      { timestamp: midnight("2026-04-15"), value: 1 },
      { timestamp: midnight("2026-04-16"), value: 2 },
      { timestamp: midnight("2026-04-17"), value: 3 },
    ]);
  });

  it("delete removes only that metric on that date", async () => {
    const kv = mockKV();
    await upsertManualEntries(kv, "2026-04-16", { mvrv: 1, puell: 1 });
    await upsertManualEntries(kv, "2026-04-17", { mvrv: 2, puell: 2 });
    await upsertManualEntries(kv, "2026-04-17", {}, ["mvrv"]);
    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([{ timestamp: midnight("2026-04-16"), value: 1 }]);
    expect(history.puell).toEqual([
      { timestamp: midnight("2026-04-16"), value: 1 },
      { timestamp: midnight("2026-04-17"), value: 2 },
    ]);
  });

  it("an upsert leaves other dates and other metrics untouched", async () => {
    const kv = mockKV();
    await upsertManualEntries(kv, "2026-04-16", { mvrv: 1, sopr: 5 });
    await upsertManualEntries(kv, "2026-04-17", { mvrv: 2 });
    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([
      { timestamp: midnight("2026-04-16"), value: 1 },
      { timestamp: midnight("2026-04-17"), value: 2 },
    ]);
    expect(history.sopr).toEqual([{ timestamp: midnight("2026-04-16"), value: 5 }]);
    expect(history.puell).toEqual([]);
  });

  it("loadManualHistory returns empty series for each metric when nothing persisted", async () => {
    const kv = mockKV();
    const history = await loadManualHistory(kv);
    for (const k of MANUAL_METRIC_KEYS) {
      expect(history[k]).toEqual([]);
    }
  });

  it("KV key name is stable contract", () => {
    expect(MANUAL_KV_KEY).toBe("valuation_manual_v1");
  });
});

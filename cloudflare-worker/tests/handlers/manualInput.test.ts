import { describe, expect, it } from "vitest";
import { handleManualInput } from "../../src/handlers/manualInput";
import { signHmac } from "../../src/lib/hmac";
import { loadManualHistory, MANUAL_KV_KEY } from "../../src/valuation/manualStore";
import type { Env } from "../../src/lib/types";

function mockKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  } as unknown as KVNamespace & { store: Map<string, string> };
}

const SECRET = "test-shared-secret";
const DATE = "2026-04-17";
// Every dated entry is stored at UTC midnight of its `date` (manualStore.ts dateToTimestamp).
const DATE_MIDNIGHT = Math.floor(Date.parse(`${DATE}T00:00:00.000Z`) / 1000);

const ALL_VALUES = {
  mvrv: 2.1, puell: 0.4, sopr: 1.008, reserve_risk: 0.003,
  nvt: 85.4, hash_ribbons: 1.02, difficulty_ribbon: 0.023, miner_outflows: 1500, hodl_waves: 0.15,
};

// The shape the API sends (app/api/src/valuation/workerClient.ts CalendarSubmissionBody):
// every submission carries a `date`. The undated shape was removed (code-audit-2 F07).
function datedBody(submittedAt: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ submitted_at: submittedAt, date: DATE, values: ALL_VALUES, ...extra });
}

async function signedRequest(body: string, timestampHeader: string, signature?: string): Promise<Request> {
  const sig = signature ?? await signHmac(SECRET, timestampHeader, body);
  return new Request("https://w/valuation/manual", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Valuation-Timestamp": timestampHeader,
      "X-Valuation-Signature": sig,
    },
    body,
  });
}

function envWith(kv: KVNamespace): Env {
  return { PRICES_CACHE: kv, VALUATION_SUBMIT_HMAC: SECRET } as unknown as Env;
}

async function errorOf(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: string }).error;
}

describe("POST /valuation/manual — HMAC layer (dated body)", () => {
  // Each refusal asserts its own reason code: these checks run before the body
  // is parsed, so a bare 401 would pass for any of them.
  it("returns 401 valuation_submit_hmac_not_configured when the secret is unset", async () => {
    const now = new Date().toISOString();
    const noSecret = { PRICES_CACHE: mockKV() } as unknown as Env;
    const res = await handleManualInput(await signedRequest(datedBody(now), now), noSecret);
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("valuation_submit_hmac_not_configured");
  });

  it("returns 401 signature_mismatch on a wrong signature", async () => {
    const now = new Date().toISOString();
    const res = await handleManualInput(
      await signedRequest(datedBody(now), now, "deadbeef".repeat(8)),
      envWith(mockKV()),
    );
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("signature_mismatch");
  });

  it("returns 401 missing_signature_headers when the timestamp header is absent", async () => {
    const req = new Request("https://w/valuation/manual", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Valuation-Signature": "abc" },
      body: datedBody(new Date().toISOString()),
    });
    const res = await handleManualInput(req, envWith(mockKV()));
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("missing_signature_headers");
  });

  it("returns 401 timestamp_skew_too_large when the timestamp is >5 min old", async () => {
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const res = await handleManualInput(await signedRequest(datedBody(stale), stale), envWith(mockKV()));
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("timestamp_skew_too_large");
  });
});

describe("POST /valuation/manual — dated upsert", () => {
  it("returns 204 on a valid signed dated submission and stores each value at UTC midnight of `date`", async () => {
    const kv = mockKV();
    const now = new Date().toISOString();
    const res = await handleManualInput(await signedRequest(datedBody(now), now), envWith(kv));
    expect(res.status).toBe(204);

    expect(kv.store.has(MANUAL_KV_KEY)).toBe(true);
    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([{ timestamp: DATE_MIDNIGHT, value: 2.1 }]);
    expect(history.hodl_waves).toEqual([{ timestamp: DATE_MIDNIGHT, value: 0.15 }]);
  });

  it("a partial {mvrv} upsert replaces only mvrv on that date; other metrics and dates are untouched", async () => {
    const kv = mockKV();
    const otherMidnight = Math.floor(Date.parse("2026-04-16T00:00:00.000Z") / 1000);
    const seeded = await loadManualHistory(kv);
    seeded.mvrv.push({ timestamp: otherMidnight, value: 1.5 }, { timestamp: DATE_MIDNIGHT, value: 9.9 });
    seeded.puell.push({ timestamp: DATE_MIDNIGHT, value: 0.7 });
    await kv.put(MANUAL_KV_KEY, JSON.stringify(seeded));

    const now = new Date().toISOString();
    const body = JSON.stringify({ submitted_at: now, date: DATE, values: { mvrv: 2.1 } });
    const res = await handleManualInput(await signedRequest(body, now), envWith(kv));
    expect(res.status).toBe(204);

    const history = await loadManualHistory(kv);
    expect(history.mvrv).toEqual([
      { timestamp: otherMidnight, value: 1.5 },
      { timestamp: DATE_MIDNIGHT, value: 2.1 },
    ]);
    expect(history.puell).toEqual([{ timestamp: DATE_MIDNIGHT, value: 0.7 }]);
    expect(history.sopr).toEqual([]);
  });

  it("returns 400 date_required on an undated body and writes nothing", async () => {
    const kv = mockKV();
    const now = new Date().toISOString();
    const body = JSON.stringify({ submitted_at: now, values: ALL_VALUES });
    const res = await handleManualInput(await signedRequest(body, now), envWith(kv));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("date_required");
    expect(kv.store.has(MANUAL_KV_KEY)).toBe(false);
  });

  it("returns 400 values_or_delete_required with neither values nor delete", async () => {
    const now = new Date().toISOString();
    const body = JSON.stringify({ submitted_at: now, date: DATE });
    const res = await handleManualInput(await signedRequest(body, now), envWith(mockKV()));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("values_or_delete_required");
  });

  it("returns 400 invalid_date_format on a date that is not YYYY-MM-DD", async () => {
    const now = new Date().toISOString();
    const body = datedBody(now, { date: "2026-4-7" });
    const res = await handleManualInput(await signedRequest(body, now), envWith(mockKV()));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("invalid_date_format");
  });

  it("returns 400 invalid_value_for_mvrv on a non-numeric value", async () => {
    // JSON has no NaN (JSON.stringify sends null), so a string stands in for it.
    const now = new Date().toISOString();
    const body = datedBody(now, { values: { ...ALL_VALUES, mvrv: "2.1" } });
    const res = await handleManualInput(await signedRequest(body, now), envWith(mockKV()));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("invalid_value_for_mvrv");
  });
});

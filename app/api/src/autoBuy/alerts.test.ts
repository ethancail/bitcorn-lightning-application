// guards: protocol, integrity
import { describe, it, expect } from "vitest";
import {
  classifyCoinbaseError,
  updateAlertOnSuccess,
  mergeContext,
  SEVERITY_BY_TYPE,
  type ActiveAlertRow,
} from "./alerts";

// Spec §7 — pure alert logic, tested in isolation (no DB, no Coinbase).

describe("classifyCoinbaseError", () => {
  it("maps 401/403 to auth", () => {
    expect(classifyCoinbaseError(401, "unauthorized")).toBe("auth");
    expect(classifyCoinbaseError(403, "forbidden")).toBe("auth");
  });
  it("maps 429 to rate_limit", () => {
    expect(classifyCoinbaseError(429, "too many requests")).toBe("rate_limit");
  });
  it("maps all 5xx to rate_limit", () => {
    for (const s of [500, 502, 503, 504, 599]) {
      expect(classifyCoinbaseError(s, "server error")).toBe("rate_limit");
    }
  });
  it("maps 400/404 and other client errors to other", () => {
    expect(classifyCoinbaseError(400, "bad request")).toBe("other");
    expect(classifyCoinbaseError(404, "not found")).toBe("other");
    expect(classifyCoinbaseError(422, "unprocessable")).toBe("other");
  });
  it("maps status 0 (timeout/abort/network) to other", () => {
    expect(classifyCoinbaseError(0, "timeout_after_30000ms")).toBe("other");
  });
});

describe("SEVERITY_BY_TYPE — each scenario maps to its §2 severity", () => {
  it("warnings", () => {
    expect(SEVERITY_BY_TYPE.AUTOBUY_INSUFFICIENT_FUNDS).toBe("warning");
    expect(SEVERITY_BY_TYPE.AUTOBUY_RATE_LIMITED).toBe("warning");
    expect(SEVERITY_BY_TYPE.AUTOBUY_ORDER_FAILED).toBe("warning");
  });
  it("criticals", () => {
    expect(SEVERITY_BY_TYPE.AUTOBUY_AUTH_FAILURE).toBe("critical");
    expect(SEVERITY_BY_TYPE.AUTOBUY_SWEEP_FAILED).toBe("critical");
  });
});

function active(rows: Array<Partial<ActiveAlertRow> & { type: string }>): ActiveAlertRow[] {
  return rows.map((r, i) => ({
    id: r.id ?? i + 1,
    type: r.type,
    status: r.status ?? "active",
    consecutive_count: r.consecutive_count ?? 1,
  }));
}

describe("updateAlertOnSuccess — auto-clear table (spec §3)", () => {
  const all = active([
    { id: 1, type: "AUTOBUY_INSUFFICIENT_FUNDS" },
    { id: 2, type: "AUTOBUY_AUTH_FAILURE" },
    { id: 3, type: "AUTOBUY_RATE_LIMITED" },
    { id: 4, type: "AUTOBUY_ORDER_FAILED" },
    { id: 5, type: "AUTOBUY_SWEEP_FAILED" },
  ]);

  it("api_ok resolves auth + rate-limit only", () => {
    const ids = updateAlertOnSuccess("api_ok", all).map((r) => r.alertId).sort();
    expect(ids).toEqual([2, 3]);
  });
  it("nothing resolves a failed withdrawal's notice: a later one going well doesn't move its bitcoin", () => {
    expect(updateAlertOnSuccess("sweep", all)).toEqual([]);
  });
});

describe("mergeContext — shallow merge, null-safe", () => {
  it("treats null/invalid existing JSON as empty base", () => {
    expect(mergeContext(null, { a: 1 })).toEqual({ a: 1 });
    expect(mergeContext("not json", { a: 1 })).toEqual({ a: 1 });
    expect(mergeContext("[1,2,3]", { a: 1 })).toEqual({ a: 1 }); // array → not an object base
  });
});

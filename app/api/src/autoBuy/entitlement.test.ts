// guards: trust
// The entitlement read (powerlaw-dca R2, R18): full scope, more than 60 s to
// expiry, from the injected db, with no network call.
//
// Negative controls (run by hand, each restored): drop the 60 s buffer → the
// 60 s and 59 s cases go red; skip the empty-jwt check → the placeholder case
// goes red.
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { entitlementOf } from "./entitlement";
import { applyPowerLawGateMigrations, seedToken } from "./__fixtures__/powerLawGates";

const NOW = Date.UTC(2026, 11, 2, 12);
let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  applyPowerLawGateMigrations(db, { runs: false });
});

describe("entitlementOf", () => {
  it("passes a full-scope token with two hours left", () => {
    seedToken(db, { scope: "full", expiresAtMs: NOW + 2 * 3_600_000 });
    expect(entitlementOf(db, NOW)).toEqual({ entitled: true, scope: "full", expires_at: NOW + 2 * 3_600_000 });
  });

  it("passes at 60.001 s left, refuses at exactly 60 s and at 59 s", () => {
    seedToken(db, { scope: "full", expiresAtMs: NOW + 60_001 });
    expect(entitlementOf(db, NOW).entitled).toBe(true);
    seedToken(db, { scope: "full", expiresAtMs: NOW + 60_000 });
    expect(entitlementOf(db, NOW)).toMatchObject({ entitled: false, reason: "expired" });
    seedToken(db, { scope: "full", expiresAtMs: NOW + 59_000 });
    expect(entitlementOf(db, NOW)).toMatchObject({ entitled: false, reason: "expired" });
  });

  it("refuses an expired full-scope token", () => {
    seedToken(db, { scope: "full", expiresAtMs: NOW - 1 });
    expect(entitlementOf(db, NOW)).toMatchObject({ entitled: false, reason: "expired", scope: "full" });
  });

  it("refuses a payment-scope token, however long it has left (a lapsed member)", () => {
    seedToken(db, { scope: "payment", expiresAtMs: NOW + 20 * 3_600_000 });
    expect(entitlementOf(db, NOW)).toMatchObject({ entitled: false, reason: "payment_scope", scope: "payment" });
  });

  it("refuses with no row (cold start)", () => {
    expect(entitlementOf(db, NOW)).toEqual({ entitled: false, reason: "no_token", scope: null, expires_at: null });
  });

  it("refuses the JWK-only placeholder row (empty jwt, expires_at 0)", () => {
    seedToken(db, { scope: "full", expiresAtMs: 0, jwt: "" });
    expect(entitlementOf(db, NOW)).toMatchObject({ entitled: false, reason: "no_token" });
  });

  it("makes no network call", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    seedToken(db, { scope: "full", expiresAtMs: NOW - 1 });
    entitlementOf(db, NOW);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

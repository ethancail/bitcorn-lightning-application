// guards: protocol, integrity
import { describe, it, expect } from "vitest";
import {
  BITCORN_NAME_MAX_CHARS,
  normalizeBitcornName,
  validateBitcornName,
} from "./nameValidation";

// Server rules for the Bitcorn-level member name — spec 2026-09-23-member-
// name-prompt §5. The alias rules minus LND's 32-byte cap and minus the
// blocklist, plus & , / ( ) (Ethan, 2026-12-28); never ':'.

describe("normalizeBitcornName", () => {
  it("trims and collapses internal whitespace runs", () => {
    expect(normalizeBitcornName("  Green   Acres\tFarm  ")).toBe("Green Acres Farm");
  });
  it("reduces all-whitespace input to the empty string", () => {
    expect(normalizeBitcornName(" \t\n ")).toBe("");
  });
});

describe("validateBitcornName", () => {
  it("accepts ordinary names", () => {
    expect(validateBitcornName("Green Acres Farm")).toEqual({ valid: true });
    expect(validateBitcornName("O'Brien Bros. Co-op!")).toEqual({ valid: true });
    expect(validateBitcornName("Smith & Sons, Inc. (Grain/Feed)")).toEqual({ valid: true });
  });

  it("rejects the empty string (an empty name must not count as stored)", () => {
    expect(validateBitcornName("").valid).toBe(false);
  });

  it("rejects ':' — the name signature's format depends on there being none", () => {
    expect(validateBitcornName("Farm:1").valid).toBe(false);
  });

  // Nothing that opens a tag, an attribute, an entity, a formula or a new line.
  it("allows exactly these marks, and no accents", () => {
    const allowed = [...Array(256).keys()].map((c) => String.fromCharCode(c))
      .filter((c) => !/[A-Za-z0-9]/.test(c) && validateBitcornName(`a${c}b`).valid);
    expect(allowed.join("")).toBe(" !&'(),-./?_");
  });

  it("is NOT bound by LND's 32 bytes: 33..64 characters are accepted", () => {
    expect(validateBitcornName("a".repeat(33))).toEqual({ valid: true });
    expect(validateBitcornName("a".repeat(BITCORN_NAME_MAX_CHARS))).toEqual({ valid: true });
  });

  it("caps at 64 characters: 65 is rejected", () => {
    expect(BITCORN_NAME_MAX_CHARS).toBe(64);
    expect(validateBitcornName("a".repeat(65)).valid).toBe(false);
  });

  it("rejects leading/trailing and consecutive spaces (guards behind normalization)", () => {
    expect(validateBitcornName(" Farm").valid).toBe(false);
    expect(validateBitcornName("Farm ").valid).toBe(false);
    expect(validateBitcornName("Green  Acres").valid).toBe(false);
  });
});

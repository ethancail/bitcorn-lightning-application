// guards: money
import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/valuation/inputs";
import { INPUT_WEIGHTS } from "../../src/valuation/composite";

describe("ADAPTERS registry", () => {

  it("every adapter.key matches a key in INPUT_WEIGHTS", () => {
    for (const a of ADAPTERS) {
      expect(INPUT_WEIGHTS[a.key], `weight missing for ${a.key}`).toBeTypeOf("number");
      // composite() renormalises the weights' sum, but not their sign: a negative weight
      // would invert its input in the Z behind the multiplier old nodes still buy with, and
      // a zero one would drop it. Moved here from composite.test.ts's cut INPUT_WEIGHTS pins.
      expect(INPUT_WEIGHTS[a.key], `weight for ${a.key} must be positive`).toBeGreaterThan(0);
    }
  });

  it("every INPUT_WEIGHTS key has exactly one adapter", () => {
    const adapterKeys = new Set(ADAPTERS.map((a) => a.key));
    for (const key of Object.keys(INPUT_WEIGHTS)) {
      expect(adapterKeys.has(key), `no adapter for weight key '${key}'`).toBe(true);
    }
  });

  it("adapter keys are unique", () => {
    const keys = ADAPTERS.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

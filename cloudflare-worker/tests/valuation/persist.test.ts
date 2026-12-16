// guards: integrity
import { describe, expect, it } from "vitest";
import { CURRENT_KV_KEY, HISTORY_KV_KEY, INPUTS_KV_KEY } from "../../src/valuation/persist";

describe("persist", () => {
  it("exports the exact KV key names the spec promised", () => {
    expect(CURRENT_KV_KEY).toBe("valuation_current_v1");
    expect(HISTORY_KV_KEY).toBe("valuation_history_v1");
    expect(INPUTS_KV_KEY).toBe("valuation_inputs_v1");
  });
});

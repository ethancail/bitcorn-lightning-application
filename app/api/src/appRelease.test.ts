// guards: logic
// catches: the update notice shown when the node is current, or missing when it is behind (1.18.9 vs 1.18.10)
import { describe, expect, it } from "vitest";
import { newerAppRelease } from "./appRelease";

describe("newerAppRelease", () => {
  it("permit: a newer release is named, compared by number, not as text", () => {
    expect(newerAppRelease("1.18.9", "1.18.10")).toBe("1.18.10");
  });

  it("refuse: nothing when the node is current or ahead, or either version is unknown", () => {
    expect(newerAppRelease("1.18.50", "1.18.50")).toBeNull();
    expect(newerAppRelease("1.18.10", "1.18.9")).toBeNull();
    expect(newerAppRelease(null, "1.18.51")).toBeNull();
    expect(newerAppRelease("1.18.50", null)).toBeNull();
  });
});

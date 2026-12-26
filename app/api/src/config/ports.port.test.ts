// guards: logic
// catches: an empty or mistyped PORT binding a random port instead of stopping the API

import { describe, expect, it } from "vitest";
import { resolveUserApiPort } from "./ports";

describe("resolveUserApiPort", () => {
  it("takes a port as given", () => {
    expect(resolveUserApiPort("3102")).toBe(3102);
  });
  it.each(["", "31o1", "0", "65536"])("refuses %j", (raw) => {
    expect(() => resolveUserApiPort(raw)).toThrow(/PORT must be/);
  });
});

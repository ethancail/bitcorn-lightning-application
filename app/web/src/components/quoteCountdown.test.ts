// guards: logic
// catches: a phone with a wrong clock seeing a fresh quote as expired, or an expired one as live

import { describe, expect, it } from "vitest";
import { formatCountdown, quoteDeadlineMs } from "./quoteCountdown";

const NODE_NOW = 1_800_000_000_000;
const QUOTE = { created_at: NODE_NOW, quote_expires_at: NODE_NOW + 5 * 60_000 };

describe("a quote's countdown on a device whose clock differs from the node's", () => {
  it.each([["an hour fast", 3_600_000], ["an hour slow", -3_600_000]])("%s", (_name, skew) => {
    const arrived = NODE_NOW + skew;
    const deadline = quoteDeadlineMs(QUOTE, arrived)!;
    expect(formatCountdown(deadline, arrived)).toBe("5m 0s");
    expect(formatCountdown(deadline, arrived + 5 * 60_000)).toBe("Expired");
  });
});

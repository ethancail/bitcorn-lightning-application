// guards: logic
// catches: a chart's newest point named tomorrow in a US evening, because its days are UTC days
import { afterEach, expect, it, vi } from "vitest";
import { chartDay } from "./ChartTooltip";

afterEach(() => { vi.useRealTimers(); });

it("the newest day is Today, the one before it keeps its date", () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 29, 3, 0) }); // December 28, 9 PM in Texas
  expect(chartDay("2026-12-29")).toBe("Today");
  expect(chartDay("2026-12-28")).toBe("December 28, 2026");
});

// guards: logic
// catches: a node called up to date on a reading from hours ago, or while it is still catching up
import { expect, it } from "vitest";
import { nodeLine, nodeState } from "./nodeLine";

const NOW = Date.UTC(2026, 11, 29, 3, 0);
const health = (staleness: "fresh" | "very_stale", synced_to_chain: boolean, age_seconds: number) =>
  ({ lnd_version: "0.21.2", synced_to_chain, read: { updated_at_ms: NOW - age_seconds * 1000, age_seconds, staleness } });

it("says up to date on a fresh reading of a node that is", () => {
  expect(nodeLine(health("fresh", true, 10), NOW)).toContain("up to date");
});
it.each([["an old reading", health("very_stale", true, 7200)], ["a node still catching up", health("fresh", false, 10)]])(
  "doesn't on %s", (_what, h) => { expect(nodeLine(h, NOW)).not.toContain("up to date"); });

it("the bar says Synced on a reading of now, and not on one from hours ago", () => {
  expect(nodeState({ synced_to_chain: 1, updated_at: NOW - 15_000 }, NOW)).toBe("Synced");
  expect(nodeState({ synced_to_chain: 1, updated_at: NOW - 9 * 3_600_000 }, NOW)).not.toBe("Synced");
});

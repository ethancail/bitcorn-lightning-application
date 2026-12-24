// guards: logic
// catches: a member who never paid called lapsed

import { expect, it } from "vitest";
import { paidThroughNote } from "./paidThroughNote";

const at = (day: number, hour: number) => new Date(2026, 8, day, hour).getTime(); // September 2026, local time

it("says lapsed only of a member who has paid", () => {
  const now = at(23, 9);
  expect(paidThroughNote(at(18, 9), null, now)).not.toContain("lapsed");
  expect(paidThroughNote(at(18, 9), at(1, 9), now)).toContain("lapsed");
});

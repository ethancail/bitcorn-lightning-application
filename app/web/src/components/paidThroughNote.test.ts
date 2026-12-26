// guards: logic
// catches: a member who never paid called lapsed; a date later today called tomorrow

import { expect, it } from "vitest";
import { paidThroughNote } from "./paidThroughNote";

const at = (day: number, hour: number) => new Date(2026, 8, day, hour).getTime(); // September 2026, local time

it("says lapsed only of a member who has paid", () => {
  const now = at(23, 9);
  expect(paidThroughNote(at(18, 9), null, now)).not.toContain("lapsed");
  expect(paidThroughNote(at(18, 9), at(1, 9), now)).toContain("lapsed");
});

it("counts calendar days, not blocks of 24 hours", () => {
  const now = at(23, 9);
  const note = (day: number, hour: number) => paidThroughNote(at(day, hour), at(1, 9), now);
  expect(note(23, 17)).toBe(note(23, 9)); // later today reads as now does
  expect(note(24, 23)).toBe(note(24, 1)); // both ends of tomorrow read the same
  expect(note(24, 1)).not.toBe(note(23, 17));
  expect(note(22, 17)).toBe(note(22, 1)); // and of yesterday
  expect(note(22, 17)).not.toBe(note(23, 9));
});

// guards: consent-text
// Editor-facing copy for the Daybreak Editor (spec §3.4.5): the lines that tell
// the editor whether an edition reached members. A save that was Publish's
// first step and failed says "Nothing was published."; a plain save never
// claims anything about publishing; and the outcome strings say what members
// can and cannot see (ruling 5, 2026-12-09: disclosure lines are consent-text).

import { describe, expect, it } from "vitest";
import { PUBLISH_FAILED, PUBLISHED, SAVED, saveFailedCopy } from "./editorCopy";

describe("whether an edition reached members", () => {
  it("a save that was Publish's first step says nothing was published; a plain save does not", () => {
    expect(saveFailedCopy({ code: "worker_unreachable" }, true)).toContain("Nothing was published.");
    expect(saveFailedCopy({ code: "worker_unreachable" }, false)).not.toContain("published");
  });

  it("outcomes", () => {
    expect(SAVED).toBe("Saved. Members won't see this until you publish.");
    expect(PUBLISHED).toBe("Published. Members can see this edition now.");
    expect(PUBLISH_FAILED).toBe("Saved, but not published. Your text is saved — try publishing again.");
  });
});

// guards: consent-text
// Editor-facing copy for the Daybreak Editor (spec §3.4.5): the lines that tell
// the editor whether an edition reached members. A save that was Publish's
// first step and failed says "Nothing was published."; a plain save never
// claims anything about publishing (ruling 5, 2026-12-09: disclosure lines are
// consent-text).

import { describe, expect, it } from "vitest";
import { saveFailedCopy } from "./editorCopy";

describe("whether an edition reached members", () => {
  it("a save that was Publish's first step says nothing was published; a plain save does not", () => {
    expect(saveFailedCopy({ code: "worker_unreachable" }, true)).toContain("Nothing was published.");
    expect(saveFailedCopy({ code: "worker_unreachable" }, false)).not.toContain("published");
  });
});

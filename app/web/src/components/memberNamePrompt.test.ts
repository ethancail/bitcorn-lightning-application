// guards: consent-text
import { describe, it, expect } from "vitest";
import { memberNamePromptFor } from "./memberNamePrompt";

// The member-name prompt's disclosure: where the name a member adds goes —
// shared with BitCorn, never announced to the Lightning network. A member
// agrees to share their name on the strength of this sentence (spec
// 2026-09-23-member-name-prompt §8; BODY ACCEPTED, Ethan, 2026-09-28, D8 spec
// §10). Hardcoded on purpose, so a revision fails this file.

const BODY =
  "It's shared with BitCorn so we know who you are. It's never announced to the Lightning network.";

describe("memberNamePromptFor", () => {
  it("§9.4 paired positive: loaded with NO name → the prompt, with its disclosure", () => {
    expect(memberNamePromptFor({ state: "loaded", bitcorn_name: null })).toMatchObject({
      render: true,
      body: BODY,
    });
  });
});

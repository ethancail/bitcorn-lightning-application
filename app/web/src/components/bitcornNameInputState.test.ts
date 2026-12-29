// guards: protocol
// The name field allows what the node's own check allows
// (app/api/src/profile/nameValidation.test.ts holds the same list): a mark that
// only the field refused could never be saved. No ':', on which the name's
// signature depends.
import { expect, it } from "vitest";
import { bitcornNameInputState } from "./bitcornNameInputState";

it("allows exactly these marks, and no accents", () => {
  const allowed = [...Array(256).keys()].map((c) => String.fromCharCode(c))
    .filter((c) => !/[A-Za-z0-9\s]/.test(c) && bitcornNameInputState(`a${c}b`).valid);
  expect(allowed.join("")).toBe("!&'(),-./?_");
});

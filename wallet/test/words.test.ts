// guards: logic
// catches: a member sent to the wrong one of their 12 words, or told that a right one is wrong
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyFromWords } from "../src/account.ts";
import { Failure } from "../src/failure.ts";

const PAPER = "test test test test test test test test test test test junk";
const found = (typed: string) => { try { keyFromWords(typed); return null; } catch (err) { assert.ok(err instanceof Failure && !/bild|hose/.test(err.message)); return err.found; } };

test("what is wrong with the 12 words as they were typed", () => {
  assert.equal(found(PAPER), null);
  assert.equal(found(PAPER.split(" ").map((w, i) => `${i + 1}. ${w.toUpperCase()}`).join("\n")), null); // copied with their numbers
  assert.deepEqual(found(PAPER.slice(5)), { count: 11 });
  assert.deepEqual(found("test test test test bild test test test test test test hose"), { wrong: [{ place: 5, word: "bild" }, { place: 12, word: "hose" }] });
});

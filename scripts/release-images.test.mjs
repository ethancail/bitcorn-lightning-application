// guards: protocol, integrity
// catches: main showing a version whose images are missing, and a published version tag being replaced
//
//   node --test scripts/release-images.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { allReady, judge, mayBuild } from "./release-images.mjs";

const both = (source) => ({ "linux/amd64": source, "linux/arm64": source });

test("permit: a missing tag is built, and three images from this source on both arches pass", () => {
  assert.equal(mayBuild(judge(null, "s1")), true);
  assert.equal(mayBuild(judge(both("s1"), "s1")), false);
  assert.equal(allReady(["a", "b", "c"].map((s) => judge(both(s), s))), true);
});

test("refuse: one image missing, or on one arch only, or from another source; and no build over another source", () => {
  const ready = judge(both("s1"), "s1");
  for (const bad of [null, { "linux/amd64": "s1" }, both("s0"), { ...both("s1"), "linux/arm64": "s0" }]) {
    assert.equal(allReady([ready, ready, judge(bad, "s1")]), false, JSON.stringify(bad));
  }
  assert.equal(allReady([judge({ "linux/amd64": "s0" }, "s1")], true), false, "one arch only, source not compared");
  assert.throws(() => mayBuild(judge(both("s0"), "s1")), /different image/);
});

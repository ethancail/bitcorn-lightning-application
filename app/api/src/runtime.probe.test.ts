// guards: integrity
// RUNTIME PROBE — asserts the version the SUITE runs on, from inside the suite.
//
// WHY THIS FILE EXISTS. Prepending a pinned Node's bin directory to PATH does
// not prove the test runner used it: `npx vitest` resolves node through the
// shebang, so a shell-level `node --version` echo proves only that the ECHO ran
// on the pinned Node. It says nothing about the process executing the tests.
// Four commits shipped on evidence gathered under the wrong runtime; this is the
// check that makes that class of mistake loud instead of silent.
//
// The repo pins Node 24 (.nvmrc = "24.22.3"; app/api/Dockerfile builds and runs
// on node:24.22.3-slim, by digest). crypto.X509Certificate — which the
// cert-expiry work depends on — has existed since Node 15.6, so a NEWER runtime
// would not fail the cert tests. It would just mean the evidence came from a
// runtime production never uses. Hence an exact-major assertion rather than a
// floor.

import { describe, it, expect } from "vitest";

const EXPECTED_MAJOR = 24; // .nvmrc = "24.22.3"; Dockerfile = node:24.22.3-slim

describe("test runtime", () => {
  it(`runs on Node ${EXPECTED_MAJOR}.x`, () => {
    // Printed UNCONDITIONALLY, not only on failure. A green assertion leaves the
    // version unevidenced, and the runtime is a fact reports have to quote — the
    // message below only surfaces when the check already failed.
    console.log(`[runtime-probe] process.version = ${process.version}`);
    const major = Number(process.version.replace(/^v/, "").split(".")[0]);
    expect(
      major,
      `suite is running on ${process.version} (execPath ${process.execPath}), ` +
        `but this repo pins Node ${EXPECTED_MAJOR} via .nvmrc and node:24.22.3-slim. ` +
        `Evidence gathered on another major does not describe production.`,
    ).toBe(EXPECTED_MAJOR);
  });

  it("has crypto.X509Certificate available (the cert-expiry work depends on it)", async () => {
    const { X509Certificate } = await import("crypto");
    expect(typeof X509Certificate).toBe("function");
  });
});

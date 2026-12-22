// guards: trust
// Catches: a sign-in accepted when another node signed it, or when the challenge is malformed; and a good
// sign-in called invalid, with internal text in the answer, because the treasury's own LND was down.

import { beforeEach, describe, expect, it, vi } from "vitest";

const lnd = vi.hoisted(() => ({ signedBy: "", fails: null as unknown }));
vi.mock("../lightning/lnd", () => ({
  lndVerifyMessage: async () => {
    if (lnd.fails) throw lnd.fails;
    return lnd.signedBy;
  },
}));

import { verifyChallengeSignature } from "./challengeAuth";

const MEMBER = "03" + "aa".repeat(32);
const OTHER_NODE = "02" + "ee".repeat(32);
const challenge = (pubkey = MEMBER) => `bitcorn:token-request:${pubkey}:${Math.floor(Date.now() / 1000)}`;

beforeEach(() => {
  lnd.signedBy = MEMBER;
  lnd.fails = null;
});

describe("verifyChallengeSignature", () => {
  it("accepts a challenge signed by the node it names", async () => {
    await expect(verifyChallengeSignature(challenge(), "sig")).resolves.toMatchObject({ verified_pubkey: MEMBER });
  });

  it("refuses a challenge signed by another node", async () => {
    lnd.signedBy = OTHER_NODE;
    await expect(verifyChallengeSignature(challenge(), "sig")).rejects.toMatchObject({
      reason: "claimed_pubkey_mismatch",
    });
  });

  it("refuses a malformed challenge, even when the signature recovers a member", async () => {
    await expect(verifyChallengeSignature(challenge("not-a-pubkey"), "sig")).rejects.toMatchObject({
      reason: "malformed_challenge",
    });
  });

  it.each([
    ["LND can't decode it", [503, "UnexpectedVerifyMessageError", { err: { code: 2, details: "failed to decode signature: illegal data" } }]],
    ["no key can be recovered from it", [503, "ExpectedPublicKeyInVerifyMessageResponse"]],
  ])("refuses a signature when %s, without LND's words", async (_why, error) => {
    lnd.fails = error;
    await expect(verifyChallengeSignature(challenge(), "sig")).rejects.toMatchObject({
      reason: "signature_invalid",
      message: "the signature could not be verified",
    });
  });

  it.each([
    ["down", [503, "UnexpectedVerifyMessageError", { err: { code: 14, details: "No connection established" } }]],
    ["still starting", [503, "UnexpectedVerifyMessageError", { err: { code: 2, details: "the RPC server is in the process of starting up" } }]],
    ["too slow", new Error("lndVerifyMessage timed out")],
  ])("does not blame the signature when the treasury's LND is %s", async (_why, error) => {
    lnd.fails = error;
    await expect(verifyChallengeSignature(challenge(), "sig")).rejects.toBe(error);
  });
});

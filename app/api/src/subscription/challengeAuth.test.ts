// guards: trust
// Catches: a sign-in accepted when another node signed it, or when the challenge is malformed.

import { beforeEach, describe, expect, it, vi } from "vitest";

const lnd = vi.hoisted(() => ({ signedBy: "" }));
vi.mock("../lightning/lnd", () => ({ lndVerifyMessage: async () => lnd.signedBy }));

import { verifyChallengeSignature } from "./challengeAuth";

const MEMBER = "03" + "aa".repeat(32);
const OTHER_NODE = "02" + "ee".repeat(32);
const challenge = (pubkey = MEMBER) => `bitcorn:token-request:${pubkey}:${Math.floor(Date.now() / 1000)}`;

beforeEach(() => {
  lnd.signedBy = MEMBER;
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
});

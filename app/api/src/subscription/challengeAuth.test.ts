// guards: trust
// Catches: a sign-in accepted when another node signed it, or when the challenge is malformed; and a good
// sign-in called invalid, with internal text in the answer, because the treasury's own LND was down;
// a copied sign-in that works again; and a node refused because it asked twice in one second.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lnd = vi.hoisted(() => ({ signedBy: "", fails: null as unknown, meanwhile: null as null | (() => void) }));
vi.mock("../lightning/lnd", () => ({
  lndVerifyMessage: async () => {
    lnd.meanwhile?.();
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
  lnd.meanwhile = null;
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

describe("each signed request counts once", () => {
  let start = Date.now();
  const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
  const refused = (reason: string) => ({ reason });
  beforeEach(() => {
    start += 86_400_000; // clear of the requests before
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
  });
  afterEach(() => void vi.useRealTimers());

  it("the same one is refused for as long as it could still pass; a node that asks twice in a second is not", async () => {
    const first = challenge();
    await verifyChallengeSignature(first, "sig");
    at(1); // the same second's second request: the same text, so the same signature
    await expect(verifyChallengeSignature(first, "sig")).resolves.toMatchObject({ verified_pubkey: MEMBER });
    for (const s of [10, 60]) {
      at(s);
      await expect(verifyChallengeSignature(first, "sig")).rejects.toMatchObject(refused("already_used"));
      await expect(verifyChallengeSignature(challenge(), "sig")).resolves.toMatchObject({ verified_pubkey: MEMBER });
    }
    at(61);
    await expect(verifyChallengeSignature(first, "sig")).rejects.toMatchObject(refused("timestamp_out_of_window"));
  });

  it("a copy sent in the last second is refused though LND takes three to check it", async () => {
    const first = challenge();
    await verifyChallengeSignature(first, "sig");
    at(60);
    lnd.meanwhile = () => at(63);
    await expect(verifyChallengeSignature(first, "sig")).rejects.toMatchObject(refused("already_used"));
  });

  it("a request that failed the check uses nothing up", async () => {
    const first = challenge();
    lnd.signedBy = OTHER_NODE;
    await expect(verifyChallengeSignature(first, "sig")).rejects.toMatchObject(refused("claimed_pubkey_mismatch"));
    lnd.signedBy = MEMBER;
    at(30);
    await expect(verifyChallengeSignature(first, "sig")).resolves.toMatchObject({ verified_pubkey: MEMBER });
  });

  it("a clock that runs a little fast is let in, once; one further ahead is not", async () => {
    at(50);
    const ahead = challenge();
    at(0);
    await expect(verifyChallengeSignature(ahead, "sig")).resolves.toMatchObject({ verified_pubkey: MEMBER });
    at(100); // still young enough by its own date
    await expect(verifyChallengeSignature(ahead, "sig")).rejects.toMatchObject(refused("already_used"));
    at(200);
    const tooFar = challenge();
    at(130);
    await expect(verifyChallengeSignature(tooFar, "sig")).rejects.toMatchObject(refused("timestamp_out_of_window"));
  });
});

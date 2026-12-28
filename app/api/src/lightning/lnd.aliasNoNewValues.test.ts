// guards: protocol
// updateNodeAlias against LND's two kinds of answer: "no new values" (the name
// is already set) is success; any other LND error still reaches the caller.

import { beforeEach, describe, expect, it, vi } from "vitest";

const lndAnswer = vi.hoisted(() => ({ error: null as unknown }));

vi.mock("ln-service", () => ({
  authenticatedLndGrpc: () => ({ lnd: { mocked: true } }),
  updateAlias: async () => { if (lndAnswer.error) throw lndAnswer.error; },
}));
vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  const readable = { existsSync: () => true, readFileSync: () => Buffer.from("x") };
  return { ...actual, ...readable, default: { ...actual, ...readable } };
});

import { invalidateLndClient, updateNodeAlias } from "./lnd";

/** The shape `lightning` rejects with: [503, code, {err: the gRPC error}]. */
const grpcFailure = (details: string) => [
  503,
  "UnexpectedErrorUpdatingNodeAlias",
  { err: Object.assign(new Error(`2 UNKNOWN: ${details}`), { code: 2, details }) },
];

beforeEach(() => invalidateLndClient());

describe("updateNodeAlias", () => {
  it("permits LND's 'no new values': the name is already set", async () => {
    lndAnswer.error = grpcFailure("unable to detect any new values to update the node announcement");
    await expect(updateNodeAlias("Prairie Farm")).resolves.toBeUndefined();
  });

  it("refuses any other LND error", async () => {
    lndAnswer.error = grpcFailure("unable to sign the node announcement");
    await expect(updateNodeAlias("Prairie Farm")).rejects.toBe(lndAnswer.error);
  });
});

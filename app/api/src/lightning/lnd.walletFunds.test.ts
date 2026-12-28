// guards: protocol, money
// getLndWalletFunds asks LND directly, past ln-service's typed calls, for the
// reserve ln-service drops. This catches a library update that moves the call,
// and an answer read as the wrong figure.

import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ answer: {} as Record<string, unknown>, err: null as unknown }));

vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authenticatedLndGrpc: () => ({
    lnd: {
      default: {
        walletBalance: (_req: object, cb: (err: unknown, res?: unknown) => void) => cb(h.err, h.answer),
      },
    },
  }),
}));
vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  const fake = { ...actual, existsSync: () => true, readFileSync: () => Buffer.from("x") };
  return { ...fake, default: fake };
});

import { getLndWalletFunds } from "./lnd";

describe("getLndWalletFunds", () => {
  it("the installed library still offers the call, and its LND definition still names the reserve", async () => {
    const { authenticatedLndGrpc } = await vi.importActual<typeof import("ln-service")>("ln-service");
    const { lnd } = authenticatedLndGrpc({ macaroon: "00", socket: "127.0.0.1:1" } as never);
    const call = (lnd as any).default.walletBalance;
    expect(typeof call).toBe("function");
    const answer = call.responseDeserialize
      ? call.responseDeserialize(Buffer.from([0x30, 0xa0, 0x9c, 0x01])) // field 6, varint 20000
      : null;
    expect(answer).toMatchObject({ reserved_balance_anchor_chan: "20000" });
  });

  it("reads confirmed, confirmed plus unconfirmed, and the reserve", async () => {
    h.answer = { confirmed_balance: "68698", unconfirmed_balance: "1000", reserved_balance_anchor_chan: "20000" };
    expect(await getLndWalletFunds()).toEqual({ confirmed_sats: 68_698, total_sats: 69_698, reserve_sats: 20_000 });
  });

  it("an answer without the balance is an error, never a balance of nothing or of NaN", async () => {
    h.answer = {};
    await expect(getLndWalletFunds()).rejects.toEqual([503, "UnexpectedWalletFundsAnswer"]);
  });
});

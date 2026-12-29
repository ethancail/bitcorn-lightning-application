// guards: money, trust
// A member's withdrawal pays only an address of the node's own wallet, and the
// node checks that itself, at the quote and at the start: a caller that names
// another address, or one LND can't answer for, never reaches the swap service.

import { PassThrough } from "stream";
import type { IncomingMessage, ServerResponse } from "http";
import { beforeEach, describe, expect, it, vi } from "vitest";

const MEMBER = "02" + "11".repeat(32);
// Two valid mainnet addresses: the format check is the real one.
const OWN = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const OTHER = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

const stubs = vi.hoisted(() => ({
  createLoopOutQuote: vi.fn(),
  initiateSwap: vi.fn(),
  getLndChainAddresses: vi.fn(),
  ownsLndChainAddress: vi.fn(),
}));

vi.mock("./swapService", () => ({
  createLoopOutQuote: stubs.createLoopOutQuote,
  createLoopInQuote: vi.fn(),
  initiateSwap: stubs.initiateSwap,
  getSwapRequest: () => ({ id: "r1", node_pubkey: MEMBER, role: "member", swap_type: "loop_out", amount_sat: 250_000, quoted_fee_sat: 2_035 }),
  getSwapExecution: vi.fn(),
  getSwapEvents: vi.fn(),
  listSwapRequests: vi.fn(),
}));
vi.mock("./swapPolicy", () => ({ checkMemberLoopOutPolicy: async () => ({ ok: true }) }));
vi.mock("./treasuryLoopOutGuards", () => ({ checkTreasuryLoopOutGuards: vi.fn() }));
vi.mock("./loopProvider", () => ({ isLoopAvailable: async () => ({ available: true }) }));
vi.mock("./running", () => ({ assertNoneRunning: vi.fn() }));
vi.mock("../api/read", () => ({ getNodeInfo: () => ({ pubkey: MEMBER, node_role: "member", membership_status: "active" }) }));
vi.mock("../utils/membership", () => ({ assertActiveMember: vi.fn() }));
vi.mock("../lightning/lnd", () => ({ getLndChainAddresses: stubs.getLndChainAddresses, ownsLndChainAddress: stubs.ownsLndChainAddress }));
// No stored connection, so no old figures to read again (withdrawPreQuote.test.ts has those).
vi.mock("../lightning/hubChannel", () => ({ getHubChannelForDisplay: () => null }));
vi.mock("../lightning/persist-channels", () => ({ persistChannels: vi.fn() }));

import { handleMemberLoopOut, handleMemberLoopOutQuote } from "./swapRoutes";

async function send(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  body: unknown,
): Promise<{ status?: number; body?: any }> {
  const req = new PassThrough();
  req.end(JSON.stringify(body));
  const out: { status?: number; body?: any } = {};
  const res = {
    writeHead: (status: number) => { out.status = status; return res; },
    end: (raw: string) => { out.body = JSON.parse(raw); },
  } as unknown as ServerResponse;
  await handler(req as unknown as IncomingMessage, res);
  return out;
}
const quote = (address: string) => send(handleMemberLoopOutQuote, { amount_sat: 250_000, destination_address: address });
const start = (address: string) => send(handleMemberLoopOut, { swap_request_id: "r1", destination_address: address });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  stubs.getLndChainAddresses.mockResolvedValue(["bc1qearlier", OWN]);
  stubs.ownsLndChainAddress.mockResolvedValue(false); // an LND that can't sign: the list decides
  stubs.createLoopOutQuote.mockResolvedValue({ swapRequest: { id: "r1", swap_type: "loop_out" }, quote: {} });
  stubs.initiateSwap.mockResolvedValue({ id: "r1" });
});

describe("a member's withdrawal goes only to the node's own wallet", () => {
  it("an address of the wallet is quoted and started", async () => {
    expect((await quote(OWN)).status).toBe(200);
    expect((await start(OWN)).status).toBe(200);
    expect(stubs.initiateSwap).toHaveBeenCalledWith("r1", OWN, expect.anything());
  });

  it("a wallet with too many addresses to list in time can still withdraw, and only to itself", async () => {
    stubs.getLndChainAddresses.mockRejectedValue(new Error("ETIMEDOUT"));
    stubs.ownsLndChainAddress.mockImplementation(async (a: string) => a === OWN);
    expect((await quote(OWN.toUpperCase())).status).toBe(200);
    expect((await start(OWN)).status).toBe(200);
    expect(await quote(OTHER)).toMatchObject({ status: 503, body: { error: "address_unchecked" } });
  });

  it("another address is refused at the quote and at the start", async () => {
    expect(await quote(OTHER)).toMatchObject({ status: 400, body: { error: "address_not_own" } });
    expect(await start(OTHER)).toMatchObject({ status: 400, body: { error: "address_not_own" } });
    expect(stubs.createLoopOutQuote).not.toHaveBeenCalled();
    expect(stubs.initiateSwap).not.toHaveBeenCalled();
  });

  it("an address LND can't answer for is refused at both", async () => {
    stubs.getLndChainAddresses.mockRejectedValue(new Error("LND down"));
    expect(await quote(OWN)).toMatchObject({ status: 503, body: { error: "address_unchecked" } });
    expect(await start(OWN)).toMatchObject({ status: 503, body: { error: "address_unchecked" } });
    expect(stubs.createLoopOutQuote).not.toHaveBeenCalled();
    expect(stubs.initiateSwap).not.toHaveBeenCalled();
  });
});

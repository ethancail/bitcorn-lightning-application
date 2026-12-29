// guards: money, consent-text
// A start whose answer was lost must lead to the swap that is running, never to
// a second one, and the page may say that nothing started only when the node does.

import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ getSwap: vi.fn(), getSwapHistory: vi.fn() }));
vi.mock("../api/client", () => ({ api }));
import { startOutcome } from "./startOutcome";

const swap = (status: string, failure_reason: string | null = null, id = "mine") =>
  ({ id, status, failure_reason, swap_type: "loop_out", updated_at: Date.now() }) as any;
const node = (...answers: any[]) => {
  for (const a of answers) {
    if (a) api.getSwap.mockResolvedValueOnce({ swap_request: a });
    else api.getSwap.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  }
};
const refused = (status: number, code: string, detail?: string) => Object.assign(new Error(code), { status, code, detail });
const LOST = new TypeError("Failed to fetch");
const ask = (e: unknown) => startOutcome(e, "mine", "loop_out", async () => {});

beforeEach(() => { api.getSwap.mockReset().mockRejectedValue(LOST); api.getSwapHistory.mockReset(); });

describe("follows the request when it has started", () => {
  it.each([
    ["the answer was lost", LOST],
    ["a proxy gave up waiting", refused(504, "Gateway Time-out")],
    ["the quote is used", refused(409, "swap_not_executable", "This quote has already been used…")],
    ["the running swap holds the room", refused(429, "policy_violation", "Insufficient…")],
  ])("%s", async (_name, e) => {
    node(swap("initiated"));
    expect(await ask(e)).toMatchObject({ follow: { id: "mine" } });
  });

  it("the phone is offline for a moment, or the node is still at its checks: it asks again", async () => {
    node(null, swap("quote_created"), swap("initiating"));
    expect(await ask(LOST)).toMatchObject({ follow: { status: "initiating" } });
  });

  it("another swap is running: that one, with the node's sentence", async () => {
    api.getSwapHistory.mockResolvedValue({ swaps: [swap("executing", null, "other")] });
    expect(await ask(refused(409, "swap_running", "why"))).toEqual({ follow: expect.objectContaining({ id: "other" }), note: "why" });
  });
});

describe("stays on the quote", () => {
  it("a refusal before the start keeps its own sentence", async () => {
    node(swap("quote_created"));
    expect(await ask(refused(409, "route_not_found", "No route."))).toEqual({ error: "No route." });
  });

  it("a start Loop refused keeps its own sentence", async () => {
    node(swap("failed", "loop_failed"));
    expect(await ask(refused(502, "loop_failed", "Couldn't confirm."))).toEqual({ error: "Couldn't confirm." });
  });

  it("the node never answers: the page doesn't claim that nothing started", async () => {
    const r = await ask(LOST);
    expect((r as any).error).toMatch(/can't tell whether your withdrawal started/);
    expect((r as any).error).not.toMatch(/hasn't started|nothing was sent/);
  });
});

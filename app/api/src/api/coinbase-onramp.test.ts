// guards: logic, consent-text
// catches: a lasting Coinbase failure told as "try again", a passing one told
// as lasting, a stalled Worker leaving the member waiting, and a failure that
// doesn't say nothing was bought.
//
// The Worker is a stubbed global fetch; the token refresh is stubbed at
// subscription/tokenRefresh. The real workerFetch is in the path.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.COINBASE_APP_ID = "test-app-id";
process.env.COINBASE_WORKER_URL = "https://worker.invalid";

const token = vi.hoisted(() => ({ getCachedTokenIfFresh: vi.fn(), refreshLocalToken: vi.fn() }));
vi.mock("../subscription/tokenRefresh", () => token);
vi.mock("../lightning/lnd", () => ({ createLndChainAddress: vi.fn() }));

const { ONRAMP_SESSION_TIMEOUT_MS, onrampFailureFor, openOnrampSession } = await import("./coinbase-onramp");

const ORDER = { asset: "BTC", address: "bc1qtest" } as const;
const PASSING = "onramp_unavailable";

beforeEach(() => {
  vi.useFakeTimers();
  token.getCachedTokenIfFresh.mockReset().mockReturnValue({ jwt: "jwt" });
  token.refreshLocalToken.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Worker's answer, mapped", () => {
  it.each([
    ["Coinbase unreachable, slow, 5xx or 429", 502, "coinbase_unavailable"],
    ["a Worker from before the codes: plain text", 502, null],
    ["Cloudflare's own rate limit page", 429, null],
  ])("passing: %s", (_name, status, code) => {
    const failure = onrampFailureFor(status, code);
    expect(failure.error).toBe(PASSING);
    expect(failure.detail).toContain("Nothing was bought");
  });

  it.each([
    ["Coinbase refuses the request", 502, "coinbase_refused", "onramp_refused"],
    ["the CDP key can't sign", 503, "cdp_key_unusable", "onramp_not_set_up"],
    ["the Worker has no membership key", 503, "service_unconfigured", "onramp_not_set_up"],
    ["a Worker without the route", 404, null, "onramp_not_set_up"],
    ["the Worker won't take the address", 400, "invalid_address", "onramp_not_set_up"],
    ["no membership token", 401, "missing", "membership_token_missing"],
    ["a lapsed membership", 403, "scope_insufficient", "membership_required"],
  ])("lasting: %s", (_name, status, code, error) => {
    const failure = onrampFailureFor(status, code);
    expect(failure.error).toBe(error);
    expect(failure.detail).toContain("Nothing was bought");
    expect(failure.detail).not.toMatch(/try again/i);
  });
});

describe("no token to send: whether the treasury could still give one decides it", () => {
  // workerFetch asks for a token at most once in 30 s; each case is past that.
  let minute = 0;
  beforeEach(() => {
    vi.setSystemTime(1_800_000_000_000 + ++minute * 60_000);
    token.getCachedTokenIfFresh.mockReturnValue(null);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "missing" }, { status: 401 })));
  });

  it.each([
    ["passing: the treasury didn't answer in time", { reason: "transport_error" }, PASSING],
    ["passing: the treasury answered 500", { reason: "denied", status: 500 }, PASSING],
    ["lasting: the treasury refused this node", { reason: "denied", status: 402 }, "membership_token_missing"],
    ["lasting: there is no treasury URL", { reason: "transport_error", no_treasury_url: true }, "membership_token_missing"],
  ])("%s", async (_name, refresh, error) => {
    token.refreshLocalToken.mockResolvedValue({ ok: false, ...refresh });
    expect(await openOnrampSession(ORDER)).toMatchObject({ ok: false, failure: { error } });
  });

  it("passing while another call is still asking the treasury, lasting once it has refused", async () => {
    let answer!: (result: unknown) => void;
    token.refreshLocalToken.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const first = openOnrampSession(ORDER);
    expect(await openOnrampSession(ORDER)).toMatchObject({ ok: false, failure: { error: PASSING } });
    answer({ ok: false, reason: "denied", status: 402 });
    expect(await first).toMatchObject({ ok: false, failure: { error: "membership_token_missing" } });
  });
});

describe("the wait is bounded, and a timeout is a passing problem", () => {
  it("a Worker that never answers", async () => {
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const out = openOnrampSession(ORDER);
    await vi.advanceTimersByTimeAsync(ONRAMP_SESSION_TIMEOUT_MS);
    expect(await out).toMatchObject({ ok: false, failure: { error: PASSING } });
    expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
  });

  it("a token refresh that never ends, which the signal can't reach", async () => {
    vi.setSystemTime(1_900_000_000_000);
    token.getCachedTokenIfFresh.mockReturnValue(null);
    token.refreshLocalToken.mockReturnValue(new Promise(() => {}));
    vi.stubGlobal("fetch", vi.fn());
    const out = openOnrampSession(ORDER);
    await vi.advanceTimersByTimeAsync(ONRAMP_SESSION_TIMEOUT_MS);
    expect(await out).toMatchObject({ ok: false, failure: { error: PASSING } });
  });
});

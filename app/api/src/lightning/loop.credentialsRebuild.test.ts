// guards: protocol
// catches: Loop gone until the API restarts, because the client kept loopd's old certificate or macaroon; or a call cut off by the change
//
// The certificate and macaroon are real files in a scratch folder; only gRPC is
// a double. It counts the clients made, and keeps each call open until the test
// answers it.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const g = vi.hoisted(() => ({
  made: 0,
  closed: 0,
  calls: [] as { client: number; answer: (err: unknown, res?: unknown) => void }[],
}));

vi.mock("@grpc/proto-loader", () => ({ loadSync: () => ({}) }));
vi.mock("@grpc/grpc-js", () => {
  class FakeSwapClient {
    n = ++g.made;
    ListSwaps(_r: unknown, _o: unknown, answer: (err: unknown, res?: unknown) => void) { g.calls.push({ client: this.n, answer }); }
    GetLiquidityParams(_r: unknown, _o: unknown, cb: (err: unknown, res?: unknown) => void) { cb(null, {}); }
    close() { g.closed++; }
  }
  return {
    loadPackageDefinition: () => ({ looprpc: { SwapClient: FakeSwapClient } }),
    credentials: { createSsl: () => ({}), createFromMetadataGenerator: () => ({}), combineChannelCredentials: () => ({}) },
    Metadata: class { add() {} },
  };
});

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "loop-credentials-"));
const CERT = path.join(DIR, "tls.cert");
const MACAROON = path.join(DIR, "loop.macaroon");
let loop: typeof import("./loop");

beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(CERT, "cert 1");
  fs.writeFileSync(MACAROON, "macaroon 1");
  vi.stubEnv("LOOP_TLS_CERT_PATH", CERT);
  vi.stubEnv("LOOP_MACAROON_PATH", MACAROON);
  loop = await import("./loop");
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(DIR, { recursive: true, force: true });
});

it.each([["certificate", CERT], ["macaroon", MACAROON]])(
  "a new %s: the next call gets a new client, and the call under way finishes on the old one",
  async (_what, file) => {
    const underWay = loop.listLoopSwaps();
    fs.appendFileSync(file, ", renewed");
    const next = loop.listLoopSwaps();

    const [a, b] = g.calls.splice(0);
    expect(b.client).toBe(a.client + 1);
    expect(g.closed).toBe(0);
    a.answer(null, { swaps: [] });
    b.answer(null, { swaps: [] });
    await expect(underWay).resolves.toEqual([]);
    await expect(next).resolves.toEqual([]);
  },
);

it("failed calls never make a new client while both files are unchanged", async () => {
  const before = g.made;
  for (let i = 0; i < 3; i++) {
    const call = loop.listLoopSwaps();
    g.calls.splice(0)[0].answer({ code: 16, details: "permission denied" });
    await expect(call).rejects.toThrow("permission denied");
  }
  expect(g.made).toBe(before);
});

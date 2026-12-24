// guards: logic
// catches: a failed LND read answered as "no channel here", which invites a second channel to the same peer

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-recommended-peers-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const PEER = "02" + "ab".repeat(32);
const lnd = vi.hoisted(() => ({ peers: vi.fn(), channels: vi.fn() }));
vi.mock("./lightning/lnd", async (original) => ({
  ...(await original<typeof import("./lightning/lnd")>()),
  getLndPeers: lnd.peers,
  getLndChannels: lnd.channels,
}));
vi.mock("./lib/workerFetch", async (original) => ({
  ...(await original<typeof import("./lib/workerFetch")>()),
  workerFetch: async () => new Response(JSON.stringify([{ id: "p", pubkey: PEER }])),
}));

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
});

function get(url: string): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, {
    method: "GET",
    url,
    headers: { host: "localhost:3101" },
    socket: { remoteAddress: "127.0.0.1" },
  });
  req.end();
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { resolve({ status, body: c ? JSON.parse(c.toString()) : null }); },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
  });
}

describe("GET /api/network/recommended-peers", () => {
  it("answers 503 when the channels can't be read (refuse)", async () => {
    lnd.peers.mockResolvedValue({ peers: [] });
    lnd.channels.mockRejectedValue([503, "GetChannelsErr", { err: { code: 14 } }]);
    expect(await get("/api/network/recommended-peers")).toEqual({
      status: 503,
      body: { error: "lnd_unavailable" },
    });
  });

  it("reports the channel when both reads succeed (permit)", async () => {
    lnd.peers.mockResolvedValue({ peers: [{ public_key: PEER }] });
    lnd.channels.mockResolvedValue({ channels: [{ id: "1x1x1", partner_public_key: PEER }] });
    const { status, body } = await get("/api/network/recommended-peers");
    expect(status).toBe(200);
    expect(body[0]).toMatchObject({ connected: true, has_channel: true });
  });
});

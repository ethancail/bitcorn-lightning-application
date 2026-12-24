// guards: trust
// Route-level coverage for GET /api/node/lnd-probe.
//
// This is the repo's first test that drives a route through the real dispatch
// chain. It became possible only at ee8903f, where index.ts's createServer
// callback was extracted to the exported handleRequest() and the five
// module-scope boot statements moved behind a require.main guard (PR #279), so
// importing index.ts binds no listener and constructs no server.
//
// WHY THIS EXISTS ALONGSIDE lndProbeRoute.test.ts. That suite proves the probe
// classifies faults correctly, with deps injected, and pins the report's exact
// keys. It cannot prove the branch is wired: that the path literal dispatches
// at all, or that the node-role check refuses a member. Those are properties of
// index.ts, so they need index.ts.
//
// ⚠ NO LND CONTACT. LND_DIR points at an empty scratch dir, so isLndAvailable()
// (lnd.ts:93-101, an fs.existsSync pair) is false and runLndHealthProbe
// short-circuits to files_absent with probe_calls_attempted: 0 — before any
// client is built or any socket is opened. That is what makes driving the real
// route safe here (lndHealth.test.ts's done-when 2 proves the short-circuit).

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// index.ts transitively imports ./db, which opens SQLite at its own module
// scope. Point it at a scratch dir, same as index.boot.test.ts.
const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-probe-route-db-"));
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));
process.env.DB_DIR = TMP_DB;

// An EMPTY lnd dir: tls.cert and admin.macaroon are both absent, so the probe
// reports files_absent without reaching for a client or a socket.
const TMP_LND = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-probe-route-lnd-"));
afterAll(() => fs.rmSync(TMP_LND, { recursive: true, force: true }));
process.env.LND_DIR = TMP_LND;

// node_role is what the branch's guard reads. Mocked so each case can set the
// role directly; assertTreasury itself is the real implementation.
const roleState = vi.hoisted(() => ({ node: null as { node_role?: string } | null }));

vi.mock("../api/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/read")>();
  return { ...actual, getNodeInfo: () => roleState.node };
});

const { handleRequest } = await import("../index");

// ─── Minimal req/res doubles ────────────────────────────────────────────────

interface Captured {
  status: number | null;
  headers: Record<string, unknown>;
  body: string;
  ended: boolean;
}

function fakeRes(): { res: any; captured: Captured } {
  const captured: Captured = { status: null, headers: {}, body: "", ended: false };
  const res = {
    setHeader(name: string, value: unknown) {
      captured.headers[name] = value;
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      captured.status = status;
      if (headers) Object.assign(captured.headers, headers);
      return res;
    },
    end(chunk?: string) {
      if (chunk) captured.body += chunk;
      captured.ended = true;
      return res;
    },
  };
  return { res, captured };
}

async function get(url: string): Promise<Captured> {
  const { res, captured } = fakeRes();
  const req = { method: "GET", url, headers: {} } as any;
  await handleRequest(req, res);
  return captured;
}

const PROBE_PATH = "/api/node/lnd-probe";

beforeEach(() => {
  roleState.node = null;
});

// ═══════════════════════════════════════════════════════════════════════════
// THE BRANCH DISPATCHES, AND THE ROLE CHECK GATES IT — both directions.
// ═══════════════════════════════════════════════════════════════════════════

describe("GET /api/node/lnd-probe — treasury node", () => {
  it("dispatches and returns 200 with a JSON report", async () => {
    roleState.node = { node_role: "treasury" };
    const out = await get(PROBE_PATH);

    // 404 here would mean the branch never matched — the whole point of the
    // path-literal contract the flip query greps for.
    expect(out.status).toBe(200);
    expect(out.headers["Content-Type"]).toBe("application/json");
    expect(out.ended).toBe(true);
  });

});

describe("GET /api/node/lnd-probe — refused off the treasury", () => {
  it("returns 403 on a member node, not a report", async () => {
    roleState.node = { node_role: "member" };
    const out = await get(PROBE_PATH);

    expect(out.status).toBe(403);
    expect(JSON.parse(out.body).error).toBe("treasury_required");
    expect(JSON.parse(out.body)).not.toHaveProperty("scopes");
  });

  it("returns 403 on an external node", async () => {
    roleState.node = { node_role: "external" };
    expect((await get(PROBE_PATH)).status).toBe(403);
  });

  it("⚠ CARRIED LIMIT: 403 when node_role is absent entirely", async () => {
    // node_role is DERIVED from a successful getLndInfo() (sync.ts:11-18, :58),
    // so a treasury node that has never completed a first sync has no
    // lnd_node_info row and getNodeInfo() returns null. assertTreasury(undefined)
    // throws, so the total pre-existing-fault case cannot read this endpoint.
    // Pre-existing mechanism, unchanged by this arc — pinned here so it is
    // visible rather than folded into the member case.
    roleState.node = null;
    const out = await get(PROBE_PATH);
    expect(out.status).toBe(403);
    expect(JSON.parse(out.body).error).toBe("treasury_required");
  });
});

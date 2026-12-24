// guards: trust, money
// Behavioural control for the REMOVAL of POST /api/lightning/open-recommended-channel.
//
// Driven through the real exported handleRequest, on the same synthetic-request
// harness as action-confirmation.route.test.ts, because the question is what the
// SERVER does with the path now — not what a table says about it.
//
// ─── WHAT A DELETED MUTATION ROUTE ACTUALLY RETURNS, AND IT IS NOT 404 ──────
//
// handleRequest classifies every non-GET request BEFORE dispatch runs
// (index.ts, `const verdict = classifyMutation(method, url)`). A path in neither
// CONFIRMED_ROUTES nor EXEMPT_MUTATIONS classifies as "unknown", and
// default-require turns that into 400 confirmation_required — so the deleted
// route never reaches the dispatch chain at all, and the 404-shaped answer the
// chain would have given is unreachable.
//
// That is the correct outcome for a removal and it is worth pinning: the route
// is refused by the gate rather than merely missing from the chain, which means
// it fails CLOSED even if someone later re-adds a handler without classifying
// it. The discriminator is the `detail` string — an unclassified route says
// "is not classified", a classified-but-unconfirmed one says "send x-bitcorn-confirm".
//
// ─── THE PAIR ───────────────────────────────────────────────────────────────
//
// (i) refuses the deleted path. (ii), that the two SURVIVING
// openTreasuryChannel call sites still route past the gate and still refuse
// without a confirmation, is asserted once, in action-confirmation.route.test.ts
// (the documented shell idiom, and the three states).

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRMATION_HEADER } from "./action-confirmation";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-removal-test-"));
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));
process.env.DB_DIR = TMP_DB;

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

beforeAll(async () => {
  ({ handleRequest } = await import("../index"));
});

const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

type Captured = { status: number; body: any; raw: string };

function call(
  method: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Captured> {
  const raw = body === undefined ? "" : JSON.stringify(body);

  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = { "content-type": "application/json", ...headers };
  (req as any).socket = { remoteAddress: "127.0.0.1" };

  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      let parsed: any = null;
      try {
        parsed = chunks ? JSON.parse(chunks) : null;
      } catch {
        parsed = null;
      }
      resolve({ status, body: parsed, raw: chunks });
    };

    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) {
        status = s;
        return res;
      },
      end(c?: any) {
        if (c) chunks += c.toString();
        finish();
      },
      write(c: any) {
        if (c) chunks += c.toString();
        return true;
      },
    } as unknown as http.ServerResponse;

    void handleRequest(req, res);
    setImmediate(() => {
      (req as unknown as PassThrough).end(raw);
    });
    setTimeout(() => {
      if (!done) {
        status = -1;
        chunks = "";
        finish();
      }
    }, 4000);
  });
}

const REMOVED = "/api/lightning/open-recommended-channel";

// ═══════════════════════════════════════════════════════════════════════════
// (i) REFUSES — the deleted path is not served
// ═══════════════════════════════════════════════════════════════════════════

describe("the removed funding route is not served", () => {
  it("refuses POST with 400 unknown-classification, NOT 404", () => {
    return call("POST", REMOVED, { peer_id: "acinq", local_funding_amount_sat: 1_000_000 }).then(
      (r) => {
        expect(r.status).toBe(400);
        expect(r.body?.error).toBe("confirmation_required");
        // The discriminator. "is not classified" is the unknown-verdict branch;
        // a route still in CONFIRMED_ROUTES would say "send x-bitcorn-confirm".
        expect(r.body?.detail, `detail was: ${r.body?.detail}`).toContain("is not classified");
      },
    );
  });

  it("still refuses when a caller supplies a well-formed confirmation", () => {
    // The value that WOULD have been correct under the old table. Classification
    // happens before verification, so a right-looking header changes nothing —
    // this is what makes the removal a removal rather than a harder gate.
    const correct = sha("peer_id=acinq&local_funding_amount_sat=1000000");
    return call(
      "POST",
      REMOVED,
      { peer_id: "acinq", local_funding_amount_sat: 1_000_000 },
      { [CONFIRMATION_HEADER]: correct },
    ).then((r) => {
      expect(r.status).toBe(400);
      expect(r.body?.detail).toContain("is not classified");
    });
  });
});

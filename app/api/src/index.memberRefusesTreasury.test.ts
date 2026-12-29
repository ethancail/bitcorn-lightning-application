// guards: trust
// A member node refuses every treasury route (ZAP adoption review §3.2,
// API.md § Access Rules: "Treasury: requires node_role === treasury; returns
// 403 otherwise"). Port 3101 has no caller authentication, so on a member node
// the role check in each handler is the only thing between any caller and the
// treasury's admin, capital and roster routes.
//
// THE SET IS READ FROM THE CODE, not a list kept by hand: every dispatchRequest
// branch whose URL is under /api/treasury/ or /api/admin/, found with the same
// AST scan index.crossSite.test.ts uses, plus the treasury-only routes outside
// those prefixes, named below. A new route under either prefix is walked
// without anyone adding it here. The one exclusion is the retired treasury
// Loop In, which answers 410 to every node and does nothing.
//
// The confirmation gate is lifted (every mutation classifies "exempt") so each
// confirmed route's own handler answers; what is under test is the handler's
// role check, not the gate. Nothing else is mocked, and there is no LND: a
// handler that skipped its role check would fail on the missing LND, or answer
// 200 from the database, and either way not 403.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-member-refuses-treasury-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

vi.mock("./utils/action-confirmation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/action-confirmation")>()),
  classifyMutation: () => "exempt",
}));

/** Treasury-only routes outside /api/treasury/ and /api/admin/. */
const ELSEWHERE: Array<{ method: string; url: string }> = [
  { method: "GET", url: "/api/node/lnd-probe" },
  { method: "GET", url: "/api/daybreak/editor" },
  { method: "POST", url: "/api/daybreak/editor/save" },
  { method: "POST", url: "/api/daybreak/editor/publish" },
];
const RETIRED = new Set(["POST /api/admin/swaps/loop-in/quote", "POST /api/admin/swaps/loop-in"]);

function treasuryRoutes(): Array<{ method: string; url: string }> {
  const file = path.join(__dirname, "index.ts");
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const dispatch = sf.statements.find(
    (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "dispatchRequest",
  );
  if (!dispatch) throw new Error("dispatchRequest not found in index.ts");
  const out: Array<{ method: string; url: string }> = [];
  for (const stmt of dispatch.body?.statements ?? []) {
    if (!ts.isIfStatement(stmt)) continue;
    let method: string | null = null;
    const urls: string[] = [];
    const scan = (e: ts.Node): void => {
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        const lhs = e.left.getText().replace(/[?]/g, "");
        if (lhs === "req.method" && ts.isStringLiteral(e.right)) method = e.right.text;
        if (lhs === "req.url" && ts.isStringLiteral(e.right)) urls.push(e.right.text);
      }
      if (ts.isCallExpression(e) && e.expression.getText().replace(/[?]/g, "") === "req.url.startsWith") {
        const arg = e.arguments[0];
        // A concrete URL the prefix matcher accepts.
        if (arg && ts.isStringLiteral(arg)) {
          const p = arg.text;
          urls.push(p.endsWith("/") ? `${p}1` : p.endsWith("?") ? `${p}limit=1` : p);
        }
      }
      ts.forEachChild(e, scan);
    };
    scan(stmt.expression);
    if (!method) continue;
    for (const url of urls) {
      if (!/^\/api\/(treasury|admin)\//.test(url)) continue;
      if (RETIRED.has(`${method} ${url}`)) continue;
      out.push({ method, url });
    }
  }
  return [...out, ...ELSEWHERE];
}

const ROUTES = treasuryRoutes();

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let setRole: (role: string, membership?: string) => void;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  const { db } = await import("./db");
  setRole = (role, membership = "unknown") =>
    db.prepare(
      `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, membership_status, updated_at)
       VALUES (1, '02membernodewalk', 'regtest', ?, ?, 0)`,
    ).run(role, membership);
});

function call(method: string, url: string): Promise<number> {
  const req: any = new PassThrough();
  Object.assign(req, {
    method,
    url,
    headers: method === "GET" ? {} : { "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
  });
  req.end(method === "GET" ? undefined : "{}");
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end() { resolve(status); },
      write() { return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setTimeout(() => resolve(-1), 4000);
  });
}

describe("a member node refuses every treasury route", () => {
  it("walks every route under /api/treasury/ and /api/admin/ and the named others: each answers 403 (refuse)", async () => {
    setRole("member");
    // Anti-vacuity: the scan found the treasury's routes, not an empty list.
    expect(ROUTES.length).toBeGreaterThan(35);
    const answered: string[] = [];
    for (const r of ROUTES) {
      const status = await call(r.method, r.url);
      if (status !== 403) answered.push(`${r.method} ${r.url} → ${status}`);
    }
    expect(answered, "treasury routes a member node did not refuse").toEqual([]);
  });

  it("the same harness on the treasury role gets past the role check (permit)", async () => {
    setRole("treasury");
    expect(await call("GET", "/api/admin/subscription/first-run-status")).toBe(200);
  });
});

// Catches: the membership refusal reaching the member as a server fault (500),
// because the dispatcher matches the error's words and missed these two routes.
describe("Loop In on a node that is not an active member, or is the treasury", () => {
  const LOOP_IN = ["/api/swaps/loop-in/quote", "/api/swaps/loop-in"];

  it("answers 403 on the quote and on execute (refuse)", async () => {
    setRole("node", "unsynced");
    for (const url of LOOP_IN) expect(await call("POST", url), url).toBe(403);
  });

  // Catches: Top Up run on the treasury, where the member's daily limit counts nothing.
  it("answers 403 on the treasury, on the quote and on execute (refuse)", async () => {
    setRole("treasury");
    for (const url of LOOP_IN) expect(await call("POST", url), url).toBe(403);
  });

  it("an active member gets past the check, to the empty body's own 400 (permit)", async () => {
    setRole("node", "active_member");
    for (const url of LOOP_IN) expect(await call("POST", url), url).toBe(400);
  });
});

// The app itself on this machine: its real web build over plain HTTP, and its real API, one of each per member, against the real
// wallet server and the local copy of the network. Everything binds 127.0.0.1.
import { fork as spawnNode, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAbi, type Address, type Hex } from "viem";
import { CHAIN_ID, NETWORK, ROUTER, USDC, usdcAbi } from "../src/config.ts";
import { ROOT, startFork } from "./fork.ts";
import { treasury } from "./member.ts";
import { certificate, chainAt, PORTS } from "./serve.ts";
import { startSponsor } from "./sponsor.ts";
import { startWorker, type Rpc } from "./worker.ts";

const REPO = path.resolve(ROOT, "..");
export const WALLET = `https://localhost:${PORTS.wallet}`;
export const TREASURY = `03${"ee".repeat(32)}`;
const settled = parseAbi(["event Settled(address indexed sender, address indexed recipient, uint256 amount, uint256 fee, bytes32 indexed tradeRef)"])[0];

/** The web app as it ships, for this build's network. */
export function buildWeb(web = path.join(REPO, "app/web"), out = path.join(ROOT, ".run/web")): string {
  const r = spawnSync("node", ["node_modules/vite/bin/vite.js", "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: web, encoding: "utf8", env: { ...process.env, VITE_BASE_CHAIN_ID: String(CHAIN_ID) } });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return out;
}
/**
 * As the web image serves it: its own server, from its own lock, started the same way (app/web/Dockerfile). What it doesn't send counts too: with no
 * Cache-Control a browser may keep the page in memory for its Back button.
 */
export async function serveWeb(dir: string, port: number) {
  const serve = path.join(REPO, "app/web/runtime/node_modules/serve/build/main.js");
  if (!existsSync(serve)) throw new Error("the web image's own server isn't installed: npm ci in app/web/runtime");
  const child = spawn(process.execPath, [serve, "-s", dir, "-l", `tcp://127.0.0.1:${port}`, "--no-port-switching", "--no-request-logging", "--no-clipboard"], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  let log = "";
  child.stderr.on("data", (d) => { log += d; });
  for (let tries = 0; ; tries++) {
    if (child.exitCode !== null || tries > 100) { child.kill(); throw new Error(`the page's server didn't start: ${log.slice(-800)}`); }
    if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return () => { child.kill(); };
}

export async function startApi(port: number, env: Record<string, string>, api = path.join(REPO, "app/api")) {
  const dir = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "node-"));
  const child = spawnNode(path.join(ROOT, "local/app-api.mjs"), [], {
    execArgv: ["--import", path.join(api, "node_modules/tsx/dist/loader.mjs")], cwd: api, stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DB_DIR: path.join(dir, "db"), SECRETS_DIR: path.join(dir, "secrets"), PORT: String(port), API_LISTEN_HOST: "127.0.0.1", BITCOIN_NETWORK: "regtest", BASE_CHAIN_ID: String(CHAIN_ID), TREASURY_PUBKEY: TREASURY, ...env },
  });
  let log = "";
  child.stderr!.on("data", (d) => { log += d; });
  let next = 1;
  const waiting = new Map<number, (m: { result?: any; error?: string }) => void>();
  const up = new Promise<void>((ok, no) => { waiting.set(0, () => ok()); child.once("exit", () => no(new Error(`the API stopped: ${log.slice(-800)}`))); });
  child.on("message", (m: any) => { waiting.get(m.id)?.(m); waiting.delete(m.id); });
  await up;
  return {
    log: () => log,
    order: (order: string, rest: object = {}) => new Promise<any>((ok, no) => {
      const id = next++;
      waiting.set(id, (m) => (m.error ? no(new Error(m.error)) : ok(m.result)));
      child.send({ id, order, ...rest });
    }),
    stop: () => { child.kill(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** The network, the wallet's server and the treasury's key, shared by every member. */
export async function serveNetwork({ sponsor = (x) => x, chain = (x) => x }: { sponsor?: (mock: Rpc) => Rpc; chain?: (copy: Rpc) => Rpc } = {}) {
  const tls = certificate();
  const fork = await startFork(PORTS.fork);
  await fork.setFee(25);
  const treasurer = treasury();
  const worker = await startWorker({ chain: chain(chainAt(fork.url)), sponsor: sponsor(await startSponsor(fork.url)) }, { bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey }, https: { ...tls, port: PORTS.wallet } });
  const holds = (a: Address) => fork.client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] });
  const first = await fork.client.getBlockNumber();
  return {
    fork, tls, worker, treasurer, holds,
    payments: () => fork.client.getLogs({ address: ROUTER, event: settled, fromBlock: first }),
    stop: async () => { await worker.stop(); fork.stop(); },
  };
}
export type Net = Awaited<ReturnType<typeof serveNetwork>>;

export async function serveMember(net: Net, web: string, { pubkey, page, api: port, wallet = WALLET as string | null, from = REPO }: { pubkey: string; page: number; api: number; /** null: off, as shipped. */ wallet?: string | null; /** Another copy of the repository. */ from?: string }) {
  // Coinbase's page for buying USDC, as the rail's Worker would open it, and nothing else.
  const rail = http.createServer((req, res) => res.writeHead(req.url === "/base/onramp-session" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ sessionToken: "check" })));
  await new Promise<void>((ok) => rail.listen(0, "127.0.0.1", ok));
  const api = await startApi(port, {
    BASE_RPC_URL: net.fork.url, NODE_EXTRA_CA_CERTS: path.join(ROOT, ".run/ca.crt"), COINBASE_APP_ID: "check",
    COINBASE_WORKER_URL: `http://127.0.0.1:${(rail.address() as { port: number }).port}`, ...(wallet ? { BITCORN_WALLET_URL: wallet } : {}),
  }, path.join(from, "app/api"));
  const stopWeb = await serveWeb(web, page);
  await api.order("setUp", { pubkey, role: pubkey === TREASURY ? "treasury" : "node" });
  const member = {
    api, pubkey, page: `http://umbrel.local:${page}`, apiBase: `http://umbrel.local:${port}`,
    membership: (scope: "full" | "payment") => api.order("token", { pubkey, scope, jwt: net.treasurer.token(pubkey, { scope }) }),
    linked: async (): Promise<{ wallet_address: Address; kind: string } | undefined> => (await api.order("rows", { sql: "SELECT * FROM member_base_wallet WHERE is_active = 1" }))[0],
    /** One run of the node's loop: balances, the fee, and, when `seen`, the payments it has found. */
    async sync({ seen = true } = {}) {
      const it = await member.linked();
      const events = seen ? (await net.payments()).map((l) => ({
        blockNumber: Number(l.blockNumber), txHash: l.transactionHash as Hex, logIndex: l.logIndex, senderAddress: l.args.sender, recipientAddress: l.args.recipient,
        amountUnits: String(l.args.amount), feeUnits: String(l.args.fee), tradeRef: l.args.tradeRef,
      })) : [];
      await api.order("sync", { router: ROUTER, feeBps: 25, block: Number(await net.fork.client.getBlockNumber()), balances: it ? [[it.wallet_address, String(await net.holds(it.wallet_address))]] : [], events });
    },
    /** Up to which block the node's list of payments is whole, by its own word (`complete_to`). */
    whole: (block: number): Promise<void> => api.order("whole", { router: ROUTER, block }),
    payments: (): Promise<{ trade_ref: Hex; state: string; note: string | null; tx_hash: Hex | null }[]> => api.order("rows", { sql: "SELECT * FROM stablecoin_payment ORDER BY asked_at" }),
    stop: () => { api.stop(); stopWeb(); rail.close(); },
  };
  await member.membership("full");
  await member.sync();
  return member;
}
export type Member = Awaited<ReturnType<typeof serveMember>>;
export { NETWORK };

// The whole thing on this machine: the wallet window over HTTPS, a stand-in node page over
// plain HTTP, and a local copy of this build's network with a mock sponsor. All on 127.0.0.1.
//   node local/serve.ts
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { CHAIN_ID } from "../src/config.ts";
import { isPrivateOrigin } from "../src/origin.ts";
import { ROOT, startFork } from "./fork.ts";
import { askTicket, MEMBER, treasury } from "./member.ts";
import { loadSiwe } from "./siwe.ts";
import { startSponsor } from "./sponsor.ts";
import { RpcError, startWorker, type Rpc } from "./worker.ts";

const RUN = path.join(ROOT, ".run");
export const PORTS = { node: 8751, wallet: 8752, fork: 8755 };
export const WALLET_HOST = "wallet.test";

/** A throwaway authority and one certificate from it: Firefox allows no passkeys on a certificate that was merely waved through. */
export function certificate() {
  const [key, cert, ca] = ["tls.key", "tls.crt", "ca.crt"].map((f) => path.join(RUN, f));
  if (!existsSync(ca)) {
    mkdirSync(RUN, { recursive: true });
    const openssl = (...args: string[]) => {
      const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "30", ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    const caKey = path.join(RUN, "ca.key");
    openssl("-keyout", caKey, "-out", ca, "-subj", "/CN=wallet local test authority");
    openssl("-CA", ca, "-CAkey", caKey, "-keyout", key, "-out", cert, "-subj", `/CN=${WALLET_HOST}`,
      "-addext", `subjectAltName=DNS:${WALLET_HOST},DNS:localhost`, "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=serverAuth");
  }
  const pem = readFileSync(cert, "utf8");
  const spki = createHash("sha256").update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  return { key: readFileSync(key, "utf8"), cert: pem, spki, ca: readFileSync(ca, "utf8") };
}

/** The Worker's way to a node, passing its errors on. */
export const chainAt = (url: string): Rpc => async (method, params) => {
  if (method === "eth_maxPriorityFeePerGas") return "0xf4240"; // what the live network answers; the local copy says a thousand times more
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const { result, error } = (await r.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (error) throw new RpcError(error.code, error.message);
  return result;
};

/** The stand-in node: one member, one link message at a time, checked by the app's real code. */
export async function serveNodePage(walletOrigin: string, rpcUrl: string, ticket: (wallet: string | null) => Promise<{ ticket?: string }>) {
  const siwe = await loadSiwe();
  const page = await build({ entryPoints: [path.join(ROOT, "local/node-page/page.ts")], bundle: true, format: "iife", target: "es2022", write: false, logLevel: "error" });
  const member = MEMBER;
  const nonces = new Map<string, string>();
  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (req.method === "GET" && req.url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(readFileSync(path.join(ROOT, "local/node-page/index.html")));
      if (req.method === "GET" && req.url === "/page.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(page.outputFiles[0].text);
      if (req.url === "/api/config") return void send(200, { wallet: walletOrigin });
      const origin = req.headers.origin;
      if (req.method !== "POST" || !origin || !isPrivateOrigin(origin)) return void send(403, {});
      const domain = new URL(origin).host; // as the API's siweSite does
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === "/api/ticket") return void send(200, { ticket: (await ticket(body.wallet)).ticket });
      if (req.url === "/api/challenge") {
        const [now, nonce] = [Date.now(), siwe.newNonce()];
        nonces.set(body.wallet_address, nonce);
        return void send(200, { message: siwe.buildSiweMessage({
          memberPubkey: member, walletAddress: body.wallet_address, domain, uri: origin, chainId: CHAIN_ID, nonce, issuedAtMs: now, expiresAtMs: now + siwe.NONCE_LIFETIME_MS,
        }) });
      }
      const wallet = /0x[0-9a-fA-F]{40}/.exec(body.message)![0].toLowerCase();
      send(200, await siwe.verifySiwe({
        message: body.message, signature: body.signature, expectedDomain: domain, expectedUri: origin, expectedChainId: CHAIN_ID,
        expectedMemberPubkey: member, expectedWalletAddress: wallet, expectedNonce: nonces.get(wallet) ?? "", baseRpcUrl: rpcUrl,
      }));
    } catch (err) {
      console.error(err);
      send(500, {});
    }
  });
  await new Promise<void>((ok, no) => { server.once("error", no); server.listen(PORTS.node, "127.0.0.1", ok); });
  return () => { server.close(); server.closeAllConnections(); };
}

/** `sponsor` and `chain`: wrap the mock and the local copy, to make them fail on purpose. */
export async function serveAll({ sponsor = (x) => x, chain = (x) => x }: { sponsor?: (mock: Rpc) => Rpc; chain?: (copy: Rpc) => Rpc } = {}, host = WALLET_HOST) {
  const tls = certificate();
  const fork = await startFork(PORTS.fork);
  const stops: (() => unknown)[] = [fork.stop];
  const stop = async () => { for (const s of stops) await s(); };
  try {
    await fork.setFee(25);
    const treasurer = treasury();
    const worker = await startWorker({ chain: chain(chainAt(fork.url)), sponsor: sponsor(await startSponsor(fork.url)) }, { bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey }, https: { ...tls, port: PORTS.wallet } });
    stops.push(worker.stop);
    stops.push(await serveNodePage(`https://${host}:${PORTS.wallet}`, fork.url, (wallet) => askTicket(worker.mf.dispatchFetch.bind(worker.mf), wallet, treasurer.token())));
    return { fork, worker, tls, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

if (process.argv[1] === import.meta.filename) {
  const { stop } = await serveAll(undefined, "localhost");
  console.log(`Node page: http://127.0.0.1:${PORTS.node}   wallet: https://localhost:${PORTS.wallet}   (Ctrl+C stops both)`);
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => void stop().then(() => process.exit(0)));
}

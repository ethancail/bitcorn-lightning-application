// Runs the real server (server/index.ts) in Cloudflare's own runtime on this machine, with
// its real storage. Whatever it calls outside is answered here instead: nothing it does
// reaches Coinbase, OFAC or a public node unless `outside` sends it there.
import { build } from "esbuild";
import { createRequire } from "node:module";
import path from "node:path";
import { buildWindow } from "../build.ts";
import { OFAC_URL } from "../server/sanctions-list.ts";
import { NETWORK } from "../src/config.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
// The runtime that comes with wrangler, at wrangler's own version.
const require = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const { Miniflare, Response: Reply } = require("miniflare") as { Miniflare: any; Response: typeof Response };

/** Stands in for the real sponsor address: right shape, for the network of this build, with a key we can look for in answers and logs. */
export const SPONSOR_KEY = "sk-test-0123456789abcdef";
export const SPONSOR_URL = `https://sponsor.test/rpc/v1/${NETWORK.sponsorName}/${SPONSOR_KEY}`;

export type Rpc = (method: string, params: any[]) => Promise<unknown>;
/** Throw one of these to answer with a JSON-RPC error; throw anything else to not answer at all. */
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
export interface Outside { sponsor?: Rpc; chain: Rpc; listed?: string[]; ofac?: () => Response }

export const sdnFile = (addresses: string[], says = 1) =>
  `<sdnList><publshInformation><Publish_Date>12/22/2026</Publish_Date><Record_Count>${says}</Record_Count></publshInformation><sdnEntry>${addresses.join(" ")}</sdnEntry></sdnList>`;

const answered = async (request: Request, rpc: Rpc) => {
  const { id, method, params } = (await request.json()) as { id: number; method: string; params: unknown[] };
  try {
    return Reply.json({ jsonrpc: "2.0", id, result: await rpc(method, params ?? []) });
  } catch (err) {
    if (err instanceof RpcError) return Reply.json({ jsonrpc: "2.0", id, error: { code: err.code, message: err.message } });
    const said = err as { shortMessage?: string; metaMessages?: string[] };
    if (said.shortMessage) return Reply.json({ jsonrpc: "2.0", id, error: { code: -32500, message: [said.shortMessage, ...(said.metaMessages ?? [])].join(" ") } });
    return new Reply("gone", { status: 504 });
  }
};

/** Once: a second worker in the same run must not take the files from under the first. */
let built: Promise<string> | null = null;
export async function startWorker(outside: Outside, extra: { bindings?: Record<string, string>; /** Where to keep the book, and how far ahead its clock is, in ms: stop one and start the next to let time go by. */ keep?: string; ahead?: number; https?: { key: string; cert: string; port: number } } = {}) {
  await (built ??= buildWindow());
  const bundle = await build({
    entryPoints: [path.join(ROOT, "server/index.ts")], bundle: true, format: "esm", target: "es2022", platform: "browser",
    external: ["cloudflare:*"], write: false, logLevel: "error",
    ...(extra.ahead ? { banner: { js: `const realNow = Date.now; Date.now = () => realNow() + ${extra.ahead};` } } : {}),
  });
  const logs: string[] = [];
  const mf = new Miniflare({
    name: "wallet", modules: [{ type: "ESModule", path: "index.js", contents: bundle.outputFiles[0].text }], compatibilityDate: "2025-07-01",
    durableObjects: { LEDGER: { className: "Ledger", useSQLite: true }, SANCTIONS: { className: "Sanctions", useSQLite: true } },
    ...(extra.keep ? { durableObjectsPersist: extra.keep } : {}),
    assets: { directory: path.join(ROOT, "dist"), binding: "ASSETS", routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true } },
    bindings: { SPONSOR_URL, ...extra.bindings },
    host: "127.0.0.1", ...(extra.https ? { port: extra.https.port, https: true, httpsKey: extra.https.key, httpsCert: extra.https.cert } : {}),
    handleRuntimeStdio(out: NodeJS.ReadableStream, err: NodeJS.ReadableStream) {
      for (const s of [out, err]) s.on("data", (d) => logs.push(String(d)));
    },
    async outboundService(request: Request) {
      const url = new URL(request.url);
      if (url.hostname === "sponsor.test") return answered(request, outside.sponsor ?? (async () => { throw new Error("off"); }));
      if (url.href === OFAC_URL) return outside.ofac?.() ?? new Reply(sdnFile(outside.listed ?? [`0x${"de".repeat(20)}`]));
      return answered(request, outside.chain);
    },
  });
  const url: URL = await mf.ready;
  // What the timer does in production.
  const sanctions = await mf.getDurableObjectNamespace("SANCTIONS");
  const refreshList = () => sanctions.get(sanctions.idFromName("ofac")).refresh();
  await refreshList();
  return { mf, url, logs, refreshList, stop: () => mf.dispose() as Promise<void> };
}

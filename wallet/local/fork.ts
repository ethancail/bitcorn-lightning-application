// A local copy of this build's network (anvil fork): the real router, USDC, EntryPoint and wallet contracts, with made-up money. Base Sepolia, or Base itself where the
// mainnet switch is on. The live network is only read, without a key or an account, and nothing done here ever reaches it. Binds 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseAbi, parseEther, toHex, type Address,
} from "viem";
import { assertChain, NETWORK, ROUTER, USDC } from "../src/config.ts";
import type { Client } from "../src/account.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const PUBLIC_RPC = NETWORK.publicRpc;

export const clientFor = (url: string): Client =>
  createPublicClient({ chain: NETWORK.chain, transport: http(url), pollingInterval: 200 }) as Client;

/** The public node is many machines, and some of them are a little behind the one that names the newest block. */
const SETTLED = 10n;

export async function startFork(port: number) {
  const live = clientFor(PUBLIC_RPC);
  assertChain(await live.getChainId());
  const from = (await live.getBlockNumber()) - SETTLED;
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("anvil", ["--fork-url", PUBLIC_RPC, "--fork-block-number", String(from), "--port", String(port), "--host", "127.0.0.1", "--silent", "--retries", "10"], { stdio: "inherit" });
  const client = clientFor(url);
  for (let i = 0; ; i++) {
    try {
      assertChain(await client.getChainId());
      break;
    } catch (err) {
      if (i > 60 || child.exitCode !== null) { child.kill(); throw err; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  // Many blocks at once can take longer than the ten seconds a client waits by itself.
  const test = createTestClient({ chain: NETWORK.chain, mode: "anvil", transport: http(url, { timeout: 60_000 }) });
  return {
    url, client,
    stop: () => { child.kill(); },
    /** The test router charges no fee today, and the main one may charge another: this is the rate the checks reckon with. */
    async setFee(bps: number) {
      const abi = parseAbi(["function owner() view returns (address)", "function setFeeBps(uint16 newBps)"]);
      const owner = await client.readContract({ address: ROUTER, abi, functionName: "owner" });
      await test.impersonateAccount({ address: owner });
      await test.setBalance({ address: owner, value: parseEther("1") });
      const wallet = createWalletClient({ account: owner, chain: NETWORK.chain, transport: http(url) });
      await client.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: ROUTER, abi, functionName: "setFeeBps", args: [bps] }) });
    },
    /** Let time go by, a block a second. */
    wait: (seconds: number) => test.mine({ blocks: seconds, interval: 1 }),
    /** Made-up money: write the balance straight into Circle's USDC (slot 9, on both networks). */
    async giveUsdc(to: Address, amount: bigint) {
      const index = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, 9n]));
      await test.setStorageAt({ address: USDC, index, value: toHex(amount, { size: 32 }) });
    },
  };
}

export function sponsorBytecode(): `0x${string}` {
  const out = path.join(ROOT, ".run/out");
  const r = spawnSync("forge", ["build", "--root", path.join(ROOT, "local"), "--contracts", "contracts", "--out", out, "--cache-path", path.join(ROOT, ".run/cache"), "--use", "0.8.24"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`forge build failed: ${r.stderr || r.stdout}`);
  return JSON.parse(readFileSync(path.join(out, "LocalSponsor.sol/LocalSponsor.json"), "utf8")).bytecode.object;
}

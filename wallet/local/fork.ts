// A local copy of Base Sepolia (anvil fork): the real router, USDC, EntryPoint
// and wallet contracts, with play money. Binds 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseAbi, parseEther, toHex, type Address,
} from "viem";
import { baseSepolia } from "viem/chains";
import { assertChain, ROUTER, USDC } from "../src/config.ts";
import type { Client } from "../src/account.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const PUBLIC_RPC = "https://sepolia.base.org";

export const clientFor = (url: string): Client =>
  createPublicClient({ chain: baseSepolia, transport: http(url), pollingInterval: 200 }) as Client;

export async function startFork(port: number) {
  assertChain(await clientFor(PUBLIC_RPC).getChainId());
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("anvil", ["--fork-url", PUBLIC_RPC, "--port", String(port), "--host", "127.0.0.1", "--silent", "--retries", "10"], { stdio: "inherit" });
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
  const test = createTestClient({ chain: baseSepolia, mode: "anvil", transport: http(url, { timeout: 60_000 }) });
  return {
    url, client,
    stop: () => { child.kill(); },
    /** The test router charges no fee today; charge the launch rate instead. */
    async setFee(bps: number) {
      const abi = parseAbi(["function owner() view returns (address)", "function setFeeBps(uint16 newBps)"]);
      const owner = await client.readContract({ address: ROUTER, abi, functionName: "owner" });
      await test.impersonateAccount({ address: owner });
      await test.setBalance({ address: owner, value: parseEther("1") });
      const wallet = createWalletClient({ account: owner, chain: baseSepolia, transport: http(url) });
      await client.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: ROUTER, abi, functionName: "setFeeBps", args: [bps] }) });
    },
    /** Let time go by, a block a second. */
    wait: (seconds: number) => test.mine({ blocks: seconds, interval: 1 }),
    /** Play money: write the balance straight into Circle's test USDC (slot 9). */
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

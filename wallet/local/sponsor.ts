// A MOCK of Coinbase's sponsor for the local copy of the chain: the same JSON-RPC calls,
// answered with a small paymaster contract. It proves our side and the contracts. It
// proves nothing about Coinbase's own rules, prices or estimates.
import { concatHex, createWalletClient, encodeDeployData, http as transport, numberToHex, parseAbi, parseEther, parseEventLogs, size, toHex, type Address } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { ENTRY_POINT, NETWORK } from "../src/config.ts";
import { clientFor, sponsorBytecode } from "./fork.ts";

const NUMBERS = ["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"] as const;
export type MockSponsor = (method: string, params: any[]) => Promise<unknown>;

export async function startSponsor(forkUrl: string): Promise<MockSponsor> {
  if (new URL(forkUrl).hostname !== "127.0.0.1") throw new Error("the mock sponsor only runs against a local copy");
  const client = clientFor(forkUrl);
  const [executor] = (await client.request({ method: "eth_accounts" as never })) as Address[];
  // Its key is public, and somebody has put code on it on the live test network, which the copy inherits. The entry point's refund to it then fails (AA91).
  await client.request({ method: "anvil_setCode" as never, params: [executor, "0x"] as never });
  const wallet = createWalletClient({ account: executor, chain: NETWORK.chain, transport: transport(forkUrl) });
  const hash = await wallet.sendTransaction({ data: encodeDeployData({ abi: parseAbi(["constructor() payable"]), bytecode: sponsorBytecode() }), value: parseEther("1") });
  const paymaster = (await client.waitForTransactionReceipt({ hash })).contractAddress!;

  /** One at a time: they all go from one account, and two at once would take the same place in its line. */
  let line: Promise<unknown> = Promise.resolve();
  return async (method, params) => {
    if (method === "pm_getPaymasterStubData" || method === "pm_getPaymasterData") {
      const { timestamp } = await client.getBlock(); // the copy's own clock
      return { paymasterAndData: concatHex([paymaster, numberToHex(Math.max(Number(timestamp), Math.floor(Date.now() / 1000)) + 120, { size: 6 })]) };
    }
    // Fixed and generous. The real one works these out.
    if (method === "eth_estimateUserOperationGas") {
      // A recovery that takes many keys off is longer, and needs more to run.
      return { preVerificationGas: toHex(80_000), verificationGasLimit: toHex(900_000), callGasLimit: toHex(400_000 + 60 * Math.max(0, size(params[0].callData) - 1500)) };
    }
    if (method === "eth_sendUserOperation") {
      const op = { ...params[0], ...Object.fromEntries(NUMBERS.map((f) => [f, BigInt(params[0][f])])) };
      const userOpHash = getUserOperationHash({ chainId: NETWORK.chain.id, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation: op });
      const run = async () => {
        const { request } = await client.simulateContract({
          account: executor, address: ENTRY_POINT, abi: entryPoint06Abi, functionName: "handleOps", args: [[op], executor], gas: 5_000_000n,
        });
        return client.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
      };
      const mine = line.then(run, run);
      line = mine.catch(() => {});
      const receipt = await mine;
      gasUsed.push(parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: receipt.logs })[0].args.actualGasUsed);
      return userOpHash;
    }
    throw new Error(`no ${method}`);
  };
}
/** Gas of each operation, newest last, for the report. */
export const gasUsed: bigint[] = [];

// The member's money as the network has it now, for the page of the BitCorn wallet.
// moneyNow.ts has the rules; this reads. It looks once when the page opens, and
// again for as long as something that went or came isn't in the balance yet.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import { decodeFunctionResult, encodeFunctionData, isAddressEqual, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import type { BalanceResponse } from "./client";
import { ERC20_ABI, USDC_ADDRESS_BY_CHAIN } from "./contract";
import { isBehind, moneyNow, type Moved, type Read } from "./moneyNow";
import { DEFAULT_CHAIN } from "./wagmi";

const USDC = USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id];
/** The balance and the block it is of, in one question: asked one after the other, two of the network's nodes can answer. */
const AT_ONCE = parseAbi(["struct Call { address target; bytes callData; }", "function aggregate(Call[] calls) view returns (uint256 blockNumber, bytes[] returnData)"]);
const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
/** The node asks for the balance and for the newest block apart. So its figure is only taken to hold what is half a minute older than it says, at five blocks a second. */
const NODE_BEHIND = 150;
/** How long a page that has just opened waits for the network before it goes by the node alone. */
const FIRST_MS = 4_000;
const [SOON_MS, LATER_MS, SOON_LOOKS, MOST_LOOKS] = [3_000, 15_000, 20, 60];

/** Something that went out, or came in, for certain. */
export interface Went {
  key: string;
  txHash: Hex | null;
  units: bigint | null;
  into: boolean;
  /** When this browser heard of it, when that is kept. */
  heard?: number;
  block?: number | null;
  /** The node lists it as settled. */
  onNode?: boolean;
}

export function useMoney({ address, balance, went, wake, onSeen }: {
  address: Address | null;
  /** The node's. */
  balance: BalanceResponse | null;
  went: Went[];
  /** Look again whenever this changes. */
  wake: string;
  /** The network's record of one: its block, and how much came in. */
  onSeen: (key: string, block: number, units?: bigint) => void;
}) {
  const client = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const [network, setNetwork] = useState<Read | null>(null);
  const [opening, setOpening] = useState(true);
  const blocks = useRef(new Map<string, number>());
  const heard = useRef(new Map<string, number>());
  const node = useMemo((): Read | null => balance && { units: BigInt(balance.balance_units_raw), block: balance.as_of_block_number - NODE_BEHIND, newest: balance.as_of_block_number, at: Date.now() - balance.staleness_seconds * 1000 }, [balance]);

  for (const w of went) if (!heard.current.has(w.key)) heard.current.set(w.key, w.heard ?? Date.now());
  const moved = (): Moved[] => now.current.went.map((w) => ({ units: w.units, into: w.into, block: w.block ?? blocks.current.get(w.key) ?? null, heard: heard.current.get(w.key)!, onNode: w.onNode }));
  const now = useRef({ went, onSeen });
  now.current = { went, onSeen };

  /** The balance as the network says now, or null when it can't be asked. */
  const read = useCallback(async (): Promise<Read | null> => {
    if (!client || !address) return null;
    try {
      const [block, [data]] = await client.readContract({
        address: DEFAULT_CHAIN.contracts!.multicall3!.address as Address, abi: AT_ONCE, functionName: "aggregate",
        args: [[{ target: USDC, callData: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [address] }) }]],
      });
      const is: Read = { units: decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data }), block: Number(block), at: Date.now() };
      // One of the network's nodes that is behind the one asked before says nothing new.
      setNetwork((was) => (was && was.block > is.block ? was : is));
      return is;
    } catch {
      return null;
    }
  }, [client, address]);

  const keys = went.map((w) => w.key).join();
  useEffect(() => {
    if (!client || !address) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const open = setTimeout(() => setOpening(false), FIRST_MS);
    const look = async (n: number) => {
      for (const w of now.current.went) {
        if (!w.txHash || w.block != null || blocks.current.has(w.key)) continue;
        const receipt = await client.getTransactionReceipt({ hash: w.txHash }).catch(() => null);
        if (!receipt) continue;
        const block = Number(receipt.blockNumber);
        blocks.current.set(w.key, block);
        const came = parseEventLogs({ abi: TRANSFER, logs: receipt.logs }).find((l) => isAddressEqual(l.address, USDC) && isAddressEqual(l.args.to, address));
        now.current.onSeen(w.key, block, w.into ? came?.args.value : undefined);
      }
      const is = await read();
      if (stopped) return;
      setOpening(false);
      if (n < MOST_LOOKS && isBehind(is, moved())) timer = setTimeout(() => void look(n + 1), n < SOON_LOOKS ? SOON_MS : LATER_MS);
    };
    void look(0);
    return () => { stopped = true; clearTimeout(timer); clearTimeout(open); };
    // `keys` stands for `went`, which is a new list on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, address, read, keys, wake]);

  const all = moved();
  // Whether what has just gone is in the node's figure can't be told yet: for a moment, no figure rather than a wrong one.
  const checking = opening && !network && all.some((m) => m.block === null);
  return { money: checking ? null : moneyNow(network, node, all), checking: opening && !network, fromNetwork: network !== null, read };
}

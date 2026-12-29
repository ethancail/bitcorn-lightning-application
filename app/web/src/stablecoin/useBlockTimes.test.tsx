// guards: logic
// catches: a payment dated by nothing, or the network asked, though the node knows its block's time; and one the node has no time for given a made-up one
import { expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const net = vi.hoisted(() => ({ getBlock: vi.fn() }));
vi.mock("wagmi", () => ({ usePublicClient: () => net }));
vi.mock("./wagmi", () => ({ DEFAULT_CHAIN: { id: 84532 } }));
import { useBlockTimes } from "./useBlockTimes";

const AT = 1_798_519_708_000;

it("the node's time of a block is used, and the network is asked only where the node has none", async () => {
  net.getBlock.mockImplementation(async ({ blockNumber }: { blockNumber: bigint }) => {
    if (blockNumber === 9n) throw new Error("no answer");
    return { timestamp: BigInt(AT / 1000 - 60) };
  });
  // 8: stored before the node kept times. 9: from a node of before that.
  const rows = [{ block_number: 7, block_made_at: AT }, { block_number: 8, block_made_at: null }, { block_number: 9 }];
  let timeOf: (block: number) => number | undefined = () => undefined;
  const Page = () => { timeOf = useBlockTimes(rows); return null; };
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(<Page />); });
  expect([7, 8, 9].map(timeOf)).toEqual([AT, AT - 60_000, undefined]);
  expect(net.getBlock.mock.calls.map(([q]) => Number(q.blockNumber)).filter((b) => b === 7)).toEqual([]);
  await act(async () => root.unmount());
});

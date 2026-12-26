// guards: logic
// catches: a running Cash Out or Top Up hidden behind newer swaps when the page is reopened, or a quote taken for one;
// a member's own top-up missing from Top Up's recent list
//
// The real client against a stand-in for GET /api/swaps/history that applies
// the route's filters before its limit (docs/API.md), so what each page asks
// for decides what it finds. The route's own filters are tested in the API.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";
import RefillChannel from "./RefillChannel";
import WithdrawBitcoin from "./WithdrawBitcoin";

type Type = "loop_out" | "loop_in";
let nextId = 0;
const swap = (swap_type: Type, status: string) => ({
  id: `s${++nextId}`, created_at: 1_790_000_000_000, updated_at: 1_790_000_000_000, node_pubkey: "03" + "a".repeat(64),
  role: "member", swap_type, direction: swap_type === "loop_out" ? "out" : "in", status,
  amount_sat: 500_000, quoted_fee_sat: 5_000, quoted_swap_fee_sat: 2_500, quoted_prepay_sat: 30_000,
  quoted_miner_fee_sat: 2_000, actual_fee_sat: null, destination_address: "bcrt1qdest", channel_id: null,
  quote_expires_at: null, failure_reason: null, notes: null,
});

/** This node's rows, newest first. */
let rows: ReturnType<typeof swap>[] = [];

function history(q: URLSearchParams) {
  const type = q.get("type");
  const out: string[] = [];
  if (q.get("started") === "true") out.push("quote_created", "expired");
  if (q.get("running") === "true") out.push("quote_created", "expired", "completed", "failed");
  return rows
    .filter((s) => (!type || s.swap_type === type) && !out.includes(s.status))
    .slice(0, Number(q.get("limit")) || 20);
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/swaps/history") return Response.json({ swaps: history(url.searchParams) });
    const one = rows.find((s) => url.pathname === `/api/swaps/${s.id}`);
    if (one) return Response.json({ swap_request: one, execution: null, events: [], receipt: null });
    return Response.json({ error: "not_stubbed" }, { status: 503 });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(C: React.ComponentType) {
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(C))); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** The swap a page follows: the only one it reads on its own. Null when it opens on the form. */
function followed(): string | null {
  const ids = vi.mocked(fetch).mock.calls
    .map(([u]) => /\/api\/swaps\/(s\d+)$/.exec(String(u))?.[1])
    .filter((id) => id != null);
  return ids[0] ?? null;
}

const times = (n: number, make: () => ReturnType<typeof swap>) => Array.from({ length: n }, make);

for (const [name, Page, own, other] of [
  ["Cash Out", WithdrawBitcoin, "loop_out", "loop_in"],
  ["Top Up", RefillChannel, "loop_in", "loop_out"],
] as const) {
  describe(`${name} reopened`, () => {
    it("finds its own running swap behind newer quotes, other swaps and finished ones", async () => {
      const running = swap(own, "executing");
      rows = [
        ...times(12, () => swap(own, "quote_created")),
        ...times(12, () => swap(other, "executing")),
        ...times(12, () => swap(own, "completed")),
        running,
      ];
      await mount(Page);
      expect(followed()).toBe(running.id);
    });

    it("a quote never started, and the other page's running swap, are not its running swap", async () => {
      rows = [swap(own, "quote_created"), swap(other, "executing")];
      await mount(Page);
      expect(followed()).toBeNull();
    });
  });
}

describe("Top Up's recent list", () => {
  it("is its own started top-ups, though quotes and withdrawals are newer", async () => {
    rows = [
      ...times(12, () => swap("loop_in", "quote_created")),
      ...times(12, () => swap("loop_out", "completed")),
      swap("loop_in", "completed"),
    ];
    await mount(RefillChannel);
    expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
  });
});

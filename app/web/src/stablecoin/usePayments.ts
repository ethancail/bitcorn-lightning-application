// The member's payments: the settled ones the node has indexed, and the ones sent
// from this browser that have not settled yet (pendingStore.ts).
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.4
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §4
//
// Held by the page, not by the list, because the send form ("you've paid this
// address twice"), the balance ("is being confirmed") and the first steps read
// it too.
//
// A payment that reverted on-chain is found here: every 30 s each one still on
// its way is looked up by receipt. 30 s keeps the RPC load low and still shows a
// failure within half a minute (spec amendment §10).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import { stablecoinApi, type ContractStateResponse, type SettlementRow } from "./client";
import {
  getPendingEntries,
  markPendingFailed,
  reconcileAgainstSettled,
  removePendingEntry,
  PENDING_CHANGED_EVENT,
  type PendingEntry,
} from "./pendingStore";
import { USDC_ADDRESS_BY_CHAIN } from "./contract";
import { forgetListed, refsIn } from "./unclearTries";
import { classifyRevertOnChain } from "./revertClassifier";
import { DEFAULT_CHAIN } from "./wagmi";

const REFRESH_INTERVAL_MS = 15_000;
const REVERT_POLL_INTERVAL_MS = 30_000;
/** How many older ones at a time: the most the node gives at once. */
const OLDER = 200;

const keyOf = (r: SettlementRow) => `${r.tx_hash}-${r.log_index}`;
/** Those of `rows` that aren't in `known`. */
const without = (known: SettlementRow[], rows: SettlementRow[]): SettlementRow[] => {
  const seen = new Set(known.map(keyOf));
  return rows.filter((r) => !seen.has(keyOf(r)));
};

export type PaymentsView =
  | { kind: "loading" }
  /** `error`: the latest refresh failed; `rows` are from the last one that
   *  worked, kept on screen with the ones on their way. */
  | { kind: "loaded"; rows: SettlementRow[]; error?: { detail?: string } }
  | { kind: "error"; detail?: string };

export interface Payments {
  view: PaymentsView;
  rows: SettlementRow[];
  /** Newest first. */
  pending: PendingEntry[];
  refresh: () => void;
  dismiss: (txHash: `0x${string}`) => void;
  /** Get the ones before the oldest here; null when there are none, or it isn't known. Only the BitCorn wallet's page asks. */
  older: (() => Promise<void>) | null;
}

export function usePayments({
  memberPubkey: pubkey,
  walletAddress,
  contractState,
}: {
  /** null until the node's identity is known: nothing is read before that. */
  memberPubkey: string | null;
  /** null while no wallet is linked. */
  walletAddress: string | null;
  /** The router address, for saying why a payment reverted (revertClassifier.ts). */
  contractState: ContractStateResponse | null;
}): Payments {
  const enabled = pubkey !== null && walletAddress !== null;
  const memberPubkey = pubkey ?? "";
  const [view, setView] = useState<PaymentsView>({ kind: "loading" });
  const [pending, setPending] = useState<PendingEntry[]>([]);
  /** Those before the newest page, once the member has asked for them; and from which block on there are more. */
  const [before, setBefore] = useState<SettlementRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const reachedBack = useRef(false);
  const newestPage = useRef<SettlementRow[]>([]);
  // Pinned to the settlement chain. Unpinned, wagmi's client follows the
  // wallet's chain (and defaults to chains[0], Base Sepolia), so a mainnet
  // build with the wallet on Base Sepolia asked the wrong chain for every
  // receipt, got "not found" forever, and a reverted settle never left Pending.
  const publicClient = usePublicClient({ chainId: DEFAULT_CHAIN.id });

  // Another wallet's rows must never stay on screen, or in "people you've paid":
  // the rows go when the wallet changes, and a read made for the old one is dropped.
  const walletRef = useRef(walletAddress);
  walletRef.current = walletAddress;
  useEffect(() => {
    setView({ kind: "loading" });
    setBefore([]);
    setNext(null);
    reachedBack.current = false;
    newestPage.current = [];
    setPending(enabled ? getPendingEntries(memberPubkey) : []);
  }, [enabled, memberPubkey, walletAddress]);

  const refreshPending = useCallback(() => {
    setPending(getPendingEntries(memberPubkey));
  }, [memberPubkey]);

  const fetchHistory = useCallback(async () => {
    if (!enabled) return;
    try {
      const resp = await stablecoinApi.getSettlements({ limit: 50 });
      // A payment that may have gone is in the list, whichever wallet's list it is: it did.
      forgetListed(memberPubkey, refsIn(resp.settlements));
      if (walletRef.current !== walletAddress) return;
      // What new payments push off the newest page stays, once there are older ones under it.
      const was = newestPage.current;
      if (reachedBack.current) setBefore((older) => without(resp.settlements, [...was, ...older]));
      newestPage.current = resp.settlements;
      setView({ kind: "loaded", rows: resp.settlements });
      if (!reachedBack.current) setNext(resp.next_before_block);

      // Reconcile Pending vs Settled on every refresh — exit condition
      // (a) per spec amendment §4.
      const settledSet = new Set(
        resp.settlements.map((r) => r.tx_hash.toLowerCase()),
      );
      const { removed } = reconcileAgainstSettled(memberPubkey, settledSet, new Set(resp.settlements.map((r) => r.trade_ref)));
      if (removed > 0) refreshPending();
    } catch (err) {
      if (walletRef.current !== walletAddress) return;
      const e = err as { detail?: string; message?: string };
      const detail = e.detail ?? e.message;
      // A failed refresh keeps the rows already loaded (and the Pending rows
      // always render), so one hiccup does not hide a payment in flight.
      setView((prev) =>
        prev.kind === "loaded" ? { ...prev, error: { detail } } : { kind: "error", detail },
      );
    }
  }, [enabled, memberPubkey, refreshPending, walletAddress]);

  useEffect(() => {
    void fetchHistory();
    const id = setInterval(() => void fetchHistory(), REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchHistory]);

  // Re-read the Pending store whenever a sibling mutates it (notably the
  // settlement form adding an entry on submit). Without this, a freshly
  // submitted Pending entry sits invisibly in localStorage until a
  // confirm-reconcile sweeps it away, so the Pending row never renders
  // during the in-flight window — defeating the point of the Pending state.
  useEffect(() => {
    const onPendingChanged = () => refreshPending();
    window.addEventListener(PENDING_CHANGED_EVENT, onPendingChanged);
    return () => window.removeEventListener(PENDING_CHANGED_EVENT, onPendingChanged);
  }, [refreshPending]);

  // Reverted-tx detection — for each Pending entry, poll receipt every 30s.
  // Stop polling once the entry is removed or marked failed. When a revert
  // is detected, run the on-chain reason classifier (Item 35) so the user
  // sees the actual cause ("Settlement contract is paused" / "Allowance
  // insufficient") instead of the generic copy.
  const routerAddress = contractState?.settlement_router_address as `0x${string}` | undefined;
  const usdcAddress = USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id];
  useEffect(() => {
    if (!publicClient || !walletAddress || pending.length === 0) return;
    let cancelled = false;
    const checkAll = async () => {
      for (const entry of pending) {
        if (entry.status === "failed") continue;
        try {
          const receipt = await publicClient.getTransactionReceipt({ hash: entry.tx_hash });
          if (cancelled) return;
          if (receipt && receipt.status === "reverted") {
            let reason = "Transaction reverted on-chain.";
            if (routerAddress && usdcAddress) {
              reason = await classifyRevertOnChain(publicClient, {
                router: routerAddress,
                usdc: usdcAddress,
                wallet: walletAddress as `0x${string}`,
                amount: BigInt(entry.amount_units_raw),
              });
              if (cancelled) return;
            }
            markPendingFailed(memberPubkey, entry.tx_hash, reason);
            refreshPending();
          }
        } catch {
          // Not yet mined OR RPC hiccup; either way we'll retry on the
          // next interval.
        }
      }
    };
    const id = setInterval(() => void checkAll(), REVERT_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [memberPubkey, pending, publicClient, refreshPending, routerAddress, usdcAddress, walletAddress]);

  const handleDismissPending = useCallback(
    (txHash: `0x${string}`) => {
      removePendingEntry(memberPubkey, txHash);
      refreshPending();
    },
    [memberPubkey, refreshPending],
  );

  const loadOlder = useCallback(async () => {
    if (next === null) return;
    // The page can end in the middle of a block. So that block is asked for again, and what is here already is left out.
    const resp = await stablecoinApi.getSettlements({ limit: OLDER, beforeBlock: next + 1 });
    if (walletRef.current !== walletAddress) return;
    reachedBack.current = true;
    setBefore((was) => [...was, ...without([...newestPage.current, ...was], resp.settlements)]);
    setNext(resp.next_before_block);
  }, [next, walletAddress]);

  const newestFirst = useMemo(
    () => [...pending].sort((a, b) => b.submitted_at - a.submitted_at),
    [pending],
  );

  return {
    view,
    rows: view.kind !== "loaded" ? [] : before.length === 0 ? view.rows : [...view.rows, ...without(view.rows, before)],
    older: next === null ? null : loadOlder,
    pending: newestFirst,
    refresh: () => void fetchHistory(),
    dismiss: handleDismissPending,
  };
}

// SettlementForm — initiates a settle() through the user's connected wallet.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.4
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §5, §8
//
// Flow (approve and settle in one wallet request when the wallet can, else two
// steps — permit deferred):
//   1. User enters recipient, amount, optional trade reference
//   2. Fee preview rendered from /contract-state (FeeDisplay variant="preview")
//   3. User clicks Send USDC
//   4. Pre-flight guard (submitGuard.ts), then the send path (settleFlow.ts):
//      funds check, network switch, approve(SettlementRouter, amount) when the
//      allowance is short, settle(recipient, amount, tradeRefBytes32)
//   5. Returns tx hash → write Pending entry to localStorage → submitted panel
//
// The rules of step 4 (one run at a time, no wallet prompt for a send that
// cannot succeed, no settle the estimate says reverts) live in settleFlow.ts
// with their tests; this component supplies the wallet and RPC calls.
//
// Per spec §5: the flow adapts to the connected wallet by virtue of
// wagmi's writeContract being wallet-agnostic. The user sees their
// wallet's native prompt (Coinbase Smart Wallet's passkey UI, MetaMask's
// confirm modal, or WalletConnect's mobile-deeplink/QR flow) — we do not
// wrap or interstitial.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Hex } from "viem";
import { useAccount, useChainId, useConfig, usePublicClient, useSendCalls, useSwitchChain, useWriteContract } from "wagmi";
import { getCapabilities, waitForCallsStatus } from "wagmi/actions";
import EarlierTry, { nameOf } from "./EarlierTry";
import FeeDisplay from "./FeeDisplay";
import SupportText from "./SupportText";
import { goToBuy } from "./BuyOnBase";
import {
  ERC20_ABI,
  SETTLEMENT_ROUTER_ABI,
  USDC_ADDRESS_BY_CHAIN,
  formatUsdc,
  formatUsdcExact,
  parseUsdcAmount,
} from "../contract";
import { feePreviewSplit, feePreviewUnits, isFeeRateKnown } from "../feePreview";
import { validateSettlementSubmit } from "../submitGuard";
import { isRailGated } from "../railAccess";
import type { SubscriptionStatus } from "../../api/client";
import { DEFAULT_CHAIN } from "../wagmi";
import {
  chainName,
  ensureWalletOnChain,
  isChainMismatchError,
  readWalletChainId,
  switchButtonLabel,
  switchPromptLabel,
  wrongChainMessage,
} from "../walletChain";
import { batchSupportOf, buildSettleBatch, readBatchResult } from "../settleBatch";
import { createSettleRunner, type ReceiptOutcome, type UpgradeChoice } from "../settleFlow";
import {
  WALLET_HINT_AFTER_MS,
  WALLET_TIMEOUT_MS,
  abandonedPromptMessage,
  isWalletWaitAbandoned,
  plainWalletError,
  waitForWallet,
  walletHint,
} from "../walletPrompt";
import {
  addPendingEntry,
  getPendingEntries,
  PENDING_CHANGED_EVENT,
} from "../pendingStore";
import {
  aboutThisTry,
  checkEarlier,
  holdOn,
  lastLook,
  othersHold,
  ownSent,
  refFor,
  saidAnother,
  saidNo,
  saidYes,
  stoppedWaiting,
  triesOf,
  tryAsked,
  tryEnded,
  tryToLookFor,
  unclearTries,
  type Hold,
} from "../unclearTries";
import { stablecoinApi, type ContractStateResponse, type OnrampAsset, type SyncCursorResponse } from "../client";

type FormStep =
  | { kind: "idle" }
  | { kind: "validation_error"; message: string }
  /** Reading balances and the wallet's network, or `earlier`: whether an earlier try
   *  for this payment went. */
  | { kind: "checking"; earlier?: boolean }
  /** The wallet's network-switch prompt is open. */
  | { kind: "switching" }
  /** The wallet will ask to upgrade the account: explained here first. */
  | { kind: "upgrade_notice" }
  /** The one request for approve and settle. */
  | { kind: "paying"; sent: boolean }
  | { kind: "approving"; txHash?: Hex }
  | { kind: "settling"; txHash?: Hex }
  | { kind: "submitted"; txHash: Hex }
  /** The submitted tx was later observed reverted by the history list's
   *  receipt-poll (§4 exit b). We mirror the failure into the form's own
   *  state so the user isn't left looking at a "✓ submitted" panel that
   *  has gone stale — Item 36 (the 2026-05-28 Item 33 live trial showed
   *  the success panel persisting alongside a Failed row in the history
   *  list, with now-misleading copy). */
  | { kind: "submitted_failed"; txHash: Hex; reason: string }
  | { kind: "error"; message: string; buy?: OnrampAsset }
  /** The page stopped waiting on the wallet (Cancel or the time limit), or the
   *  wallet's error doesn't say whether the payment went: that of `tryId`. */
  | { kind: "notice"; message: string; tryId?: string }
  /** The wallet wasn't asked: an earlier try for this payment may have gone. */
  | { kind: "held"; hold: Hold }
  /** The member said whether that try went. */
  | { kind: "answered"; message: string }
  /** The wallet is on another network: stopped before any write. `reason`
   *  says why a switch did not happen, when the wallet said. */
  | { kind: "wrong_chain"; walletChainId: number | undefined; switching: boolean; reason?: string };

const SAID_NO = "Noted. If you send it again now, it goes at once. If the first one did go, you pay twice.";
const SAID_NO_OTHERS = "Noted. This page checks your other earlier tries before it sends.";

/** How long a payment waits for the wallet's count, which only a later try needs. */
const COUNT_LIMIT_MS = 3_000;

/** Leaving the page stopped a payment: said when the form is opened again. */
let stoppedByLeaving = false;
const STOPPED_BY_LEAVING = "Your last payment stopped when you left this page. No USDC was sent.";

export default function SettlementForm({
  contractState,
  cursor,
  memberPubkey,
  registeredWalletAddress,
  subscriptionStatus,
  disabled = false,
  onSubmitted,
  onClose,
}: {
  contractState: ContractStateResponse | null;
  /**
   * Member's subscription status, for the entitlement guard (submitGuard.ts).
   *
   * Passed in rather than read via useSubscriptionStatus() here: the Stablecoin
   * page already holds it for the gate notice, and a second hook instance would
   * add another 60s poll of a treasury-proxied endpoint for the same answer.
   * Same per-consumer reasoning as useSubscriptionStatus's own header note.
   */
  subscriptionStatus: SubscriptionStatus | null;
  /** Sync-loop cursor (§7 staleness gradient). When `staleness_label`
   *  reaches `very_stale` (>15 min) we render a small inline notice
   *  above the submit button warning that the post-submit Pending row
   *  may take longer than usual to resolve. (Item 31d) */
  cursor: SyncCursorResponse | null;
  memberPubkey: string;
  /** The wallet this member linked (GET /wallet). The connected account must
   *  be this one to send (submitGuard.ts). */
  registeredWalletAddress: string;
  /** Hard-disables the form (inputs + submit) when the Bitcorn API is
   *  unreachable — §9 network_unreachable. Fields stay visible so the
   *  user keeps their partial input; only interaction is blocked. */
  disabled?: boolean;
  onSubmitted: () => void;
  onClose: () => void;
}) {
  const { address: walletAddress, isConnected, connector } = useAccount();
  const walletName = connector?.name ?? "your wallet";
  // Wagmi's CONFIG chain: only the pre-flight guard's message uses it. The
  // network-switch decision reads the wallet's own chain (walletChain.ts).
  const chainId = useChainId();
  const config = useConfig();
  // Pin the public client to the settlement chain so waitForTransactionReceipt
  // polls Base Sepolia regardless of the connector's current chain.
  const publicClient = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { sendCallsAsync } = useSendCalls();

  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [step, setStep] = useState<FormStep>(() =>
    stoppedByLeaving ? { kind: "notice", message: STOPPED_BY_LEAVING } : { kind: "idle" },
  );
  // One send at a time, claimed synchronously (settleFlow.ts rule 0).
  const runnerRef = useRef(createSettleRunner());
  // Answers the upgrade notice (settleFlow.ts chooseUpgrade).
  const upgradeChoiceRef = useRef<((choice: UpgradeChoice) => void) | null>(null);
  // The "Switch to Base" button's own wait, so Cancel can abandon it.
  const retrySwitchRef = useRef<AbortController | null>(null);
  /** Stop the run, or the wait for the network. False when there was neither. */
  const stopRun = useCallback(() => {
    if (runnerRef.current.isBusy()) runnerRef.current.cancel();
    else if (retrySwitchRef.current) retrySwitchRef.current.abort();
    else return false;
    return true;
  }, []);
  // Leaving the page ends a run that hasn't asked for its payment yet. One that
  // has may have gone from then on, and the wallet's answer is still recorded.
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = stoppedByLeaving = false;
    return () => {
      leftRef.current = true;
      stopRun();
      stoppedWaiting();
    };
  }, [stopRun]);

  // Always resolve USDC against the chain we actually settle on
  // (DEFAULT_CHAIN), not useChainId() — for a WalletConnect-connected
  // mobile wallet the two can diverge (the wallet may sit on Ethereum
  // mainnet while wagmi reports the config default), which previously
  // built a Base-Sepolia-USDC approve that the wallet tried to execute
  // on mainnet. The submit path below forces a chain switch before
  // sending so the wallet and this address always agree.
  const usdcAddress = USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id];
  const routerAddress = contractState?.settlement_router_address as `0x${string}` | undefined;
  // Is the on-chain fee rate KNOWN, or merely absent? Gated on the state
  // EXISTING, never on the rate being nonzero — a cached 0 bps is knowledge.
  // See feePreview.ts for why "unknown" must not be representable as 0.
  const feeRateKnown = isFeeRateKnown(contractState);
  const feeBps = contractState?.current_fee_bps ?? 0;
  // Affordance only — the block itself is validateSettlementSubmit's entitlement
  // check. Derived from the same isRailGated used there, so the button state and
  // the refusal can't disagree. In practice the page hides this whole panel when
  // gated (Stablecoin.tsx), so this is the belt to that braces.
  const railGated = isRailGated(subscriptionStatus);
  const isPaused = contractState?.is_paused ?? false;

  // Fee preview against the input amount. Computed against the cached feeBps —
  // the on-chain rate at execution wins, per spec §5.
  //
  // `null` means "no number to show" (rate unknown, or amount unparseable) and
  // is deliberately distinct from 0n, a real zero fee — see feePreview.ts.
  const previewUnits = useMemo(
    () => feePreviewUnits(contractState, amount),
    [contractState, amount],
  );
  // Exact, like the split line under it: a member agrees to this figure, and
  // formatUsdc's 2-decimal truncation shows a 0.0025 USDC fee as "0.00" (R-94 F1).
  const feePreviewHuman = previewUnits === null ? "—" : formatUsdcExact(previewUnits);
  const feeSplit = useMemo(() => feePreviewSplit(contractState, amount), [contractState, amount]);

  const reset = useCallback(() => {
    setRecipient("");
    setAmount("");
    setReference("");
    setStep({ kind: "idle" });
  }, []);

  const submitting =
    step.kind === "checking" ||
    step.kind === "switching" ||
    step.kind === "upgrade_notice" ||
    step.kind === "paying" ||
    step.kind === "approving" ||
    step.kind === "settling";
  // A wallet prompt is open (not a chain wait): after a while, say where it is.
  const promptOpen =
    step.kind === "switching" ||
    (step.kind === "wrong_chain" && step.switching) ||
    (step.kind === "paying" && !step.sent) ||
    ((step.kind === "approving" || step.kind === "settling") && !step.txHash);
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    setShowHint(false);
    if (!promptOpen) return;
    const id = setTimeout(() => setShowHint(true), WALLET_HINT_AFTER_MS);
    return () => clearTimeout(id);
  }, [promptOpen, step.kind]);
  // Inputs + submit are inert while a tx is in flight OR while the API is
  // unreachable (offline). Cancel stays live: while the page waits on the
  // wallet it stops the wait (handleCancel), otherwise it closes the form.
  const inert = submitting || disabled;

  // Item 36: while the form is parked on the "✓ submitted" panel, watch the
  // Pending store for the case where the receipt-poll later flips the
  // matching tx to failed. SettlementHistoryList does the marking; we just
  // observe the broadcast and update our own view so the success copy
  // doesn't linger next to a Failed row.
  useEffect(() => {
    if (step.kind !== "submitted") return;
    const submittedTxHash = step.txHash;
    const check = () => {
      const entries = getPendingEntries(memberPubkey);
      const match = entries.find((e) => e.tx_hash === submittedTxHash);
      if (match?.status === "failed") {
        setStep({
          kind: "submitted_failed",
          txHash: submittedTxHash,
          reason: match.revert_reason ?? "Transaction reverted on-chain.",
        });
      }
    };
    // Run once in case the flip already happened before the listener
    // attached (e.g. on remount or during a rapid revert).
    check();
    window.addEventListener(PENDING_CHANGED_EVENT, check);
    return () => window.removeEventListener(PENDING_CHANGED_EVENT, check);
  }, [memberPubkey, step]);

  const submit = useCallback(
    async () => {
      // The whole pre-flight chain, in order, including the subscription
      // entitlement check — see submitGuard.ts. This call sits ABOVE the first
      // wallet interaction (switchChainAsync, below), so a rejected pre-flight
      // can never produce a wallet prompt. Same discipline as the inline chain
      // it replaces; the guards and their messages are unchanged, with
      // entitlement inserted at the top.
      const guard = validateSettlementSubmit({
        subscriptionStatus,
        walletAddress,
        registeredWalletAddress,
        usdcAddress,
        routerAddress,
        isPaused,
        recipient,
        amount,
        hasPublicClient: publicClient != null,
        chainId,
        // Attempt, not success — distinguishes "the loop hasn't run yet" from
        // "the loop runs and is being refused." See submitGuard's field doc.
        railLoopHasRun: (cursor?.last_attempt_at ?? 0) > 0,
      });
      // A run already in flight: this submit does nothing, not even replace
      // the in-flight progress with a validation message.
      if (runnerRef.current.isBusy()) return;
      if (!guard.ok) {
        setStep({ kind: "validation_error", message: guard.message });
        return;
      }
      // Narrowed values come back FROM the guard, so there is no re-parse and no
      // second `if (!x) return` here that could silently swallow a submit.
      const {
        recipientAddress,
        amountUnits,
        usdcAddress: usdc,
        routerAddress: router,
        walletAddress: wallet,
      } = guard;
      // publicClient is a wagmi hook object, so it can't travel through a pure
      // function. The guard's hasPublicClient check already proved it non-null,
      // which is why this is an assertion rather than another branch.
      const client = publicClient!;
      const payment = { recipient: recipientAddress, amountUnits, note: reference };
      const tradeRef = refFor(memberPubkey, payment);
      const keptTries = triesOf(memberPubkey, payment);
      let tryId = "";
      let count: number | undefined;
      let approval: Hex | undefined;
      const batch = buildSettleBatch(DEFAULT_CHAIN.id, {
        wallet,
        usdc,
        router,
        recipient: recipientAddress,
        amountUnits,
        tradeRef,
      });

      try {
        // Every write names the account (`account: wallet`): if the wallet's
        // selected account changes mid-flow, wagmi refuses the write instead of
        // sending from an account the guard never checked.
        //
        // The network switch reads the wallet's own chain, not useChainId(),
        // which keeps its last stored value while the wallet is on a network
        // wagmi.ts does not list (walletChain.ts). A wallet still KNOWN to be
        // elsewhere after the attempt stops before any write, with a plain
        // message and a switch button; wagmi's own chain check and each write's
        // explicit chainId stay the safety net behind it.
        //
        // The settle ALWAYS carries an explicit gas limit (settleFlow.ts rule
        // 4), so the wallet never runs its own estimation, which can hit an
        // RPC node that has not seen the approve yet and fall back to a gas
        // limit the chain rejects ("exceeds max transaction gas limit").
        const outcome = await runnerRef.current.run(
          { amountUnits, chainLabel: chainName(DEFAULT_CHAIN.id), walletName },
          {
            screen: () =>
              stablecoinApi.screen({
                recipient_address: recipientAddress,
                sender_address: wallet,
                amount_units: amountUnits.toString(),
              }),
            checkEarlier: async (last) => {
              // Read before the wallet is asked, and kept with the try (unclearTries.ts sentNothing).
              // Without it only the member can say later whether that try went.
              const counted = last
                ? waitForWallet(client.getTransactionCount({ address: wallet }), { timeoutMs: COUNT_LIMIT_MS }).catch(
                    () => undefined,
                  )
                : undefined;
              const earlier = await checkEarlier(
                memberPubkey,
                payment,
                wallet,
                keptTries,
                {
                  cursor: stablecoinApi.getSyncCursor,
                  block: async (n) => {
                    const b = await client.getBlock(n === undefined ? {} : { blockNumber: BigInt(n) });
                    return { number: Number(b.number), time: Number(b.timestamp) * 1000 };
                  },
                  payer: async (n) => {
                    const at = { address: wallet, blockNumber: BigInt(n) };
                    const [sent, code] = await Promise.all([client.getTransactionCount(at), client.getCode(at)]);
                    return { count: sent, hasCode: code !== undefined };
                  },
                  numberOf: async (hash) => {
                    const tx = await client.getTransaction({ hash }).catch((err) => {
                      if ((err as { name?: string }).name === "TransactionNotFoundError") return null;
                      throw err;
                    });
                    const own = tx !== null && tx.blockNumber !== null && tx.from.toLowerCase() === wallet.toLowerCase();
                    return own ? tx.nonce : null;
                  },
                  page: (beforeBlock) => stablecoinApi.getSettlements({ limit: 200, beforeBlock }),
                },
                () => setStep({ kind: "checking", earlier: true }),
              );
              count = await counted;
              return earlier;
            },
            readUsdcBalance: async () =>
              (await client.readContract({
                address: usdc,
                abi: ERC20_ABI,
                functionName: "balanceOf",
                args: [wallet],
              })) as bigint,
            readEthBalance: () => client.getBalance({ address: wallet }),
            ensureChain: (onSwitching) =>
              ensureWalletOnChain({
                targetChainId: DEFAULT_CHAIN.id,
                readChainId: () => readWalletChainId(config),
                switchChain: (id) => switchChainAsync({ chainId: id }),
                onSwitching,
              }),
            readAllowance: async () =>
              (await client.readContract({
                address: usdc,
                abi: ERC20_ABI,
                functionName: "allowance",
                args: [wallet, router],
              })) as bigint,
            readBatchSupport: async () =>
              batchSupportOf(
                await getCapabilities(config, { account: wallet, chainId: DEFAULT_CHAIN.id }),
              ),
            batchWouldRevert: async () => {
              const { results } = await client.simulateCalls({ account: wallet, calls: batch.calls });
              return results.some((r) => r.status === "failure");
            },
            chooseUpgrade: () =>
              new Promise((resolve) => {
                upgradeChoiceRef.current = resolve;
              }),
            sendBatch: async () => (await sendCallsAsync(batch)).id,
            waitForBatch: async (id) =>
              readBatchResult(
                // No time limit: Cancel stops the page's wait, and the result
                // is still recorded when it comes.
                await waitForCallsStatus(config, {
                  id,
                  timeout: 0,
                  pollingInterval: 2_000,
                  status: ({ statusCode }) => statusCode >= 200,
                }),
                router,
              ),
            approve: async (units) => {
              approval = await writeContractAsync({
                chainId: DEFAULT_CHAIN.id,
                account: wallet,
                address: usdc,
                abi: ERC20_ABI,
                functionName: "approve",
                args: [router, units],
              });
              ownSent(memberPubkey, wallet, approval);
              return approval;
            },
            waitForReceipt: async (hash): Promise<ReceiptOutcome> => {
              // viem resolves (does not reject) when the wallet replaced the
              // tx, with the replacement's receipt: a cancel's receipt is a
              // success that approved nothing, so the reason is kept.
              let cancelled = false;
              const receipt = await client.waitForTransactionReceipt({
                hash,
                onReplaced: (r) => {
                  if (r.reason === "cancelled") cancelled = true;
                },
              });
              return { status: cancelled ? "cancelled" : receipt.status };
            },
            estimateSettleGas: () =>
              client.estimateContractGas({
                address: router,
                abi: SETTLEMENT_ROUTER_ABI,
                functionName: "settle",
                args: [recipientAddress, amountUnits, tradeRef],
                account: wallet,
              }),
            settle: (gas) =>
              writeContractAsync({
                chainId: DEFAULT_CHAIN.id,
                account: wallet,
                gas,
                address: router,
                abi: SETTLEMENT_ROUTER_ABI,
                functionName: "settle",
                args: [recipientAddress, amountUnits, tradeRef],
              }),
            // Write Pending entry — the sync loop will resolve it within ~60s
            // when the Settled event lands. Per spec amendment §4 the entry's
            // rpc_url is null here (we don't have direct access to the
            // wallet's RPC endpoint; reverted-tx detection uses wagmi's
            // publicClient, pinned to the settlement chain).
            onSettleSent: (settleHash) => {
              addPendingEntry(memberPubkey, {
                tx_hash: settleHash,
                submitted_at: Date.now(),
                recipient_address: recipientAddress,
                amount_human: formatUsdc(amountUnits),
                amount_units_raw: amountUnits.toString(),
                rpc_url: null,
                status: "submitted",
              });
              ownSent(memberPubkey, wallet, settleHash, tradeRef);
            },
            onPaymentAsked: () => {
              tryId = tryAsked(memberPubkey, tradeRef, payment, wallet, count, approval);
            },
            onPaymentEnd: (end) => tryEnded(memberPubkey, tryId, end),
            onProgress: (progress) => {
              setStep(progress);
              // Confirmed in the wallet: the list must not say that there is nothing.
              if (progress.kind === "paying" && progress.sent) stoppedWaiting();
            },
          },
        );
        switch (outcome.kind) {
          case "busy":
            return;
          case "wrong_chain":
            setStep({
              kind: "wrong_chain",
              walletChainId: outcome.walletChainId,
              switching: false,
              reason: plainWalletError(outcome.switchError, walletName) ?? undefined,
            });
            return;
          case "refused":
            setStep({ kind: "error", message: outcome.message, buy: outcome.buy });
            return;
          case "abandoned":
            if (leftRef.current && !outcome.mayBeSent) stoppedByLeaving = true;
            setStep({ kind: "notice", message: outcome.message, tryId });
            return;
          case "held":
            setStep({ kind: "held", hold: outcome.hold });
            return;
          case "submitted":
            setStep({ kind: "submitted", txHash: outcome.txHash });
            onSubmitted();
            return;
        }
      } catch (err) {
        // wagmi's (or viem's) wrong-network refusal, the safety net above,
        // becomes the plain message and the switch button instead of "The
        // current chain of the connector (id: …)". The message makes no
        // claim about what was sent: an approve may already be on-chain if
        // the wallet changed network between the two writes.
        if (isChainMismatchError(err)) {
          setStep({
            kind: "wrong_chain",
            walletChainId: await readWalletChainId(config),
            switching: false,
          });
          return;
        }
        // Everything thrown here ended before the payment, or with the wallet's
        // own no (settleFlow.ts rule 6).
        const e = err as { shortMessage?: string; message?: string };
        const why =
          plainWalletError(err, walletName) ?? e.shortMessage ?? e.message ?? "Something went wrong";
        setStep({ kind: "error", message: `${why.replace(/([^.!?])$/, "$1.")} No USDC was sent.` });
      } finally {
        stoppedWaiting();
      }
    },
    [
      amount,
      chainId,
      config,
      cursor,
      isPaused,
      memberPubkey,
      onSubmitted,
      publicClient,
      recipient,
      reference,
      registeredWalletAddress,
      routerAddress,
      sendCallsAsync,
      subscriptionStatus,
      switchChainAsync,
      usdcAddress,
      walletAddress,
      walletName,
      writeContractAsync,
    ],
  );

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      void submit();
    },
    [submit],
  );

  // The "Switch to Base and continue" button (P8). On success it runs the same
  // submit again with the form's input: the guard re-checks everything, and the
  // wallet still asks to approve and to settle, each with its amount. Its wait
  // can be abandoned (Cancel) and has the wallet-prompt time limit.
  const handleRetrySwitch = useCallback(async () => {
    if (step.kind !== "wrong_chain" || step.switching) return;
    setStep({ ...step, switching: true, reason: undefined });
    const controller = new AbortController();
    retrySwitchRef.current = controller;
    let switched = false;
    try {
      const chain = await waitForWallet(
        ensureWalletOnChain({
          targetChainId: DEFAULT_CHAIN.id,
          readChainId: () => readWalletChainId(config),
          switchChain: (id) => switchChainAsync({ chainId: id }),
        }),
        { signal: controller.signal, timeoutMs: WALLET_TIMEOUT_MS },
      );
      if (chain.kind === "wrong_chain") {
        setStep({
          kind: "wrong_chain",
          walletChainId: chain.walletChainId,
          switching: false,
          reason: plainWalletError(chain.switchError, walletName) ?? undefined,
        });
        return;
      }
      setStep({ kind: "idle" });
      switched = true;
    } catch (err) {
      if (leftRef.current) stoppedByLeaving = true;
      setStep({
        kind: "wrong_chain",
        walletChainId: step.walletChainId,
        switching: false,
        reason: isWalletWaitAbandoned(err)
          ? abandonedPromptMessage(err.reason, walletName)
          : (plainWalletError(err, walletName) ?? undefined),
      });
    } finally {
      retrySwitchRef.current = null;
    }
    if (switched) void submit();
  }, [config, step, submit, switchChainAsync, walletName]);

  // Cancel: while the page waits on the wallet, it stops waiting (the form
  // stays open with its input); otherwise it closes the form.
  const handleCancel = useCallback(() => {
    if (!stopRun()) onClose();
  }, [onClose, stopRun]);

  // Payments that may have gone (unclearTries.ts), read again when one changes.
  const [, readAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    window.addEventListener(PENDING_CHANGED_EVENT, readAgain);
    return () => window.removeEventListener(PENDING_CHANGED_EVENT, readAgain);
  }, []);
  const unclear = unclearTries(memberPubkey);
  const amountUnits = parseUsdcAmount(amount);
  const typed = amountUnits === null ? null : { recipient, amountUnits, note: reference };
  const held = step.kind === "held" ? step.hold : null;
  const earlierTry = held
    ? unclear.find((t) => t.id === held.on.id && !t.put_away_at)
    : tryToLookFor(unclear, typed);
  const cursorReadAt = useMemo(() => Date.now(), [cursor]);
  // Of the try the warning is about, whatever the form holds by now.
  const sameTries = unclear.filter((t) => !t.put_away_at && t.ref === earlierTry?.ref);
  const others = earlierTry !== undefined && othersHold(unclear, earlierTry, typed);
  // What the check found, unless the wallet has answered that try since.
  const hold =
    held && held.on.ended_at === earlierTry?.ended_at
      ? held
      : holdOn(sameTries, registeredWalletAddress, cursor && lastLook(cursor, cursorReadAt));
  // Held for a try whose entry has gone since: the list has it, or another tab was told.
  const heldForNone = held !== null && !earlierTry;
  // What was said of the payment in the form ends when the form changes.
  useEffect(() => {
    setStep((s) => (s.kind === "held" || s.kind === "answered" ? { kind: "idle" } : s));
  }, [recipient, amount, reference]);
  /** While one may have gone, no sentence here may say that nothing was sent. */
  const say = (message: string) => (unclear.length > 0 ? aboutThisTry(message) : message);
  const notice = heldForNone
    ? "This try sent no USDC. Your earlier try for the same amount to the same address may be in your " +
      "history below by now. Check there before you send again."
    : step.kind === "validation_error" || step.kind === "notice"
    ? say(step.message)
    : step.kind === "answered"
    ? step.message
    : null;

  // ─── Render ──────────────────────────────────────────────────────────

  if (step.kind === "submitted") {
    return (
      <div className="stablecoin-form">
        <div className="sub-alert sub-alert-emerald">
          <span className="sub-alert-icon" aria-hidden>✓</span>
          <div className="sub-alert-body">
            Settlement submitted. It can take a few minutes to be confirmed in your history below.
            <div style={{ marginTop: 8, fontSize: "0.75rem", fontFamily: "var(--font-id)", color: "var(--text-2)" }}>
              tx: {step.txHash}
            </div>
          </div>
        </div>
        <div className="stablecoin-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={reset}>Send another</button>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }

  if (step.kind === "submitted_failed") {
    // The success panel has flipped to failure because the receipt-poll
    // observed a revert. The same row will already render in the history
    // list (and may have the just-flipped pulse). Here we replace the
    // "✓ submitted" copy with the specific reason so the user doesn't see
    // a misleading success message next to a failed history row. (Item 36)
    return (
      <div className="stablecoin-form">
        <div className="sub-alert sub-alert-dim-red">
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">
            <strong>Settlement reverted on-chain.</strong>{" "}
            <span>{step.reason}</span>
            <div style={{ marginTop: 8, fontSize: "0.75rem", fontFamily: "var(--font-id)", color: "var(--text-2)" }}>
              tx: {step.txHash}
            </div>
          </div>
        </div>
        <div className="stablecoin-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={reset}>Try again</button>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }

  return (
    <form className="stablecoin-form" onSubmit={handleSubmit}>
      {!isConnected && (
        <div className="sub-alert sub-alert-amber" style={{ marginBottom: 12 }}>
          <span className="sub-alert-icon" aria-hidden>⚠</span>
          <div className="sub-alert-body">
            Your wallet isn't connected in this browser. Use Reconnect wallet in the Stablecoin
            Wallet panel above, then send.
          </div>
        </div>
      )}
      {isPaused && (
        <div className="sub-alert sub-alert-red" style={{ marginBottom: 12 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">
            Settlements are temporarily paused by the treasury. Try again later.
          </div>
        </div>
      )}
      {disabled && (
        <div className="sub-alert sub-alert-dim-red" style={{ marginBottom: 12 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">
            Can't initiate a settlement while Bitcorn is offline. Your input is kept;
            try again once the connection is restored.
          </div>
        </div>
      )}
      <label className="stablecoin-field">
        <span className="stablecoin-field-label">Recipient address</span>
        <input
          type="text"
          className="stablecoin-input"
          style={{ fontFamily: "var(--font-id)" }}
          placeholder="0x…"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          disabled={inert}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <label className="stablecoin-field">
        <span className="stablecoin-field-label">Amount (USDC)</span>
        <input
          type="text"
          className="stablecoin-input"
          inputMode="decimal"
          placeholder="100.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          disabled={inert}
        />
      </label>
      <label className="stablecoin-field">
        <span className="stablecoin-field-label">Reference (optional)</span>
        <input
          type="text"
          className="stablecoin-input"
          placeholder="e.g. invoice-2026-04-15"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          disabled={inert}
          maxLength={120}
        />
        <span className="stablecoin-field-hint">
          Your words don't go on the chain, only a code made from them. Each payment gets a code of
          its own, even when the words are the same.
        </span>
      </label>
      {feeRateKnown ? (
        <FeeDisplay
          feeHuman={feePreviewHuman}
          feeBps={feeBps}
          variant="preview"
          split={feeSplit}
        />
      ) : (
        // Rate unavailable — say so rather than implying zero. Submission is
        // already blocked in this state (the !routerAddress guard in
        // handleSubmit), so this is informational, not a dead end.
        <div className="stablecoin-fee">
          <span className="stablecoin-fee-label">Fee Preview:</span>{" "}
          <span className="stablecoin-fee-value">—</span>{" "}
          <span className="stablecoin-fee-rate">(rate unavailable — not yet synced)</span>
        </div>
      )}
      {step.kind === "error" && (
        <div className="sub-alert sub-alert-dim-red" style={{ marginTop: 8 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">
            <SupportText message={say(step.message)} />
            {step.buy && (
              <div style={{ marginTop: 8 }}>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => goToBuy(step.buy!)}>
                  {step.buy === "ETH" ? "Buy ETH for fees" : "Buy USDC"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {notice && (
        <div className="sub-alert sub-alert-amber" style={{ marginTop: 8 }}>
          <span className="sub-alert-icon" aria-hidden>⚠</span>
          <div className="sub-alert-body">{notice}</div>
        </div>
      )}
      {earlierTry && !submitting && !heldForNone && (
        <EarlierTry
          key={`${earlierTry.id} ${step.kind}`}
          tried={earlierTry}
          hold={hold}
          linkedWallet={registeredWalletAddress}
          walletName={walletName}
          justRefused={held !== null}
          justEnded={step.kind === "notice" && step.tryId === earlierTry.id}
          otherNote={held !== null && earlierTry.note !== reference.trim()}
          othersHold={others}
          onSaidYes={() => {
            saidYes(memberPubkey, earlierTry.ref);
            const message = `Noted: the payment of ${nameOf(earlierTry)} went. If you send that payment again, you pay a second time.`;
            setStep({ kind: "answered", message });
          }}
          onSaidNo={() => {
            saidNo(memberPubkey, earlierTry.ref);
            // For one the wallet never answered, the wait starts: the warning says from when.
            const waits = earlierTry.ended_at === undefined;
            setStep(waits ? { kind: "idle" } : { kind: "answered", message: others ? SAID_NO_OTHERS : SAID_NO });
          }}
          onSaidAnother={() => {
            saidAnother(memberPubkey, earlierTry.ref, reference);
            void submit();
          }}
        />
      )}
      {step.kind === "wrong_chain" && (
        <div className="sub-alert sub-alert-amber" style={{ marginTop: 8 }}>
          <span className="sub-alert-icon" aria-hidden>⚠</span>
          <div className="sub-alert-body">
            {wrongChainMessage(step.walletChainId, DEFAULT_CHAIN.id, "settle")}
            {step.reason && <div style={{ marginTop: 4 }}>{step.reason}</div>}
            {step.switching && (
              <div style={{ marginTop: 4 }}>{switchPromptLabel(DEFAULT_CHAIN.id, walletName)}</div>
            )}
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => void handleRetrySwitch()}
                disabled={step.switching}
              >
                {step.switching ? "Switching…" : switchButtonLabel(DEFAULT_CHAIN.id)}
              </button>
            </div>
          </div>
        </div>
      )}
      {step.kind === "upgrade_notice" && (
        <div className="sub-alert sub-alert-dashed" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>·</span>
          <div className="sub-alert-body">
            <strong>{walletName} may ask to upgrade your account first.</strong>
            <div style={{ marginTop: 4 }}>
              It may call this a "smart account". It lets you approve and pay with one confirmation
              instead of two. Your address stays the same and your USDC stays in it.{" "}
              {unclear.length > 0 ? "This try sends nothing" : "Nothing is sent"} until you confirm in
              your wallet.
            </div>
            <div className="stablecoin-actions" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => upgradeChoiceRef.current?.("one_request")}
              >
                Continue in {walletName}
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => upgradeChoiceRef.current?.("two_steps")}
              >
                Pay with two confirmations
              </button>
            </div>
          </div>
        </div>
      )}
      {(step.kind === "checking" ||
        step.kind === "switching" ||
        step.kind === "paying" ||
        step.kind === "approving" ||
        step.kind === "settling") && <StepProgress step={step} walletName={walletName} />}
      {promptOpen && showHint && (
        <div className="stablecoin-submit-hint" style={{ marginTop: 8 }}>
          {walletHint(walletName)}
        </div>
      )}
      {cursor?.staleness_label === "very_stale" && (
        // Spec amendment §7: when the sync cursor reaches very_stale
        // (>15 min behind) the StaleBanner already warns at the page
        // level. Repeat a concise affordance here at the submit point so
        // the user understands the post-submit Pending row may take
        // longer than usual to resolve — the submission itself still
        // works (the contract is the source of truth, not Bitcorn's
        // view of it). (Item 31d)
        <div className="stablecoin-submit-hint" style={{ marginTop: 8 }}>
          Bitcorn's view of the chain is delayed by ≥15 min. Your settlement will still
          submit, but it may take longer than usual to appear in your history.
        </div>
      )}
      <div className="stablecoin-actions" style={{ marginTop: 12 }}>
        {/* `!routerAddress` mirrors the handleSubmit guard so the affordance
            matches the behaviour. Without it the button looked live, and
            clicking it produced "Contract state not loaded yet" — an error for
            something the UI already knew. The guard in handleSubmit stays: it is
            the load-bearing check (and the reason a null router can never reach
            the wallet), this only stops the user from being invited to trip it. */}
        <button
          type="submit"
          className="btn btn-primary"
          disabled={inert || !isConnected || isPaused || !routerAddress || railGated}
        >
          {submitting ? "Working…" : "Send USDC"}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={handleCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function StepProgress({
  step,
  walletName,
}: {
  step: Extract<FormStep, { kind: "checking" | "switching" | "paying" | "approving" | "settling" }>;
  walletName: string;
}) {
  const label =
    step.kind === "checking"
      ? step.earlier
        ? "Checking whether your earlier try went. You can press Cancel to stop."
        : "Checking your balance and network…"
      : step.kind === "switching"
      ? switchPromptLabel(DEFAULT_CHAIN.id, walletName)
      : step.kind === "paying"
      ? step.sent
        ? "Confirmed in your wallet. Waiting for the settlement to go through…"
        : `Confirm in ${walletName}. One confirmation approves the USDC and pays.`
      : step.kind === "approving"
      ? step.txHash
        ? "Step 1 of 2 — waiting for approval confirmation…"
        : `Step 1 of 2 — sign approval in ${walletName}…`
      : step.txHash
      ? "Step 2 of 2 — settlement submitted, waiting for inclusion…"
      : `Step 2 of 2 — sign settlement in ${walletName}…`;
  return (
    <div className="sub-alert sub-alert-dashed" style={{ marginTop: 12 }}>
      <span className="sub-alert-icon" aria-hidden>·</span>
      <div className="sub-alert-body">{label}</div>
    </div>
  );
}

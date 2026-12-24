// The send, from the check screen's "Send" to a recorded payment, wired to the
// member's own wallet.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.4
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §5
//
// The rules (one run at a time, sanctions first, no wallet prompt for a send that
// cannot succeed, what a wallet with no ETH may do) live in submitGuard.ts and
// settleFlow.ts with their tests; this supplies the wallet and RPC calls and
// says what is happening. SettlementForm.tsx draws it. Another way to approve a
// payment replaces this file and ApproveInWallet.tsx, not the form: the BitCorn
// wallet does, with useBitcornSettle.ts and WalletTripPanel.tsx.

import { useCallback, useEffect, useRef, useState } from "react";
import { keccak256, toBytes, type Hex } from "viem";
import { useAccount, useChainId, useConfig, usePublicClient, useSendCalls, useSwitchChain, useWriteContract } from "wagmi";
import { getCapabilities, waitForCallsStatus } from "wagmi/actions";
import type { SubscriptionStatus } from "../api/client";
import { stablecoinApi } from "./client";
import { ERC20_ABI, SETTLEMENT_ROUTER_ABI, USDC_ADDRESS_BY_CHAIN, formatUsdc } from "./contract";
import { isMetaMask } from "./metaMask";
import { addPendingEntry } from "./pendingStore";
import { batchSupportOf, buildSettleBatch, readBatchResult } from "./settleBatch";
import { createSettleRunner, type ReceiptOutcome, type RefusalFix, type UpgradeChoice } from "./settleFlow";
import { validateSettlementSubmit, type SubmitGuardResult } from "./submitGuard";
import type { BitcornWallet } from "./useBitcornWallet";
import { DEFAULT_CHAIN } from "./wagmi";
import { ensureWalletOnChain, isChainMismatchError, readWalletChainId } from "./walletChain";
import {
  WALLET_HINT_AFTER_MS,
  WALLET_TIMEOUT_MS,
  abandonedPromptMessage,
  isWalletWaitAbandoned,
  plainWalletError,
  waitForWallet,
  walletErrorKind,
} from "./walletPrompt";

export type SettleStep =
  | { kind: "idle" }
  /** Reading balances, limits and the wallet's network. */
  | { kind: "checking" }
  /** The wallet's network-switch prompt is open. */
  | { kind: "switching" }
  /** The wallet will ask to upgrade the account: explained here first. */
  | { kind: "upgrade_notice"; twoStepsOffered: boolean }
  /** The one request for approve and settle. */
  | { kind: "paying"; sent: boolean }
  | { kind: "approving"; txHash?: Hex }
  /** `second`: an approval was confirmed just before. */
  | { kind: "settling"; txHash?: Hex; second: boolean }
  /** `notSent`: certain that no USDC left the wallet. */
  | { kind: "error"; message: string; notSent: boolean; fix?: RefusalFix }
  /** The page stopped waiting on the wallet (Cancel or the time limit). */
  | { kind: "stopped"; message: string; mayBeSent: boolean }
  /** The wallet is on another network: stopped before any write. `reason`
   *  says why a switch did not happen, when the wallet said. */
  | { kind: "wrong_chain"; walletChainId: number | undefined; switching: boolean; reason?: string };

export interface SettleInput {
  recipient: string;
  amount: string;
  reference: string;
  /** Whether the check screen showed the wallet's own fee. */
  walletFeeShown: boolean;
  /** This payment's own reference, on a node that offers the BitCorn wallet (tradeRef.ts). Without one it is made from the note, as before. */
  tradeRef?: Hex;
}

export interface SenderOptions {
  memberPubkey: string;
  /** The wallet this member linked (GET /wallet). The connected account must
   *  be this one to send (submitGuard.ts). */
  registeredWalletAddress: string;
  subscriptionStatus: SubscriptionStatus | null;
  routerAddress: `0x${string}` | undefined;
  isPaused: boolean;
  /** See submitGuard.ts's field doc. */
  railLoopHasRun: boolean;
  onSubmitted: (txHash: Hex) => void;
  /** Only for the BitCorn wallet (useBitcornSettle.ts): the wallet, and what to do once it has been asked. */
  bitcorn?: BitcornWallet | null;
  onAsked?: () => void;
  /** The member's own name for the address, which that wallet shows too. */
  recipientName?: string | null;
}

/** What the send form needs of a way to approve a payment: this file's, or useBitcornSettle.ts's. */
export interface Sender {
  step: SettleStep;
  waiting: boolean;
  /** Everything that must be known before the "Send" tap is. */
  ready: boolean;
  showHint: boolean;
  walletName: string;
  /** The wallet will add its own fee, in USDC, on top of the payment. */
  walletAddsFee: boolean;
  guard: (input: { recipient: string; amount: string }) => SubmitGuardResult;
  submit: (input: SettleInput) => Promise<void>;
  retrySwitch: () => Promise<void>;
  stop: () => void;
  clear: () => void;
  chooseUpgrade: (choice: UpgradeChoice) => void;
  /** The check screen has just opened. */
  atCheckScreen: (input: { recipient: string; amount: string }) => void;
}

const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

/**
 * Compute the bytes32 trade reference for the settle() call.
 *
 * Spec §8.4 #3 prescribes: free-text input → keccak256 → bytes32. Empty
 * input maps to the zero bytes32 (the contract accepts this as a sentinel
 * "no reference").
 */
function computeTradeRef(input: string): Hex {
  const trimmed = input.trim();
  if (!trimmed) return ZERO_BYTES32;
  return keccak256(toBytes(trimmed));
}

export function useSettle({
  memberPubkey,
  registeredWalletAddress,
  subscriptionStatus,
  routerAddress,
  isPaused,
  railLoopHasRun,
  onSubmitted,
}: SenderOptions): Sender {
  const { address: walletAddress, connector } = useAccount();
  const walletName = connector?.name ?? "MetaMask";
  // Wagmi's CONFIG chain: only the pre-flight guard's message uses it. The
  // network-switch decision reads the wallet's own chain (walletChain.ts).
  const chainId = useChainId();
  const config = useConfig();
  // Pin the public client to the settlement chain so waitForTransactionReceipt
  // polls it regardless of the connector's current chain.
  const publicClient = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { sendCallsAsync } = useSendCalls();
  // Always the USDC of the chain we settle on (DEFAULT_CHAIN), not
  // useChainId()'s: a wallet can sit on another chain than wagmi reports.
  const usdcAddress = USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id];

  const [step, setStep] = useState<SettleStep>({ kind: "idle" });
  // One send at a time, claimed synchronously (settleFlow.ts rule 0).
  const runnerRef = useRef(createSettleRunner());
  // Answers the upgrade notice (settleFlow.ts chooseUpgrade).
  const upgradeChoiceRef = useRef<((choice: UpgradeChoice) => void) | null>(null);
  // The "Switch to Base" button's own wait, so Stop waiting can abandon it.
  const retrySwitchRef = useRef<AbortController | null>(null);
  const lastInputRef = useRef<SettleInput | null>(null);

  // Whether the linked wallet holds no ETH, so the form can show the wallet's
  // own fee before the member sends. `null`: not known. Only what the page
  // SAYS rests on this; the send reads it again (settleFlow.ts rule 1a).
  const [noEth, setNoEth] = useState<boolean | null>(null);
  const readNoEth = useCallback(() => {
    publicClient
      ?.getBalance({ address: registeredWalletAddress as `0x${string}` })
      .then((wei) => setNoEth(wei === 0n), () => {});
  }, [publicClient, registeredWalletAddress]);
  useEffect(() => {
    setNoEth(null);
    readNoEth();
  }, [readNoEth]);

  const waiting =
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

  /** The pre-flight guard (submitGuard.ts). Runs before the check screen and
   *  again on Send, always above the first wallet interaction. */
  const guard = useCallback(
    (input: { recipient: string; amount: string }) =>
      validateSettlementSubmit({
        subscriptionStatus,
        walletAddress,
        registeredWalletAddress,
        usdcAddress,
        routerAddress,
        isPaused,
        recipient: input.recipient,
        amount: input.amount,
        hasPublicClient: publicClient != null,
        chainId,
        railLoopHasRun,
      }),
    [chainId, isPaused, publicClient, railLoopHasRun, registeredWalletAddress, routerAddress, subscriptionStatus, usdcAddress, walletAddress],
  );

  const submit = useCallback(
    async (input: SettleInput) => {
      const checked = guard(input);
      // A run already in flight: this submit does nothing, not even replace
      // the in-flight progress with a validation message.
      if (runnerRef.current.isBusy()) return;
      lastInputRef.current = input;
      if (!checked.ok) {
        setStep({ kind: "error", message: checked.message, notSent: true });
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
      } = checked;
      // publicClient is a wagmi hook object, so it can't travel through a pure
      // function. The guard's hasPublicClient check already proved it non-null,
      // which is why this is an assertion rather than another branch.
      const client = publicClient!;
      const tradeRef = input.tradeRef ?? computeTradeRef(input.reference);
      const batch = buildSettleBatch(DEFAULT_CHAIN.id, {
        wallet,
        usdc,
        router,
        recipient: recipientAddress,
        amountUnits,
        tradeRef,
      });

      let approvedFirst = false;
      // Whether the wallet has been asked for the payment itself. Before that,
      // whatever went wrong, no USDC can have left it.
      let paymentAsked = false;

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
          {
            amountUnits,
            walletName,
            walletTakesFeeInUsdc: isMetaMask(connector),
            walletFeeShown: input.walletFeeShown,
          },
          {
            screen: () =>
              stablecoinApi.screen({
                recipient_address: recipientAddress,
                sender_address: wallet,
                amount_units: amountUnits.toString(),
              }),
            readUsdcBalance: async () =>
              (await client.readContract({
                address: usdc,
                abi: ERC20_ABI,
                functionName: "balanceOf",
                args: [wallet],
              })) as bigint,
            readEthBalance: () => client.getBalance({ address: wallet }),
            // Read from the contract, like the balances: no API carries them.
            readPaymentLimit: async () =>
              (await client.readContract({
                address: router,
                abi: SETTLEMENT_ROUTER_ABI,
                functionName: "maxTxAmount",
              })) as bigint,
            readLeftToday: async () => {
              const [cap, used] = (await Promise.all([
                client.readContract({ address: router, abi: SETTLEMENT_ROUTER_ABI, functionName: "dailyVolumeCap" }),
                client.readContract({ address: router, abi: SETTLEMENT_ROUTER_ABI, functionName: "currentWindowVolume" }),
              ])) as [bigint, bigint];
              return cap > used ? cap - used : 0n;
            },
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
            sendBatch: async () => {
              paymentAsked = true;
              return (await sendCallsAsync(batch)).id;
            },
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
            approve: (units) =>
              writeContractAsync({
                chainId: DEFAULT_CHAIN.id,
                account: wallet,
                address: usdc,
                abi: ERC20_ABI,
                functionName: "approve",
                args: [router, units],
              }),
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
            settle: (gas) => {
              paymentAsked = true;
              return writeContractAsync({
                chainId: DEFAULT_CHAIN.id,
                account: wallet,
                gas,
                address: router,
                abi: SETTLEMENT_ROUTER_ABI,
                functionName: "settle",
                args: [recipientAddress, amountUnits, tradeRef],
              });
            },
            // Write Pending entry — the sync loop will resolve it within ~60s
            // when the Settled event lands. Per spec amendment §4 the entry's
            // rpc_url is null here (we don't have direct access to the
            // wallet's RPC endpoint; reverted-tx detection uses wagmi's
            // publicClient, pinned to the settlement chain).
            onSettleSent: (settleHash) =>
              addPendingEntry(memberPubkey, {
                tx_hash: settleHash,
                submitted_at: Date.now(),
                recipient_address: recipientAddress,
                amount_human: formatUsdc(amountUnits),
                amount_units_raw: amountUnits.toString(),
                rpc_url: null,
                status: "submitted",
              }),
            onProgress: (progress) => {
              if (progress.kind === "approving") approvedFirst = true;
              setStep(progress.kind === "settling" ? { ...progress, second: approvedFirst } : progress);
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
            if (outcome.fix === "see_wallet_fee") setNoEth(true);
            setStep({ kind: "error", message: outcome.message, notSent: true, fix: outcome.fix });
            return;
          case "abandoned":
            setStep({ kind: "stopped", message: outcome.message, mayBeSent: outcome.mayBeSent });
            return;
          case "submitted":
            setStep({ kind: "idle" });
            onSubmitted(outcome.txHash);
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
        const e = err as { shortMessage?: string; message?: string };
        const detail = e.shortMessage ?? e.message;
        setStep({
          kind: "error",
          message:
            plainWalletError(err, walletName) ??
            (paymentAsked
              ? (detail ?? "The payment failed.")
              : `Something went wrong before the payment. Try again in a minute.${detail ? ` (${detail})` : ""}`),
          // Once asked, only the member's own "no" proves that nothing went out.
          notSent: !paymentAsked || walletErrorKind(err) === "rejected",
        });
      }
    },
    [config, connector, guard, memberPubkey, onSubmitted, publicClient, sendCallsAsync, switchChainAsync, walletName, writeContractAsync],
  );

  // The "Switch to Base and continue" button (P8). On success it runs the same
  // submit again with the same input: the guard re-checks everything, and the
  // wallet still asks to confirm. Its wait can be abandoned (Stop waiting) and
  // has the wallet-prompt time limit.
  const retrySwitch = useCallback(async () => {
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
    if (switched && lastInputRef.current) void submit(lastInputRef.current);
  }, [config, step, submit, switchChainAsync, walletName]);

  // While the page waits on the wallet, it stops waiting; otherwise back to the form.
  const stop = useCallback(() => {
    if (runnerRef.current.isBusy()) runnerRef.current.cancel();
    else if (retrySwitchRef.current) retrySwitchRef.current.abort();
    else setStep({ kind: "idle" });
  }, []);

  return {
    step,
    waiting,
    ready: true,
    showHint,
    walletName,
    /** The wallet will add its own fee, in USDC, on top of the payment. With none
     *  connected yet, MetaMask is the one the page asks for. */
    walletAddsFee: noEth === true && (!connector || isMetaMask(connector)),
    guard,
    submit,
    retrySwitch,
    stop,
    clear: () => setStep({ kind: "idle" }),
    chooseUpgrade: (choice: UpgradeChoice) => upgradeChoiceRef.current?.(choice),
    atCheckScreen: readNoEth,
  };
}

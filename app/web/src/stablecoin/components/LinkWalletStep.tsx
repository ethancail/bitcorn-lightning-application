// LinkWalletStep: connect MetaMask, then prove by a signature (SIWE) that the
// wallet is the member's. The first step for a new member, and the inside of
// "Use a different wallet" (WalletLines.tsx).
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.1, §9.3
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §2
//
// The way a member gets a wallet is this file only: another wallet as the first
// step replaces it, and the page around it stays.
//
// NOTHING WAITS FOREVER (walletPrompt.ts). Each wallet request (connect, the
// network switch, the signature) has its own step and label naming what to do
// in which wallet, a Cancel that works while it waits, a hint after 15 s, and a
// time limit after which the member can try again. Cancel stops the page
// waiting; it cannot withdraw the request inside the wallet, and the words say
// so. A failed attempt keeps the connection and the address, so Try again goes
// straight back to the signature.

import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount, useConfig, useConnect, useDisconnect, useSignMessage, useSwitchChain } from "wagmi";
import { stablecoinApi } from "../client";
import { useMetaMaskConnector, METAMASK_DOWNLOAD_URL } from "../metaMask";
import { DEFAULT_CHAIN } from "../wagmi";
import { linkErrorMessage } from "../linkErrors";
import {
  ensureWalletOnChain,
  isChainMismatchError,
  readWalletChainId,
  switchButtonLabel,
  switchPromptLabel,
  wrongChainMessage,
} from "../walletChain";
import { WALLET_TIMEOUT_MS, abandonedPromptMessage, isWalletWaitAbandoned, plainWalletError, waitForWallet, walletHint } from "../walletPrompt";
import { useWalletHint } from "../useWalletHint";
import AddressInFours from "./AddressInFours";
import SupportText from "./SupportText";

type RegistrationStep =
  | { kind: "idle" }
  | { kind: "connecting"; connectorId: string }
  | { kind: "confirm"; address: `0x${string}` }
  /** The wallet's network-switch prompt is open, before the challenge. */
  | { kind: "switching"; address: `0x${string}` }
  | { kind: "requesting_challenge"; address: `0x${string}` }
  | { kind: "awaiting_signature"; address: `0x${string}`; message: string }
  | { kind: "submitting"; address: `0x${string}` }
  /** The wallet is on another network: stopped before the challenge. */
  | {
      kind: "wrong_chain";
      address: `0x${string}`;
      walletChainId: number | undefined;
      switching: boolean;
      /** Why the switch did not happen, when the wallet said. */
      reason?: string;
    }
  | { kind: "error"; address: `0x${string}` | null; message: string };

export default function LinkWalletStep({ onLinked }: { onLinked: () => void }) {
  const [step, setStep] = useState<RegistrationStep>({ kind: "idle" });
  const { connectors, connectAsync } = useConnect();
  const { connector: activeConnector, isConnected } = useAccount();
  const config = useConfig();
  const { switchChainAsync } = useSwitchChain();
  const { disconnectAsync } = useDisconnect();
  const { signMessageAsync } = useSignMessage();

  // The wait in progress (connect, switch, challenge, signature), so Cancel can
  // abandon it. A late answer from the wallet is then ignored.
  const runRef = useRef<AbortController | null>(null);
  const startRun = useCallback(() => {
    runRef.current?.abort();
    const controller = new AbortController();
    runRef.current = controller;
    return controller.signal;
  }, []);
  /** A run has ended: drop its handle unless a newer run replaced it. */
  const endRun = useCallback((signal: AbortSignal) => {
    if (runRef.current?.signal === signal) runRef.current = null;
  }, []);
  // Backing out ("Keep this wallet", leaving the page) is a Cancel: a signature
  // given after it must not link the wallet.
  useEffect(() => () => runRef.current?.abort(), []);
  const running = () => runRef.current !== null && !runRef.current.signal.aborted;
  const connectorName = activeConnector?.name ?? "your wallet";

  const handleConnect = useCallback(
    async (connectorId: string) => {
      const connector = connectors.find((c) => c.id === connectorId);
      if (!connector) {
        setStep({ kind: "error", address: null, message: `Connector ${connectorId} unavailable` });
        return;
      }
      setStep({ kind: "connecting", connectorId });
      const signal = startRun();
      try {
        let connectedAddress: `0x${string}` | undefined;
        // Already connected to this wallet (wagmi reconnects on page load, and
        // Cancel and a failed attempt no longer disconnect): reuse the
        // connection and ask the wallet which account it is on NOW, so an
        // account switched in the wallet is not missed. Disconnecting here
        // revoked MetaMask's permission and cost a fresh connect prompt.
        if (isConnected && activeConnector?.id === connector.id) {
          const accounts = await waitForWallet(connector.getAccounts(), {
            signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          connectedAddress = accounts[0];
        }
        if (!connectedAddress) {
          // If a different wallet was previously connected (e.g. a Coinbase
          // Smart Wallet session persisted in wagmi's localStorage from an
          // earlier flow), disconnect it first so the new connector's
          // account is the authoritative one.
          if (isConnected) {
            await disconnectAsync();
          }
          // Take the address from connectAsync's return value rather than
          // reading useAccount().address afterwards. useAccount() races with
          // the disconnect→reconnect transition: during the switch it can
          // still report the PRIOR connector's account, which then gets
          // snapshotted into the confirm step and fails at sign time with
          // "Account <prior> not found for connector <new>". connectAsync
          // resolves with the freshly-connected connector's own accounts.
          const result = await waitForWallet(connectAsync({ connector }), {
            signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          connectedAddress = result.accounts?.[0];
        }
        if (!connectedAddress) {
          setStep({ kind: "error", address: null, message: "Wallet connected but returned no account" });
          return;
        }
        // P2: switch the network now, while the member is already looking at
        // the wallet, instead of after Confirm. A refusal does not undo the
        // connection: it lands on the wrong-network view, as before. The
        // switch before the challenge (handleConfirmRegister) stays as the
        // safety net and is a no-op on this path.
        const address = connectedAddress;
        let chain;
        try {
          chain = await waitForWallet(
            ensureWalletOnChain({
              targetChainId: DEFAULT_CHAIN.id,
              readChainId: () => readWalletChainId(config),
              switchChain: (id) => switchChainAsync({ chainId: id }),
              onSwitching: () => setStep({ kind: "switching", address }),
            }),
            { signal, timeoutMs: WALLET_TIMEOUT_MS },
          );
        } catch (err) {
          // Connected, but the switch wait was abandoned: Cancel goes to
          // Confirm; the time limit offers Try again (which asks again).
          setStep(
            isWalletWaitAbandoned(err) && err.reason === "cancelled"
              ? { kind: "confirm", address }
              : {
                  kind: "error",
                  address,
                  message: isWalletWaitAbandoned(err)
                    ? abandonedPromptMessage(err.reason, connector.name)
                    : linkErrorMessage(err, connector.name, "Network switch failed"),
                },
          );
          return;
        }
        if (chain.kind === "wrong_chain") {
          setStep({
            kind: "wrong_chain",
            address,
            walletChainId: chain.walletChainId,
            switching: false,
            reason: plainWalletError(chain.switchError, connector.name) ?? undefined,
          });
          return;
        }
        setStep({ kind: "confirm", address });
      } catch (err) {
        if (isWalletWaitAbandoned(err)) {
          setStep(
            err.reason === "cancelled"
              ? { kind: "idle" }
              : { kind: "error", address: null, message: abandonedPromptMessage(err.reason, connector.name) },
          );
          return;
        }
        setStep({
          kind: "error",
          address: null,
          message: linkErrorMessage(err, connector.name, "Wallet connection failed"),
        });
      } finally {
        endRun(signal);
      }
    },
    [activeConnector, config, connectAsync, connectors, disconnectAsync, endRun, isConnected, setStep, startRun, switchChainAsync],
  );

  const runRegister = useCallback(async (walletAddress: `0x${string}`) => {
    if (running()) return; // a second click while the first run is in progress
    const signal = startRun();
    try {
      // Put the wallet on the settlement chain BEFORE asking for the
      // challenge. The decision reads the wallet's own chain (walletChain.ts),
      // not useChainId(), which keeps its last stored value while the wallet
      // sits on Ethereum or any other network wagmi.ts does not list.
      //
      // A wallet still KNOWN to be on another network after the attempt
      // (refused, failed, or never asked) stops here with a plain message.
      // Nothing later would catch it: an ordinary (EOA) signature is valid on
      // any network, and the API's SIWE check compares the message's chain ID
      // with the API's own setting, never with the wallet's network. A wallet
      // whose chain can't be read goes on, so a connector that shows no switch
      // UI (the Coinbase Smart Wallet case) is not blocked.
      //
      // The label says "approve the switch" only once a switch is really asked
      // for (onSwitching); before, it said "Requesting challenge from Bitcorn…"
      // while it was waiting on the wallet's switch prompt.
      setStep({ kind: "confirm", address: walletAddress });
      const chain = await waitForWallet(
        ensureWalletOnChain({
          targetChainId: DEFAULT_CHAIN.id,
          readChainId: () => readWalletChainId(config),
          switchChain: (id) => switchChainAsync({ chainId: id }),
          onSwitching: () => setStep({ kind: "switching", address: walletAddress }),
        }),
        { signal, timeoutMs: WALLET_TIMEOUT_MS },
      );
      if (chain.kind === "wrong_chain") {
        setStep({
          kind: "wrong_chain",
          address: walletAddress,
          walletChainId: chain.walletChainId,
          switching: false,
          reason: plainWalletError(chain.switchError, connectorName) ?? undefined,
        });
        return;
      }

      setStep({ kind: "requesting_challenge", address: walletAddress });
      const challenge = await waitForWallet(stablecoinApi.requestChallenge(walletAddress), { signal });
      setStep({ kind: "awaiting_signature", address: walletAddress, message: challenge.message });

      const signature = await waitForWallet(
        signMessageAsync({
          message: challenge.message,
          account: walletAddress,
        }),
        { signal, timeoutMs: WALLET_TIMEOUT_MS },
      );

      // Not abandonable from here: the API may register the wallet whatever
      // the page does, and the page must not say otherwise.
      runRef.current = null;
      setStep({ kind: "submitting", address: walletAddress });
      await stablecoinApi.registerWallet(challenge.message, signature);
            onLinked();
    } catch (err) {
      if (isWalletWaitAbandoned(err)) {
        setStep(
          err.reason === "cancelled"
            ? { kind: "confirm", address: walletAddress }
            : { kind: "error", address: walletAddress, message: abandonedPromptMessage(err.reason, connectorName) },
        );
        return;
      }
      // wagmi's wrong-network error (its connection and the wallet disagree at
      // signing) becomes the plain message and the switch button, not
      // "The current chain of the connector (id: …)".
      if (isChainMismatchError(err)) {
        setStep({
          kind: "wrong_chain",
          address: walletAddress,
          walletChainId: await readWalletChainId(config),
          switching: false,
        });
        return;
      }
      setStep({
        kind: "error",
        address: walletAddress,
        message: linkErrorMessage(err, connectorName, "The wallet could not be linked"),
      });
    } finally {
      endRun(signal);
    }
  }, [config, connectorName, endRun, onLinked, setStep, signMessageAsync, startRun, switchChainAsync]);

  // Confirm, and Try again after a failure that kept the address.
  const handleConfirmRegister = useCallback(() => {
    if (step.kind !== "confirm" && !(step.kind === "error" && step.address)) return;
    void runRegister(step.address!);
  }, [runRegister, step]);

  // The "Switch to Base and continue" button (P8). On success it carries on to
  // the challenge and the signature prompt, which the label now says; before,
  // it returned to Confirm and the member clicked again.
  const handleRetrySwitch = useCallback(async () => {
    if (step.kind !== "wrong_chain" || step.switching) return;
    const walletAddress = step.address;
    const walletChainId = step.walletChainId;
    setStep({ ...step, switching: true, reason: undefined });
    const signal = startRun();
    let switched = false;
    try {
      const chain = await waitForWallet(
        ensureWalletOnChain({
          targetChainId: DEFAULT_CHAIN.id,
          readChainId: () => readWalletChainId(config),
          switchChain: (id) => switchChainAsync({ chainId: id }),
        }),
        { signal, timeoutMs: WALLET_TIMEOUT_MS },
      );
      if (chain.kind === "wrong_chain") {
        setStep({
          kind: "wrong_chain",
          address: walletAddress,
          walletChainId: chain.walletChainId,
          switching: false,
          reason: plainWalletError(chain.switchError, connectorName) ?? undefined,
        });
        return;
      }
      setStep({ kind: "confirm", address: walletAddress });
      switched = true;
    } catch (err) {
      setStep({
        kind: "wrong_chain",
        address: walletAddress,
        walletChainId,
        switching: false,
        reason: isWalletWaitAbandoned(err)
          ? abandonedPromptMessage(err.reason, connectorName)
          : (plainWalletError(err, connectorName) ?? undefined),
      });
    } finally {
      endRun(signal);
    }
    if (switched) void runRegister(walletAddress);
  }, [config, connectorName, endRun, runRegister, setStep, startRun, step, switchChainAsync]);

  // Cancel: stop waiting on the wallet if a wait is in progress (the flow's
  // own catch then moves the step); otherwise go back to the picker. It keeps
  // the wallet connected, so the next tile click goes straight to Confirm.
  const handleCancel = useCallback(() => {
    if (running()) {
      runRef.current!.abort();
      return;
    }
    setStep({ kind: "idle" });
  }, [setStep]);

  // A wallet prompt is open: after a while, say where to find it.
  const promptOpen =
    step.kind === "connecting" ||
    step.kind === "switching" ||
    step.kind === "awaiting_signature" ||
    (step.kind === "wrong_chain" && step.switching);
  const showHint = useWalletHint(promptOpen, step.kind);

  const metaMask = useMetaMaskConnector();
  const atConfirm = step.kind !== "idle" && step.kind !== "connecting" && step.address !== null;

  if (!atConfirm) {
    const connecting = step.kind === "connecting";
    return (
      <>
        <p>A wallet is the app that holds your USDC. BitCorn never holds it.</p>
        {step.kind === "error" && (
          <div className="alert-in red" role="alert">
            <i aria-hidden>✕</i>
            <div>{step.message}</div>
          </div>
        )}
        <div className="acts">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={connecting || !metaMask}
            onClick={() => metaMask && void handleConnect(metaMask.id)}
          >
            {connecting ? "Opening MetaMask…" : "Link MetaMask"}
          </button>
          {connecting && (
            <button type="button" className="btn btn-ghost" onClick={handleCancel}>Cancel</button>
          )}
        </div>
        {connecting && (
          <p role="status">Approve the connection in MetaMask.{showHint && <> {walletHint("MetaMask")}</>}</p>
        )}
        <p>
          You'll sign a message to show the wallet is yours. The message holds your node's ID, your
          wallet's address, this page's address and a one-time code. Signing costs nothing and moves
          no money.
        </p>
        <p className="hint">
          Needs the MetaMask browser extension or phone app. No wallet yet?{" "}
          <a className="txt" href={METAMASK_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
            Get MetaMask&nbsp;↗
          </a>{" "}
          Then come back here. MetaMask adds its own fee, about 10 cents a payment, in USDC.
        </p>
      </>
    );
  }

  const address = step.address!;
  const wrongChain = step.kind === "wrong_chain" ? step : null;
  const busy = step.kind !== "confirm" && step.kind !== "error" && !(wrongChain && !wrongChain.switching);
  const busyLabel =
    step.kind === "switching" || wrongChain?.switching
      ? switchPromptLabel(DEFAULT_CHAIN.id, connectorName)
      : step.kind === "requesting_challenge"
      ? "Getting the message to sign…"
      : step.kind === "awaiting_signature"
      ? `Sign the message in ${connectorName}…`
      : step.kind === "submitting"
      ? "Checking your signature…"
      : null;
  return (
    <>
      <p>Is this your wallet's address?</p>
      <AddressInFours address={address} label="Wallet to link" boxed />
      {/* What the member agrees to: on every view whose button leads to the
          signature, "Switch to Base and continue" included. */}
      <SignFinePrint connectorName={connectorName} />
      {wrongChain && (
        <div className="mark warn">
          <i aria-hidden>⚠</i>
          <span>
            {wrongChainMessage(wrongChain.walletChainId, DEFAULT_CHAIN.id, "link")}
            {wrongChain.reason && <> {wrongChain.reason}</>}
          </span>
        </div>
      )}
      {step.kind === "error" && (
        <div className="alert-in red" role="alert">
          <i aria-hidden>✕</i>
          <div><SupportText message={step.message} /></div>
        </div>
      )}
      {busyLabel && <p role="status">{busyLabel}{showHint && <> {walletHint(connectorName)}</>}</p>}
      <div className="acts">
        <button
          type="button"
          className="btn btn-primary btn-lg"
          onClick={wrongChain ? () => void handleRetrySwitch() : handleConfirmRegister}
          disabled={busy}
        >
          {busy
            ? "Working…"
            : wrongChain
            ? switchButtonLabel(DEFAULT_CHAIN.id)
            : step.kind === "error"
            ? "Try again"
            : `Yes, sign in ${connectorName}`}
        </button>
        <button type="button" className="btn btn-ghost" onClick={handleCancel} disabled={step.kind === "submitting"}>
          Cancel
        </button>
      </div>
    </>
  );
}

/** What the member agrees to before the signature prompt. Shown on every view
 *  whose button leads to the signature (Confirm, and Switch and continue). */
function SignFinePrint({ connectorName }: { connectorName: string }) {
  return (
    <p className="hint">
      Connected via <strong>{connectorName}</strong>. You'll be asked to sign a one-time
      message to prove you control this address. The signature is off-chain — no gas, no
      on-chain transaction. The message contains your Lightning pubkey, your wallet address,
      this site's hostname, and a single-use nonce.
    </p>
  );
}

// WalletRegistrationPanel — the Settings-page surface that registers a
// member's BASE wallet via SIWE.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.1, §9.3
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §1, §2
//
// Flow (matches spec §8.1 steps 1-7 + amendment §2 signature-challenge):
//   1. Member opens Settings → sees this panel
//   2. If wallet already registered: show address + Disconnect + Replace
//   3. Else: show three-option wallet picker (§1: Coinbase Smart Wallet
//      top + Recommended caption, MetaMask middle, Other-wallet bottom)
//   4. Member clicks a tile → wagmi connect flow runs
//   5. Wallet returns address → render inline confirmation
//      "Register 0xabcd...1234 as your BASE wallet?" with Confirm/Cancel
//   6. On Confirm: POST /wallet/challenge → wallet signs returned message
//      → POST /wallet with { message, signature } → success state
//
// State machine kept as a discriminated union per the project pattern
// (mirrors SubscriptionPanel.tsx's ViewState shape).
//
// NOTHING WAITS FOREVER (walletPrompt.ts). Each wallet request (connect, the
// network switch, the signature) has its own step and label naming what to do
// in which wallet, a Cancel that works while it waits, a hint after 15 s, and a
// time limit after which the member can try again. Cancel stops the page
// waiting; it cannot withdraw the request inside the wallet, and the words say
// so. A failed attempt keeps the connection and the address, so Try again goes
// straight back to the signature.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useConfig, useConnect, useDisconnect, useSignMessage, useSwitchChain } from "wagmi";
import {
  stablecoinApi,
  type WalletStatusResponse,
} from "../client";
import { DEFAULT_CHAIN, isWalletConnectConfigured } from "../wagmi";
import { detectSecureContext, walletAvailability } from "../secureContext";
import { LIST_UNAVAILABLE, OWN_WALLET_LISTED } from "../sanctionsCopy";
import SupportText from "./SupportText";
import {
  ensureWalletOnChain,
  isChainMismatchError,
  readWalletChainId,
  switchButtonLabel,
  switchPromptLabel,
  wrongChainMessage,
} from "../walletChain";
import {
  WALLET_HINT_AFTER_MS,
  WALLET_TIMEOUT_MS,
  abandonedPromptMessage,
  isWalletWaitAbandoned,
  plainWalletError,
  waitForWallet,
  walletHint,
} from "../walletPrompt";

type ViewState =
  | { kind: "loading" }
  | { kind: "registered"; status: WalletStatusResponse }
  | { kind: "unregistered" }
  | { kind: "fetch_error"; detail?: string };

type RegistrationStep =
  | { kind: "idle" }
  | { kind: "connecting"; connectorId: string }
  | { kind: "confirm"; address: `0x${string}` }
  /** The wallet's network-switch prompt is open, before the challenge. */
  | { kind: "switching"; address: `0x${string}` }
  | { kind: "requesting_challenge"; address: `0x${string}` }
  | { kind: "awaiting_signature"; address: `0x${string}`; message: string }
  | { kind: "submitting"; address: `0x${string}` }
  | { kind: "success"; address: `0x${string}` }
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

const REGISTERED_REFRESH_EVENT = "bitcorn:stablecoin-wallet-changed";
/** How often the panel re-reads a wallet status it could not load. */
const FETCH_ERROR_RETRY_MS = 15_000;

/**
 * The API's link errors a member can hit, in plain words. The code stays as a
 * small secondary detail. Other errors keep their own message.
 */
function plainLinkApiError(err: unknown): string | null {
  const code = (err as { code?: unknown })?.code;
  switch (code) {
    case "no_outstanding_challenge":
    case "expired":
      return "The sign-in request expired. Click Try again to get a new one.";
    case "nonce_mismatch":
      return "A newer sign-in request replaced this one. Click Try again.";
    case "wallet_sanctioned":
      return OWN_WALLET_LISTED;
    case "sanctions_list_unavailable":
      return LIST_UNAVAILABLE;
    case "node_not_ready":
      return "Your node is still starting. Try again in a minute.";
    default:
      return null;
  }
}

/** The message for a failed wallet or API step. */
function linkErrorMessage(err: unknown, walletName: string, fallback: string): string {
  const e = err as { message?: string; shortMessage?: string; detail?: string };
  return (
    plainWalletError(err, walletName) ??
    plainLinkApiError(err) ??
    e.detail ??
    e.shortMessage ??
    e.message ??
    fallback
  );
}

/** True once `active` has stayed true for WALLET_HINT_AFTER_MS (resets with `key`). */
function useWalletHint(active: boolean, key: string): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    setShow(false);
    if (!active) return;
    const id = setTimeout(() => setShow(true), WALLET_HINT_AFTER_MS);
    return () => clearTimeout(id);
  }, [active, key]);
  return show;
}

/** wagmi's connector list mapped onto the picker's three tiles. */
function usePickerConnectors() {
  const { connectors } = useConnect();
  return useMemo(() => {
    const cb = connectors.find((c) => c.id === "coinbaseWalletSDK" || c.id === "coinbaseWallet" || c.type === "coinbaseWallet");
    const mm = connectors.find((c) => c.id === "metaMaskSDK" || c.id === "metaMask" || c.type === "metaMask");
    const wc = connectors.find((c) => c.id === "walletConnect" || c.type === "walletConnect");
    return { cb, mm, wc };
  }, [connectors]);
}

function truncate(addr: string): string {
  if (!addr.startsWith("0x") || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function WalletRegistrationPanel() {
  const [view, setView] = useState<ViewState>({ kind: "loading" });
  const [step, setStep] = useState<RegistrationStep>({ kind: "idle" });

  const fetchStatus = useCallback(async () => {
    try {
      const status = await stablecoinApi.getWalletStatus();
      if (status.wallet_address && status.is_active) {
        setView({ kind: "registered", status });
      } else {
        setView({ kind: "unregistered" });
      }
    } catch (err) {
      const e = err as { status?: number; detail?: string; message?: string };
      // 503 node_not_ready is a transient case — local LND identity
      // hasn't published yet. Render as a fetch error with the same
      // detail message; the periodic refresh will catch up.
      setView({ kind: "fetch_error", detail: plainLinkApiError(err) ?? e.detail ?? e.message });
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
    const onChange = () => void fetchStatus();
    window.addEventListener(REGISTERED_REFRESH_EVENT, onChange);
    return () => window.removeEventListener(REGISTERED_REFRESH_EVENT, onChange);
  }, [fetchStatus]);

  // A status read that failed (API restarting, LND identity not published yet)
  // is retried on its own, so the panel recovers with the rest of the page
  // instead of waiting for a Retry click.
  useEffect(() => {
    if (view.kind !== "fetch_error") return;
    const id = setInterval(() => void fetchStatus(), FETCH_ERROR_RETRY_MS);
    return () => clearInterval(id);
  }, [fetchStatus, view.kind]);

  // A new view starts from the picker: after a Disconnect the old "Wallet …
  // registered" message must not stay on screen in place of the tiles.
  useEffect(() => {
    setStep({ kind: "idle" });
  }, [view.kind]);

  return (
    <section className="panel ops stablecoin-wallet-panel">
      <header className="panel-header">
        <div className="panel-title">
          <span className="icon">◇</span>
          <h2>Stablecoin Wallet</h2>
        </div>
      </header>
      <div className="panel-body">
        {view.kind === "loading" && <p className="stablecoin-loading">Loading…</p>}
        {view.kind === "fetch_error" && (
          <div className="sub-alert sub-alert-dim-red">
            <span className="sub-alert-icon" aria-hidden>✕</span>
            <div className="sub-alert-body">
              Couldn't load wallet status.
              {view.detail ? <span className="sub-error-detail"> ({view.detail})</span> : null}
              <div style={{ marginTop: 8 }}>
                <button className="btn btn-outline btn-sm" onClick={fetchStatus}>Retry</button>
              </div>
            </div>
          </div>
        )}
        {view.kind === "registered" && (
          <RegisteredView
            status={view.status}
            onReplaced={fetchStatus}
            onDisconnected={fetchStatus}
          />
        )}
        {view.kind === "unregistered" && (
          <UnregisteredView
            step={step}
            setStep={setStep}
            onRegistered={() => {
              void fetchStatus();
              window.dispatchEvent(new Event(REGISTERED_REFRESH_EVENT));
            }}
          />
        )}
      </div>
    </section>
  );
}

// ─── Registered view ────────────────────────────────────────────────────

function RegisteredView({
  status,
  onReplaced: _onReplaced,
  onDisconnected,
}: {
  status: WalletStatusResponse;
  onReplaced: () => void;
  onDisconnected: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingReplace, setConfirmingReplace] = useState(false);
  const { address: connectedAddress, isConnected } = useAccount();
  const linked = status.wallet_address!;
  // Sending needs the linked wallet connected in THIS browser. A new browser or
  // device, a locked MetaMask, or another account selected all leave it
  // unconnected; Reconnect fixes that without a new signature.
  const linkedConnected =
    isConnected && !!connectedAddress && connectedAddress.toLowerCase() === linked.toLowerCase();

  const handleDisconnect = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await stablecoinApi.unregisterWallet();
      onDisconnected();
    } catch (err) {
      const e = err as { detail?: string; message?: string };
      setError(e.detail ?? e.message ?? "Disconnect failed");
    } finally {
      setBusy(false);
    }
  }, [onDisconnected]);

  if (confirmingReplace) {
    return (
      <ReplaceConfirmFlow
        currentAddress={linked}
        onCancel={() => setConfirmingReplace(false)}
        onComplete={() => {
          setConfirmingReplace(false);
          window.dispatchEvent(new Event(REGISTERED_REFRESH_EVENT));
        }}
      />
    );
  }

  return (
    <>
      <div className="stablecoin-registered-row">
        <div className="stablecoin-label">REGISTERED WALLET</div>
        <code className="stablecoin-address">{status.wallet_address}</code>
        <p className="stablecoin-network-hint">
          <SettlementNetwork />
        </p>
        <p className="stablecoin-fineprint">
          Registered {status.registered_at ? formatDate(status.registered_at) : "—"}.
          Disconnecting only removes the wallet from Bitcorn's display — it does not affect
          your on-chain USDC balance or settlement history.
        </p>
      </div>
      {!linkedConnected && <ReconnectView linkedAddress={linked} />}
      {error && (
        <div className="sub-alert sub-alert-dim-red" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">{error}</div>
        </div>
      )}
      <div className="stablecoin-actions">
        <button
          className="btn btn-outline"
          onClick={() => setConfirmingReplace(true)}
          disabled={busy}
        >
          Replace with different wallet
        </button>
        <button className="btn btn-danger btn-sm" onClick={handleDisconnect} disabled={busy}>
          {busy ? "Disconnecting…" : "Disconnect wallet"}
        </button>
      </div>
    </>
  );
}

/** The settlement network, in the picker's words: shown under the picker and
 *  under the registered wallet, so a member can see which chain the link is
 *  for. From DEFAULT_CHAIN, so a Base Sepolia build names Base Sepolia. */
function SettlementNetwork() {
  return (
    <>
      Network: <code className="stablecoin-network-name">{DEFAULT_CHAIN.name}</code> (chain ID {DEFAULT_CHAIN.id}).
    </>
  );
}

/**
 * Reconnect the linked wallet in this browser: a connection only, no new
 * signature. That adds no authority: the linked address already came from a
 * SIWE proof, and the send guard refuses any other account (submitGuard.ts).
 * A connection to another account is reported, not accepted.
 */
function ReconnectView({ linkedAddress }: { linkedAddress: string }) {
  const { connectAsync } = useConnect();
  const { connector: activeConnector, isConnected } = useAccount();
  const { disconnectAsync } = useDisconnect();
  const picker = usePickerConnectors();
  const availability = useMemo(() => walletAvailability(detectSecureContext()), []);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const runRef = useRef<AbortController | null>(null);
  const showHint = useWalletHint(connecting !== null, connecting ?? "");

  const options = [
    availability.metamask.enabled && picker.mm,
    availability.coinbase.enabled && picker.cb,
    isWalletConnectConfigured && picker.wc,
  ].filter((c): c is NonNullable<typeof picker.mm> => !!c);

  const reconnect = useCallback(
    async (connector: NonNullable<typeof picker.mm>) => {
      const controller = new AbortController();
      runRef.current = controller;
      setConnecting(connector.id);
      setMessage(null);
      try {
        let address: string | undefined;
        if (isConnected && activeConnector?.id === connector.id) {
          // Already connected to this wallet: ask it which account it is on now.
          const accounts = await waitForWallet(connector.getAccounts(), {
            signal: controller.signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          address = accounts[0];
        }
        if (!address) {
          if (isConnected) await disconnectAsync();
          const result = await waitForWallet(connectAsync({ connector }), {
            signal: controller.signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          address = result.accounts?.[0];
        }
        if (address && address.toLowerCase() !== linkedAddress.toLowerCase()) {
          setMessage(
            `${connector.name} is on account ${truncate(address)}, not your linked wallet. ` +
              `Select account ${truncate(linkedAddress)} in ${connector.name}, then reconnect.`,
          );
        }
      } catch (err) {
        if (isWalletWaitAbandoned(err)) {
          if (err.reason === "timeout") setMessage(abandonedPromptMessage(err.reason, connector.name));
        } else {
          setMessage(linkErrorMessage(err, connector.name, "Wallet connection failed"));
        }
      } finally {
        runRef.current = null;
        setConnecting(null);
      }
    },
    [activeConnector, connectAsync, disconnectAsync, isConnected, linkedAddress],
  );

  const connectingName = options.find((c) => c.id === connecting)?.name ?? "your wallet";
  return (
    <div className="sub-alert sub-alert-amber" style={{ marginTop: 12 }}>
      <span className="sub-alert-icon" aria-hidden>⚠</span>
      <div className="sub-alert-body">
        Your linked wallet isn't connected in this browser. Reconnect it to send; no new
        signature is needed.
        {message && <div style={{ marginTop: 8 }}>{message}</div>}
        {connecting && (
          <div style={{ marginTop: 8 }}>
            Approve the connection in {connectingName}…
            {showHint && <div className="stablecoin-fineprint">{walletHint(connectingName)}</div>}
          </div>
        )}
        <div className="stablecoin-actions" style={{ marginTop: 8 }}>
          {options.map((c) => (
            <button
              key={c.id}
              className="btn btn-outline btn-sm"
              onClick={() => void reconnect(c)}
              disabled={connecting !== null}
            >
              Reconnect with {c.name}
            </button>
          ))}
          {connecting && (
            <button className="btn btn-ghost btn-sm" onClick={() => runRef.current?.abort()}>
              Cancel
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ReplaceConfirmFlow({
  currentAddress,
  onCancel,
  onComplete,
}: {
  currentAddress: string;
  onCancel: () => void;
  onComplete: () => void;
}) {
  const [step, setStep] = useState<RegistrationStep>({ kind: "idle" });
  return (
    <>
      <div className="sub-alert sub-alert-amber">
        <span className="sub-alert-icon" aria-hidden>⚠</span>
        <div className="sub-alert-body">
          You're about to replace <code className="ident">{truncate(currentAddress)}</code> with a new wallet.
          Settlements to the old address will not appear in your history view after this change.
        </div>
      </div>
      <div style={{ marginTop: 12 }}>
        <UnregisteredView
          step={step}
          setStep={setStep}
          onRegistered={onComplete}
        />
      </div>
      <div className="stablecoin-actions" style={{ marginTop: 12 }}>
        <button className="btn btn-ghost btn-sm" onClick={onCancel}>Cancel</button>
      </div>
    </>
  );
}

// ─── Unregistered view ──────────────────────────────────────────────────

function UnregisteredView({
  step,
  setStep,
  onRegistered,
}: {
  step: RegistrationStep;
  setStep: (s: RegistrationStep) => void;
  onRegistered: () => void;
}) {
  const { connectors, connectAsync } = useConnect();
  const { connector: activeConnector, isConnected } = useAccount();
  const config = useConfig();
  const { switchChainAsync } = useSwitchChain();
  const { disconnectAsync } = useDisconnect();
  const { signMessageAsync } = useSignMessage();

  // Which tiles work here, and which one gets the badge. Read once per mount:
  // window.isSecureContext cannot change without a navigation, so there is nothing
  // to subscribe to.
  const availability = useMemo(() => walletAvailability(detectSecureContext()), []);

  // Map wagmi's connector list back to our three picker tiles.
  const pickerConnectors = usePickerConnectors();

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
  const running = () => runRef.current !== null && !runRef.current.signal.aborted;
  const connectorName = activeConnector?.name ?? "your wallet";

  const handleConnectorClick = useCallback(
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
      setStep({ kind: "success", address: walletAddress });
      onRegistered();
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
        message: linkErrorMessage(err, connectorName, "Wallet registration failed"),
      });
    } finally {
      endRun(signal);
    }
  }, [config, connectorName, endRun, onRegistered, setStep, signMessageAsync, startRun, switchChainAsync]);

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

  const connectingName =
    step.kind === "connecting"
      ? (connectors.find((c) => c.id === step.connectorId)?.name ?? "your wallet")
      : connectorName;
  const showConnectHint = useWalletHint(step.kind === "connecting", step.kind);

  // Step rendering.
  if (step.kind === "confirm" || step.kind === "switching" || step.kind === "requesting_challenge" ||
      step.kind === "awaiting_signature" || step.kind === "submitting" ||
      step.kind === "wrong_chain" || (step.kind === "error" && step.address)) {
    return (
      <ConfirmStepView
        step={step as ConfirmViewStep}
        connectorName={connectorName}
        onConfirm={handleConfirmRegister}
        onSwitch={handleRetrySwitch}
        onCancel={handleCancel}
      />
    );
  }

  if (step.kind === "success") {
    return (
      <div className="sub-alert sub-alert-emerald" style={{ marginBottom: 0 }}>
        <span className="sub-alert-icon" aria-hidden>✓</span>
        <div className="sub-alert-body">
          Wallet <code className="ident">{truncate(step.address)}</code> registered. Your stablecoin settlement
          history will appear on the Stablecoin page within a minute.
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="stablecoin-intro">
        Connect a BASE wallet to send and receive USDC settlements with other Bitcorn members.
        This is optional — Lightning routing and subscription work without it.
      </p>
      {step.kind === "error" && (
        <div className="sub-alert sub-alert-dim-red" style={{ marginBottom: 12 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body">{step.message}</div>
        </div>
      )}
      <div className="stablecoin-picker">
        {/* Label is "Coinbase", not "Coinbase Smart Wallet": the connector uses
            preference "all" (wagmi.ts), so this tile leads to a CHOICE between a
            new passkey wallet and an existing Coinbase Wallet, made in Coinbase's
            own popup. Naming one branch would misdescribe the tile.

            Enabled state, badge and caption all come from walletAvailability() —
            on a plain-HTTP origin the Coinbase SDK cannot connect at all, so the
            tile is DISABLED WITH A REASON and the badge moves to MetaMask. Copy
            and the hidden-vs-disabled reasoning live in secureContext.ts. */}
        <WalletTile
          label="Coinbase"
          caption={availability.coinbase.caption}
          disabled={
            !availability.coinbase.enabled ||
            !pickerConnectors.cb ||
            step.kind === "connecting"
          }
          loading={step.kind === "connecting" && step.connectorId === pickerConnectors.cb?.id}
          recommended={availability.coinbase.recommended}
          onClick={() => pickerConnectors.cb && void handleConnectorClick(pickerConnectors.cb.id)}
        />
        <WalletTile
          label="MetaMask"
          caption={availability.metamask.caption}
          disabled={!pickerConnectors.mm || step.kind === "connecting"}
          loading={step.kind === "connecting" && step.connectorId === pickerConnectors.mm?.id}
          recommended={availability.metamask.recommended}
          onClick={() => pickerConnectors.mm && void handleConnectorClick(pickerConnectors.mm.id)}
        />
        {/* HIDDEN, not disabled, when WalletConnect has no project id. It used to
            render a greyed-out button captioned "Requires
            VITE_WALLETCONNECT_PROJECT_ID — not configured for this build": a
            build-time variable name shown to a farmer, advertising a capability
            nobody is going to enable, which invites a support request the
            operator will decline. Absence is the honest signal.

            Nothing is foreclosed: the walletConnect connector stays in wagmi.ts,
            already conditional on the same flag. Set the project id and this tile
            returns with no further change here. */}
        {isWalletConnectConfigured && (
          <WalletTile
            label="Other wallet"
            caption="Scan with any WalletConnect v2-compatible wallet"
            disabled={!pickerConnectors.wc || step.kind === "connecting"}
            loading={step.kind === "connecting" && step.connectorId === pickerConnectors.wc?.id}
            onClick={() => pickerConnectors.wc && void handleConnectorClick(pickerConnectors.wc.id)}
          />
        )}
      </div>
      {step.kind === "connecting" && (
        <div className="sub-alert sub-alert-dashed" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>·</span>
          <div className="sub-alert-body">
            Approve the connection in {connectingName}…
            {showConnectHint && <div className="stablecoin-fineprint">{walletHint(connectingName)}</div>}
            <div style={{ marginTop: 8 }}>
              <button className="btn btn-ghost btn-sm" onClick={handleCancel}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      <p className="stablecoin-network-hint">
        <SettlementNetwork /> Make sure your
        wallet is set to this network — you'll be prompted to switch if needed.
      </p>
    </>
  );
}

type ConfirmViewStep = Extract<
  RegistrationStep,
  { kind: "confirm" | "switching" | "requesting_challenge" | "awaiting_signature" | "submitting" | "wrong_chain" | "error" }
> & { address: `0x${string}` };

function ConfirmStepView({
  step,
  connectorName,
  onConfirm,
  onSwitch,
  onCancel,
}: {
  step: ConfirmViewStep;
  connectorName: string;
  onConfirm: () => void;
  onSwitch: () => void;
  onCancel: () => void;
}) {
  // A wallet prompt is open: after a while, say where to find it.
  const promptOpen =
    step.kind === "switching" ||
    step.kind === "awaiting_signature" ||
    (step.kind === "wrong_chain" && step.switching);
  const showHint = useWalletHint(promptOpen, step.kind);
  if (step.kind === "wrong_chain") {
    return (
      <>
        <p className="stablecoin-intro">
          Register <code className="ident">{step.address}</code> as your BASE wallet?
        </p>
        {/* "Switch to Base and continue" goes on to the signature (P8), and a
            switch refused at connect time (P2) lands here without passing the
            Confirm view, so the same fine print shows here, word for word. */}
        <SignFinePrint connectorName={connectorName} />
        <div className="sub-alert sub-alert-amber" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>⚠</span>
          <div className="sub-alert-body">
            {wrongChainMessage(step.walletChainId, DEFAULT_CHAIN.id, "link")}
            {step.reason && <div style={{ marginTop: 4 }}>{step.reason}</div>}
            {step.switching && (
              <div style={{ marginTop: 4 }}>{switchPromptLabel(DEFAULT_CHAIN.id, connectorName)}</div>
            )}
            {showHint && <div className="stablecoin-fineprint">{walletHint(connectorName)}</div>}
          </div>
        </div>
        <div className="stablecoin-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={onSwitch} disabled={step.switching}>
            {step.switching ? "Switching…" : switchButtonLabel(DEFAULT_CHAIN.id)}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </>
    );
  }
  const busy = step.kind !== "confirm" && step.kind !== "error";
  const busyLabel =
    step.kind === "switching"
      ? switchPromptLabel(DEFAULT_CHAIN.id, connectorName)
      : step.kind === "requesting_challenge"
      ? "Requesting challenge from Bitcorn…"
      : step.kind === "awaiting_signature"
      ? `Sign the message in ${connectorName}…`
      : step.kind === "submitting"
      ? "Verifying signature…"
      : null;
  return (
    <>
      <p className="stablecoin-intro">
        Register <code className="ident">{step.address}</code> as your BASE wallet?
      </p>
      <SignFinePrint connectorName={connectorName} />
      {step.kind === "error" && (
        <div className="sub-alert sub-alert-dim-red" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>✕</span>
          <div className="sub-alert-body"><SupportText message={step.message} /></div>
        </div>
      )}
      {busyLabel && (
        <div className="sub-alert sub-alert-dashed" style={{ marginTop: 12 }}>
          <span className="sub-alert-icon" aria-hidden>·</span>
          <div className="sub-alert-body">
            {busyLabel}
            {showHint && <div className="stablecoin-fineprint">{walletHint(connectorName)}</div>}
          </div>
        </div>
      )}
      <div className="stablecoin-actions" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" onClick={onConfirm} disabled={busy}>
          {busy ? "Working…" : step.kind === "error" ? "Try again" : "Confirm — sign in wallet"}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={onCancel} disabled={step.kind === "submitting"}>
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
    <p className="stablecoin-fineprint">
      Connected via <strong>{connectorName}</strong>. You'll be asked to sign a one-time
      message to prove you control this address. The signature is off-chain — no gas, no
      on-chain transaction. The message contains your Lightning pubkey, your wallet address,
      this site's hostname, and a single-use nonce.
    </p>
  );
}

function WalletTile({
  label,
  caption,
  recommended,
  disabled,
  loading,
  onClick,
}: {
  label: string;
  caption?: string;
  recommended?: boolean;
  disabled?: boolean;
  loading?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`stablecoin-tile ${recommended ? "stablecoin-tile-recommended" : ""}`}
      onClick={onClick}
      disabled={disabled}
      aria-busy={loading}
    >
      <div className="stablecoin-tile-label">{label}</div>
      {caption && <div className="stablecoin-tile-caption">{caption}</div>}
      {loading && <div className="stablecoin-tile-status">Connecting…</div>}
    </button>
  );
}

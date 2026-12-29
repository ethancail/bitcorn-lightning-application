// app/web/src/components/autoBuy/CoinbaseCard.tsx
import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api, type AutoBuyStatus } from "../../api/client";
import { holdDuration } from "../../autoBuy/exchangeCopy";

interface Props {
  status: AutoBuyStatus;
  onRefresh: () => Promise<unknown>;
}

/** What the server answers when the pasted text holds no key Auto-Buy can sign with. */
const BROKEN_KEY = new Set(["invalid_json_blob", "key_name_and_private_key_required", "invalid_private_key_format"]);
const BROKEN_KEY_TEXT =
  "That isn't a Coinbase key Auto-Buy can use. Create a key with ECDSA as its signature algorithm, and paste the whole JSON file here. Nothing was saved.";

type Toast = { kind: "success" | "error"; message: string } | null;

export default function CoinbaseCard({ status, onRefresh }: Props) {
  const connected = !!status.credentials;
  // After Coinbase refused the address it is confirmed again here, with the same steps.
  const whitelisted = !!status.config?.withdraw_address_whitelisted_at && !status.config.withdrawals_wait;

  if (!connected) return <DisconnectedState holdSeconds={status.config?.hold_seconds} onRefresh={onRefresh} />;
  if (!whitelisted) return <ConnectedNotWhitelistedState status={status} onRefresh={onRefresh} />;
  return <ConnectedReadyState status={status} onRefresh={onRefresh} />;
}

// ───────────────────────────────────────────────────────────────────────
// Disconnected
// ───────────────────────────────────────────────────────────────────────

function DisconnectedState({ holdSeconds, onRefresh }: { holdSeconds?: number; onRefresh: () => Promise<unknown> }) {
  const later = holdDuration(holdSeconds) ? `${holdDuration(holdSeconds)} or more later` : "later";
  const [blob, setBlob] = useState("");
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);

  const connect = async () => {
    setBusy(true); setToast(null);
    try {
      await api.postAutoBuyCredentials({ json_blob: blob });
      setToast({ kind: "success", message: "Connected. Verifying…" });
      await onRefresh();
      setBlob("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error.";
      setToast({ kind: "error", message: BROKEN_KEY.has((err as { code?: string }).code ?? "") ? BROKEN_KEY_TEXT : msg });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Coinbase Integration</div>
      <div className="panel-body">
        <p style={{ marginTop: 0, marginBottom: 12 }}>
          Paste your Coinbase Developer Platform (CDP) API Key JSON file below. Sign in at{" "}
          <a className="autobuy-link"
            href="https://portal.cdp.coinbase.com"
            target="_blank"
            rel="noopener noreferrer"
          >
            portal.cdp.coinbase.com
          </a>{" "}
          with your normal Coinbase account — no separate developer account is required.
          We'll verify the key with Coinbase, then encrypt it at rest.
        </p>
        <p className="text-dim" style={{ marginTop: 0, marginBottom: 12, fontSize: "0.8125rem" }}>
          Under <strong>Advanced Settings → Signature algorithm</strong>, select{" "}
          <strong>ECDSA</strong>. The dialog defaults to Ed25519, which our scheduler can't sign with —
          Coinbase's own create-key dialog flags ECDSA as required for Advanced Trade.
        </p>
        <p className="text-dim" style={{ marginTop: 0, marginBottom: 12, fontSize: "0.8125rem" }}>
          Under <strong>API restrictions</strong>, enable all three permissions:{" "}
          <strong>View</strong> (read balances),{" "}
          <strong>Trade</strong> (place buy orders), and{" "}
          <strong>Transfer</strong> (withdraw BTC to your node).
          A key missing Transfer will pass verification but fail {later}, at the sweep step. Auto-Buy shows an alert when it does.
          {/* powerlaw-dca R31/R43. ⚠ R25: DRAFT copy. */}
          {" "}Auto-Buy uses Transfer only to send your bitcoin to your node's own address, and after you connect, Auto-Buy walks you through adding that address to Coinbase's withdrawal allowlist.
        </p>
        {/* powerlaw-dca R44 (R7's hardening). ⚠ R25: DRAFT copy. */}
        <p className="text-dim" style={{ marginTop: 0, marginBottom: 12, fontSize: "0.8125rem" }}>
          Optional: under <strong>IP allowlist</strong>, restrict the key to your node's IP address, but only if your
          node has a static IP. If the IP changes, the key stops working.
        </p>
        <textarea
          aria-label="Coinbase API key (JSON)"
          value={blob}
          onChange={(e) => setBlob(e.target.value)}
          placeholder={`{\n  "name": "organizations/.../apiKeys/...",\n  "privateKey": "-----BEGIN EC PRIVATE KEY-----\\n..."\n}`}
          rows={8}
          className="coinbase-key-input"
          style={{ width: "100%", fontFamily: "var(--font-id)", marginBottom: 12, resize: "vertical" }}
        />
        {toast && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : "critical"}`} style={{ marginBottom: 12 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <button className="btn btn-primary" onClick={connect} disabled={busy || !blob.trim()}>{busy ? "Connecting…" : "Save & Connect"}</button>
          <a className="autobuy-link"
            href="https://docs.cdp.coinbase.com/get-started/authentication/cdp-api-keys"
            target="_blank"
            rel="noopener noreferrer"
            style={{ fontSize: "0.8125rem" }}
          >
            How to create a CDP API Key →
          </a>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────
// Connected but not whitelisted
// ───────────────────────────────────────────────────────────────────────

function ConnectedNotWhitelistedState({ status, onRefresh }: { status: AutoBuyStatus; onRefresh: () => Promise<unknown> }) {
  const [qr, setQr] = useState<string | null>(null);
  const [busyVerify, setBusyVerify] = useState(false);
  const [busyConfirm, setBusyConfirm] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const address = status.config?.withdraw_address ?? "";

  useEffect(() => {
    if (!address) { setQr(null); return; }
    QRCode.toDataURL(address.toUpperCase(), { width: 240 }).then(setQr).catch(() => setQr(null));
  }, [address]);

  const verify = async () => {
    setBusyVerify(true); setToast(null);
    try {
      const r = await api.verifyAutoBuyCredentials();
      setToast({ kind: "success", message: `Verified. ${r.accounts.length} Coinbase account(s) reachable.` });
      await onRefresh();
    } catch (err) {
      setToast({ kind: "error", message: err instanceof Error ? err.message : "Verification failed." });
    } finally {
      setBusyVerify(false);
    }
  };

  const confirmWhitelist = async () => {
    if (!confirm("Confirm you have added this address to your Coinbase allowlist. If you haven't, withdrawals will fail and Auto-Buy will pause.")) return;
    setBusyConfirm(true); setToast(null);
    try {
      await api.patchAutoBuyConfig({ whitelist_confirmed: true });
      setToast({ kind: "success", message: "Whitelist confirmed. You can now enable Auto-Buy." });
      await onRefresh();
    } catch (err) {
      setToast({ kind: "error", message: err instanceof Error ? err.message : "Failed to confirm." });
    } finally {
      setBusyConfirm(false);
    }
  };

  const copyAddress = () => {
    if (!address) return;
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(address).then(() => setToast({ kind: "success", message: "Address copied." })).catch(() => fallbackCopy(address));
    } else {
      fallbackCopy(address);
    }
  };

  const fallbackCopy = (text: string) => {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); setToast({ kind: "success", message: "Address copied." }); }
    catch { setToast({ kind: "error", message: "Copy failed — please copy manually." }); }
    document.body.removeChild(ta);
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Coinbase Integration</div>
      <div className="panel-body">
        {toast && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : "critical"}`} style={{ marginBottom: 16 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}

        {/* Connection row */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, justifyContent: "space-between", alignItems: "center", marginBottom: 16, paddingBottom: 16, borderBottom: "1px solid var(--border)" }}>
          <div>
            <div className="text-dim" style={{ fontSize: "0.75rem" }}>API Key</div>
            <div style={{ fontFamily: "var(--font-id)", fontSize: "0.8125rem" }}>{maskKey(status.credentials?.key_name ?? "")}</div>
            <div className="text-dim" style={{ fontSize: "0.75rem", marginTop: 2 }}>
              {status.credentials?.last_verified_at
                ? `Last verified ${new Date(status.credentials.last_verified_at * 1000).toLocaleString()}`
                : "Not yet verified"}
            </div>
          </div>
          <button className="btn btn-outline" onClick={verify} disabled={busyVerify}>{busyVerify ? "Verifying…" : "Verify connection"}</button>
        </div>

        {/* Address panel */}
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: "0.875rem", fontWeight: 600, marginBottom: 4 }}>Your dedicated deposit address</div>
          <p className="text-dim" style={{ fontSize: "0.8125rem", marginTop: 0, marginBottom: 8 }}>
            Add this address to Coinbase's withdrawal allowlist before enabling Auto-Buy.
            The whole flow happens on Coinbase's side — clicking "I've whitelisted this in Coinbase" below
            only flips a flag here. If you skip the Coinbase step, the buy will still place but the sweep will fail{" "}
            {holdDuration(status.config?.hold_seconds) ? `${holdDuration(status.config?.hold_seconds)} later` : "later"}.
          </p>
          <ol className="text-dim" style={{ fontSize: "0.8125rem", marginTop: 0, marginBottom: 12, paddingLeft: 20 }}>
            <li>Sign into <a className="autobuy-link" href="https://coinbase.com" target="_blank" rel="noopener noreferrer">coinbase.com</a> → your profile → <strong>Settings</strong> → <strong>Allow list</strong></li>
            <li>If allowlisting is off, turn it on: select <strong>Enable Allowlisting</strong> and follow the prompts. Coinbase asks for your 2FA</li>
            <li>Select <strong>Add address</strong>, choose <strong>Bitcoin (BTC)</strong> and paste the address below</li>
            <li>Select <strong>Add address</strong> again and confirm</li>
            <li>Wait 48 hours: Coinbase holds a new address that long before it can send to it</li>
          </ol>
          <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
            {qr && <img src={qr} alt="QR code" style={{ width: 160, height: 160, borderRadius: 4, background: "white", padding: 8 }} />}
            <div style={{ flex: 1 }}>
              <div style={{ fontFamily: "var(--font-id)", fontSize: "0.8125rem", wordBreak: "break-all", padding: 8, background: "var(--panel)", borderRadius: 4, marginBottom: 8 }}>
                {address || <em className="text-dim">address generating…</em>}
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <button className="btn btn-outline" onClick={copyAddress} disabled={!address}>Copy</button>
                <a className="autobuy-link"
                  href="https://help.coinbase.com/en/coinbase/managing-my-account/other/address-book-allowlist"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ fontSize: "0.8125rem", alignSelf: "center" }}
                >
                  How to whitelist an address in Coinbase →
                </a>
              </div>
            </div>
          </div>
        </div>

        <button className="btn btn-primary" onClick={confirmWhitelist} disabled={busyConfirm || !address}>
          {busyConfirm ? "Confirming…" : "I've whitelisted this in Coinbase"}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────
// Connected + whitelisted
// ───────────────────────────────────────────────────────────────────────

function ConnectedReadyState({ status, onRefresh }: { status: AutoBuyStatus; onRefresh: () => Promise<unknown> }) {
  const [busyVerify, setBusyVerify] = useState(false);
  const [busyDisconnect, setBusyDisconnect] = useState(false);
  const [toast, setToast] = useState<Toast>(null);

  const verify = async () => {
    setBusyVerify(true); setToast(null);
    try {
      const r = await api.verifyAutoBuyCredentials();
      setToast({ kind: "success", message: `Verified. ${r.accounts.length} Coinbase account(s) reachable.` });
      await onRefresh();
    } catch (err) {
      setToast({ kind: "error", message: err instanceof Error ? err.message : "Verification failed." });
    } finally { setBusyVerify(false); }
  };

  const disconnect = async () => {
    if (!confirm("Disconnect Coinbase credentials? This pauses Auto-Buy until you reconnect.")) return;
    setBusyDisconnect(true); setToast(null);
    try {
      await api.deleteAutoBuyCredentials();
      setToast({ kind: "success", message: "Disconnected." });
      await onRefresh();
    } catch (err) {
      setToast({ kind: "error", message: err instanceof Error ? err.message : "Disconnect failed." });
    } finally { setBusyDisconnect(false); }
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Coinbase Integration</div>
      <div className="panel-body">
        {toast && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : "critical"}`} style={{ marginBottom: 16 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: "0.875rem", fontWeight: 600, color: "var(--green)", marginBottom: 2 }}>
              ✓ Connected & Whitelisted
            </div>
            <div className="text-dim" style={{ fontSize: "0.75rem" }}>
              <span className="ident">{maskKey(status.credentials?.key_name ?? "")}</span> — connected {new Date((status.credentials?.connected_at ?? 0) * 1000).toLocaleDateString()}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-outline" onClick={verify} disabled={busyVerify}>{busyVerify ? "Verifying…" : "Verify"}</button>
            <button className="btn btn-danger" onClick={disconnect} disabled={busyDisconnect}>{busyDisconnect ? "…" : "Disconnect"}</button>
          </div>
        </div>

        <div style={{ fontSize: "0.8125rem", color: "var(--text-dim)" }}>
          Deposit address (whitelisted): <span style={{ fontFamily: "var(--font-id)" }}>{status.config?.withdraw_address}</span>
        </div>
      </div>
    </div>
  );
}

function maskKey(keyName: string): string {
  if (!keyName) return "—";
  if (keyName.length <= 24) return keyName;
  return `${keyName.slice(0, 18)}…${keyName.slice(-8)}`;
}

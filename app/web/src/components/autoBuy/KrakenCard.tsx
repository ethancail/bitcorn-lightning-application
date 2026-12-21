// app/web/src/components/autoBuy/KrakenCard.tsx
//
// Connect, verify and disconnect the node's Kraken API key (kraken-autobuy P4e,
// over the P4d routes). The server reads the key live and stores it only if its
// permissions are exactly the five K1 allows; then it looks the node's withdraw
// address up among the account's saved Kraken addresses. The node cannot add
// that address (it never holds "Add withdrawal addresses"), so the farm saves
// it in Kraken and presses Verify.
//
// Copy: reviewed and approved by Ethan at P6 (E4, D11; the setup guidance is
// copy under G4). The full setup guide is docs/AUTOBUY_OPERATOR_GUIDE.md's
// Kraken section; this card carries the short version with Kraken's own pages.

import { useState } from "react";
import {
  api,
  type AutoBuyStatus,
  type KrakenAddressStatus,
  type KrakenMinimumWarning,
} from "../../api/client";
import { fmtUsd } from "../actionConfirm/confirmAction";

interface Props {
  status: AutoBuyStatus;
  onRefresh: () => Promise<unknown>;
}

type Note = { kind: "success" | "error" | "info"; text: string } | null;

/**
 * The five permissions the key must have, and no others (ruling K1), as Kraken
 * names them. Kraken's developer docs say "Create & Modify Orders" and its key
 * page "Modify Orders", so the fifth names both (D-P6-8).
 */
export const KRAKEN_KEY_PERMISSIONS = [
  "Query Funds",
  "Withdraw Funds",
  "Query Open Orders & Trades",
  "Query Closed Orders & Trades",
  "Create & Modify Orders (called Modify Orders on some screens)",
];

/**
 * Kraken's own pages behind each setup step (read 2026-11-24). settingsLock
 * re-read 2026-12-09 for the unlock period the card quotes: "Depending on the
 * unlock period you choose (1 to 29 days; the default is 3 days), a GSL unlock
 * without a Master Key takes at least that long".
 */
const KRAKEN_HELP = {
  settingsLock: "https://support.kraken.com/articles/201396877-what-is-the-global-settings-lock-gsl-",
  apiKey: "https://support.kraken.com/articles/how-to-create-an-api-key-on-kraken-pro",
  address: "https://support.kraken.com/articles/360000672863-adding-and-confirming-a-new-cryptocurrency-withdrawal-address",
};

function HelpLink({ href, children }: { href: string; children: string }) {
  return <a className="autobuy-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}

export function addressStatusText(status: KrakenAddressStatus): string {
  switch (status) {
    case "matched": return "Your node's address is saved and verified on Kraken.";
    case "not_verified": return "Your node's address is saved on Kraken but not verified yet. Verify it in Kraken, then press Verify here.";
    case "not_found": return "Save your node's address (below) as a Bitcoin withdrawal address in Kraken, then press Verify here.";
    case "node_address_missing": return "Your node has no withdrawal address yet. Reload this page to create one.";
  }
}

/**
 * The connected card's standing address line. The status route knows only
 * whether the address matched; why it didn't comes from the last Verify. With
 * no Verify yet, the line names neither cause (Ethan, 2026-12-09: it used to
 * show the not_found text for an address that was saved but not verified).
 *
 * kraken-unknown-outcome F-F: matched is not enough. While withdrawals are
 * paused (kraken_no_withdraw_methods) the whitelist is cleared but the address
 * stays matched, and the line used to say "saved and verified". `whitelisted`
 * absent (an older API) reads as before.
 */
export function connectedAddressText(
  matched: boolean,
  lastStatus: KrakenAddressStatus | null,
  whitelisted: boolean = true,
  pausedReason: string | null = null,
): string {
  if (matched && !whitelisted) {
    return pausedReason === "kraken_no_withdraw_methods"
      ? "Your node's address is saved on Kraken, but your Kraken account can't withdraw bitcoin right now, so Auto-Buy is paused. In Kraken, open Withdraw → Bitcoin and finish any verification Kraken asks for, then press Verify."
      : "Your node's address is saved on Kraken. Press Verify to use it for Auto-Buy.";
  }
  if (matched) return addressStatusText("matched");
  if (lastStatus && lastStatus !== "matched") return addressStatusText(lastStatus);
  return "Your node's address isn't saved and verified on Kraken yet. Save it in Kraken (Withdraw → Bitcoin → BTC - Bitcoin) and confirm it, then press Verify.";
}

/**
 * "Buys left" (P5, G11): from the API's funds, the same USD and the same next
 * buy the low-funds warning counts. Never computed here, so the two agree.
 */
export function fundsText(status: AutoBuyStatus): string {
  const f = status.funds;
  const snap = status.balance_snapshot;
  if (!snap) return "No balance read yet. Press Verify.";
  const asOf = `As of ${new Date(snap.read_at * 1000).toLocaleString()}${snap.stale ? " — may be out of date" : ""}.`;
  // Capture review item 4: the page's dollar formatter, with commas.
  if (!f) return `${fmtUsd(snap.usd_available)} USD available. Buys left can't be worked out without a current Bitcoin price. ${asOf}`;
  if (f.buys_covered === null) return `${fmtUsd(f.usd_available)} USD available. Today's tier buys nothing. ${asOf}`;
  return `About ${f.buys_covered} buy${f.buys_covered === 1 ? "" : "s"} left: ${fmtUsd(f.usd_available)} USD available, next buy ${fmtUsd(f.next_buy_usd)}. ${asOf}`;
}

export function minimumWarningText(w: KrakenMinimumWarning | null): string | null {
  if (!w || !w.below) return null;
  return `Your smallest buy (${fmtUsd(w.smallest_buy_usd)}) is below Kraken's minimum (about ${fmtUsd(w.minimum_usd)} at today's price). Those buys will be skipped, not rounded up.`;
}

/** A refusal from the server → plain text (the structured body, never a parsed message). */
export function krakenErrorText(err: unknown, action: "connect" | "verify" = "connect"): string {
  const e = err as { body?: { error?: string; extra?: string[]; missing?: string[]; detail?: string } };
  const b = e?.body;
  switch (b?.error) {
    // Ethan, 2026-12-09: Kraken lists no BTC withdrawal method for the account.
    case "no_withdraw_methods":
      return action === "verify"
        ? "Your Kraken account can't withdraw bitcoin right now. In Kraken, open Withdraw → Bitcoin and finish any verification Kraken asks for, then press Verify. Auto-Buy won't buy or withdraw until then."
        : "Your Kraken account can't withdraw bitcoin yet. In Kraken, open Withdraw → Bitcoin and finish any verification Kraken asks for, then connect again. Nothing was saved.";
    case "key_permissions_too_broad":
      return `This key has permissions it must not have: ${(b.extra ?? []).join(", ")}. Create a key with only the five permissions listed.`;
    case "key_permissions_missing":
      return `This key is missing: ${(b.missing ?? []).join(", ")}. Create a key with all five permissions listed.`;
    case "ambiguous_withdraw_method":
      return "Your node's address is saved under more than one Kraken withdrawal method. Keep it under one Bitcoin method only, then try again.";
    case "verification_failed":
      return `Kraken did not accept this key${b.detail ? ` (${b.detail})` : ""}.`;
    case "invalid_kraken_key_format":
      return "That doesn't look like a Kraken API key and private key. Copy both again from Kraken.";
    default:
      return err instanceof Error ? err.message : "Something went wrong.";
  }
}

export default function KrakenCard({ status, onRefresh }: Props) {
  return status.kraken_credentials
    ? <ConnectedState status={status} onRefresh={onRefresh} />
    : <DisconnectedState status={status} onRefresh={onRefresh} />;
}

function NodeAddress({ address }: { address: string }) {
  return (
    <p style={{ marginTop: 0, marginBottom: 12, fontSize: "0.8125rem" }}>
      Your node's withdrawal address:{" "}
      <code className="ident" data-testid="node-address" style={{ wordBreak: "break-all" }}>{address || "—"}</code>
    </p>
  );
}

function NoteBox({ note }: { note: Note }) {
  if (!note) return null;
  // Screenshot gate 2026-12-16 (S2, dark): a full --red fill with --bg text read
  // as a bright coral slab. The app's tinted alert tones, both themes.
  const tone = note.kind === "success" ? "healthy" : note.kind === "error" ? "critical" : "warning";
  return (
    <div className={`alert ${tone}`} role="status" style={{ marginBottom: 12 }}>
      <div className="alert-body">{note.text}</div>
    </div>
  );
}

function DisconnectedState({ status, onRefresh }: Props) {
  const [apiKey, setApiKey] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const connect = async () => {
    setBusy(true); setNote(null); setWarning(null);
    try {
      const r = await api.saveKrakenCredentials({ api_key: apiKey.trim(), api_secret: secret.trim() });
      setApiKey(""); setSecret("");
      setNote({ kind: r.address_status === "matched" ? "success" : "info", text: `Connected. ${addressStatusText(r.address_status)}` });
      setWarning(minimumWarningText(r.minimum_warning));
      await onRefresh();
    } catch (err) {
      setNote({ kind: "error", text: krakenErrorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Kraken</div>
      <div className="panel-body">
        {/* The order (ruling DOC2, P6 capture review): the address is saved in
            Kraken BEFORE the key is connected, so Connect finds it in one go.
            The five permissions sit inside the create-the-key step (S2), and
            that list is indented inside the card at every width (S3). */}
        <ol data-testid="kraken-setup-steps" style={{ marginTop: 0, marginBottom: 12, paddingLeft: 20 }}>
          {/* Ethan, 2026-12-09 (9a): the prerequisite comes before the key. */}
          <li>
            Your Kraken account must be approved for bitcoin withdrawals: every buy ends with a withdrawal to your
            node. In Kraken, open Withdraw → Bitcoin and check it offers BTC - Bitcoin before you connect.
          </li>
          <li>
            If Kraken's Global Settings Lock is on, unlock it first: it blocks new API keys and withdrawal addresses.
            Without a Master Key, unlocking takes 1 to 29 days (3 by default), so start early.{" "}
            <HelpLink href={KRAKEN_HELP.settingsLock}>About the lock</HelpLink>
          </li>
          <li>
            Save your node's address (below) in Kraken: Withdraw → Bitcoin → BTC - Bitcoin (not Custody Transfer or
            Lightning) → Add new withdrawal address, with a unique label, and confirm it. Kraken may email a
            confirmation link that expires after an hour. <HelpLink href={KRAKEN_HELP.address}>Adding an address</HelpLink>
          </li>
          <li>
            In Kraken, go to Settings → API → Create API key, with exactly these permissions:
            <ul data-testid="kraken-permissions" style={{ marginTop: 4, marginBottom: 4, paddingLeft: 20 }}>
              {KRAKEN_KEY_PERMISSIONS.map((p) => <li key={p}>{p}</li>)}
            </ul>
            {/* powerlaw-dca R31/R43: why the key may withdraw, and where to.
                ⚠ R25: DRAFT copy. */}
            Withdraw Funds lets Auto-Buy send your bitcoin to your node, and only to the address you saved in step 3.{" "}
            {/* F2 (Ethan, 2026-11-30): its own line at every width, never
                running into the 2FA sentence that follows. */}
            <span data-testid="kraken-refusal" style={{ display: "block" }}>
              Do not give it "Add withdrawal addresses" or "Update withdrawal addresses". A key with either is refused.
            </span>
            Don't add 2FA to the key (the node can't enter a code), and leave Key Expiration and the nonce window unset. Restrict it to an IP
            address only if your node has a static IP.{" "}
            <HelpLink href={KRAKEN_HELP.apiKey}>Creating a key</HelpLink>
          </li>
          <li>
            Paste the API key and private key below and press Connect Kraken. BitCorn checks the key and finds your saved address.
            {/* powerlaw-dca R44 (R7's hardening). ⚠ R25: DRAFT copy. */}
            {" "}Once it's connected, turn the Global Settings Lock back on. To replace the key later, unlock it first.
          </li>
          <li>
            {/* powerlaw-dca: the largest tier, not a zone. ⚠ R25: DRAFT copy. Ethan, 2026-12-14
                (decision 8): no recurring-ACH step, as in his LongView guide. */}
            Keep USD in your Kraken account: enough for a full interval of buys at the largest tier (3× your base
            buy), plus a margin.
          </li>
          <li>
            {/* 9c: the withdrawal minimum (read live; no figure on the card). Split from step 6 (F-G). */}
            Kraken won't send less than its withdrawal minimum, so smaller buys wait on Kraken and go to your node
            together once they add up.
          </li>
        </ol>
        <NodeAddress address={status.config?.withdraw_address ?? ""} />
        <label style={{ display: "block", marginBottom: 8 }}>
          API key
          <input aria-label="Kraken API key" type="text" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} style={{ width: "100%" }} />
        </label>
        <label style={{ display: "block", marginBottom: 12 }}>
          Private key
          <input aria-label="Kraken private key" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} style={{ width: "100%" }} />
        </label>
        <NoteBox note={note} />
        {warning && <NoteBox note={{ kind: "info", text: warning }} />}
        <button className="btn btn-primary" onClick={connect} disabled={busy || !apiKey.trim() || !secret.trim()}>
          {busy ? "Connecting…" : "Connect Kraken"}
        </button>
      </div>
    </div>
  );
}

function ConnectedState({ status, onRefresh }: Props) {
  const creds = status.kraken_credentials!;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [balances, setBalances] = useState<{ usd: number; usdc: number; btc: number } | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [lastStatus, setLastStatus] = useState<KrakenAddressStatus | null>(null);
  /**
   * The last Verify's refusal code, from its body (never the cleared id).
   * Screenshot gate 2026-12-16: a no_withdraw_methods refusal clears the match
   * on the server, so the standing line fell through to "isn't saved and
   * verified… Save it", contradicting the error above it. Kraken listed no
   * method, so the address was never looked up: the card cannot say it is
   * saved either. The line is hidden and the error is the only instruction.
   */
  const [lastVerifyError, setLastVerifyError] = useState<string | null>(null);

  const verify = async () => {
    setBusy(true); setNote(null); setWarning(null);
    try {
      const r = await api.verifyKrakenCredentials();
      setBalances(r.balances);
      setLastStatus(r.address_status);
      setLastVerifyError(null);
      setNote({ kind: r.address_status === "matched" ? "success" : "info", text: `Key checked. ${addressStatusText(r.address_status)}` });
      setWarning(minimumWarningText(r.minimum_warning));
      await onRefresh();
    } catch (err) {
      setLastStatus(null);
      setLastVerifyError((err as { body?: { error?: string } })?.body?.error ?? null);
      setNote({ kind: "error", text: krakenErrorText(err, "verify") });
      // A refused Verify can clear the match on the server (no_withdraw_methods).
      await onRefresh().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true); setNote(null);
    try {
      await api.deleteKrakenCredentials();
      setConfirmingDisconnect(false);
      await onRefresh();
    } catch (err) {
      setNote({ kind: "error", text: krakenErrorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Kraken</div>
      <div className="panel-body">
        <p style={{ marginTop: 0, marginBottom: 8 }}>
          Kraken key connected {new Date(creds.connected_at * 1000).toLocaleDateString()}.
        </p>
        {/* F-F: a refused Verify's cause comes first, above the standing line. */}
        {note?.kind === "error" && <NoteBox note={note} />}
        {lastVerifyError !== "no_withdraw_methods" && (
          <p data-testid="address-state" style={{ marginTop: 0, marginBottom: 12 }}>
            {connectedAddressText(creds.address_matched, lastStatus, creds.address_whitelisted ?? true, status.config?.paused_reason ?? null)}
          </p>
        )}
        {!creds.address_matched && <NodeAddress address={status.config?.withdraw_address ?? ""} />}
        <p data-testid="kraken-funds" style={{ marginTop: 0, marginBottom: 12 }}>{fundsText(status)}</p>
        {note?.kind !== "error" && <NoteBox note={note} />}
        {warning && <NoteBox note={{ kind: "info", text: warning }} />}
        {balances && (
          <p data-testid="kraken-balances" style={{ marginTop: 0, marginBottom: 12, fontFamily: "var(--mono)" }}>
            USD {fmtUsd(balances.usd)} · USDC {fmtUsd(balances.usdc)} · BTC {balances.btc.toFixed(8)}
          </p>
        )}
        <div style={{ display: "flex", gap: 12 }}>
          <button className="btn btn-outline" onClick={verify} disabled={busy}>{busy ? "Checking…" : "Verify"}</button>
          {confirmingDisconnect ? (
            <>
              <button className="btn btn-danger" onClick={disconnect} disabled={busy}>Confirm disconnect</button>
              <button className="btn btn-outline" onClick={() => setConfirmingDisconnect(false)} disabled={busy}>Keep key</button>
            </>
          ) : (
            <button className="btn btn-outline" onClick={() => setConfirmingDisconnect(true)} disabled={busy}>Disconnect</button>
          )}
        </div>
      </div>
    </div>
  );
}

// A new treasury's first page: the node, the fee, the biggest channel. It comes by itself while the
// node says that no fee was ever saved, so the fee is saved last: stopped halfway, the page comes back.

import { useState, type ReactNode } from "react";
import { api, type NodeInfo, type TreasuryCapitalPolicy, type TreasuryFeePolicy } from "../api/client";
import bitcornLogo from "../assets/bitcorn-logo.svg";
import bitcornLogoLight from "../assets/bitcorn-logo-light.svg";
import { usableUsd } from "../components/amount/Amount";
import { formatSats, formatUsd } from "../components/amount/amountDescriptor";
import { NotSats, useSatsBox } from "../components/amount/satsBox";
import { BIGGEST_CHANNEL_SATS, SMALLEST_CHANNEL_SATS, biggestNow, limitsFor, walletFor } from "../components/biggestChannel";
import { usePolled } from "../components/home/usePolled";
import { Icon, Tick } from "../components/icons";
import { isCatchingUp, nodeState } from "../components/nodeLine";
import { percentText, ppmFromPercent } from "../components/percent";
import { useNodeRate } from "../components/useNodeRate";

/** A new node starts with a fee of 0 and 0, never applied. Any other 0, somebody saved. */
export const feeNeverSaved = (p: TreasuryFeePolicy) =>
  p.last_applied_at == null && p.base_fee_msat === 0 && p.fee_rate_ppm === 0;

const FIRST_FEE_PPM = 500;
/** 1%. Settings takes a higher one. */
const MOST_FEE_PPM = 10_000;

/** What a payment of $1,000 brings: a tenth of a cent for each ppm. */
function exampleFee(ppm: number): string {
  if (ppm < 10) return "less than $0.01";
  return `${ppm % 10 === 0 ? "" : "about "}$${(ppm / 1000).toFixed(2)}`;
}

type Outcome = "nothing" | "limits only" | "fee only" | "unknown";
const OUTCOME: Record<Outcome, string> = {
  nothing: "Nothing was saved.",
  "limits only": "Your channel limits are saved. Your fee is not.",
  "fee only": "Your fee is saved. Your channel limits are not.",
  unknown: "Your node didn't answer, so it isn't known what was saved. Press Save again: saving twice does no harm.",
};

export default function TreasurySetup({ first, onLeave }: { first: NodeInfo | null; onLeave: (path: string) => void }) {
  const node = usePolled(() => api.getNode(), 15_000).data ?? first;
  const usd = usableUsd(useNodeRate().rate);
  const [limits, setLimits] = useState<TreasuryCapitalPolicy | null>(null);
  const reading = usePolled(() => api.getCapitalPolicy().then(setLimits), 15_000, limits === null);

  const [feeTyped, setFeeTyped] = useState(percentText(FIRST_FEE_PPM));
  const [sizeTyped, setSizeTyped] = useState<number | null>(null);
  const size = sizeTyped ?? (limits ? biggestNow(limits) : 0);
  const box = useSatsBox(size > 0);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<{ outcome: Outcome; reason: string } | null>(null);

  const read = ppmFromPercent(feeTyped);
  const fee = read !== null && read >= 1 && read <= MOST_FEE_PPM ? read : null;
  const sizeOk = size >= SMALLEST_CHANNEL_SATS && size <= BIGGEST_CHANNEL_SATS;

  async function save() {
    if (!limits || fee === null || !sizeOk) return;
    const change = limitsFor(size, limits);
    const changes = Object.keys(change).length > 0;
    setSaving(true);
    setFailed(null);
    try {
      if (changes) setLimits(await api.setCapitalPolicy(change));
      await api.setFeePolicy(0, fee);
      onLeave("/dashboard");
    } catch (e) {
      // An error doesn't say what was saved: an answer can get lost, and a fee that no channel took is saved.
      const now = await Promise.all([api.getFeePolicy(), api.getCapitalPolicy()]).catch(() => null);
      const reason = e instanceof Error ? e.message : "";
      if (!now) setFailed({ outcome: "unknown", reason });
      else {
        const feeSaved = now[0].base_fee_msat === 0 && now[0].fee_rate_ppm === fee;
        const limitsSaved = Object.keys(limitsFor(size, now[1])).length === 0;
        if (feeSaved && limitsSaved) return onLeave("/dashboard");
        setLimits(now[1]);
        setFailed({ outcome: feeSaved ? "fee only" : changes && limitsSaved ? "limits only" : "nothing", reason });
      }
      setSaving(false);
    }
  }

  const change = limits && sizeOk ? limitsFor(size, limits) : null;
  const wallet = limits && sizeOk ? walletFor(size, limits) : null;
  /** One limit's line: what it will be, and what it is until then. */
  const limitLine = (words: string, now: number, next: number | undefined): ReactNode => (
    <li>{words} <b>{formatSats(next ?? now)}</b>{next === undefined ? ", as now." : `. Now it is ${formatSats(now)}.`}</li>
  );

  return (
    <main className="first-start arriving">
      <div className="fade-in">
        <img src={bitcornLogo} alt="BitCorn" className="topbar-logo-img topbar-logo-dark" />
        <img src={bitcornLogoLight} alt="BitCorn" className="topbar-logo-img topbar-logo-light" />
        <h1>Set up your treasury</h1>
        <NodeStep node={node} />
      </div>

      {limits === null ? (
        reading.state === "failed" ? (
          <div className="alert warning" role="status">
            <span className="alert-icon" aria-hidden><Icon name="warn" /></span>
            <div className="alert-body">
              <div className="alert-msg">Your node's settings couldn't be read, so nothing can be saved yet. Try again in a minute.</div>
            </div>
          </div>
        ) : <div className="loading-shimmer" style={{ height: 320 }} />
      ) : (
        <>
          <section className="panel fade-in">
            <div className="panel-body form-group">
              <h2>Your fee</h2>
              <p>The share you earn of every payment that passes through your channels.</p>
              <div className="first-start-box">
                <input
                  aria-label="Your fee in percent"
                  className={`form-input${fee === null ? " has-error" : ""}`}
                  type="text"
                  inputMode="decimal"
                  value={feeTyped}
                  onChange={(e) => setFeeTyped(e.target.value)}
                />
                <span aria-hidden>%</span>
              </div>
              {fee === null
                ? <div className="not-sats" role="alert">Type a percentage from {percentText(1)} to {percentText(MOST_FEE_PPM)}, like {percentText(FIRST_FEE_PPM)}.</div>
                : <p className="form-helper">A payment of $1,000 earns you {exampleFee(fee)}. There is no fixed amount on top.</p>}
            </div>
          </section>

          <section className="panel fade-in">
            <div className="panel-body form-group">
              <h2>The biggest channel you want to open</h2>
              <p>A channel is the bitcoin you set aside for payments with one member.</p>
              <div className="first-start-box">
                <input
                  aria-label="The biggest channel in sats"
                  className={`form-input${sizeOk ? "" : " has-error"}`}
                  type="text"
                  inputMode="numeric"
                  value={size > 0 ? size.toLocaleString("en-US") : box.typed ?? ""}
                  onChange={(e) => setSizeTyped(Number(box.read(e.target.value)))}
                />
                <span aria-hidden>sats</span>
              </div>
              {box.typed !== null ? <NotSats typed={box.typed} usdPerBtc={usd} />
                : !sizeOk && (
                  <div className="not-sats" role="alert">
                    {size > BIGGEST_CHANNEL_SATS
                      ? `The biggest channel your node can open is ${formatSats(BIGGEST_CHANNEL_SATS)}.`
                      : `The smallest channel is ${formatSats(SMALLEST_CHANNEL_SATS)}.`}
                  </div>
                )}
              {limits && change && (
                <>
                  {usd !== null && <p className="form-helper">About {formatUsd(size, usd).text} today.</p>}
                  <ul className="first-start-limits">
                    {limitLine("All your channels with one member can come to", limits.max_peer_capacity_sats, change.max_peer_capacity_sats)}
                    {limitLine("All the channels you open within 24 hours can come to", limits.max_daily_deploy_sats, change.max_daily_deploy_sats)}
                    {wallet !== null && (
                      <li>
                        A first channel of this size needs at least <b>{formatSats(wallet)}</b> in your node's wallet.{" "}
                        {formatSats(limits.min_onchain_reserve_sats)} always stay there, and at most {percentText(limits.max_deploy_ratio_ppm)}% of your bitcoin goes into channels.
                      </li>
                    )}
                  </ul>
                </>
              )}
            </div>
          </section>

          {failed && (
            <div className="alert critical" role="alert" data-outcome={failed.outcome}>
              <span className="alert-icon" aria-hidden><Icon name="stop" /></span>
              <div className="alert-body">
                <div className="alert-type">{OUTCOME[failed.outcome]}</div>
                {failed.reason && <div className="alert-msg">The reason given: {failed.reason}</div>}
              </div>
            </div>
          )}

          <button className="btn btn-primary fade-in" disabled={saving || fee === null || !sizeOk} onClick={save}>
            {saving ? "Saving…" : "Save and start"}
          </button>
        </>
      )}

      <p className="form-helper">
        Your other limits start at careful values, and everything here can be changed later in Settings.
        Until your fee is saved, this page comes back.
      </p>
      <button className="btn btn-outline" disabled={saving} onClick={() => onLeave("/settings")}>Open Settings</button>
    </main>
  );
}

function NodeStep({ node }: { node: NodeInfo | null }) {
  // A node without a name calls itself by the start of its ID.
  const name = node?.alias && !node.pubkey?.startsWith(node.alias) ? `Your node, ${node.alias},` : "Your node";
  const now = Date.now();
  const inStep = node !== null && nodeState(node, now) === "Synced";
  return (
    <p className="first-start-node" role="status">
      {inStep ? <Tick /> : <Icon name="info" />}
      <span>
        {inStep ? `${name} is in step with the bitcoin network.`
          : isCatchingUp(node, now) ? `${name} is still catching up with the bitcoin network. You can save this now, and open channels once it has caught up.`
          : `It isn't known right now whether ${name.replace("Your", "your")} is in step with the bitcoin network. You can save this now.`}
      </span>
    </p>
  );
}

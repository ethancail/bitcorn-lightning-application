// fee-estimates — the words and the pure rules shared by the three
// confirmation-speed cards: the member's Connect card, the treasury's New
// Channel panel and its Close dialog. Spec:
// bitcorn-research specs/2026-11-16-fee-estimates-live-rates-and-times-spec.md.
//
// Every figure comes from GET /api/fee-estimates; nothing here is a fee.
// member-first-run-ui reviews every string below before merge (spec §15).

import type { FeeEstimateOption, FeeEstimates, FeeOptionKey } from "../../api/client";
import { formatSats, formatUsd } from "../amount/amountDescriptor";

/** The cards' order, and the reset target (F3: state holds the KEY; reset is to Economy). */
export const FEE_OPTION_ORDER: readonly FeeOptionKey[] = ["economy", "normal", "priority"];
export const DEFAULT_FEE_OPTION: FeeOptionKey = "economy";

export const FEE_OPTION_LABEL: Record<FeeOptionKey, string> = {
  economy: "Economy",
  normal: "Normal",
  priority: "Priority",
};

/** P18 (a): the bound on the time since the card fetched the estimate, checked at confirm. */
export const CONFIRM_STALE_AFTER_MS = 10 * 60 * 1000;
/** P2 / P18: the refresh interval while a card is open. */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
/** P18: the data's age is shown beside the figures from this age on (P10 governs up to 30 min). */
export const SHOW_DATA_AGE_FROM_MS = 10 * 60 * 1000;

/** The server's own limit (api: FEE_RATE_CEILING_SAT_PER_VBYTE) and sizes (SIZE_VB),
 *  for a typed rate: with no estimate there is no answer that carries them. */
const MAX_RATE = 200;
const SIZES_VB = { open: 155, close: 192 } as const;

export const FEE_COPY = {
  /** O7: no figure, submit blocked; on the treasury, until it types a rate. */
  unavailable: "Fee estimate unavailable",
  typeRate: "Type a fee rate (sat/vB)",
  typeRateHint: `A whole number from 1 to ${MAX_RATE}. If it's too low, the transaction can wait for days.`,
  /** P15 (a): the option shows its figure, blocked, with the ceiling as the reason. */
  aboveCeiling: (ceiling: number) => `Above the ${ceiling} sat/vB limit — wait for fees to fall`,
  /** D6 ruling: LND refused the rate as below this node's relay floor. */
  tooLowForNetwork: "This rate is too low for the network right now — choose a faster option.",
  /** P18: shown beside the figures when the data is 10 min old or more. */
  dataAge: (minutes: number) => `Rates from ${minutes} min ago`,
  /** O6: the estimate was refreshed at confirm; nothing was sent. The treasury's modals. */
  refreshed: "The fee estimate was refreshed — check the new rate and confirm again.",
  /** O6, member-facing (Ethan, "recs" via member-first-run-ui, 2026-11-18): the
   *  new fee in FeeCost's format, "about $X (N sats)"; sats alone with no price. */
  memberReshow: (sats: number, usdPerBtc: number | null) => ({
    heading: "Fee updated",
    body: `Network fees changed while this was open. The new fee is ${
      usdPerBtc != null ? `about ${formatUsd(sats, usdPerBtc).text} (${formatSats(sats)})` : `about ${formatSats(sats)}`
    }. Type the amount again to confirm.`,
  }),
  /** R2: a cooperative close's rate is an offer to the peer. */
  closeRateHeading: "Fee rate proposed to the peer",
  /** D3 / R2: the close cost's qualifier, after FeeCost's figure: "about $X
   *  proposed — the final fee is often higher" (ruling 4 of member-first-run-ui's
   *  review, 2026-11-18; it replaced "about $X, if accepted"). With no price,
   *  FeeCost's sats fallback: "~N sats proposed — the final fee is often higher". */
  closeCostQualifier: "proposed — the final fee is often higher",
  /** The box to tick when the other side pays. */
  closeAgreed: (name: string) => `${name} has agreed to this close and to paying the fee.`,
};

/**
 * Who pays a close, and about how much (Ethan, 2026-12-28). Whoever opened the
 * channel pays: LND's rule for the closes our nodes make. `opener` is the
 * channel's is_initiator: 1 this node, 0 the other side, null not read yet, when
 * the close stays blocked. The server asks LND again before it closes.
 */
export function closePayer(p: {
  opener: number | null | undefined;
  name: string;
  sats: number | null;
  usdPerBtc: number | null;
}): { payer: "us" | "them" | "unknown"; text: string } {
  if (p.opener !== 0 && p.opener !== 1) {
    return {
      payer: "unknown",
      text: "It isn't known yet who opened this channel, so who pays the fee can't be shown. Try again in a minute.",
    };
  }
  const who = p.opener === 1 ? "BitCorn" : p.name;
  const amount =
    p.sats == null
      ? "."
      : `: about ${p.usdPerBtc != null ? `${formatUsd(p.sats, p.usdPerBtc).text} (${formatSats(p.sats)})` : formatSats(p.sats)} at this speed, often more.`;
  const text = `${who} opened this channel, so ${who} pays the closing fee${amount}`;
  return p.opener === 1
    ? { payer: "us", text }
    : { payer: "them", text: `${text} It comes out of ${p.name}'s balance.` };
}

/** P12: rounded ranges, arithmetic on block intervals; "estimate" under the LND fallback (O1). */
export function timeText(o: Pick<FeeEstimateOption, "time_minutes" | "estimate">): string {
  const range = `about ${o.time_minutes.min}–${o.time_minutes.max} min`;
  return o.estimate ? `${range} · estimate` : range;
}

/** The options in card order, or null when there is no figure to show (O7). */
export function feeOptions(est: FeeEstimates | null): FeeEstimateOption[] | null {
  if (!est || est.source === "unavailable" || !est.options) return null;
  return FEE_OPTION_ORDER.map((k) => est.options![k]);
}

/** What a card shows and sends: an estimate's option, or the rate the treasury typed. */
export type ChosenFee = Pick<FeeEstimateOption, "rate" | "cost_sats"> & { label: string };

export function chosenOption(o: FeeEstimateOption): ChosenFee {
  return { rate: o.rate, cost_sats: o.cost_sats, label: FEE_OPTION_LABEL[o.key] };
}

/** The typed rate, or null when it isn't one the server takes. */
export function typedFee(text: string): ChosenFee | null {
  const rate = /^\d{1,3}$/.test(text) ? Number(text) : 0;
  if (rate < 1 || rate > MAX_RATE) return null;
  return { rate, cost_sats: { open: rate * SIZES_VB.open, close: rate * SIZES_VB.close }, label: "Typed by you" };
}

/** P15: an option above the ceiling is blocked. */
export function isAboveCeiling(est: FeeEstimates, o: FeeEstimateOption): boolean {
  return o.rate > est.ceiling_sat_per_vbyte;
}

/**
 * P19: the Technical Details row — the live integer rates from the same answer,
 * one token per option ("Economy ~2 sat/vB"). Tokens, not one string: the card
 * shows each in its own nowrap span, the " · " separator bound to the token
 * after it, because TechRow's value is break-all (for long hex) and split
 * "sat/vB" at 390 px.
 */
export function ratesDetail(est: FeeEstimates | null): string[] {
  const opts = feeOptions(est);
  if (!opts) return [FEE_COPY.unavailable];
  return opts.map((o) => `${FEE_OPTION_LABEL[o.key]} ~${o.rate} sat/vB`);
}

/**
 * The data's age in minutes now, or null below SHOW_DATA_AGE_FROM_MS: the API's
 * age at the card's fetch plus the time since the card fetched it.
 */
export function shownDataAgeMinutes(est: FeeEstimates | null, fetchedAtMs: number | null, nowMs: number): number | null {
  if (!est || est.data_age_seconds == null || fetchedAtMs == null) return null;
  const ageMs = est.data_age_seconds * 1000 + (nowMs - fetchedAtMs);
  return ageMs >= SHOW_DATA_AGE_FROM_MS ? Math.floor(ageMs / 60_000) : null;
}

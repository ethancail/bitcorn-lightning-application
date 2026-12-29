// Rendering the two confirmation refusals. Pure.
//
// Both arrive through apiFetch's shaped error, which carries `.status` and
// `.code` (the server's `error` field). See app/api/src/utils/action-confirmation.ts.
//
// ═══════════════════════════════════════════════════════════════════════════
// WHY 400 AND 409 MUST NOT SHARE COPY
//
// 400 confirmation_required — the request carried no confirmation, or the body
// was missing a field the route hashes. In this UI that means the form was
// incomplete: recoverable, and the operator's next move is to fill it in.
//
// 409 confirmation_mismatch — a confirmation arrived and did not match the
// parameters that arrived with it. Since the value is derived from the exact
// serialized body inside apiFetch, THIS CANNOT HAPPEN FROM NORMAL USE. If the
// operator sees it, the client and server disagree about what to hash — a
// version skew after a partial upgrade, or a field-map drift. It is a bug.
//
// So the 409 copy does NOT say "try again". Telling someone to retry a
// deterministic failure sends them round a loop that cannot terminate, and it
// frames a bug as a transient glitch, which is how a real defect goes
// unreported for weeks. It says what happened and that it will keep happening.
//
// ⚠ NO "ask your node operator" IN EITHER MESSAGE. On a member node the farmer
// IS the operator — member/open-channel, swaps/loop-out and swaps/loop-in are
// all member-facing. Same rule as stablecoin/secureContext.ts.
// ═══════════════════════════════════════════════════════════════════════════

export type ConfirmErrorKind = "required" | "mismatch" | "other";

export interface ConfirmErrorView {
  kind: ConfirmErrorKind;
  /** Short heading. */
  title: string;
  /** One or two sentences. No jargon the operator cannot act on. */
  detail: string;
  /** True when trying the same thing again could plausibly work. */
  retryable: boolean;
  /** True when this should be reported rather than worked around. */
  isBug: boolean;
  /**
   * OPT-IN (screenshot gate 2026-12-16, S7b; Ethan's ruling A). Replaces the
   * dialog's title while the step is failed, so a refused action stops asking
   * its question ("Buy 2 missed intervals?") above the refusal. Absent → the
   * summary's title, as every flow had it. Set only through withConfirmView.
   */
  heading?: string;
  /** OPT-IN, as `heading`: "refusal" tints the failure block. Absent → untinted. */
  tone?: "refusal";
  /**
   * OPT-IN, as `heading` (kraken gate follow-up d): hides the summary (its
   * rows and prose) while the step is failed, for a refusal that placed
   * nothing, so the dialog stops describing a buy that didn't happen
   * ("Amount", "One market buy of about $200…"). Absent → the summary stays.
   */
  hideSummary?: true;
}

interface ShapedError {
  status?: number;
  code?: string;
  detail?: string;
  message?: string;
  /** A view the caller already chose for this failure (withConfirmView). */
  confirmView?: ConfirmErrorView;
}

/**
 * Attach the view the modal should show for this failure, for a route-level
 * refusal whose words the page already owns (kraken-autobuy P6, F1: the
 * catch-up's unknown outcome). Without it the modal shows "The action failed"
 * over the raw error message, which for an apiFetch error is the bare code.
 */
export function withConfirmView<E extends object>(err: E, view: ConfirmErrorView): E & { confirmView: ConfirmErrorView } {
  return Object.assign(err, { confirmView: view });
}

/**
 * Classify an apiFetch error. Returns null when it is not a confirmation
 * failure, so callers keep their existing error handling for everything else.
 * A view attached with withConfirmView is returned as it is.
 */
export function classifyConfirmError(err: unknown): ConfirmErrorView | null {
  const e = (err ?? {}) as ShapedError;
  if (e.confirmView) return e.confirmView;

  // Match on BOTH status and code where available. Status alone is too coarse —
  // 400 is the generic bad-request code and every route uses it.
  const code = e.code;
  const status = e.status;

  if (code === "confirmation_required" || (status === 400 && code === "confirmation_required")) {
    return {
      kind: "required",
      title: "Not confirmed",
      detail:
        "This action needs a confirmation and none was sent. Check that every field is filled in, then confirm again.",
      retryable: true,
      isBug: false,
    };
  }

  if (code === "confirmation_mismatch" || (status === 409 && code === "confirmation_mismatch")) {
    return {
      kind: "mismatch",
      title: "This is a bug — nothing was sent",
      detail:
        "The confirmation did not match the details of the request, so the action was refused and no funds moved. " +
        "Repeating it will fail the same way. This node's dashboard and API disagree about this action — most " +
        "likely one of them updated and the other did not.",
      retryable: false,
      isBug: true,
    };
  }

  return null;
}

/**
 * The line under a mismatch, for someone who wants to do something about it.
 *
 * Names a version check, because a partial upgrade is by far the likeliest
 * cause and it is a thing the person reading this can actually verify. It does
 * not tell them to contact anyone.
 */
export const MISMATCH_NEXT_STEP =
  "If the dashboard was just updated, reload the page. If it keeps happening, the API and web versions differ — check them in Settings.";

/**
 * The swap errors whose detail is a member sentence, so a member page shows
 * the sentence alone. Each arrives as { error: <code>, detail: <plain sentence> }:
 * the refusals before a swap starts as 409 (loop-fee-ceilings); the member Loop
 * Out routes' Loop failures as 503 loop_unavailable and 502 loop_failed
 * (loop-out-errors R1, R9); and their two about the address, 400 address_not_own
 * and 503 address_unchecked.
 */
export const SWAP_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "requote_required",
  "ceiling_mismatch",
  "miner_fee_unknown",
  "fee_rate_over_quote",
  "route_not_found",
  "route_fee_over_cap",
  "swap_in_progress",
  "swap_not_executable",
  "swap_running",
  "daily_limit_exceeded",
  "quote_expired",
  "loop_unavailable",
  "loop_failed",
  "address_not_own",
  "address_unchecked",
]);

/**
 * What a member page puts on screen for a swap error. For the refusal codes
 * above, ONLY the detail sentence — apiFetch's message is "<code>: <detail>",
 * and the code is jargon to a member (ruling a). Anything else keeps its
 * message, as before. Operator surfaces (treasury pages, the API) keep codes.
 */
export function memberSwapErrorText(err: unknown, fallback: string): string {
  const e = (err ?? {}) as { code?: unknown; detail?: unknown; message?: unknown };
  if (typeof e.code === "string" && SWAP_REFUSAL_CODES.has(e.code) && typeof e.detail === "string" && e.detail) {
    return e.detail;
  }
  return typeof e.message === "string" && e.message ? e.message : fallback;
}

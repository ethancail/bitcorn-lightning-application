// guards: consent-text
// The confirm modal is the consent surface for every capital action (payments,
// channel opens and closes, Loop, the Auto-Buy catch-up). Ruling A (Ethan,
// 2026-12-16, screenshot gate S7b): a failure view may OPT IN to replacing the
// dialog's title (`heading`) and tinting its block (`tone: "refusal"`).
//
//   permit — a flow that sets neither keeps the question it asked and the
//            untinted block, exactly as before;
//   refuse — the Auto-Buy refusal view stops asking "Buy 2 missed
//            intervals?" above "Not placed", and its block is tinted.
//
// Follow-up d (Ethan, 2026-12-17, "2 recs"): the held-buy refusal placed
// nothing, so it opts out of the summary (`hideSummary`).
//
//   refuse — that view shows no Amount row and no "One market buy" line;
//   permit — the same catch-up's confirm step still shows both.
//
// Harness: react-dom/client createRoot inside act(), as the portal test.

import { afterEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import ActionConfirmModal, { useActionConfirm, type ActionConfirmController } from "./ActionConfirmModal";
import { summarizeCatchUp, summarizePayInvoice, type ActionSummary } from "./confirmAction";
import { withConfirmView } from "./confirmErrors";

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

/** Open the modal for `summary`; with `err`, then fail its action with it. */
async function openModal(summary: ActionSummary, err?: unknown): Promise<HTMLElement> {
  let ctl: ActionConfirmController | null = null;
  function Harness() {
    const c = useActionConfirm();
    ctl = c;
    return React.createElement(ActionConfirmModal, { controller: c, onConfirm: async () => undefined });
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(React.createElement(Harness)));
  await act(async () => ctl!.open(summary));
  if (err !== undefined) await act(async () => { await ctl!.run(() => Promise.reject(err)); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  return dialog!;
}

const CATCH_UP = {
  intervals: 2, fitsIntervals: 2, fitsUsd: 200, remainderIntervals: 0, exchange: "Kraken", holdLabel: "7-day",
} as const;

/** The labels of the dialog's summary rows. */
const rowLabels = (dialog: HTMLElement) => Array.from(dialog.querySelectorAll("dt"), (dt) => dt.textContent);

describe("ruling A: a failure view opts in to a heading and a refusal tint", () => {
  it("permit: a payment that fails without a view keeps its title and the untinted block", async () => {
    const summary = summarizePayInvoice({ amountSats: 25_000, destination: "02abcdef1234567890" });
    const dialog = await openModal(summary, new Error("Payment failed: no route"));

    expect(dialog.querySelector(".dialog-title")?.textContent).toBe(summary.title);
    expect(dialog.getAttribute("aria-label")).toBe(summary.title);
    const block = dialog.querySelector('[role="alert"]');
    expect(block?.className).toBe("dialog-body");
    expect(block?.textContent).toContain("Payment failed: no route");
  });

  it("refuse: the held-buy refusal replaces the catch-up's question and is tinted", async () => {
    const summary = summarizeCatchUp({
      intervals: 2, fitsIntervals: 2, fitsUsd: 80, remainderIntervals: 0, exchange: "Kraken", holdLabel: "7-day",
    });
    const err = withConfirmView(Object.assign(new Error("buy_outcome_unknown"), { status: 409 }), {
      kind: "other",
      title: "Not placed: an earlier buy's outcome is still being checked on Kraken.",
      detail: "Nothing was bought; try again once it's resolved.",
      heading: "Missed intervals not bought",
      tone: "refusal",
      retryable: false,
      isBug: false,
    });
    const dialog = await openModal(summary, err);

    expect(summary.title).toBe("Buy 2 missed intervals?"); // anti-vacuity: the question it must stop asking
    expect(dialog.querySelector(".dialog-title")?.textContent).toBe("Missed intervals not bought");
    expect(dialog.getAttribute("aria-label")).toBe("Missed intervals not bought");
    const block = dialog.querySelector('[role="alert"]');
    expect(block?.classList.contains("action-confirm-refusal")).toBe(true);
    expect(block?.textContent).toContain("Not placed: an earlier buy's outcome is still being checked on Kraken.");
  });
});

describe("follow-up d: the held-buy refusal stops describing the buy it didn't place", () => {
  it("refuse: the refusal view has no Amount row and no \"One market buy\" line", async () => {
    const err = withConfirmView(Object.assign(new Error("buy_outcome_unknown"), { status: 409 }), {
      kind: "other",
      title: "Not placed: an earlier buy's outcome is still being checked on Kraken.",
      detail: "Nothing was bought; try again once it's resolved.",
      heading: "Missed intervals not bought",
      tone: "refusal",
      hideSummary: true,
      retryable: false,
      isBug: false,
    });
    const dialog = await openModal(summarizeCatchUp(CATCH_UP), err);

    expect(dialog.querySelector(".dialog-title")?.textContent).toBe("Missed intervals not bought");
    expect(rowLabels(dialog)).not.toContain("Amount");
    expect(dialog.textContent).not.toContain("One market buy");
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Nothing was bought");
  });

  it("permit: the same catch-up's confirm step still shows the Amount row and the buy line", async () => {
    const dialog = await openModal(summarizeCatchUp(CATCH_UP));

    expect(dialog.querySelector(".dialog-title")?.textContent).toBe("Buy 2 missed intervals?");
    expect(rowLabels(dialog)).toContain("Amount");
    expect(dialog.textContent).toContain("One market buy of about $200.00 on Kraken");
  });
});

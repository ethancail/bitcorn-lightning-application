// guards: consent-text, money, trust
// PayFromNodeModal, as rendered (pay-from-node G3 rulings, 2026-11-06): what
// the member is asked to pay and told about money sent or not sent.
//
// R1: the modal renders through a portal to document.body, so the fixed
// overlay is the viewport at every mount site. At G3 the Settings mount put it
// inside SubscriptionPanel's card: the overlay dimmed only the content column
// and the dialog's Confirm/Back buttons were cut off. jsdom has no layout, so
// what is asserted is the property that removes that (the dialog is not inside
// the card, and is a child of <body>), as ActionConfirmModal.portal.test.tsx
// does.
//
// Slice 5 (member-first-run-ui, rulings (5) and (6)): the FULL address under
// its label (it was cut in the middle, then ellipsised), and the amounts
// through slice 1's formatter.
//
// Harness: react-dom/client createRoot inside act(), no Testing Library; the
// api client is stubbed (the SubscriptionPanel.p2.test.tsx idiom).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const stub = vi.hoisted(() => ({
  getExchangeRate: vi.fn(),
  getPayFromNodeQuote: vi.fn(),
  payFromNode: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import PayFromNodeModal from "./PayFromNodeModal";

const ADDR = "bc1q" + "d".repeat(38);
const PRICE = 42_000;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" });
  stub.getPayFromNodeQuote.mockResolvedValue({ amount_sats: PRICE, deposit_address: ADDR, fee_rate: 8, estimated_fee_sats: 1_234 });
  stub.payFromNode.mockReset();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
}

/** Mount the modal inside a page card, as SubscriptionPanel and the dashboard banner place it. */
async function mountInCard() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      React.createElement(
        "div",
        { className: "panel fade-in", "data-testid": "page-card" },
        React.createElement("span", { "data-testid": "in-card" }),
        React.createElement(PayFromNodeModal, {
          // Verified and pinned (treasury-price-trust C15): the steps under test render.
          status: { price_sats: PRICE, deposit_address: ADDR, treasury_signature: "verified" },
          onClose: () => undefined,
        }),
      ),
    );
  });
  await flush();
  return {
    card: host.querySelector('[data-testid="page-card"]'),
    inCard: host.querySelector('[data-testid="in-card"]'),
    dialog: document.querySelector('[role="dialog"]'),
  };
}

function buttonNamed(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((b) => b.textContent === label);
}

describe("R1: the pay modal renders outside the page's card", () => {
  it("mounts under document.body, not inside the card it was rendered from", async () => {
    const { card, inCard, dialog } = await mountInCard();
    // Anti-vacuity: both ends exist, so "not contained" cannot pass on a null.
    expect(card).not.toBeNull();
    expect(dialog).not.toBeNull();
    // Control: an element rendered in the card without a portal IS contained,
    // so the containment check can see containment when it is there.
    expect(card!.contains(inCard)).toBe(true);

    expect(card!.contains(dialog)).toBe(false);
    expect(dialog!.parentElement).toBe(document.body);
    expect(dialog!.querySelector(".dialog-title")?.textContent).toBe("Where is your BTC?");
  });
});

/** A refusal as apiFetch throws it: the code, and the parsed body. */
function refusal(status: number, body: Record<string, unknown>) {
  return Object.assign(new Error(String(body.error)), {
    status, code: body.error, detail: body.detail, body,
  });
}

const STALE = { usd: 60_000, source: "coinbase", fetched_at: Date.now() - 601_000, age_ms: 601_000, state: "stale" };
const MARKER = { id: 4, created_at: Math.floor(Date.now() / 1000) - 600, amount_sats: 37_000, txid: "e".repeat(64) };

const card = () => document.querySelector(".sub-pay-modal")!;
const cardText = () => card().textContent ?? "";

async function toConfirm() {
  await act(async () => { buttonNamed("Pay from this node")!.click(); });
  await flush();
}

async function confirmRefusedWith(err: Error) {
  stub.payFromNode.mockRejectedValueOnce(err);
  await toConfirm();
  await act(async () => { buttonNamed("Confirm send")!.click(); });
  await flush();
}

const repeatRefusal = () => refusal(409, { error: "repeat_unacknowledged", marker: MARKER });
const priceRefusal = (acknowledged: number | null) =>
  refusal(409, { error: "price_above_acknowledged", price_sats: PRICE, acknowledged_price_sats: acknowledged });

const NONE = { usd: null, source: "coinbase", fetched_at: null, age_ms: null, state: "none" };
const NONE_SENTENCE = "The bitcoin price isn't available right now, so amounts are shown in sats.";

// Restored by Ethan's W2 ruling (2), 2026-12-10, the one R7 no-price test kept:
// W6 cut api/rate.test.ts's no-price cases on the grounds that this file covers the no-price note.
describe("R7: the confirm step with no price", () => {
  it("the amount and the fee in sats alone, no dollar figure, and the no-price sentence", async () => {
    stub.getExchangeRate.mockResolvedValue(NONE);
    await mountInCard();
    await toConfirm();
    const [amount, , fee] = [...document.querySelectorAll(".sub-pay-preview dd")];
    expect(lines(amount)).toEqual(["sats:42,000 sats"]);
    expect(lines(fee)).toEqual(["sats:~1,234 sats"]);
    expect(document.querySelector(".sub-pay-preview")!.textContent).not.toContain("$");
    expect(cardText()).toContain(NONE_SENTENCE);
  });
});

describe("R7: past amounts in sats only", () => {
  it("repeat_ack: the payment already sent is in sats, with no dollar figure", async () => {
    await mountInCard();
    await confirmRefusedWith(repeatRefusal());
    const body = document.querySelector(".sub-pay-modal .dialog-body")!.textContent!;
    // Slice 5, ruling (6): "your membership address".
    expect(body).toContain("Your node sent 37,000 sats to your membership address");
    expect(body).not.toContain("$");
  });

  it("price_ack: the new price dollars first, the old one in sats", async () => {
    await mountInCard();
    await confirmRefusedWith(priceRefusal(30_000));
    const body = document.querySelector(".sub-pay-modal .dialog-body")!.textContent!;
    expect(body).toBe(
      "The price is now $25.20 (42,000 sats), up from 30,000 sats. Nothing is sent until you accept the new price.",
    );
  });

  it("price_ack with no previously agreed price: no \"up from\"", async () => {
    await mountInCard();
    await confirmRefusedWith(priceRefusal(null));
    const body = document.querySelector(".sub-pay-modal .dialog-body")!.textContent!;
    expect(body).toBe("The price is now $25.20 (42,000 sats). Nothing is sent until you accept the new price.");
  });

  it("price_ack with a stale rate: dated, since the new price is in dollars", async () => {
    stub.getExchangeRate.mockResolvedValue(STALE);
    await mountInCard();
    await confirmRefusedWith(priceRefusal(30_000));
    expect(cardText()).toContain("Price as of");
  });
});

describe("R6 and R10: repeat_ack and details-changed as ruled", () => {
  it("repeat_ack: the approved sentence, and \"Not now\" in place of \"Wait\"", async () => {
    await mountInCard();
    await confirmRefusedWith(repeatRefusal());
    const body = document.querySelector(".sub-pay-modal .dialog-body")!.textContent!;
    expect(body).toContain(
      "It hasn't been credited yet. Most payments are credited soon after their first confirmation.",
    );
    expect(body).not.toContain("within an hour");
    expect(buttonNamed("Not now")).toBeDefined();
    expect(buttonNamed("Wait")).toBeUndefined();
    expect(buttonNamed("Send another payment")).toBeDefined();
  });

  it("details-changed: the warning shows, with the re-quoted amount", async () => {
    await mountInCard();
    stub.getPayFromNodeQuote.mockResolvedValue({ amount_sats: 45_000, deposit_address: ADDR, fee_rate: 8, estimated_fee_sats: 1_234 });
    await confirmRefusedWith(refusal(409, { error: "pay_target_changed" }));
    const notice = [...document.querySelectorAll(".sub-pay-modal .sub-alert")]
      .find((n) => n.textContent?.includes("The payment details changed."));
    expect(notice).toBeDefined();
    // The re-quoted amount is what is now shown (dollars over sats, slice 5).
    expect(lines(document.querySelector(".sub-pay-preview dd")!)).toEqual(["usd:$27.00", "sats:45,000 sats"]);
  });
});

describe("R8: this modal's confirmation errors", () => {
  /** The sentence, without what "Details" holds. */
  const errorText = () => document.querySelector(".sub-pay-modal .sub-alert-body")?.firstChild?.textContent;

  it("confirmation_required reads as this modal's sentence, with Try again", async () => {
    await mountInCard();
    await confirmRefusedWith(refusal(400, { error: "confirmation_required", detail: "no header" }));
    expect(document.querySelector(".dialog-title")?.textContent).toBe("Payment failed");
    expect(errorText()).toBe("Not confirmed. Nothing was sent. Close this window and try again.");
    expect(buttonNamed("Try again")).toBeDefined();
  });

  it("confirmation_mismatch shows no Try again, only Close", async () => {
    await mountInCard();
    await confirmRefusedWith(refusal(409, { error: "confirmation_mismatch", detail: "does not match" }));
    expect(document.querySelector(".dialog-title")?.textContent).toBe("Payment failed");
    expect(errorText()).toContain("This is a bug — nothing was sent");
    expect(buttonNamed("Close")).toBeDefined();
    expect(buttonNamed("Try again")).toBeUndefined();
  });

  it("control: another error on the same step does show Try again", async () => {
    // Without this, "no Try again" could pass because the query never finds
    // the button on the error step at all.
    await mountInCard();
    await confirmRefusedWith(refusal(502, { error: "send_failed", detail: "sendcoins failed" }));
    expect(document.querySelector(".dialog-title")?.textContent).toBe("Payment failed");
    expect(buttonNamed("Try again")).toBeDefined();
  });

  it("status_incomplete (no numeric paid_through, ruled 2026-11-09) shows the ruled sentence", async () => {
    await mountInCard();
    await confirmRefusedWith(refusal(503, { error: "status_incomplete", detail: "treasury status has no numeric paid_through" }));
    expect(document.querySelector(".dialog-title")?.textContent).toBe("Payment failed");
    expect(errorText()).toBe("Nothing was sent. Your node couldn't read your membership status; try again later.");
  });
});

/** An <Amount>'s lines, "data-line:text". */
function lines(el: Element): string[] {
  return [...el.querySelectorAll("[data-line]")].map((l) => `${l.getAttribute("data-line")}:${l.textContent}`);
}

// Slice 5, ruling (5): the FULL address under its label, never cut or
// ellipsised (it was cut in the middle, then ellipsised).
// Backlog a51cef46c7: a send could be confirmed before the quote had said
// whether this node will pay at all.
describe("Confirm waits for the quote's answer", () => {
  it("disabled while the quote loads; a click sends nothing", async () => {
    stub.getPayFromNodeQuote.mockImplementation(() => new Promise(() => {}));
    await mountInCard();
    await toConfirm();
    expect(buttonNamed("Confirm send")!.disabled).toBe(true);
    await act(async () => { buttonNamed("Confirm send")!.click(); });
    expect(stub.payFromNode).not.toHaveBeenCalled();
  });

  // Ethan, 2026-12-29: "With no source at all it waits, and says so." It used to leave Confirm working.
  it("without a fee there is nothing to confirm: it says that nothing was sent, and can be asked again", async () => {
    stub.getPayFromNodeQuote.mockRejectedValue(refusal(502, { error: "fee_estimate_failed" }));
    await mountInCard();
    await toConfirm();
    expect(buttonNamed("Confirm send")).toBeUndefined();
    expect(document.querySelector('.sub-pay-modal [role="alert"]')!.textContent).toContain("Nothing was sent.");
    stub.getPayFromNodeQuote.mockResolvedValue({ amount_sats: PRICE, deposit_address: ADDR, fee_rate: 8, estimated_fee_sats: 1_234 });
    await act(async () => { buttonNamed("Try again")!.click(); });
    await flush();
    expect(buttonNamed("Confirm send")!.disabled).toBe(false);
    expect(stub.payFromNode).not.toHaveBeenCalled();
  });
});

// Catches: a payment confirmed at one fee and sent at another.
describe("the fee shown is the fee confirmed", () => {
  it("a fee that moved too far is shown again, and only the new one is then confirmed", async () => {
    await mountInCard();
    stub.payFromNode.mockRejectedValueOnce(refusal(409, { error: "fee_changed" }));
    await toConfirm();
    stub.getPayFromNodeQuote.mockResolvedValue({ amount_sats: PRICE, deposit_address: ADDR, fee_rate: 20, estimated_fee_sats: 3_060 });
    await act(async () => { buttonNamed("Confirm send")!.click(); });
    await flush();
    expect(stub.payFromNode.mock.calls[0][0]).toMatchObject({ fee_rate: 8, estimated_fee_sats: 1_234 });
    expect(stub.payFromNode).toHaveBeenCalledTimes(1);
    expect(cardText()).toContain("nothing was sent");
    expect(lines([...document.querySelectorAll(".sub-pay-preview dd")][2])).toContain("sats:~3,060 sats");
    stub.payFromNode.mockResolvedValue({ txid: "ab".repeat(32) });
    await act(async () => { buttonNamed("Confirm send")!.click(); });
    expect(stub.payFromNode.mock.calls[1][0]).toMatchObject({ fee_rate: 20, estimated_fee_sats: 3_060 });
  });

  it("the steps in between keep the fee that was shown", async () => {
    await mountInCard();
    await confirmRefusedWith(repeatRefusal());
    stub.payFromNode.mockResolvedValue({ txid: "ab".repeat(32) });
    await act(async () => { buttonNamed("Send another payment")!.click(); });
    expect(stub.payFromNode.mock.calls[1][0]).toEqual({
      amount_sats: PRICE, deposit_address: ADDR, fee_rate: 8, estimated_fee_sats: 1_234, repeat_acknowledged: true,
    });
  });
});

describe("slice 5 (5): the amounts, and the full address", () => {
  it("on confirm: the amount and the fee are dollars over sats; the address is whole, under its label", async () => {
    await mountInCard();
    await act(async () => { buttonNamed("Pay from this node")!.click(); });
    await flush();
    const dds = [...document.querySelectorAll(".sub-pay-preview dd")];
    expect(dds).toHaveLength(3);
    const [amount, address, fee] = dds;
    // 42,000 sats at $60,000 = $25.20; the fee 1,234 sats = $0.74.
    expect(lines(amount)).toEqual(["usd:$25.20", "sats:42,000 sats"]);
    expect(lines(fee)).toEqual(["usd:about $0.74", "sats:~1,234 sats"]);
    expect(address.textContent!.replace(/\s/g, "")).toBe(ADDR); // the FULL address, nothing cut
    expect(address.textContent).not.toContain("…");
    expect(address.previousElementSibling!.textContent).toBe("To your membership address");
  });

  it("a refused quote still shows no address (C15)", async () => {
    stub.getPayFromNodeQuote.mockRejectedValue(Object.assign(new Error("status_unverified"), {
      status: 503, code: "status_unverified", body: { error: "status_unverified", reason: "unsigned" },
    }));
    await mountInCard();
    await toConfirm();
    const address = document.querySelectorAll(".sub-pay-preview dd")[1];
    expect(address.textContent).toBe("—");
    expect(address.querySelector(".sub-pay-address-group")).toBeNull();
  });
});

// ─── Slice 5, ruling (6): the window's words ────────────────────────────────
describe("slice 5 (6): the payment window's wording", () => {
  const CONFIRMS = "It usually confirms within an hour, and your membership updates soon after.";

  it("the chooser and the confirm step say 'your membership address'", async () => {
    await mountInCard();
    expect(cardText()).toContain("Pay $25.20 (42,000 sats) to your membership address.");
    await toConfirm();
    expect(cardText()).toContain("Sends an on-chain payment from your node's wallet to your membership address.");
    expect(cardText()).toContain(`Your node sends it at the network fee shown here. ${CONFIRMS}`);
  });

  // Restored by Ethan's W2 ruling (1), 2026-12-10: the step that says money moved.
  it("success says when it lands in the ruled words", async () => {
    stub.payFromNode.mockResolvedValue({ txid: "ab".repeat(32) });
    await mountInCard();
    await toConfirm();
    await act(async () => { buttonNamed("Confirm send")!.click(); });
    await flush();
    expect(document.querySelector(".dialog-title")?.textContent).toBe("Payment sent");
    expect(cardText()).toContain(`Your payment is broadcasting. ${CONFIRMS}`);
  });
});

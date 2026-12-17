// guards: trust, money
// lightning-tx A1: Confirm & Pay sends exactly the invoice the confirmation
// showed, and nothing at all if the text box changed after it was shown.
// Before, handlePay sent the live text box while the dialog showed an older
// decode, so the amount the member typed to confirm (invoice A's) could pay a
// different invoice (B). The server cannot catch it: the confirmation header is
// derived from the same body that is sent.
//
// Harness: Payments.capacity.test.tsx's.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getNetworkPayments: vi.fn(),
  getContacts: vi.fn(),
  getExchangeRate: vi.fn(),
  syncSettlements: vi.fn(),
  getMemberStats: vi.fn(),
  decodeInvoice: vi.fn(),
  payNetworkInvoice: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import Payments from "./Payments";

const INVOICE_A = "lnbcrt10u1" + "a".repeat(60);
const INVOICE_B = "lnbcrt4m1" + "b".repeat(60);
const decodedFor = (request: string) => ({
  id: (request === INVOICE_A ? "aa" : "bb").repeat(32),
  destination: "03" + (request === INVOICE_A ? "cd" : "ef").repeat(32),
  tokens: request === INVOICE_A ? 1_000 : 400_000,
  description: null,
  expires_at: null,
  max_fee_sats: 20,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getNetworkPayments.mockResolvedValue([]);
  stub.getContacts.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" });
  stub.syncSettlements.mockResolvedValue({});
  stub.getMemberStats.mockImplementation(() => new Promise(() => {}));
  stub.decodeInvoice.mockImplementation(async (r: string) => decodedFor(r));
  stub.payNetworkInvoice.mockResolvedValue({
    ok: true, payment_hash: "aa".repeat(32), amount_sats: 1_000, fee_sats: 1,
    amount_usd: null, destination: "03" + "cd".repeat(32), memo: null,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };

function setValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function typeInvoice(request: string) {
  const box = host.querySelector('textarea[aria-label="Payment request"]') as HTMLTextAreaElement;
  await act(async () => { setValue(box, request); });
  await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
  await flush();
}

const buttonIn = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;

/** Decode A and open the confirmation, which shows A. */
async function openConfirmForA() {
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null, React.createElement(Payments, { title: "Payments" })));
  });
  await flush();
  await act(async () => { buttonIn(host, "Send a Payment").click(); });
  await typeInvoice(INVOICE_A);
  await act(async () => { buttonIn(host, "Confirm & Pay").click(); });
  expect(document.body.textContent).toContain("1,000 sats");
}

/** Type A's amount into the confirmation and press Send payment. */
async function confirmWithAmountOfA() {
  const challenge = document.getElementById("action-confirm-challenge") as HTMLInputElement;
  await act(async () => { setValue(challenge, "1000"); });
  await act(async () => { buttonIn(document.body, "Send payment").click(); });
  await flush();
}

describe("A1 — what the confirmation showed is what is paid", () => {
  it("refuses: the text box changed to B after A was shown, so nothing is sent", async () => {
    await openConfirmForA();
    await typeInvoice(INVOICE_B);
    await confirmWithAmountOfA();
    expect(stub.payNetworkInvoice).not.toHaveBeenCalled();
  });

  it("permits: the text box still holds A, so exactly A is sent, once", async () => {
    await openConfirmForA();
    await confirmWithAmountOfA();
    expect(stub.payNetworkInvoice).toHaveBeenCalledTimes(1);
    expect(stub.payNetworkInvoice).toHaveBeenCalledWith(INVOICE_A);
  });
});

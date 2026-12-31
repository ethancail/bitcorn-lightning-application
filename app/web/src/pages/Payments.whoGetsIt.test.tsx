// guards: trust, consent-text
// A node picks the name it announces, so an imported contact must not say who gets the
// money, in the form or in the last dialog, until the owner has edited it. When it can't
// be known whether they did, the key shows.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";
import { truncPubkey } from "../api/client";
import { truncId } from "../components/actionConfirm/confirmAction";

const stub = vi.hoisted(() => ({
  getNetworkPayments: vi.fn(),
  getContacts: vi.fn(),
  getExchangeRate: vi.fn(),
  getMemberStats: vi.fn(),
  decodeInvoice: vi.fn(),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import Payments from "./Payments";

const KEY = "03" + "cd".repeat(32);
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stub.getNetworkPayments.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: null, state: "none", fetched_at: null });
  stub.getMemberStats.mockResolvedValue({ treasury_channel: null });
  stub.decodeInvoice.mockResolvedValue({ id: "aa", destination: KEY, tokens: 1_000, description: null, expires_at: null, max_fee_sats: 20 });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const button = (text: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === text)!;

/** What the form and the dialog over it say, for a request of a node that is this contact. */
async function shown(contact: object) {
  stub.getContacts.mockResolvedValue([{ id: 1, pubkey: KEY, name: "Smith Farm", notes: null, tags: [], channels: [], ...contact }]);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Payments, { title: "My Payments" }))); });
  await act(async () => { button("Send a Payment").click(); });
  const box = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "lnbc1" + "a".repeat(40));
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
  const form = host.querySelector(".payment-preview")!.textContent!;
  await act(async () => { button("Confirm & Pay").click(); });
  return [form, document.querySelector('[role="dialog"]')!.textContent!];
}

it.each([
  ["imported, not edited since", { source: "auto", created_at: 5, updated_at: 5 }],
  ["imported, no telling whether it was edited", { source: "auto" }],
])("%s: the key, not the name", async (_, contact) => {
  const [form, dialog] = await shown(contact);
  expect(form).toContain(truncPubkey(KEY));
  expect(dialog).toContain(truncId(KEY));
  expect(form + dialog).not.toContain("Smith Farm");
});

it.each([
  ["imported, then edited by the owner", { source: "auto", created_at: 5, updated_at: 6 }],
  ["entered by the owner", { source: "manual", created_at: 5, updated_at: 5 }],
])("%s: the name", async (_, contact) => {
  for (const text of await shown(contact)) expect(text).toContain("Smith Farm");
});

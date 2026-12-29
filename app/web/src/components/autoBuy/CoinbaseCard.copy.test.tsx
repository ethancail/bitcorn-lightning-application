// guards: trust
// catches: "Address copied." when nothing was copied, on the address a member gives Coinbase for their bitcoin
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyStatus } from "../../api/client";
import CoinbaseCard from "./CoinbaseCard";

vi.mock("qrcode", () => ({ default: { toDataURL: () => Promise.resolve("data:,") } }));

const status = {
  credentials: { key_name: "k" },
  config: { withdraw_address: "bcrt1qnodeaddressxyz", withdraw_address_whitelisted_at: null },
} as unknown as AutoBuyStatus;

let root: Root;
let box: HTMLDivElement;
beforeEach(async () => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(<CoinbaseCard status={status} onRefresh={async () => undefined} />));
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
  delete (document as { execCommand?: unknown }).execCommand;
});

const pressCopy = async () => {
  const button = [...box.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
  await act(async () => button.click());
};

it.each([
  ["the browser says it copied", true, true],
  ["the browser says it didn't", false, false],
])("%s", async (_, copied, says) => {
  (document as { execCommand?: unknown }).execCommand = () => copied;
  await pressCopy();
  expect(box.textContent!.includes("Address copied.")).toBe(says);
  expect(box.querySelector(".alert.critical") !== null).toBe(!says);
});

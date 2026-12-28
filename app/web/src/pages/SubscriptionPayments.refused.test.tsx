// guards: logic
// catches: a payments read refused (401) leaving the page on its skeleton for ever, whether the token comes back or not
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({ getSubscriptionPayments: vi.fn() }));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import SubscriptionPayments from "./SubscriptionPayments";

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.useFakeTimers();
  stub.getSubscriptionPayments.mockReset().mockRejectedValue(Object.assign(new Error("expired"), { status: 401 }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPayments))); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
});
/** In steps: the page arms its next read in an effect, which runs when an act ends. */
async function seconds(s: number) {
  for (let i = 0; i < s; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}
const skeleton = () => host.querySelector(".sub-panel-skeleton") !== null;
const error = () => host.querySelector(".sub-alert") !== null;

it("shows the error once it has been refused for a minute", async () => {
  await seconds(31);
  expect(skeleton()).toBe(true);
  await seconds(44);
  expect(error()).toBe(true);
});

it("loads by itself when the token comes back", async () => {
  stub.getSubscriptionPayments.mockResolvedValue({ payments: [] });
  await seconds(16);
  expect(skeleton()).toBe(false);
  expect(error()).toBe(false);
});

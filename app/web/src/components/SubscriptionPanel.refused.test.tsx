// guards: logic
// catches: a status read refused (401) for good leaving the Membership panel looking like it is loading; and one refusal, which mends itself, showing an error
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getAutoPayConfig: vi.fn(),
  getAutoPayHistory: vi.fn(),
  getExchangeRate: vi.fn(),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import SubscriptionPanel from "./SubscriptionPanel";

const refused = Object.assign(new Error("expired"), { status: 401 });
const offline = Object.assign(new Error("failed"), { status: 500 });
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  for (const read of Object.values(stub)) read.mockReset().mockRejectedValue(new Error("not in this test"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
});

const mount = () =>
  act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel))); });
const seconds = (s: number) => act(async () => { await vi.advanceTimersByTimeAsync(s * 1000); });
/** The error panel's Details row; the skeleton has none. */
const errorShows = () => host.querySelector('[data-row="details"]') !== null;

describe("a refused status read", () => {
  it("shows the error panel once it has been refused for a minute", async () => {
    stub.getSubscriptionStatus.mockRejectedValue(refused);
    await mount();
    await seconds(75);
    expect(errorShows()).toBe(true);
  });

  it("stays on the skeleton for a short refusal, and counts afresh after any other answer", async () => {
    stub.getSubscriptionStatus.mockRejectedValue(refused);
    await mount();
    await seconds(31);
    expect(errorShows()).toBe(false);
    stub.getSubscriptionStatus.mockRejectedValue(offline);
    await seconds(15);
    expect(errorShows()).toBe(true); // setup: the other error did land
    stub.getSubscriptionStatus.mockRejectedValue(refused);
    await seconds(30);
    expect(errorShows()).toBe(false);
  });
});

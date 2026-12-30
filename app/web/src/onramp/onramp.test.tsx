// guards: money, logic, consent-text
// catches: a Coinbase page made for the old wallet still on offer after the
// linked wallet changes; an expired page followed after the phone slept; two
// clicks making two sessions; a request that never ends; and "couldn't reach
// your node", or a raw code, when the node did answer; USDC bought into a wallet that
// isn't the buyer's without a question, and the owner locked out by that question.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const stub = vi.hoisted(() => ({ createBitcoinOnrampSession: vi.fn(), createOnrampSession: vi.fn() }));
/** The account connected in this browser. */
const browser = vi.hoisted(() => ({ account: null as string | null }));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: browser.account ?? undefined, isConnected: browser.account !== null }),
  useConnect: () => ({ connectors: [] }),
  useDisconnect: () => ({}),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...actual.api, createBitcoinOnrampSession: stub.createBitcoinOnrampSession } };
});
vi.mock("../stablecoin/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../stablecoin/client")>();
  return { ...actual, stablecoinApi: { ...actual.stablecoinApi, createOnrampSession: stub.createOnrampSession } };
});

import BuyBitcoin from "./BuyBitcoin";
import BuyOnBase from "../stablecoin/components/BuyOnBase";
import { onrampErrorMessage } from "./onrampError";

const OLD_WALLET = "0x" + "a1".repeat(20);
const NEW_WALLET = "0x" + "b2".repeat(20);
const COINBASE = "https://pay.coinbase.com/buy/select-asset?sessionToken=tok-1";
const MINUTE = 60_000;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  browser.account = OLD_WALLET;
  stub.createBitcoinOnrampSession.mockReset().mockResolvedValue({ url: COINBASE, wallet_address: "bc1qnode" });
  stub.createOnrampSession.mockReset().mockResolvedValue({ url: COINBASE, wallet_address: OLD_WALLET, asset: "USDC" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
});

const render = (ui: React.ReactElement) => act(async () => { root.render(ui); });
const link = () => host.querySelector<HTMLAnchorElement>("a[href]");
const firstClick = () => act(async () => { host.querySelector<HTMLButtonElement>("button")!.click(); });

/** Clicks the link; true when the browser would have left for Coinbase. */
async function follow(): Promise<boolean> {
  let left = false;
  await act(async () => {
    left = link()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  return left;
}

describe("a Base session belongs to the wallet it was made for", () => {
  it("refuses: replacing the linked wallet drops the page made for the old one", async () => {
    await render(<BuyOnBase walletAddress={OLD_WALLET} disabled={false} />);
    await firstClick();
    expect(link()?.href).toBe(COINBASE);
    browser.account = NEW_WALLET;
    await render(<BuyOnBase walletAddress={NEW_WALLET} disabled={false} />);
    expect(link()).toBeNull();
    expect(host.textContent).not.toContain(OLD_WALLET);
  });

  it("permits: a poll that reads the same wallet keeps it", async () => {
    await render(<BuyOnBase walletAddress={OLD_WALLET} disabled={false} />);
    await firstClick();
    await render(<BuyOnBase walletAddress={OLD_WALLET.toUpperCase().replace("0X", "0x")} disabled={false} />);
    expect(link()?.href).toBe(COINBASE);
  });
});

describe("whose wallet the USDC goes to", () => {
  const panel = (more: object = {}) => <BuyOnBase walletAddress={OLD_WALLET} disabled={false} startNow {...more} />;
  const open = async (more?: object) => { await render(panel(more)); await act(async () => { await vi.advanceTimersByTimeAsync(1); }); };
  const asks = () => host.querySelector("[data-not-connected] [data-address]")?.getAttribute("data-address") ?? null;
  const goOn = async () => {
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("mine"))!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  };

  it.each([["none is connected", null], ["another account is", NEW_WALLET]])("refuses: %s, so it asks before Coinbase, and goes on when the member says so", async (_, account) => {
    browser.account = account;
    await open();
    expect(asks()).toBe(OLD_WALLET);
    expect(stub.createOnrampSession).not.toHaveBeenCalled();
    await goOn();
    expect(link()!.href).toBe(COINBASE);
  });

  it("permits: connected here, so nothing is asked", async () => {
    await open();
    expect(link()!.href).toBe(COINBASE);
  });

  it("asks again when the node names another wallet than the page did", async () => {
    stub.createOnrampSession.mockResolvedValue({ url: COINBASE, wallet_address: NEW_WALLET, asset: "USDC" });
    browser.account = null;
    await open();
    await goOn();
    expect(asks()).toBe(NEW_WALLET);
    expect(link()).toBeNull();
  });

  it("never asks about the BitCorn wallet, which no browser is connected to", async () => {
    browser.account = null;
    await open({ walletUrl: "https://wallet.example/" });
    expect(asks()).toBeNull();
    expect(stub.createOnrampSession).toHaveBeenCalledTimes(1);
  });
});

describe("the second click", () => {
  it("permits: a fresh page is a real link, followed once", async () => {
    await render(<BuyBitcoin label="Fund" buttonClassName="btn" />);
    await firstClick();
    expect(await follow()).toBe(true);
    expect(link()).toBeNull();
  });

  // Date moves and no timer runs: what a phone's sleep does to the page.
  it("refuses: an expired page the timer never took away is not followed", async () => {
    await render(<BuyBitcoin label="Fund" buttonClassName="btn" />);
    await firstClick();
    vi.setSystemTime(Date.now() + 8 * MINUTE);
    expect(link()).not.toBeNull();
    expect(await follow()).toBe(false);
    expect(link()).toBeNull();
  });

  it("refuses: coming back to the page takes an expired link away", async () => {
    await render(<BuyBitcoin label="Fund" buttonClassName="btn" />);
    await firstClick();
    vi.setSystemTime(Date.now() + 8 * MINUTE);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(link()).toBeNull();
  });
});

describe("the first click", () => {
  it("makes one session however many times it is clicked", async () => {
    stub.createBitcoinOnrampSession.mockReturnValue(new Promise(() => {}));
    await render(<BuyBitcoin label="Fund" buttonClassName="btn" />);
    await act(async () => {
      const button = host.querySelector<HTMLButtonElement>("button")!;
      button.click();
      button.click();
    });
    expect(stub.createBitcoinOnrampSession).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a node that never answers, and can be tried again", async () => {
    stub.createBitcoinOnrampSession.mockImplementation(
      (signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    await render(<BuyBitcoin label="Fund" buttonClassName="btn" />);
    await firstClick();
    expect(host.querySelector("button")!.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(MINUTE); });
    expect(host.querySelector('[role="alert"]')!.textContent).not.toBe("");
    expect(host.querySelector("button")!.disabled).toBe(false);
  });
});

describe("what a failure is blamed on", () => {
  const failure = (fields: object) => Object.assign(new Error("x"), fields);
  const unreachable = onrampErrorMessage(new TypeError("Failed to fetch"), false);

  it("the node's own sentence is shown as written", () => {
    const err = failure({ status: 502, code: "onramp_refused", detail: "Coinbase said no." });
    expect(onrampErrorMessage(err, false)).toBe("Coinbase said no.");
  });

  it.each([
    ["a node without this route", { status: 400, code: "confirmation_required", detail: "POST /api/x is not classified" }],
    ["a bodiless 404", { status: 404, code: "Not Found" }],
    ["a proxy's 502 page", { status: 502, code: "Bad Gateway" }],
    ["a code sent as its own detail", { status: 500, code: "some_code", detail: "some_code" }],
  ])("%s: the node answered, and its code stays off the screen", (_name, fields) => {
    const message = onrampErrorMessage(failure(fields), false);
    expect(message).not.toBe(unreachable);
    expect(message).not.toContain(fields.code);
    expect(message).not.toContain("classified");
    expect(message).toContain("Nothing was bought");
    // Only a 5xx can pass by itself.
    expect(/try again/i.test(message)).toBe(fields.status >= 500);
  });
});

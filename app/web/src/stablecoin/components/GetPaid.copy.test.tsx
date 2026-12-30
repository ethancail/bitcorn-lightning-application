// guards: money
// The receive-address "Copy address" button must copy on a non-secure origin.
//
// Members reach their node over plain HTTP on a Tailscale or LAN IP, where
// navigator.clipboard is undefined (it exists only in secure contexts) or its
// writeText rejects. The handler used to call navigator.clipboard.writeText
// unguarded, so the button threw a TypeError there and copied nothing. The
// fix falls back to a hidden textarea + document.execCommand("copy"), modelled
// on AdminMembers.tsx's copy handler, and shows "✓ Copied" only when a copy
// actually succeeded.
//
// jsdom implements neither navigator.clipboard nor document.execCommand, so
// both are stubbed per test and removed afterwards. Harness:
// AdminMembers.heading.test.tsx's (createRoot + act, no Testing Library).
//
// And whose address it is: another member's wallet, linked on the same node,
// handed to a payer without a question; and the owner locked out by it.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,AA==") },
}));

/** The account connected in this browser. */
const browser = vi.hoisted(() => ({ account: null as string | null }));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: browser.account ?? undefined, isConnected: browser.account !== null }),
  useConnect: () => ({ connectors: [] }),
  useDisconnect: () => ({}),
}));

import GetPaid from "./GetPaid";

const ADDR = "0x" + "ab".repeat(20);
const OTHER = "0x" + "cd".repeat(20);

let host: HTMLDivElement;
let root: Root;
// What every textarea in the document held at the moment execCommand ran.
let textareasAtCall: string[][];

function stubClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });
}

function stubExecCommand(returns: boolean) {
  const fn = vi.fn((_cmd: string) => {
    textareasAtCall.push(
      Array.from(document.querySelectorAll("textarea")).map((t) => t.value),
    );
    return returns;
  });
  Object.defineProperty(document, "execCommand", { value: fn, configurable: true, writable: true });
  return fn;
}

function buttonByText(text: string): HTMLButtonElement {
  const b = Array.from(host.querySelectorAll("button")).find((el) => el.textContent === text);
  if (!b) throw new Error(`no button "${text}"; buttons: ${Array.from(host.querySelectorAll("button")).map((el) => el.textContent).join(" | ")}`);
  return b as HTMLButtonElement;
}

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function openReceiveAndCopy() {
  await act(async () => {
    root.render(React.createElement(GetPaid, { walletAddress: ADDR, feeBps: 25, onClose: () => {} }));
  });
  await act(async () => { buttonByText("Copy address").click(); });
  await flush();
}

beforeEach(() => {
  textareasAtCall = [];
  browser.account = ADDR;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  delete (navigator as any).clipboard;
  delete (document as any).execCommand;
});

describe("GetPaid copy address", () => {
  it("T1 non-secure (no navigator.clipboard): copies via a textarea holding exactly the address, and shows Copied", async () => {
    stubClipboard(undefined);
    const exec = stubExecCommand(true);

    await openReceiveAndCopy();

    expect(exec).toHaveBeenCalledWith("copy");
    expect(textareasAtCall).toEqual([[ADDR]]);
    expect(host.textContent).toContain("✓ Copied");
  });

  it("T3 no clipboard and execCommand returns false: Copied does NOT appear, and the address is still shown", async () => {
    stubClipboard(undefined);
    const exec = stubExecCommand(false);

    await openReceiveAndCopy();

    // The fallback really ran and really failed — not a crash before it.
    expect(exec).toHaveBeenCalledWith("copy");
    expect(host.textContent).not.toContain("Copied");
    // Anti-vacuity: the receive view is rendered, address included.
    expect(host.querySelector(".addr")?.textContent).toBe(ADDR);
    expect(buttonByText("Copy address")).toBeTruthy();
  });
});

describe("whose address is handed out", () => {
  const open = async (walletAddress = ADDR, more: object = {}) => {
    await act(async () => { root.render(<GetPaid walletAddress={walletAddress} feeBps={25} onClose={() => {}} {...more} />); });
    await flush();
  };
  const asks = () => host.querySelector("[data-not-connected] [data-address]")?.getAttribute("data-address") ?? null;
  /** What a payer can be given: the address outside the question, the QR code, Copy. */
  const given = () => ({
    address: [...host.querySelectorAll("[data-address]")].filter((a) => !a.closest("[data-not-connected]")).map((a) => a.getAttribute("data-address")),
    qr: host.querySelectorAll("img").length,
    copy: [...host.querySelectorAll("button")].filter((b) => /copy/i.test(b.textContent!)).length,
  });
  const NOTHING = { address: [], qr: 0, copy: 0 };
  const all = (address: string) => ({ address: [address], qr: 1, copy: 1 });
  const goOn = async () => {
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("mine"))!.click(); });
    await flush();
  };

  it.each([["none is connected", null], ["another account is", OTHER]])("refuses: %s, so it asks first, and gives everything when the member says it's theirs", async (_, account) => {
    browser.account = account;
    await open();
    expect(asks()).toBe(ADDR);
    expect(given()).toEqual(NOTHING);
    await goOn();
    expect(asks()).toBeNull();
    expect(given()).toEqual(all(ADDR));
  });

  it("refuses: another wallet linked meanwhile is asked about again", async () => {
    browser.account = null;
    await open();
    await goOn();
    await open(OTHER);
    expect(asks()).toBe(OTHER);
    expect(given()).toEqual(NOTHING);
  });

  it("permits: connected here, or the BitCorn wallet, which no browser is connected to", async () => {
    await open();
    expect(given()).toEqual(all(ADDR));
    browser.account = null;
    await open(OTHER, { bitcornWallet: true });
    expect(asks()).toBeNull();
    expect(given()).toEqual(all(OTHER));
  });
});

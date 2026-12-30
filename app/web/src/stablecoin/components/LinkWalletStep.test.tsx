// guards: trust, consent-text
// catches: a wallet linked after the member backed out ("Keep this wallet", or
// leaving the page) because they answered MetaMask's signature request late; and a
// member told one thing about the signature before linking and another where they agree to it.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const ADDRESS = `0x${"a1".repeat(20)}`;
const stub = vi.hoisted(() => ({ sign: vi.fn(), register: vi.fn() }));

vi.mock("wagmi", () => {
  const connector = { id: "metaMaskSDK", type: "metaMask", name: "MetaMask", getAccounts: async () => [ADDRESS] };
  return {
    useAccount: () => ({ connector, isConnected: true }),
    useConfig: () => ({}),
    useConnect: () => ({ connectors: [connector], connectAsync: vi.fn() }),
    useDisconnect: () => ({ disconnectAsync: vi.fn() }),
    useSignMessage: () => ({ signMessageAsync: stub.sign }),
    useSwitchChain: () => ({ switchChainAsync: vi.fn() }),
  };
});
vi.mock("../wagmi", () => ({ DEFAULT_CHAIN: { id: 8453, name: "Base" } }));
vi.mock("../walletChain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../walletChain")>()),
  ensureWalletOnChain: async () => ({ kind: "on_chain" }),
}));
vi.mock("../client", () => ({
  stablecoinApi: { requestChallenge: async () => ({ message: "m", nonce: "n", expires_at: 0 }), registerWallet: stub.register },
}));

import LinkWalletStep from "./LinkWalletStep";

let host: HTMLDivElement;
let root: Root;
let signed: (signature: string) => void;
/** What each screen says of the message to sign: before linking, and beside the button that asks for the signature. */
let toldOfIt: (string | undefined)[];
const told = () => /You'll (sign|be asked to sign) [^]*?(money|nonce)\./.exec(host.textContent!)?.[0];
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const clickFirst = async () => { await act(async () => { host.querySelector("button")!.click(); }); await flush(); };

/** Up to MetaMask's open signature request. */
beforeEach(async () => {
  stub.register.mockReset().mockResolvedValue({});
  stub.sign.mockReset().mockReturnValue(new Promise((resolve) => { signed = resolve; }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root.render(<LinkWalletStep onLinked={() => {}} />); });
  toldOfIt = [told()];
  await clickFirst(); // Link MetaMask
  toldOfIt.push(told());
  await clickFirst(); // Yes, sign in MetaMask
  expect(stub.sign).toHaveBeenCalledTimes(1);
});
afterEach(() => host.remove());

it("permits: a signature given while the step is open links the wallet", async () => {
  await act(async () => { signed("0xsig"); });
  await flush();
  expect(stub.register).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

it("refuses: a signature given after the member backed out links nothing", async () => {
  await act(async () => root.unmount());
  signed("0xsig");
  await flush();
  expect(stub.register).not.toHaveBeenCalled();
});

it("the member agrees to the signature by the same words that they were told before", async () => {
  expect(toldOfIt[0]).toMatch(/node's ID.*wallet's address.*this page's address.*one-time code.*moves no money/);
  expect(toldOfIt[1]).toBe(toldOfIt[0]);
  await act(async () => root.unmount());
});

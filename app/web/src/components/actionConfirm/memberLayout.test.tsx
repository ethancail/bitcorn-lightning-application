// guards: consent-text, trust
// The member layout of the confirm dialog (member-first-run-ui slice 5,
// rulings (2) and (3); vault decisions/2026-11-23-member-first-run-ui-
// slice-5-rulings-dialogs-payment-window-earnings-warning.md): what the member
// is shown before they agree to move money.
//
//   Withdraw: the amount as dollars over sats; "What it costs: about $X (N
//     sats)"; "Details" with the fee limit and the 20% rule; "Goes to: Your
//     node's bitcoin wallet" and no address; the main button live only once
//     the amount is typed.
//   Top Up: the same, with the plain line "The fee is spent even if the top-up
//     doesn't finish." in place of "Can't be undone".
//
// Harness: react-dom/client createRoot inside act(), no Testing Library (the
// identifiers.guard.test.tsx idiom).

import { afterEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React, { useEffect } from "react";
import ActionConfirmModal, { useActionConfirm } from "./ActionConfirmModal";
import {
  summarizeLoopIn, summarizeLoopOut, summarizeOpenMemberChannel, type ActionSummary,
} from "./confirmAction";

const FRESH = { usd: 60_000, source: "coinbase", fetched_at: 1, age_ms: 0, state: "fresh" as const };
const NONE = { usd: null, source: "coinbase", fetched_at: null, age_ms: null, state: "none" as const };

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

function Harness({ summary, fail }: { summary: ActionSummary; fail?: boolean }) {
  const c = useActionConfirm();
  useEffect(() => { c.open(summary); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return React.createElement(ActionConfirmModal, {
    controller: c,
    onConfirm: async () => { if (fail) throw Object.assign(new Error("boom"), { status: 500 }); },
  });
}

async function open(summary: ActionSummary, fail = false): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(React.createElement(Harness, { summary, fail })); });
  const d = document.querySelector('[role="dialog"]') as HTMLElement | null;
  expect(d, "the dialog renders").not.toBeNull();
  return d!;
}

/** Each text node joined with a space, so neighbours don't glue ("…channel" +
 *  "Details" reading "channelDetails" would hide from a \b guard). */
function spaced(el: Element): string {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let n = w.nextNode(); n; n = w.nextNode()) parts.push(n.nodeValue ?? "");
  return parts.join(" ").replace(/\s+/g, " ").trim();
}
const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const button = (d: Element, label: string) => [...d.querySelectorAll("button")].find((b) => text(b) === label);

async function typeInto(d: Element, value: string) {
  const input = d.querySelector("#action-confirm-challenge") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const WITHDRAW = () => summarizeLoopOut({ amountSats: 300_000, feeSats: 1_500, authorizedMaxSats: 9_000, rate: FRESH });
const TOP_UP = () => summarizeLoopIn({ amountSats: 250_000, feeSats: 1_200, authorizedMaxSats: 3_400, rate: FRESH });

describe("slice 5 (2): Withdraw's confirm dialog", () => {
  it("the amount is dollars over sats", async () => {
    const d = await open(WITHDRAW());
    const lines = [...d.querySelectorAll(".action-confirm-amount [data-line]")].map((l) => `${l.getAttribute("data-line")}:${l.textContent}`);
    expect(lines).toEqual(["usd:$180.00", "sats:300,000 sats"]);
  });

  it("one 'What it costs' line, about $X (N sats), from the estimate", async () => {
    const d = await open(WITHDRAW());
    const costs = [...d.querySelectorAll(".action-confirm-line")].map(text).filter((t) => t.startsWith("What it costs"));
    expect(costs).toEqual(["What it costs: about $0.90 (1,500 sats)"]);
  });

  it("'Goes to: Your node's bitcoin wallet', and no address or wrong-address sentence anywhere", async () => {
    const d = await open(WITHDRAW());
    const all = spaced(d);
    expect(all).toContain("Goes to: Your node's bitcoin wallet");
    expect(all).not.toMatch(/address/i);
    expect(d.querySelector(".ident")).toBeNull();
  });

  it("Details holds the fee limit and the 20% rule", async () => {
    const d = await open(WITHDRAW());
    const details = d.querySelector("details.action-confirm-details") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    const inside = spaced(details);
    expect(inside).toContain("Most you allow in fees $5.40 (9,000 sats)");
    expect(inside).toContain("Once the withdrawal starts, the Bitcoin network fee follows the market, capped at 20% of the amount.");
  });

  it("the main button turns on only when the amount is typed", async () => {
    const d = await open(WITHDRAW());
    const main = button(d, "Withdraw")!;
    expect(main, "the main button renders").toBeDefined();
    expect(main.disabled).toBe(true);
    await typeInto(d, "300,000");
    expect(main.disabled).toBe(false);
  });

  it("with no price: sats alone, and the cost in sats", async () => {
    const d = await open(summarizeLoopOut({ amountSats: 300_000, feeSats: 1_500, authorizedMaxSats: 9_000, rate: NONE }));
    expect([...d.querySelectorAll(".action-confirm-amount [data-line]")].map((l) => l.getAttribute("data-line"))).toEqual(["sats"]);
    expect(spaced(d)).toContain("What it costs: about 1,500 sats");
    expect(spaced(d)).toContain("Most you allow in fees 9,000 sats");
  });
});

describe("slice 5 (3): Top Up's confirm dialog", () => {
  it("the amount, the cost, and the plain fee line instead of 'Can't be undone'", async () => {
    const d = await open(TOP_UP());
    expect([...d.querySelectorAll(".action-confirm-amount [data-line]")].map((l) => l.textContent)).toEqual(["$150.00", "250,000 sats"]);
    expect(spaced(d)).toContain("What it costs: about $0.72 (1,200 sats)");
    const final = d.querySelector(".action-confirm-final");
    expect(text(final)).toBe("The fee is spent even if the top-up doesn't finish.");
    expect(spaced(d)).not.toContain("Can't be undone");
    const details = d.querySelector("details.action-confirm-details") as HTMLDetailsElement;
    expect(spaced(details)).toContain("Most you allow in fees $2.04 (3,400 sats)");
  });
});

const CONNECT = () => summarizeOpenMemberChannel({
  capacitySats: 1_000_000, partnerSocket: "203.0.113.5:9735", fee: { label: "Economy", rate: 1 }, feeSats: 155, rate: FRESH,
});

describe("slice 5 (4): the member open-channel dialog, option C", () => {
  it("the size as dollars over sats; the network fee as 'What it costs'", async () => {
    const d = await open(CONNECT());
    expect([...d.querySelectorAll(".action-confirm-amount [data-line]")].map((l) => l.textContent)).toEqual(["$600.00", "1,000,000 sats"]);
    expect(spaced(d)).toContain("What it costs: about $0.09 (155 sats)");
  });

  it("the Speed row is KEPT, visible, outside Details", async () => {
    const d = await open(CONNECT());
    const speed = [...d.querySelectorAll("dt")].find((t) => t.textContent === "Speed");
    expect(speed?.nextElementSibling?.textContent).toBe("Economy (about 1 sat/vB)");
    expect(speed!.closest("details")).toBeNull();
  });

  it("the plain line, no 'Can't be undone'; the address under Details", async () => {
    const d = await open(CONNECT());
    expect(text(d.querySelector(".action-confirm-final"))).toBe("The network fee is spent even if you close the connection later.");
    const details = d.querySelector("details.action-confirm-details") as HTMLDetailsElement;
    const addr = [...details.querySelectorAll("dt")].find((t) => t.textContent === "Address")?.nextElementSibling;
    expect(addr?.textContent).toBe("203.0.113.5:9735");
  });
});

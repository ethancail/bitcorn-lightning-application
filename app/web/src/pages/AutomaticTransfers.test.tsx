// guards: consent-text, money, trust
// The Automatic transfers page (R48, R50, R51; built under R59 [RELAYED —
// drive-mode arc chat, 2026-11-12]):
//   R59(5) no string claims transfers happen
//   R51    the minimum: the sentence names what the connection holds and what
//          the answer needs; "Move sooner" below its size is disabled
//   R21(2) …unless it is the member's current strategy
//   R59(6) the choice is committed ONLY by Save, which sends only what changed;
//          a failed save says so, with the server's reason, and Save stays
//   a failed settings read is an error, never the defaults
//   R48    the fee limit the member set, per role
//   where the money goes, or comes from
// Rate $100,000/BTC, so 1,000 sats = $1.00.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getExchangeRate: vi.fn(),
  getTransferSettings: vi.fn(),
  patchTransferSettings: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    api: { ...(actual as any).api, getExchangeRate: stub.getExchangeRate },
    transfersApi: { getTransferSettings: stub.getTransferSettings, patchTransferSettings: stub.patchTransferSettings },
  };
});

import AutomaticTransfers from "./AutomaticTransfers";

const b = (sats: number) => ({ sats, F: 0, S_min: 0, K: 0, Q: 0, H: 0, C: 0, r: 0.01 });

type Opts = { role?: string; strategy?: string; cap?: number | null; save?: number | null; open?: number | null; fee?: number; active?: boolean };

function settings(o: Opts = {}) {
  const role = o.role ?? "farmer";
  const fee = o.fee ?? (role === "merchant" ? 500 : 300);
  const values = { strategy: o.strategy ?? "save", fee_limit_usd_cents: fee, daily_fee_budget_usd_cents: 1_000, max_moved_per_day_usd_cents: 50_000 };
  return {
    settings: values,
    stored: { strategy: null, fee_limit_usd_cents: null, daily_fee_budget_usd_cents: null, max_moved_per_day_usd_cents: null, updated_at: null },
    defaults: { ...values, strategy: "save" },
    floors_usd_cents: { farmer: { save: 7_000, open: 14_000 }, merchant: { save: 20_000, open: 40_000 } },
    day_boundary_tz: "America/Chicago",
    member: {
      role,
      capacity_sats: o.cap === undefined ? 1_000_000 : o.cap,
      hub_active: o.active ?? true,
      save: o.save === null ? null : b(o.save ?? 406_055),
      open: o.open === null ? null : b(o.open ?? 499_002),
    },
  };
}

const FRESH = { usd: 100_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getExchangeRate.mockResolvedValue(FRESH);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

/** A fresh page each time: a second mount in one test starts from scratch. */
async function mount(s: ReturnType<typeof settings>) {
  stub.getTransferSettings.mockResolvedValue(s);
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(AutomaticTransfers))); });
  await flush();
}

const text = () => (host.textContent ?? "").replace(/\s+/g, " ");
const radio = (v: string) => host.querySelector(`input[type="radio"][value="${v}"]`) as HTMLInputElement;
const card = (v: string) => radio(v).closest("label")!;
const buttons = () => [...host.querySelectorAll("button")];
const button = (name: RegExp | string) => buttons().find((x) => (typeof name === "string" ? x.textContent === name : name.test(x.textContent ?? "")));
const saveButton = () => button("Save") ?? button("Saving…");
const field = (label: string) => {
  const l = [...host.querySelectorAll("label")].find((x) => x.textContent === label);
  return l ? (document.getElementById(l.htmlFor) as HTMLInputElement | null) : null;
};
const tooSmall = () => [...host.querySelectorAll(".radio-card-meta")].filter((m) => /too small/.test(m.textContent ?? ""));

async function choose(key: string) {
  await act(async () => { radio(key).click(); });
}
async function click(el: Element | undefined) {
  await act(async () => { (el as HTMLElement).click(); });
}
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("nothing claims transfers happen (R59(5))", () => {
  for (const role of ["farmer", "merchant"]) {
    it(`${role}: no 'Turn on', 'will move' or 'are on', with everything open`, async () => {
      await mount(settings({ role }));
      await click(button(/How this works/));
      await click(button(/Change limits/));
      expect(text()).not.toMatch(/turn on|will move|are on\b|is on\b/i);
      expect(buttons().some((x) => /turn on/i.test(x.textContent ?? ""))).toBe(false);
    });
  }
});

describe("the minimum: one sentence, where it blocks (R51; R21(2))", () => {
  it("(a) big enough: no sentence, both answers open", async () => {
    await mount(settings({ cap: 1_000_000 }));
    expect(tooSmall()).toEqual([]);
    expect(radio("open").disabled).toBe(false);
  });

  it("(b) below Wait for low fees' size: the sentence sits in the chosen card; Move sooner is disabled", async () => {
    await mount(settings({ cap: 350_000 }));
    const s = tooSmall();
    expect(s.length).toBe(1);
    expect(card("save").contains(s[0])).toBe(true);
    expect(s[0].textContent).toBe("Your connection is too small for this yet: it holds $350.00, and this needs $406.06.");
    expect(radio("open").disabled).toBe(true);
  });

  it("(c) Move sooner unavailable: disabled, and its card carries the sentence", async () => {
    await mount(settings({ cap: 450_000 }));
    const s = tooSmall();
    expect(s.length).toBe(1);
    expect(card("open").contains(s[0])).toBe(true);
    expect(s[0].textContent).toBe("Your connection is too small for this yet: it holds $450.00, and this needs $499.00.");
    expect(radio("open").disabled).toBe(true);
  });

  it("R21(2): Move sooner below its size stays choosable when it is the member's current strategy", async () => {
    await mount(settings({ strategy: "open", cap: 450_000 }));
    expect(radio("open").disabled).toBe(false);
    expect(radio("open").checked).toBe(true);
    const s = tooSmall();
    expect(s.length).toBe(1);
    expect(card("open").contains(s[0])).toBe(true);
    expect(s[0].textContent).toContain("this needs $499.00");
  });
});

describe("Save: one, only when something changed (R51; R59(6))", () => {
  it("the choice is committed ONLY by Save: choosing sends nothing", async () => {
    await mount(settings());
    await choose("open");
    expect(stub.patchTransferSettings).not.toHaveBeenCalled();
  });

  it("Save sends only what changed, holds the choice while saving, then says 'Saved.'", async () => {
    await mount(settings());
    let resolve!: (v: unknown) => void;
    stub.patchTransferSettings.mockReturnValue(new Promise((r) => (resolve = r)));
    await choose("open");
    await click(saveButton());
    expect(stub.patchTransferSettings).toHaveBeenCalledWith({ strategy: "open" });
    expect(radio("save").disabled, "the choice is held while saving").toBe(true);
    await act(async () => { resolve(settings({ strategy: "open" })); });
    await flush();
    expect(host.querySelector('[data-testid="save-msg"]')?.textContent).toBe("Saved.");
    expect(saveButton()).toBeUndefined();
  });

  // Ethan's W5 ruling (5), 2026-12-11: restored from 2fc33b6.
  it("a failed save: 'Couldn't save: {details}.', and Save stays", async () => {
    await mount(settings());
    stub.patchTransferSettings.mockRejectedValue(Object.assign(new Error("400"), { body: { details: ["fee_limit_usd_cents must be a positive whole number of cents"] } }));
    await click(button(/Change limits/));
    await type(field("Most you'll pay per transfer")!, "0");
    await click(saveButton());
    await flush();
    expect(host.querySelector('[data-testid="save-msg"]')?.textContent).toBe("Couldn't save: fee_limit_usd_cents must be a positive whole number of cents.");
    expect(saveButton()?.textContent).toBe("Save");
  });
});

describe("the fee limits (R48)", () => {
  it("farmer: the fee limit, $3 per transfer", async () => {
    await mount(settings());
    expect(host.querySelector('[data-testid="limits-summary"]')?.textContent).toBe("Most you'll pay per transfer: $3");
  });

  it("merchant: $5, per top-up, and 'Most added per day'", async () => {
    await mount(settings({ role: "merchant", save: 370_605, open: 636_167 }));
    expect(host.querySelector('[data-testid="limits-summary"]')?.textContent).toBe("Most you'll pay per top-up: $5");
    await click(button(/Change limits/));
    expect(field("Most you'll pay per top-up")!.value).toBe("5.00");
    expect(field("Most added per day")).not.toBeNull();
  });
});

// Ethan's W5 ruling (6), 2026-12-11: restored from 2fc33b6, and made
// two-sided: a failed read must not show the default strategy or limits as
// if they were the member's.
describe("a failed settings read", () => {
  it("is an error, not the defaults: no answers, no limits, no Save", async () => {
    stub.getTransferSettings.mockRejectedValue(new Error("Request failed"));
    await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(AutomaticTransfers))); });
    await flush();
    expect(text()).toContain("Couldn't load your settings: Request failed.");
    expect(host.querySelector('input[type="radio"]')).toBeNull();
    expect(host.querySelector('[data-testid="limits-summary"]')).toBeNull();
    expect(saveButton()).toBeUndefined();
  });
});

describe("where it goes", () => {
  it("farmer: 'Where it goes: Your node's wallet'; merchant: 'Where it comes from: …'", async () => {
    await mount(settings());
    expect(host.querySelector('[data-testid="where"]')?.textContent).toBe("Where it goes: Your node's wallet");
    await mount(settings({ role: "merchant" }));
    expect(host.querySelector('[data-testid="where"]')?.textContent).toBe("Where it comes from: Your node's wallet");
  });
});

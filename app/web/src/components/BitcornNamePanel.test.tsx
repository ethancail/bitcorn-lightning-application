// guards: consent-text
// BitcornNamePanel — the visibility line: who sees the name a member saves; and
// "Saved", which stands only for a name that was saved and BitCorn didn't refuse.
//
// Spec: bitcorn-research specs/2026-09-25-member-name-signed-transport-spec.md
// §12 P12. The line is what the member agrees to when saving the name: it is
// shared with BitCorn and never published to the Lightning network, while the
// public alias below is.
//
// ⚠ COPY IS ACCEPTED (Ethan, 2026-09-28) and hardcoded here, not imported —
// a test that imports the constant it asserts cannot detect a copy change.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const VISIBILITY_LINE =
  "Shared with BitCorn — never published to the Lightning network. Your public alias, below, is published."; // ACCEPTED — Ethan, 2026-09-28
const OLD_VISIBILITY_LINE_WORD = "Saved on this node only";

const stub = vi.hoisted(() => ({
  getBitcornName: vi.fn(),
  setBitcornName: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import BitcornNamePanel from "./BitcornNamePanel";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getBitcornName.mockResolvedValue({ bitcorn_name: "Green Acres", bitcorn_name_set_at: 1, treasury_name_status: null });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function save(name: string): Promise<void> {
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("button")!.click(); });
  await flush();
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
};

async function render(): Promise<void> {
  await act(async () => { root.render(React.createElement(BitcornNamePanel)); });
  await flush();
}

describe("P12 — the visibility line is pinned", () => {
  it("says the name is shared with BitCorn, and the old 'on this node only' wording is gone", async () => {
    await render();
    expect(host.textContent).toContain(VISIBILITY_LINE);
    expect(host.textContent).not.toContain(OLD_VISIBILITY_LINE_WORD);
  });
});

describe("\"Saved\"", () => {
  const NAME = "Smith & Sons, Inc. (Grain/Feed)";
  const saved = () => host.querySelector("[role=status]")?.textContent ?? null;

  it("follows a save, and goes when BitCorn refuses the name", async () => {
    vi.useFakeTimers();
    try {
      await render();
      expect(saved()).toBeNull();
      stub.setBitcornName.mockResolvedValue({ bitcorn_name: NAME, bitcorn_name_set_at: 2 });
      stub.getBitcornName.mockResolvedValue({ bitcorn_name: NAME, bitcorn_name_set_at: 2, treasury_name_status: null });
      await save(NAME);
      expect(stub.setBitcornName).toHaveBeenCalledWith(NAME);
      expect(saved()).toBe("Saved");

      stub.getBitcornName.mockResolvedValue({ bitcorn_name: NAME, bitcorn_name_set_at: 2, treasury_name_status: "rejected" });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(saved()).toBeNull();
      expect(host.textContent).toContain("BitCorn couldn't accept this name.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not follow a failed save", async () => {
    await render();
    stub.setBitcornName.mockRejectedValue(new Error("offline"));
    await save(NAME);
    expect(saved()).toBeNull();
  });
});

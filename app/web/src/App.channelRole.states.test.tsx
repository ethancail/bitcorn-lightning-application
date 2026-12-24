// guards: trust
// Settings' Channel Role panel (member-first-run-ui slice 1, ruled 2026-11-13):
// the role is a declaration the member makes, so it is written only by an
// explicit Save. Choosing a role changes the draft alone; Save sends the chosen
// role and fires "bitcorn:role-changed" once; Clear sends "unknown".
//
// app-test-cull W1 (2026-12-09): the render-state snapshots, the fieldset's
// accessible name, the pending-disabled state and the carried swallowed-error
// pins were cut; the three write checks stay.
//
// Harness: the REAL App, member shell; RailScope mocked by the pass-through pattern.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import App from "./App";

vi.hoisted(() => {
  localStorage.setItem("bitcorn_theme", "dark");
});

const never = () => new Promise<never>(() => {});

const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getBitcornName: vi.fn(),
  getProfileAlias: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getAutoPayConfig: vi.fn(),
  getAutoBuyAlertBadge: vi.fn(),
  getDaybreakEdition: vi.fn(),
  setChannelRole: vi.fn(),
}));

vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

vi.mock("./stablecoin/RailScope", () => ({
  RailScope: ({ children }: { children: React.ReactNode }) => children,
}));

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let roleChangedEvents = 0;
const onRoleChanged = () => { roleChangedEvents += 1; };

const LOOP = { loopDaemonRunning: false, loopOutAvailable: false, loopInAvailable: false, loopOutTerms: null, loopInTerms: null };

const statusWithRole = (channelRole: "merchant" | "farmer" | "unknown") => ({
  channelRole,
  classification: null,
  recommendation: null,
  loopAvailability: LOOP,
});

/** The Channel Role panel, found by its title. */
function panel(): Element | undefined {
  return [...host!.querySelectorAll(".panel")].find(
    (p) => p.querySelector(".panel-title")?.textContent === "◈Channel Role",
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  roleChangedEvents = 0;
  window.addEventListener("bitcorn:role-changed", onRoleChanged);
  localStorage.removeItem("bitcorn_setup_done");
  stub.getNode.mockResolvedValue({ node_role: "node", alias: "lnd-alias", pubkey: "02" + "a".repeat(64), synced_to_chain: true });
  stub.getBitcornName.mockResolvedValue({ bitcorn_name: null, bitcorn_name_set_at: null });
  stub.getProfileAlias.mockImplementation(never);
  stub.getSubscriptionStatus.mockImplementation(never);
  stub.getAutoPayConfig.mockImplementation(never);
  stub.getAutoBuyAlertBadge.mockResolvedValue({ active_count: 0, highest_severity: null });
  stub.getDaybreakEdition.mockResolvedValue({ state: "unavailable" });
  stub.getMemberLiquidityStatus.mockResolvedValue(statusWithRole("unknown"));
  stub.setChannelRole.mockImplementation(never);
});

afterEach(async () => {
  window.removeEventListener("bitcorn:role-changed", onRoleChanged);
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function renderSettings() {
  window.history.pushState({}, "", "/settings");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(React.createElement(App)); });
  await settle();
}

const panelButton = (text: string) =>
  [...(panel()?.querySelectorAll("button") ?? [])].find((b) => (b.textContent ?? "").includes(text)) as HTMLButtonElement | undefined;

/** A role's card (the label around its radio), by the role's label text. */
const roleOption = (label: string) =>
  [...(panel()?.querySelectorAll<HTMLElement>("label.choice-option") ?? [])]
    .find((o) => o.querySelector(".choice-label")?.textContent === label);
const roleRadio = (label: string) => roleOption(label)?.querySelector("input") as HTMLInputElement | undefined;

async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}

describe("ChannelRolePanel — save", () => {
  it("choosing a role alone never saves; Save role is off until the choice differs", async () => {
    stub.getMemberLiquidityStatus.mockResolvedValue(statusWithRole("merchant"));
    await renderSettings();
    expect(panelButton("Save role")!.disabled).toBe(true);
    await click(roleOption("Farmer")!);
    expect(roleRadio("Farmer")!.checked).toBe(true);
    expect(stub.setChannelRole).not.toHaveBeenCalled();
    expect(roleChangedEvents).toBe(0);
    expect(panelButton("Save role")!.disabled).toBe(false);
  });

  it("save succeeds → the chosen role is sent and role-changed fires once", async () => {
    stub.setChannelRole.mockResolvedValue(undefined);
    await renderSettings();
    await click(roleOption("Farmer")!);
    await click(panelButton("Save role")!);
    expect(stub.setChannelRole).toHaveBeenCalledWith("farmer");
    expect(roleChangedEvents).toBe(1);
    expect(panel()!.querySelector('[role="alert"]')).toBeNull();
  });

  // Catches: a save that failed looking like one that worked (e6f874641c). The test above is the permit case.
  it("save fails → the panel says so, keeps the choice, and announces no change", async () => {
    stub.setChannelRole.mockRejectedValue(new Error("offline"));
    await renderSettings();
    await click(roleOption("Farmer")!);
    await click(panelButton("Save role")!);
    expect(panel()!.querySelector('[role="alert"]')).not.toBeNull();
    expect(roleRadio("Farmer")!.checked).toBe(true);
    expect(panelButton("Save role")!.disabled).toBe(false);
    expect(roleChangedEvents).toBe(0);
  });

  it("Clear role selection → setChannelRole(\"unknown\")", async () => {
    stub.getMemberLiquidityStatus.mockResolvedValue(statusWithRole("merchant"));
    stub.setChannelRole.mockResolvedValue(undefined);
    await renderSettings();
    await click(panelButton("Clear role selection")!);
    expect(stub.setChannelRole).toHaveBeenCalledWith("unknown");
  });
});

// guards: consent-text
// ProfilePanel (the public-alias panel): its disclosure that the alias a
// member saves "is announced to the public Lightning network" — what saving
// the alias publishes (spec 2026-09-23-member-name-prompt §7.4).
//
// Harness: react-dom/client createRoot inside act(), no Testing Library — the
// repo's established approach (vitest.config.ts header).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const stub = vi.hoisted(() => ({
  getProfileAlias: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import ProfilePanel from "./ProfilePanel";

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.clearAllMocks();
  stub.getProfileAlias.mockResolvedValue({
    alias: null,
    alias_set_at: null,
    alias_applied_at: null,
    pubkey: "03" + "a".repeat(64),
    default_alias: "03aaaaaaaaaaaaaaaaaa",
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(ProfilePanel)); });
  for (let i = 0; i < 3; i++) {
    await act(async () => { await Promise.resolve(); });
  }
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("ProfilePanel copy", () => {
  it("the announcement sentence is present (paired positive)", () => {
    expect(host.textContent).toContain("is announced to the public Lightning network");
  });
});

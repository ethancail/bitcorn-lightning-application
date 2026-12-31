// guards: integrity, logic
// catches: a note the owner emptied that comes back ("Owes $300" after they paid), and a
// Save that failed without a word, so the owner believes it was kept.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({ getContacts: vi.fn(), getNode: vi.fn(), updateContact: vi.fn() }));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import Contacts from "./Contacts";

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  stub.updateContact.mockReset();
  stub.getNode.mockResolvedValue({ node_role: "external" });
  stub.getContacts.mockResolvedValue([
    { id: 1, pubkey: "03" + "cd".repeat(32), name: "Smith Farm", notes: "Owes $300", tags: [], source: "manual", created_at: 0, updated_at: 0, channels: [] },
  ]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Contacts))); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const press = (text: string) =>
  act(async () => { Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text)!.click(); });
const note = () => host.querySelector('textarea[aria-label="Notes"]') as HTMLTextAreaElement | null;
async function emptyTheNoteAndSave() {
  await press("edit");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note(), "");
    note()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Save");
}

it("an emptied note is sent as empty", async () => {
  stub.updateContact.mockResolvedValue({ ok: true });
  await emptyTheNoteAndSave();
  expect(stub.updateContact.mock.calls[0][1]).toHaveProperty("notes", "");
  expect(note()).toBeNull();
});

it("a Save that fails says so, keeps what was typed, and the next edit starts without it", async () => {
  stub.updateContact.mockRejectedValue(new Error("503"));
  await emptyTheNoteAndSave();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(note()!.value).toBe("");
  await press("Cancel");
  await press("edit");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

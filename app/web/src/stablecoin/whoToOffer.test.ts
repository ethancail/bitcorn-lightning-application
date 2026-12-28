// guards: trust
// Catches: somebody who only ever sent the member a tiny payment, from an address
// made to look like a seller's, being offered as someone to pay; and a member's own
// Coinbase account offered among the people they pay.

import { expect, it } from "vitest";
import { paidPeople, whoToOffer } from "./payments";
import type { SettlementRow } from "./client";

const row = (block_number: number, direction: "sent" | "received", other: string) =>
  ({ block_number, log_index: 0, direction, recipient_address: direction === "sent" ? other : "0xme", sender_address: direction === "sent" ? "0xme" : other, amount_units_raw: "5000000", fee_units_raw: "12500" }) as SettlementRow;
const people = paidPeople([row(1, "sent", "0xdave"), row(2, "sent", "0xseed"), row(3, "received", "0xstranger"), row(4, "received", "0xneighbor")]);
const names = [
  { address: "0xdave", name: "Dave's Elevator", place: false }, { address: "0xneighbor", name: "Neighbor", place: false }, { address: "0xcoinbase", name: "My Coinbase account", place: true },
];

it("offers whoever the member paid or named, the latest paid first, and never one who only paid them", () => {
  expect(whoToOffer(false, names, people).map((c) => [c.address, c.name])).toEqual([["0xseed", null], ["0xdave", "Dave's Elevator"], ["0xneighbor", "Neighbor"]]);
});

it("offers only the member's own places for money moved out", () => {
  expect(whoToOffer(true, names, people).map((c) => c.address)).toEqual(["0xcoinbase"]);
});

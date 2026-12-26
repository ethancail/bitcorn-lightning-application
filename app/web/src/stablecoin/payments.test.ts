// guards: money, trust, logic
// catches: a look-alike address that paid the member offered as someone they paid;
// "1,85" sent as 185; a new member shown the wrong next step.

import { describe, expect, it } from "vitest";
import type { SettlementRow } from "./client";
import { parseUsdcAmount, withoutThousandsCommas } from "./contract";
import { nextStartStep, paidPeople } from "./payments";

const SELLER = "0x" + "c2".repeat(20);
const STRANGER = "0x" + "d3".repeat(20);
const ME = "0x" + "a1".repeat(20);

function row(direction: "sent" | "received", other: string, block: number, units: string): SettlementRow {
  return {
    block_number: block, tx_hash: "0x" + String(block).padStart(64, "0"), log_index: 0,
    sender_address: direction === "sent" ? ME : other,
    recipient_address: direction === "sent" ? other : ME,
    amount_units_raw: units, fee_units_raw: "0", amount_human: "", fee_human: "",
    trade_ref: "", settled_at: 0, discovered_at: 0, direction,
  };
}

describe("people this wallet has paid", () => {
  it("permits: someone paid twice, with the latest amount, whatever the rows' order", () => {
    const rows = [row("sent", SELLER, 5, "100"), row("sent", SELLER.toUpperCase().replace("0X", "0x"), 9, "250")];
    expect(paidPeople(rows)).toEqual([{ address: SELLER, times: 2, lastUnits: 250n, lastBlock: 9 }]);
  });

  it("refuses: someone who only paid the member", () => {
    expect(paidPeople([row("received", STRANGER, 7, "1")])).toEqual([]);
  });
});

describe("an amount typed with commas", () => {
  it.each([["1,850.00", 1_850_000_000n], ["1,234,567.5", 1_234_567_500_000n], ["1850", 1_850_000_000n]])(
    "permits: %s", (typed, units) => expect(parseUsdcAmount(withoutThousandsCommas(typed))).toBe(units),
  );
  it.each(["1,85", "1850,00", "1,8500", "1.850,00"])("refuses: %s", (typed) => {
    expect(parseUsdcAmount(withoutThousandsCommas(typed))).toBeNull();
  });
});

describe("what a new member does next", () => {
  const base = { hasWallet: true, payments: 0, balanceUnits: 0n, awaitingFirstSync: false };
  it.each([
    ["no wallet yet", { hasWallet: false, balanceUnits: null }, "link"],
    ["a wallet with nothing in it", {}, "add"],
    ["just linked, balance not read yet", { balanceUnits: null, awaitingFirstSync: true }, "add"],
    ["USDC but no payments", { balanceUnits: 1n }, null],
    ["payments but nothing left", { payments: 3 }, null],
    ["a balance that can't be read", { balanceUnits: null }, null],
    ["payments not loaded", { payments: null }, null],
  ] as const)("%s", (_name, over, step) => {
    expect(nextStartStep({ ...base, ...over })).toBe(step);
  });
});

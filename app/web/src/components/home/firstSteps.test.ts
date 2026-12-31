// guards: logic, trust
// catches: "done" said of something that wasn't read, the card gone before it is all done, or back after it was;
// and being told to buy with enough in the wallet, only because the fee isn't known
import { describe, expect, it } from "vitest";
import { startCard, startOf, type StartFacts } from "./firstSteps";

const wallet = { confirmed: 0, pending: 0, everArrived: false };
const FIRST: StartFacts = { synced: false, wallet, price: 50_000, needed: 50_286, membership: "unpaid" };
const DONE: StartFacts = { synced: true, wallet: { ...wallet, everArrived: true }, price: 50_000, needed: null, membership: "paid" };

describe("startOf", () => {
  it("nothing that couldn't be read is done", () => {
    expect(startOf({ synced: null, wallet: null, price: null, needed: null, membership: null })).toEqual({ sync: "unknown", buy: "unknown", pay: "unknown", allDone: false });
  });
  it("bought: only when it covers the membership and its fee", () => {
    const buy = (w: Partial<typeof wallet>) => startOf({ ...FIRST, wallet: { ...wallet, ...w } }).buy;
    expect(buy({ confirmed: 50_000 })).toBe("next");
    expect(buy({ pending: 60_000 })).toBe("underWay");
    expect(buy({ confirmed: 50_286 })).toBe("done");
  });
  it("the fee isn't known: with the price in the wallet, neither bought nor to buy; with less, to buy", () => {
    const buy = (confirmed: number, price: number | null = 50_000) => startOf({ ...FIRST, price, needed: null, wallet: { ...wallet, confirmed } }).buy;
    expect(buy(200_000)).toBe("unknown");
    expect(buy(49_999)).toBe("next");
    expect(buy(200_000, null)).toBe("next");
  });
  it("paid from elsewhere: buying wasn't needed, and a wallet emptied by the payment did buy", () => {
    expect(startOf({ ...DONE, wallet }).buy).toBe("skipped");
    expect(startOf(DONE)).toEqual({ sync: "done", buy: "done", pay: "done", allDone: true });
  });
  it("a payment on its way is not paid", () => {
    expect(startOf({ ...DONE, membership: "onItsWay" })).toMatchObject({ pay: "underWay", allDone: false });
  });
});

describe("startCard", () => {
  const card = (facts: StartFacts, memory: "open" | "over" | null, nodeEverRead: boolean | null = true) =>
    startCard({ start: startOf(facts), membership: facts.membership, nodeEverRead, memory });
  it("stays until it was seen with everything done, then goes for good", () => {
    expect(card(FIRST, null)).toEqual({ show: true, memory: "open" });
    expect(card({ ...DONE, synced: false }, "open")).toEqual({ show: true, memory: "open" });
    expect(card(DONE, "open")).toEqual({ show: true, memory: "over" });
    expect(card(DONE, "over").show).toBe(false);
  });
  it("a member from before the card, or one whose membership lapsed, doesn't get it", () => {
    expect(card(DONE, null).show).toBe(false);
    expect(card({ ...DONE, membership: "lapsed" }, "open").show).toBe(false);
  });
  it("an unread membership says nothing, but a node that was never read is a new one", () => {
    expect(card({ ...DONE, membership: null }, null).show).toBeNull();
    expect(card({ ...DONE, membership: null }, null, false).show).toBe(true);
  });
});

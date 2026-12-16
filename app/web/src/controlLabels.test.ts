// guards: consent-text
// Control labels, narrowed (app-test-cull ruling 10, 2026-12-09): every money
// and consent control in app/web/src has an accessible name — a non-empty
// aria-label, aria-labelledby, a <label htmlFor> pointing at its id, or an
// enclosing <label>. A member using a screen reader must be told which field
// takes the amount, the fee, the typed confirmation or the agreement. Other
// controls (search boxes, filters, appearance) are out of scope.
//
// A SOURCE SCAN, deliberately: most of these controls sit behind API state that
// a render test would have to stub page by page. Each control is found in its
// file by its value binding, not its label, so removing a label fails the
// naming check, and moving or renaming a control fails the "found exactly once"
// check until the list below is updated.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = __dirname;

/** The money and consent controls: file, a marker unique to its opening tag, and what it takes. */
const CONTROLS: Array<{ file: string; marker: string; what: string }> = [
  { file: "App.tsx", marker: "onValueChange(id", what: "treasury capital policy figure" },
  { file: "App.tsx", marker: "value={closeTyped}", what: "close-channel type-to-confirm" },
  { file: "App.tsx", marker: "value={capacity > 0", what: "treasury open-channel capacity" },
  { file: "components/AutoPaySection.tsx", marker: "auto.toggle(", what: "auto-pay switch" },
  { file: "components/Choice.tsx", marker: 'className="choice-input"', what: "fee option radio" },
  { file: "components/OptionCards.tsx", marker: "checked={allowOnce}", what: "allow a fee over the limit once" },
  { file: "components/actionConfirm/ActionConfirmModal.tsx", marker: "value={typed}", what: "type-to-confirm" },
  { file: "components/autoBuy/StrategyTab.tsx", marker: "value={baseUnit}", what: "Auto-Buy amount" },
  { file: "components/firstRun/ConnectToHub.tsx", marker: "s.setCapacityFromInput(", what: "hub channel size" },
  { file: "components/BitcornNamePanel.tsx", marker: 'className="identity-input"', what: "Bitcorn name to publish" },
  { file: "components/ProfilePanel.tsx", marker: 'className="identity-input"', what: "public alias to publish" },
  { file: "pages/AutomaticTransfers.tsx", marker: 'inputMode="decimal"', what: "transfer fee and volume limits" },
  { file: "pages/Payments.tsx", marker: "value={sats > 0", what: "amount to receive" },
  { file: "pages/Payments.tsx", marker: "value={bolt11}", what: "payment request to pay" },
  { file: "pages/RefillChannel.tsx", marker: "value={amount > 0", what: "top-up amount" },
  { file: "pages/SwapOperations.tsx", marker: "value={value > 0", what: "swap amount" },
  { file: "pages/SwapOperations.tsx", marker: "value={destinationAddress}", what: "swap destination address" },
  { file: "pages/SwapOperations.tsx", marker: "checked={destVerified}", what: "destination address verified" },
  { file: "pages/SwapOperations.tsx", marker: "value={typedAmount}", what: "swap type-to-confirm amount" },
  { file: "pages/WithdrawBitcoin.tsx", marker: "value={amount > 0", what: "withdrawal amount" },
  { file: "pages/WithdrawBitcoin.tsx", marker: "checked={allowOnce}", what: "allow a fee over the limit once" },
  { file: "pages/Wizard.tsx", marker: "feeRatePpm:", what: "base fee rate" },
  { file: "pages/Wizard.tsx", marker: "value={data[f.key]}", what: "capital policy guardrail" },
  { file: "stablecoin/components/SettlementForm.tsx", marker: "value={recipient}", what: "settlement recipient" },
  { file: "stablecoin/components/SettlementForm.tsx", marker: "value={amount}", what: "settlement amount" },
];

/** The attribute text of a JSX opening tag starting at `from`: up to the first
 *  `>` at brace depth 0 that is not the `>` of an arrow `=>`. */
function openingTag(src: string, from: number): string {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0 && src[i - 1] !== "=") return src.slice(from, i + 1);
  }
  throw new Error(`unterminated tag at ${from}`);
}

type Site = { line: number; tag: string; named: boolean };

/** Every <input>, <select> or <textarea> in `src` whose opening tag contains `marker`. */
function sitesOf(src: string, marker: string): Site[] {
  const htmlFor = new Set([...src.matchAll(/htmlFor=["{]`?"?([\w-]+)/g)].map((m) => m[1]));
  const out: Site[] = [];
  for (const m of src.matchAll(/<(input|select|textarea)\b/g)) {
    const tag = openingTag(src, m.index!);
    if (!tag.includes(marker)) continue;
    const before = src.slice(0, m.index);
    const id = /\bid=["{]"?([\w-]+)/.exec(tag)?.[1];
    const named =
      /\baria-label(ledby)?=(?!""|\{""\}|\{''\})/.test(tag) ||
      (id !== undefined && htmlFor.has(id)) ||
      before.lastIndexOf("<label") > before.lastIndexOf("</label>");
    out.push({ line: before.split("\n").length, tag: m[1], named });
  }
  return out;
}

describe("every money and consent control has an accessible name", () => {
  const found = CONTROLS.map((c) => ({ ...c, sites: sitesOf(readFileSync(join(SRC, c.file), "utf8"), c.marker) }));

  it("each listed control is found exactly once (the list is not stale)", () => {
    const off = found.filter((c) => c.sites.length !== 1).map((c) => `${c.file} [${c.marker}] ${c.what}: ${c.sites.length} found`);
    expect(off).toEqual([]);
  });

  it("each listed control is named", () => {
    const unnamed = found.flatMap((c) =>
      c.sites.filter((s) => !s.named).map((s) => `${c.file}:${s.line} <${s.tag}> ${c.what}`),
    );
    expect(unnamed).toEqual([]);
  });

  it("anti-vacuity: the naming check refuses an unnamed, an empty-label and an unlabelled-id control", () => {
    expect(sitesOf('<input value={amt} />', "value={amt}")[0].named).toBe(false);
    expect(sitesOf('<input aria-label="" value={amt} />', "value={amt}")[0].named).toBe(false);
    expect(sitesOf('<input id="a" value={amt} />', "value={amt}")[0].named).toBe(false);
    expect(sitesOf('<label htmlFor="a">Amount</label><input id="a" value={amt} />', "value={amt}")[0].named).toBe(true);
    expect(sitesOf('<label>Amount <input value={amt} /></label>', "value={amt}")[0].named).toBe(true);
  });
});

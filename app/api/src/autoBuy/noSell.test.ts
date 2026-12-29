// guards: money, protocol
// powerlaw-dca spec §9 item 2: no Auto-Buy code path can sell.
//
// The strategy buys more below fair value and less above it; at 3.0× or more
// it buys nothing. It never sells. Three pins, read from the AST
// (ts.createSourceFile, no type program; comments are not nodes, so prose that
// says "sell" cannot trip them):
//
//   N1 no non-test module in autoBuy/ holds a string literal "sell" (any case),
//      the value both exchanges' order APIs take for a sale (Coinbase `side`,
//      Kraken `type`), and no identifier, property or method whose name
//      contains "sell" — so no `sell()` can be declared or called.
//   N2 the provider interface (exchangeProvider.ts) has exactly the members it
//      has today, so a new exchange operation is a deliberate change here.
//   N3 the order sides the two buy primitives send are "BUY" and "buy" — pinned
//      byte-for-byte by coinbaseClient.test.ts A2 and krakenClient.test.ts R2;
//      N3 checks those two literals are where those tests say.
//
// Negative controls (run by hand, each restored; the injected sell call):
//   · coinbaseClient.ts side "BUY" → "SELL"           → N1 and N3 red (and A2)
//   · krakenClient.ts ["type", "buy"] → ["type", "sell"] → N1 and N3 red (and R2)
//   · add `sell(...)` to ExchangeProvider               → N1 and N2 red
//   · add `exchange.sell(session, 1)` to scheduler.ts   → N1 red

import fs from "fs";
import path from "path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DIR = __dirname;
const SOURCES = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => path.join(DIR, f));

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

function walk(sf: ts.SourceFile, visit: (n: ts.Node) => void): void {
  const go = (n: ts.Node): void => {
    visit(n);
    ts.forEachChild(n, go);
  };
  go(sf);
}

describe("no Auto-Buy code path can sell (spec §9 item 2)", () => {
  it("scans a real set of files (anti-vacuity)", () => {
    const names = SOURCES.map((f) => path.basename(f));
    expect(names).toEqual(expect.arrayContaining(["scheduler.ts", "exchange.ts", "coinbaseClient.ts", "krakenClient.ts", "exchangeProvider.ts"]));
  });

  it("N1 no 'sell' order-side literal and no sell-named identifier in any autoBuy module", () => {
    const hits: string[] = [];
    for (const file of SOURCES) {
      const sf = parse(file);
      walk(sf, (n) => {
        const at = () => `${path.basename(file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && /^sell$/i.test(n.text)) hits.push(`${at()} literal "${n.text}"`);
        if (ts.isIdentifier(n) && /sell/i.test(n.text)) hits.push(`${at()} identifier ${n.text}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("N2 the exchange provider interface has exactly today's members", () => {
    const sf = parse(path.join(DIR, "exchangeProvider.ts"));
    let members: string[] | null = null;
    walk(sf, (n) => {
      if (ts.isInterfaceDeclaration(n) && n.name.text === "ExchangeProvider") {
        members = n.members.map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : "?")).sort();
      }
    });
    expect(members).toEqual([
      // findBuy (kraken-unknown-outcome F-B, 2026-12-14): a lookup by client order id; it places nothing.
      // finishWithdraw, hasOrder (2026-12-28): an interrupted withdrawal's outcome, and a lookup by order id.
      "buy", "buyMinimumUsd", "findBuy", "finishWithdraw", "getBalances", "getOrder", "getWithdrawal", "hasOrder", "openSession", "policy", "withdraw", "withdrawalMinimumBtc",
    ]);
  });

  it("N3 the two buy primitives send the buy side, and only the buy side", () => {
    const literals = (file: string) => {
      const out: string[] = [];
      walk(parse(path.join(DIR, file)), (n) => {
        if (ts.isStringLiteral(n) && /^(buy|sell)$/i.test(n.text)) out.push(n.text);
      });
      return out;
    };
    expect(literals("coinbaseClient.ts")).toEqual(["BUY"]);
    expect(literals("krakenClient.ts")).toEqual(["buy"]);
  });
});

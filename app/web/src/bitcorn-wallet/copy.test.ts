// guards: protocol, money
// catches: this copy of the wallet's client drifting from the wallet it talks to; and a
// ticket made good for longer than the page believes a payment can still leave, which would then be called unsent too soon.
//
// The source is wallet/. It is copied, not imported, because the web image is
// built from app/web alone (Dockerfile). To bring a change over:
//   cp wallet/client/node-client.ts app/web/src/bitcorn-wallet/client/
//   cp wallet/src/conversation.ts wallet/src/origin.ts wallet/src/names.ts app/web/src/bitcorn-wallet/src/
//   cp wallet/src/names.ts app/api/src/stablecoin/

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LEAVES_WITHIN_S } from "../stablecoin/tradeRef";

it.each(["client/node-client.ts", "src/conversation.ts", "src/origin.ts", "src/names.ts"])("%s is the wallet's own, to the byte", (file) => {
  const read = (from: string) => readFileSync(fileURLToPath(new URL(from, import.meta.url)), "utf8");
  expect(read(`./${file}`)).toBe(read(`../../../../wallet/${file}`));
  // The node keeps names by the same rule, or it would save one the window then refuses.
  if (file === "src/names.ts") expect(read("../../../api/src/stablecoin/names.ts")).toBe(read(`./${file}`));
});

it("a payment is thought able to leave for at least ten minutes longer than a ticket can pay for it", () => {
  const limits = readFileSync(fileURLToPath(new URL("../../../../wallet/server/limits.ts", import.meta.url)), "utf8");
  const minutes = Number(/ticket: \{ minutes: (\d+)/.exec(limits)![1]);
  expect(LEAVES_WITHIN_S / 60).toBeGreaterThanOrEqual(minutes + 10);
});

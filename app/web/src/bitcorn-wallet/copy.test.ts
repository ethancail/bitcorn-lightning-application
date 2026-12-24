// guards: protocol
// catches: this copy of the wallet's client drifting from the wallet it talks to.
//
// The source is wallet/. It is copied, not imported, because the web image is
// built from app/web alone (Dockerfile). To bring a change over:
//   cp wallet/client/node-client.ts app/web/src/bitcorn-wallet/client/
//   cp wallet/src/conversation.ts wallet/src/origin.ts app/web/src/bitcorn-wallet/src/

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each(["client/node-client.ts", "src/conversation.ts", "src/origin.ts"])("%s is the wallet's own, to the byte", (file) => {
  const read = (from: string) => readFileSync(fileURLToPath(new URL(from, import.meta.url)), "utf8");
  expect(read(`./${file}`)).toBe(read(`../../../../wallet/${file}`));
});

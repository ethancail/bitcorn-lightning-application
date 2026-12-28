// The app's real sign-in code, read-only: bundled as it is, with the app's own
// locked viem, because app/api is CommonJS and Node cannot import it directly.
import { build } from "esbuild";
import path from "node:path";
import { ROOT } from "./fork.ts";

export type Siwe = typeof import("../../app/api/src/stablecoin/siwe.ts");

export async function loadSiwe(): Promise<Siwe> {
  const outfile = path.join(ROOT, ".run/siwe.mjs");
  await build({
    entryPoints: [path.resolve(ROOT, "../app/api/src/stablecoin/siwe.ts")],
    bundle: true, platform: "node", format: "esm", outfile, logLevel: "error",
  });
  return import(outfile);
}

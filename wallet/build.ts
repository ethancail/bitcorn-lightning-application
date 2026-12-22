// Builds dist/: the exact files the wallet window is made of. The same source always
// gives the same files, so anyone can compare what is being served with what was reviewed.
import { build, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;
const DIST = path.join(HERE, "dist");
const APP = path.join(HERE, "../app/web/src");
const hash = (kind: string, file: string) => createHash(kind).update(readFileSync(path.join(DIST, file)));

/** Leaves out the recovery word lists in other languages, which nothing here uses: a third of the file. */
const englishOnly: Plugin = {
  name: "english-only",
  setup(b) {
    b.onResolve({ filter: /^@scure\/bip39\/wordlists\// }, ({ path: name }) => (name.endsWith("/english") ? undefined : { path: name, namespace: "unused" }));
    b.onLoad({ filter: /.*/, namespace: "unused" }, () => ({ contents: "export const wordlist = [];" }));
  },
};

export async function buildWindow(): Promise<string> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST);
  await build({
    entryPoints: [path.join(HERE, "src/window.ts")], outfile: path.join(DIST, "wallet.js"),
    bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "none", logLevel: "error", plugins: [englishOnly],
  });
  copyFileSync(path.join(HERE, "public/wallet.css"), path.join(DIST, "wallet.css"));
  // The app's own logo and fonts, so there is one copy of each to keep right.
  copyFileSync(path.join(APP, "assets/bitcorn-logo.svg"), path.join(DIST, "logo.svg"));
  copyFileSync(path.join(APP, "assets/bitcorn-logo-light.svg"), path.join(DIST, "logo-light.svg"));
  copyFileSync(path.join(APP, "fonts/inter/InterVariable.woff2"), path.join(DIST, "inter.woff2"));
  copyFileSync(path.join(APP, "fonts/ibm-plex-mono/IBMPlexMono-Regular.woff2"), path.join(DIST, "plex-mono.woff2"));
  // The page names the exact script and style it was built with; the browser runs no other.
  let html = readFileSync(path.join(HERE, "public/index.html"), "utf8");
  for (const [tag, file] of [['href="/wallet.css"', "wallet.css"], ['src="/wallet.js"', "wallet.js"]]) {
    html = html.replace(tag, `${tag} integrity="sha384-${hash("sha384", file).digest("base64")}"`);
  }
  writeFileSync(path.join(DIST, "index.html"), html);
  return readdirSync(DIST).sort().map((f) => `${hash("sha256", f).digest("hex")}  ${f}`).join("\n");
}

if (process.argv[1] === import.meta.filename) console.log(await buildWindow());

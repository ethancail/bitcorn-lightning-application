#!/usr/bin/env node
// Proves the capture color-scheme setup without the MCP (docs/dev-setup.md § Captures).
//
// Uses the playwright-core that @playwright/mcp@0.0.83 runs (found in the npx cache, or
// --pw-core <dir>), WebKit headless, and a static page served here on a free port. Contexts are
// created the way the MCP creates an isolated one, browser.newContext(config.browser.contextOptions)
// (playwright-core coreBundle.js:75625), from this directory's scheme-light.json / scheme-dark.json.
// The probe is a test copy of theme-probe.js with its origin guard pointed at this server, and the
// snapshot is the MCP's own call, page.ariaSnapshot({ mode: "ai" }) (coreBundle.js:66617).
//
// A browser is heavy: run it under the heavy lock,
//   node scripts/harness-slot.mjs heavy run -- node scripts/capture/prove-color-scheme.mjs [--mutant <m>]
// Mutants (each must fail the named checks; see the report it prints):
//   display-none   the probe styled display:none            -> it must vanish from the snapshot
//   no-scheme      no scheme config (contextOptions {})      -> falls back to Playwright's default
//   visible-probe  the probe unclipped (control for the screenshot comparison)
// Exit: 0 every check passed, 1 a check failed, 2 could not run.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const MCP_VERSION = "0.0.83";
const LIGHT_BG = "rgb(250, 247, 242)";
const DARK_BG = "rgb(17, 17, 17)";
const MUTANTS = ["display-none", "no-scheme", "visible-probe"];

function fail2(msg) {
  console.error(`COULD NOT RUN: ${msg}`);
  process.exit(2);
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const mutant = argValue("--mutant");
if (mutant !== undefined && !MUTANTS.includes(mutant)) fail2(`unknown mutant "${mutant}" (one of ${MUTANTS.join(", ")})`);

function findPwCore() {
  const given = argValue("--pw-core");
  if (given) return given;
  const npx = path.join(os.homedir(), ".npm", "_npx");
  for (const dir of fs.existsSync(npx) ? fs.readdirSync(npx) : []) {
    const pkg = path.join(npx, dir, "node_modules", "@playwright", "mcp", "package.json");
    if (fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, "utf8")).version === MCP_VERSION)
      return path.join(npx, dir, "node_modules", "playwright-core");
  }
  fail2(`no @playwright/mcp@${MCP_VERSION} in ${npx}; pass --pw-core <dir>`);
}

const pwCore = findPwCore();
let webkit, PNG, pwVersion;
try {
  ({ webkit } = require(pwCore));
  ({ PNG } = require(path.join(pwCore, "lib", "utilsBundle")));
  pwVersion = JSON.parse(fs.readFileSync(path.join(pwCore, "package.json"), "utf8")).version;
} catch (e) {
  fail2(`loading playwright-core from ${pwCore}: ${e.message}`);
}

// --- the probe under test: a copy of theme-probe.js, its guard pointed at this server -------
const GUARD = String.raw`/^http:\/\/localhost:517[345]$/`;
const STYLE_HEAD = `"position:fixed;top:0;left:0;width:1px;height:1px;`;
const probeSource = fs.readFileSync(path.join(HERE, "theme-probe.js"), "utf8");
function replaceOnce(src, from, to, what) {
  const n = src.split(from).length - 1;
  if (n !== 1) fail2(`${what}: expected exactly one occurrence in theme-probe.js, found ${n}`);
  return src.replace(from, to);
}
function probeFor(port) {
  let src = replaceOnce(probeSource, GUARD, String.raw`/^http:\/\/127\.0\.0\.1:` + port + "$/", "origin guard");
  if (mutant === "display-none") src = replaceOnce(src, STYLE_HEAD, `"display:none;` + STYLE_HEAD.slice(1), "style");
  if (mutant === "visible-probe") {
    const style = src.match(/const STYLE = ("[^"]*");/);
    if (!style) fail2("style: no `const STYLE = \"…\";` in theme-probe.js");
    src = replaceOnce(src, style[1], `"position:fixed;top:0;left:0;width:400px;height:40px;background:#f00;color:#fff"`, "style");
  }
  return src;
}

function schemeOptions(scheme) {
  if (mutant === "no-scheme") return {};
  const cfg = JSON.parse(fs.readFileSync(path.join(HERE, `scheme-${scheme}.json`), "utf8"));
  return cfg.browser.contextOptions;
}

// --- the static page: the app's theme logic in miniature (App.tsx followSystemTheme) ---------
const PAGE = (name) => `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title>
<style>:root{--bg:${DARK_BG}} [data-theme="light"]{--bg:${LIGHT_BG}} body{margin:0;background:var(--bg);font:16px sans-serif;color:#888}</style>
<script>
  const q = matchMedia("(prefers-color-scheme: dark)");
  document.documentElement.dataset.theme = q.matches ? "dark" : "light";
  q.addEventListener("change", (e) => { document.documentElement.dataset.theme = e.matches ? "dark" : "light"; });
</script></head><body><h1>${name}</h1><p>capture color-scheme proof page</p><a href="/b">to b</a></body></html>`;

const server = http.createServer((req, res) => {
  const name = req.url === "/b" ? "Page B" : "Page A";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE(name));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const ORIGIN = `http://127.0.0.1:${port}`;
const OTHER_ORIGIN = `http://localhost:${port}`;

// --- checks -------------------------------------------------------------------------------
const results = [];
function check(id, ok, detail) {
  results.push({ id, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} — ${detail}`);
}

async function probeLine(page) {
  const snap = await page.ariaSnapshot({ mode: "ai" });
  const m = snap.match(/capture-probe scheme=(\S+) data-theme=(\S+) body-bg=(rgba?\([^)]*\))/);
  return m ? { scheme: m[1], theme: m[2], bg: m[3], snap } : { snap };
}

async function waitProbe(page, pred, ms = 3000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await probeLine(page);
    if (last.scheme && pred(last)) return last;
    await page.waitForTimeout(50);
  }
  return last;
}

async function domProbe(page) {
  return page.evaluate(() => {
    const el = document.getElementById("__capture_probe");
    return el ? `element present, display=${getComputedStyle(el).display}, text="${el.textContent}"` : "element absent";
  });
}

async function schemeChecks(browser, scheme, probe) {
  const bg = scheme === "light" ? LIGHT_BG : DARK_BG;
  const opts = schemeOptions(scheme);
  const context = await browser.newContext(opts);
  await context.addInitScript({ content: probe });
  const page = await context.newPage();
  const tag = scheme.toUpperCase();
  const expectLine = async (id, p, where) => {
    const got = await waitProbe(p, (l) => l.scheme === scheme && l.theme === scheme && l.bg === bg);
    const mm = await p.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const ok = got.scheme === scheme && got.theme === scheme && got.bg === bg && mm === scheme;
    const seen = got.scheme ? `probe scheme=${got.scheme} data-theme=${got.theme} body-bg=${got.bg}` : `no probe line in snapshot (DOM: ${await domProbe(p)})`;
    check(id, ok, `${where}: ${seen}; page matchMedia=${mm}; want ${scheme}/${scheme}/${bg} (contextOptions ${JSON.stringify(opts)})`);
  };
  await page.goto(`${ORIGIN}/a`);
  await expectLine(`${tag}-1 first load`, page, "/a");
  await page.goto(`${ORIGIN}/b`);
  await expectLine(`${tag}-2 navigation 1`, page, "/b");
  await page.goto(`${ORIGIN}/a`);
  await expectLine(`${tag}-3 navigation 2`, page, "/a again");
  const tab = await context.newPage();
  await tab.goto(`${ORIGIN}/b`);
  await expectLine(`${tag}-4 new tab`, tab, "new tab /b");
  await context.close();
}

let browser;
try {
  browser = await webkit.launch({ headless: true });
} catch (e) {
  server.close();
  fail2(`webkit.launch: ${e.message.split("\n")[0]}`);
}

try {
  const probe = probeFor(port);
  console.log(`playwright-core ${pwVersion} (${pwCore}), WebKit ${browser.version()} headless, page ${ORIGIN}, mutant: ${mutant ?? "none"}`);

  await schemeChecks(browser, "light", probe);
  await schemeChecks(browser, "dark", probe);

  // P1: the probe is in the accessibility snapshot, as one line with its prefix.
  const ctx = await browser.newContext(schemeOptions("light"));
  await ctx.addInitScript({ content: probe });
  const page = await ctx.newPage();
  await page.goto(`${ORIGIN}/a`);
  const p1 = await waitProbe(page, () => true);
  const lines = (p1.snap.match(/capture-probe/g) || []).length;
  const probeSnapLine = p1.snap.split("\n").find((l) => l.includes("capture-probe")) ?? "(none)";
  check("P1 probe in snapshot", lines === 1, `${lines} "capture-probe" line(s) in page.ariaSnapshot({mode:"ai"}), as: ${probeSnapLine.trim()}; DOM: ${await domProbe(page)}`);

  // P2: the probe is absent from a screenshot: pixels with it == pixels without it.
  const bare = await browser.newContext(schemeOptions("light"));
  const barePage = await bare.newPage();
  await barePage.goto(`${ORIGIN}/a`);
  await waitProbe(page, () => true);
  const shotA = PNG.sync.read(await page.screenshot({ animations: "disabled" }));
  const shotB = PNG.sync.read(await barePage.screenshot({ animations: "disabled" }));
  let diff = -1;
  if (shotA.width === shotB.width && shotA.height === shotB.height) {
    diff = 0;
    for (let i = 0; i < shotA.data.length; i += 4)
      if (shotA.data[i] !== shotB.data[i] || shotA.data[i + 1] !== shotB.data[i + 1] || shotA.data[i + 2] !== shotB.data[i + 2] || shotA.data[i + 3] !== shotB.data[i + 3]) diff++;
  }
  const bareHasProbe = (await barePage.ariaSnapshot({ mode: "ai" })).includes("capture-probe");
  check("P2 absent from screenshot", diff === 0 && !bareHasProbe, `${shotA.width}x${shotA.height} vs ${shotB.width}x${shotB.height}, differing pixels ${diff} (with probe vs without; the without-page's snapshot has probe: ${bareHasProbe})`);
  await bare.close();

  // P3: a data-theme change updates the probe (theme and background).
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  const p3 = await waitProbe(page, (l) => l.theme === "dark" && l.bg === DARK_BG);
  check("P3 data-theme change", p3.theme === "dark" && p3.bg === DARK_BG, `after data-theme=dark: probe data-theme=${p3.theme} body-bg=${p3.bg}`);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  const p3b = await waitProbe(page, (l) => l.theme === "light" && l.bg === LIGHT_BG);
  check("P3b data-theme change back", p3b.theme === "light" && p3b.bg === LIGHT_BG, `after data-theme=light: probe data-theme=${p3b.theme} body-bg=${p3b.bg}`);

  // P4: a prefers-color-scheme change updates the probe (page.emulateMedia is what browser_emulate_media calls).
  await page.emulateMedia({ colorScheme: "dark" });
  const p4 = await waitProbe(page, (l) => l.scheme === "dark" && l.theme === "dark" && l.bg === DARK_BG);
  check("P4 scheme change", p4.scheme === "dark" && p4.theme === "dark" && p4.bg === DARK_BG, `after emulateMedia dark: probe scheme=${p4.scheme} data-theme=${p4.theme} body-bg=${p4.bg}`);
  await ctx.close();

  // G1: the origin guard: on another origin the probe does not run.
  const g = await browser.newContext(schemeOptions("light"));
  await g.addInitScript({ content: probe });
  const gp = await g.newPage();
  await gp.goto(`${OTHER_ORIGIN}/a`);
  await gp.waitForTimeout(300);
  const gSnap = await gp.ariaSnapshot({ mode: "ai" });
  const gDom = await domProbe(gp);
  check("G1 origin guard", !gSnap.includes("capture-probe") && gDom === "element absent" && gSnap.includes("Page A"), `${OTHER_ORIGIN}: snapshot has probe: ${gSnap.includes("capture-probe")}; DOM: ${gDom}; page rendered: ${gSnap.includes("Page A")}`);
  await g.close();
} catch (e) {
  console.error(`COULD NOT RUN: ${e.stack}`);
  await browser.close();
  server.close();
  process.exit(2);
}

await browser.close();
server.close();
const failed = results.filter((r) => !r.ok).map((r) => r.id);
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);

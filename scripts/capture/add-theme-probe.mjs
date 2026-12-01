#!/usr/bin/env node
// Adds the theme probe to a capture MCP config: in every server's args, a second
// "--init-script <theme-probe.js>" right after the existing "--init-script …/setup-done.js".
// Both stay on the CLI: a config-file initScript list is replaced by any CLI --init-script
// (playwright-core mergeConfig), so splitting them would drop one. Idempotent; touches nothing
// else; refuses (exit 1, file unchanged) a server without the setup-done.js init script.
// Usage: node scripts/capture/add-theme-probe.mjs <capture-mcp.json> <absolute path to theme-probe.js>
// docs/dev-setup.md § Captures.
import fs from "node:fs";

const [file, probe] = process.argv.slice(2);
if (!file || !probe || !probe.startsWith("/")) {
  console.error("usage: add-theme-probe.mjs <capture-mcp.json> <absolute path to theme-probe.js>");
  process.exit(2);
}
const json = JSON.parse(fs.readFileSync(file, "utf8"));
const servers = Object.entries(json.mcpServers ?? {});
if (!servers.length) {
  console.error(`${file}: no mcpServers`);
  process.exit(1);
}
let changed = 0;
for (const [name, server] of servers) {
  const args = server.args ?? [];
  if (args.includes(probe)) {
    console.log(`${name}: already has ${probe}`);
    continue;
  }
  const i = args.findIndex((a) => a.endsWith("/setup-done.js"));
  if (i < 1 || args[i - 1] !== "--init-script") {
    console.error(`${name}: no "--init-script …/setup-done.js" in its args; nothing written`);
    process.exit(1);
  }
  args.splice(i + 1, 0, "--init-script", probe);
  changed++;
  console.log(`${name}: added --init-script ${probe}`);
}
if (changed) fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
console.log(changed ? `${file}: written` : `${file}: unchanged`);

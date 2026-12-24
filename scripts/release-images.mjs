#!/usr/bin/env node
// release-images.mjs: are a release's images in GHCR, for both arches, built from this source?
//
//   node scripts/release-images.mjs decide <image>       before a build: writes build= and source= to $GITHUB_OUTPUT
//   node scripts/release-images.mjs verify [--any-source]  every pinned image is there; exit 1 if not
//   node scripts/release-images.mjs refs                 prints the pinned image references
//
// Used by .github/workflows/docker-publish.yml. Nodes see a version the moment main's umbrel-app.yml names
// it, so the images must exist BEFORE the release PR merges (1.18.52 failed on the treasury in that window).
//
// SOURCE. An image is named by the git tree of its build context (app/<image>), plus the chain id for web,
// the one build arg that is not in the tree. The build writes it as the LABEL below, so it is inside the
// image's digest. The same source on the PR and on main means the same image, whatever the merge method and
// whatever commit main ends up on.
//
// IMMUTABLE. `decide` never lets a build replace a version tag that holds another source. It refuses, and
// the version has to move. A registry it cannot read is a failure, never "not there".

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const LABEL = "biz.bitcorn.source";
export const ARCHES = ["linux/amd64", "linux/arm64"];

/** Pure. `found` is null when the tag does not exist, else { "<os>/<arch>": source label or null }. */
export function judge(found, source) {
  if (found === null) return "missing";
  if (ARCHES.some((a) => !(a in found))) return "incomplete";
  return ARCHES.every((a) => found[a] === source) ? "ready" : "other-source";
}

/** Pure. Whether a build may push: true = build, false = already there; throws rather than overwrite. */
export function mayBuild(state) {
  if (state === "missing") return true;
  if (state === "ready") return false;
  throw new Error(`the version tag already holds a different image (${state})`);
}

/** Pure. Whether main may show the version, given every image's state. */
export function allReady(states, anySource = false) {
  return states.length > 0 && states.every((s) => s === "ready" || (anySource && s === "other-source"));
}

const MANIFEST = "bitcorn-lightning-node/umbrel-app.yml";
const COMPOSE = "bitcorn-lightning-node/docker-compose.yml";

// The images are compose's ghcr.io pins, what a node pulls, never a list kept here.
function pinnedImages() {
  const version = readFileSync(MANIFEST, "utf8").match(/^version: *"([^"]+)"/m)?.[1];
  if (!version) throw new Error(`no version in ${MANIFEST}`);
  const pins = [...readFileSync(COMPOSE, "utf8").matchAll(/^\s*image:\s*"?(ghcr\.io\/\S+?)"?\s*(?:#.*)?$/gm)];
  if (pins.length === 0) throw new Error(`no ghcr.io image in ${COMPOSE}`);
  return pins.map(([, ref]) => {
    const m = ref.match(/^ghcr\.io\/(.+\/([^/:]+)):([^:]+)$/);
    if (!m) throw new Error(`cannot parse the image reference ${ref}`);
    if (m[3] !== version) throw new Error(`${COMPOSE} pins ${ref}, but ${MANIFEST} says ${version}`);
    return { ref, repo: m[1], name: m[2], version };
  });
}

function sourceOf(name) {
  const tree = execFileSync("git", ["rev-parse", "--verify", `HEAD:app/${name}`], { encoding: "utf8" }).trim();
  if (name !== "web") return tree;
  const chain = (process.env.CHAIN_ID ?? "").trim();
  if (!chain) throw new Error("CHAIN_ID is empty: web's source includes the chain it is built for");
  return `${tree}-chain${chain}`;
}

const INDEX = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
const SINGLE = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

// Read as a node does: anonymously, so a package that is not public fails here too.
async function inspect({ ref, repo, version }) {
  const get = async (url, headers = {}) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok && res.status !== 404) throw new Error(`${ref}: ${url} answered ${res.status}`);
    return res;
  };
  const auth = await get(`https://ghcr.io/token?scope=repository:${repo}:pull`);
  const { token } = await auth.json();
  if (!token) throw new Error(`${ref}: the registry gave no read token`);
  const read = async (path, accept) => get(`https://ghcr.io/v2/${repo}/${path}`, { Authorization: `Bearer ${token}`, Accept: accept });
  const must = async (path, accept) => {
    const res = await read(path, accept);
    if (!res.ok) throw new Error(`${ref}: ${path} answered ${res.status}`);
    return res.json();
  };

  const top = await read(`manifests/${version}`, INDEX);
  if (top.status === 404) {
    const code = (await top.json().catch(() => null))?.errors?.[0]?.code;
    if (code !== "MANIFEST_UNKNOWN") throw new Error(`${ref}: 404 without MANIFEST_UNKNOWN (${code})`);
    return null;
  }
  const found = {};
  for (const m of (await top.json()).manifests ?? []) {
    const arch = `${m.platform?.os}/${m.platform?.architecture}`;
    if (!ARCHES.includes(arch)) continue; // the attestations are unknown/unknown
    const manifest = await must(`manifests/${m.digest}`, SINGLE);
    const config = await must(`blobs/${manifest.config.digest}`, "*/*");
    found[arch] = config.config?.Labels?.[LABEL] ?? null;
  }
  return found;
}

async function main([command, arg]) {
  const images = pinnedImages();
  if (command === "refs") return console.log(images.map((i) => i.ref).join("\n"));

  if (command === "decide") {
    const image = images.find((i) => i.name === arg);
    if (!image) throw new Error(`${COMPOSE} pins no image named "${arg}"`);
    const source = sourceOf(arg);
    const state = judge(await inspect(image), source);
    console.log(`${image.ref}: ${state} (source ${source})`);
    let build;
    try {
      build = mayBuild(state);
    } catch (e) {
      throw new Error(
        `${image.ref}: ${e.message}. Published version tags are never replaced: bump the version ` +
          `(docs/RELEASE.md, step 1) and update the PR.`,
      );
    }
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\nsource=${source}\n`);
    return;
  }

  if (command === "verify" && (arg === undefined || arg === "--any-source")) {
    const states = [];
    for (const image of images) {
      const state = judge(await inspect(image), sourceOf(image.name));
      console.log(`${image.ref}: ${state === "other-source" && arg ? "present (source not compared)" : state}`);
      states.push(state);
    }
    if (!allReady(states, arg === "--any-source")) {
      throw new Error("not every image of this version is in GHCR for amd64 and arm64 from this source. Main must not show it.");
    }
    return;
  }
  throw new Error("usage: release-images.mjs decide <image> | verify [--any-source] | refs");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.log(`::error::${e.message}`);
    process.exitCode = 1;
  });
}

# Local Development Setup

A guide to setting up the Bitcorn Lightning app for local development against a regtest Lightning network using Polar. Following this end-to-end gets you a working three-instance stack — treasury, member-A, and member-B — running on your machine with hot reload and no involvement of farmers' real Umbrel nodes. The optional [Loop Fidelity Layer](#optional-loop-fidelity-layer) adds a fourth Polar node, External-Peer-1, which is a routing peer, not an app instance. On ubuntu-pc, network 1 may also carry a declared extension for the lightning-tx Polar gates: a fifth LND, Farmer2, run as a hand-started fourth app instance, member-c ([Network 1's extension](#network-1s-extension-r-76-r-79-farmer2-and-member-c)).

## Why this exists

Historically, testing changes required merging to `main` so Umbrel would detect a manifest version bump and prompt for an update on a real node. That conflated "code complete" with "released to users" and made the iteration loop measured in minutes per cycle. The setup below moves day-to-day testing onto your local machine, where each change-to-see-effect cycle is measured in seconds. Real Umbrel test nodes still get used for integration testing and release rehearsal, but they're no longer the first place you exercise new code.

## Prerequisites

Before starting, you should have:

- **Docker** installed and running. On Ubuntu 24.04, install via the official Ubuntu instructions (https://docs.docker.com/engine/install/ubuntu/) — do **not** follow the Debian instructions; the repos differ.
- **Polar** v4.0.0 or later (https://github.com/jamaljsr/polar/releases). On Ubuntu 24.04, the AppImage works but requires `libfuse2t64` (`sudo apt install libfuse2t64`) and one of two sandbox fixes: either disable the AppArmor unprivileged user namespace restriction machine-wide (`echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-apparmor-namespace.conf && sudo sysctl --system`), or launch Polar with `--no-sandbox` (`<the AppImage> --no-sandbox`), which changes nothing system-wide. The OptiPlex runs Polar with `--no-sandbox`; ubuntu-pc has the AppArmor setting (`/etc/sysctl.d/60-apparmor-namespace.conf`, read 2026-11-12).
- **Node.js** at the exact version in `.nvmrc` (24.22.3), installed through nvm so that `~/.nvm/versions/node/v$(cat .nvmrc)/bin/node` exists. No `package.json` carries an `engines` field; `.nvmrc` is the one pin, and CI reads it (`node-version-file: .nvmrc`).
  `scripts/node-version-check.mjs` enforces it locally: every root `dev:*` script except the teardowns `dev:kill` and `dev:loopserver-stop`, `app/api`'s and `app/web`'s `dev`, and `scripts/polar-preflight.mjs` refuse to start under any other Node (a full pin must equal `process.version` exactly, a major-only pin matches its major), with one line giving the fix `v=$(cat .nvmrc) && case $v in ''|*[!0-9.]*) false;; esac && PATH="$HOME/.nvm/versions/node/v$v/bin:$PATH" <command>` (for a major-only pin, `v=$(cat .nvmrc) && nvm exec "$v" <command>`). The `case` guard is required wherever a PATH line is built from `.nvmrc` (ruling, 2026-11-24): without it an empty or malformed `.nvmrc` puts a missing directory first on PATH and the command runs under whichever `node` comes next.
- **Build tools** for `app/api`'s `npm ci`: `python3`, `make` and `g++` (`sudo apt install python3 make g++`). better-sqlite3 13.x loads a binary bundled in the package, but its install script runs `node-gyp rebuild` on every install, and that fails without `python3` or `make` even though it compiles nothing; `g++` is used only by the source-build fallback, when no bundled binary fits the platform. Measured on ubuntu-pc 2026-11-23: with a compiler hidden from `PATH` the rebuild exits 0 (stamp files only, no objects); without `make`, "not found: make"; without `python3`, "find Python".
- Your user added to the `docker` group (`sudo usermod -aG docker $USER`, then log out / back in).

### Harness hosts

The harness hosts today are **ubuntu-pc** and **the OptiPlex**; more are planned. Where this page reports something observed on one of them, it names the machine.

**The OptiPlex** has its own specifics — reaching it, its users, its lock use and its gotchas — in the vault: `bitcorn-research/runbooks/2026-11-11-optiplex-harness-host.md`. Read it before working there. One of them: the OptiPlex sets Docker's `default-network-opts` so that Polar's ports bind `127.0.0.1` (the runbook, §6.9).

**ubuntu-pc** does not: it has no `/etc/docker/daemon.json` (read 2026-11-12). There, Docker-published ports, Polar's included, bypass ufw. That is an open item in the vault's `BACKLOG.md`.

## Step 1: Set up the local Lightning network in Polar

Launch Polar and click **Create a Lightning Network**. Configure as follows:

| Field | Value |
|---|---|
| Network Name | `bitcorn-dev` |
| LND Nodes | `3` |
| Core Lightning Nodes | `0` |
| Eclair Nodes | `0` |
| Bitcoin Core Nodes | `1` |
| Taproot Assets | `0` |
| Terminal | `0` |

Submit. You'll land on the network view with three LND nodes (`alice`, `bob`, `carol`) wired up to one Bitcoin Core node, all in `Stopped` state.

**Rename the nodes** to match your role naming. Click each LND node, then click the pencil icon next to its name in the right-hand panel:
- `alice` → `Treasury`
- `bob` → `Farmer1`
- `carol` → `Merchant1`

These are the names the dev machine's `bitcorn-dev` network uses, and the rest of this doc assumes them — Polar names each node's data directory and container after it.

(The "farmer" vs "merchant" distinction here is for your benefit when configuring channels — at the app config level, both are just "member" instances. The distinction in the running app comes from per-channel settings users configure in the UI.)

**Click the orange Start button** at the top right. The first start pulls Docker images for `polarlightning/bitcoind` and `polarlightning/lnd`, which can take a few minutes. Wait until all four nodes show green status indicators.

**Fund each LND wallet.** Click each LND node → Actions tab → Deposit. Deposit `100000000` sats (1 BTC) per node.

**Open channels** matching your prod topology. Drag from one node onto another in the diagram and a channel-creation dialog appears. Set capacity to `10000000` sats per channel. Recommended topology (hub-and-spoke):
- Treasury ↔ Farmer1
- Treasury ↔ Merchant1

After opening channels, click the Bitcoin Core node → Actions tab → **Mine 6 Blocks** to confirm the channel openings.

**Capture the treasury pubkey.** Click the `Treasury` LND node → Connect tab → copy the **Pubkey** field. Save this — you'll set it as `TREASURY_PUBKEY` in every .env file in Step 3.

## Step 2: Required code changes

Two small changes to `app/api` unlock local dev. Both should land on `main` rather than living as a local-only patch.

### 2a. Make `LND_DIR` env-configurable

In `app/api/src/lightning/lnd.ts` (around line 28):

```ts
// Before
const LND_DIR = "/lnd";

// After
const LND_DIR = process.env.LND_DIR ?? "/lnd";
```

The default value is unchanged, so production behavior on Umbrel (where the volume mount provides `/lnd`) is unaffected. Local instances can now point at any LND data directory by setting the env var.

### 2b. Add a `dev` script to `app/api`

In `app/api/package.json`, add to `scripts`:

```json
"dev": "tsx watch src/index.ts"
```

`tsx` is already a devDependency of `app/api`, so `npm ci` there installs it. `tsx` provides instant restart on file changes without the rebuild-then-run friction of the production build path.

**Installing and changing dependencies.** Every package directory (the root, `app/api`, `app/web`, `cloudflare-worker`, `app/web/runtime`) has a committed `package-lock.json`. Install with `npm ci` in the directory, never `npm install`. To add or change a dependency, run `npm run lock:refresh -- <dir> <name@version>` from the repo root: it is the only thing that writes a lock, under the 3-day npm adoption window. A new direct dependency needs a `new-dependency` entry in `lock-allowlist.json`, carrying Ethan's words, their date and the vault record that logs them. A version younger than 3 days needs an allowlist entry too: an `overrule` entry carries Ethan's words; a `security-fix` entry carries its reason, the advisory and the date. `scripts/lock-age-check.mjs` enforces all of it, in CI and before every release.

**GitHub Actions** are named by their full commit in `.github/workflows/`, with the version in a comment behind it (`uses: actions/checkout@<commit> # v5.1.0`), because a tag can be moved. A new version must have been published for at least 14 days; only a security fix may be younger, with its reason in the commit message. They don't move by themselves any more. To change one, read the version's commit from the action's own repository with `git ls-remote --tags https://github.com/<owner>/<action>.git 'v5*'` (where a `^{}` line exists, that one is the commit), and change every line that names the action, commit and comment together. No CI check enforces this. `grep -rnE '^\s*(- )?uses:' .github/workflows | grep -vE '@[0-9a-f]{40} # v'` prints nothing when every action is pinned.

## Step 3: Configure environment files

Create three `.env.dev.*` files at the repo root. Replace `<treasury-pubkey>` with the value you captured from Polar in Step 1, and adjust the `LND_DIR` paths to match your actual Polar network ID (find it with `ls ~/.polar/networks/`).

`.env.dev.treasury`:
```bash
LND_GRPC_HOST=127.0.0.1:10005
LND_DIR=/home/user/.polar/networks/1/volumes/lnd/Treasury
BITCOIN_NETWORK=regtest
TREASURY_PUBKEY=<treasury-pubkey>
PORT=3101
DB_DIR=/home/user/.bitcorn-dev/treasury/db
SECRETS_DIR=/home/user/.bitcorn-dev/treasury/secrets
```

`.env.dev.member-a`:
```bash
LND_GRPC_HOST=127.0.0.1:10004
LND_DIR=/home/user/.polar/networks/1/volumes/lnd/Farmer1
BITCOIN_NETWORK=regtest
TREASURY_PUBKEY=<treasury-pubkey>
PORT=3102
DB_DIR=/home/user/.bitcorn-dev/member-a/db
SECRETS_DIR=/home/user/.bitcorn-dev/member-a/secrets
TREASURY_API_URL=http://localhost:3101
```

`.env.dev.member-b`:
```bash
LND_GRPC_HOST=127.0.0.1:10006
LND_DIR=/home/user/.polar/networks/1/volumes/lnd/Merchant1
BITCOIN_NETWORK=regtest
TREASURY_PUBKEY=<treasury-pubkey>
PORT=3103
DB_DIR=/home/user/.bitcorn-dev/member-b/db
SECRETS_DIR=/home/user/.bitcorn-dev/member-b/secrets
TREASURY_API_URL=http://localhost:3101
```

A few notes:

`TREASURY_PUBKEY` is the **same value across all three files** — it's the public identifier of the treasury node. The treasury instance recognizes itself because its local LND pubkey matches; the members detect themselves via the channel-to-treasury check.

`TREASURY_API_URL` goes in the two member files only: it is where a member's API asks the treasury's for its membership token and status.

The Polar gRPC ports are assigned per node by Polar — don't assume `10001`–`10003`. On the dev machine's `bitcorn-dev` network (id 1) the host gRPC ports are Farmer1 `10004`, Treasury `10005`, Merchant1 `10006` (External-Peer-1 `10007`), which is what the examples above use. Confirm in each node's Connect tab, or in the `ports:` mappings (`<host port>:10009`) of `~/.polar/networks/<id>/docker-compose.yml`.

The exact `LND_DIR` paths depend on your Polar install. Verify with `ls ~/.polar/networks/<id>/volumes/lnd/` after Polar has started the network — directories will be named after the LND nodes (`Treasury`, `Farmer1`, `Merchant1` after renaming; the names are case-sensitive).

`DB_DIR` is the per-instance SQLite directory. Production on Umbrel uses `/data/db` (provided by a volume mount); locally you need a writable path. Use a per-role subdirectory so the three instances don't collide on shared state — the example above uses `~/.bitcorn-dev/<role>/db`. The directory is auto-created on startup (mode 0o700), so you don't need to `mkdir` it yourself.

`SECRETS_DIR` is the per-instance directory for the master encryption key (used to encrypt the autobuy CDP credentials and to sign JWTs). Production on Umbrel uses `/data/secrets` via volume mount; locally use a per-role writable path so the three instances each get their own master key. The directory is created lazily on first encrypt/decrypt call (mode 0o700 dir, 0o600 file). If you only exercise routes that don't touch autobuy credentials, the secrets file may never get created — that's fine.

`.env.dev.*` files contain only test data and pubkeys, but they belong in `.gitignore` anyway — both for hygiene and because the per-machine paths won't generalize.

## Step 4: Add root-level dev orchestration

At the repo root (`concurrently` and `dotenv-cli` are already declared in the root `package.json`):

```bash
npm ci
```

In the root `package.json`, add:

```json
{
  "scripts": {
    "dev:treasury":  "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:treasury",
    "dev:memberA":   "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:memberA",
    "dev:memberB":   "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:memberB",
    "dev:webT":      "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:webT",
    "dev:webA":      "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:webA",
    "dev:webB":      "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:webB",
    "dev:all":       "node scripts/node-version-check.mjs && concurrently -n T,A,B,wT,wA,wB \"npm:dev:treasury\" \"npm:dev:memberA\" \"npm:dev:memberB\" \"npm:dev:webT\" \"npm:dev:webA\" \"npm:dev:webB\""
  }
}
```

`scripts/harness-slot.mjs` builds each command line for the harness slot (see [Slots](#slots-a-second-harness-on-the-same-host)); slot 1, the default, is the setup this page describes. To see what a script runs: `node scripts/harness-slot.mjs command dev:webT` prints `cd app/web && VITE_API_BASE=http://localhost:3101 npm run dev -- --port 5173 --strictPort`.

If the repo doesn't have a root `package.json` yet, create one with `npm init -y` first.

A note on `VITE_API_BASE`: each web instance is pinned to a specific API port via this env var. Without it, all three web tabs would default to `localhost:3101` (treasury API) regardless of which Vite instance they came from, because `app/web/src/config/api.ts` falls back to port 3101 when no override is provided. Setting `VITE_API_BASE` per role tells Vite to expose `import.meta.env.VITE_API_BASE` to the client bundle, which `api.ts` reads as the second-priority resolution branch. Open the page at the same address as in `VITE_API_BASE` (`localhost`, not `127.0.0.1`): the API answers only a page opened at the address it is called at.

## Step 5: Run and validate

**After a fresh `app/web` `npm ci`, warm Vite's cache once before the first `dev:all`.** In `app/web`:

```bash
npx --no-install vite optimize --force
```

`--no-install` runs the vite already installed and fetches nothing. Measured on the OptiPlex (7.6 GiB RAM) with `dev:all` running: on a cold cache the three Vite servers pre-bundled their dependencies at once and available memory (`free -h`'s available column) fell to 1.4–1.7 GiB; with the cache warmed this way it stayed at 4.6–4.7 GiB.

From the repo root, with the go to use the harness, take slot 1's lock first (see [The harness lock](#the-harness-lock)); every script that starts, stops or kills refuses without it:

```bash
node scripts/harness-slot.mjs lock acquire --slot 1 --holder <arc> --go "<who gave the go, where, when>"
export HARNESS_HOLDER=<arc>
npm run dev:all
```

This brings up six processes: three API instances on ports 3101/3102/3103, and three web instances on ports 5173/5174/5175. Output is interleaved with role prefixes (T, A, B, wT, etc.).

**The APIs listen on `127.0.0.1` only**, not on every interface: the scripts inject `API_LISTEN_HOST=127.0.0.1` into every slot's API, slot 1 included, so a dev API cannot be reached from another machine. The API reads `API_LISTEN_HOST` in `app/api/src/config/ports.ts`: unset (as in production) it keeps its default bind; set, it must be an IP address, and an empty or non-IP value (`localhost`, say) stops it at boot. Do not set it in the `.env.dev.*` files; the injection is its one setting.

Open three browser tabs:

- `http://localhost:5173` — treasury perspective
- `http://localhost:5174` — member-A (farmer) perspective
- `http://localhost:5175` — member-B (merchant) perspective

The treasury tab should show treasury-only features; the member tabs should show the member view. If either tab shows the "external/degraded" view, see the troubleshooting section.

To stop everything: `Ctrl+C` in the terminal running `dev:all`. Then release the lock and paste its report (below).

### Once per fresh slot: four steps before its first gate or capture

A slot set up by the steps above still fails any check that needs the treasury's screens, a payment or a membership token. (Found 2026-11-18, when the OptiPlex's slot 1 failed three conditions of its first gate.) With the APIs running and the slot's lock held:

1. **The treasury's fee policy.** Until one is saved, the treasury tab shows the setup page. Save it there or with the API; base 0 and 500 ppm is what the OptiPlex's slot 1 was given:

   ```bash
   curl -X POST http://localhost:3101/api/treasury/fee-policy -H 'Content-Type: application/json' -d '{"base_fee_msat":0,"fee_rate_ppm":500}'
   ```
2. **The first-run acknowledgement.** Until it is made, the treasury issues no membership token. **Tag Farmer1 `farmer` and Merchant1 `merchant` on the treasury's Contacts page first**: only the first acknowledgement grandfathers the existing members, and it skips an untagged one (`skipped_out_of_scope` in the reply).

   ```bash
   curl -X POST http://localhost:3101/api/admin/subscription/acknowledge-first-run
   ```
3. **Sats for Merchant1 to send.** When Treasury opened the channel, everything starts on Treasury's side. Make an invoice on Merchant1's node and pay it from Treasury's, with `lncli` or in Polar; the OptiPlex's slot 1 used 2,000,000 sats.
4. **The capture browser**, for captures: [Captures](#captures).

If the LNDs are unsynced, mine a block first ([Stale tip](#stale-tip)). In slot N, the treasury's API is on `3101 + 10(N−1)`.

## The harness lock

The dev harness on a host is shared by every arc that gates on it, so the rule is Ethan's: **one user per slot, a go before use, release reported.** `scripts/harness-slot.mjs` enforces it with a lock per slot and one host-wide lock for Polar setup windows, both in `~/.bitcorn-dev/locks/`.

**The procedure.**

1. **Get the go**: the orchestrator's, or Ethan's when the orchestrator is not in the loop.
2. **Acquire the slot's lock**, recording who gave the go:
   ```bash
   node scripts/harness-slot.mjs lock acquire --slot 1 --holder <arc> --go "<who gave the go, where, when>"
   ```
   It writes `~/.bitcorn-dev/locks/slot-1.lock` with an exclusive create, holding `holder`, `go`, `acquired_at` (UTC), `host` and `slot`. A second acquire is refused and names the holder. The go is a claim: the lock records what was typed and cannot check it.

   **Heavy first, then the slot** (see [The lock order](#the-lock-order-heavy-first-then-the-slot)): before it writes the slot lock, the acquire takes **one slot** of [the heavy lock](#the-heavy-lock-two-heavy-jobs-at-a-time-on-ubuntu-pc-one-on-the-optiplex) for the slot (every heavy slot with `--exclusive`, for a run that needs the machine alone), waiting for it as heavy waits, and prints a `HARNESS_HEAVY_JOB=<token>` line (and `VITEST_MAX_WORKERS=3` when it shares the machine). **Set that token in every heavy command the arc runs while it holds the slot** (`HARNESS_HEAVY_JOB=<token> node scripts/harness-slot.mjs heavy run -- …`): those then run inside the slot's heavy; a heavy command without the token is another job, and takes another heavy slot or waits for one.
3. **Set `HARNESS_HOLDER=<arc>`** in every terminal that runs a `dev:*` script or the pre-flight (`export HARNESS_HOLDER=<arc>`).
4. **Run.** Each `dev:*` script that starts, stops or kills anything refuses with exit 2 unless the slot's lock exists and its holder equals `HARNESS_HOLDER`, naming the holder, or "no lock", and refuses in any setup window. `node scripts/polar-preflight.mjs` runs when `HARNESS_HOLDER` holds the slot's lock **or** `setup.lock` (so a repair can check its network before it hands setup over to the slot); with neither it refuses, exit 2, and under setup it still refuses if another holder has the slot. Read-only commands need no lock: `lock status`, `npm run dev:kill -- --print`, and `node scripts/harness-slot.mjs command <script>`.
5. **Release, and paste the report to the orchestrator**:
   ```bash
   node scripts/harness-slot.mjs lock release --slot 1 --holder <arc>
   ```
   It prints one line, `harness lock released: slot 1, holder <arc>, held <from> to <to> (<h>h<mm>m) on <host>; go "<go>"`, then one line per heavy slot it lets go of after the slot (`harness lock released: heavy, holder slot-1/<arc>, …`). A release by anyone but the holder is refused and leaves the lock.

**How a lock is removed.** A release, a forced release and an acquire backing out of a lock it has just written never delete a lock they have not checked. Each renames the lock file to a tombstone private to it (`slot-N.lock.release.<pid>.<random>` in `locks/`), checks the tombstone, and only then deletes it; if the check fails it links the tombstone back into place and refuses. A release checks the holder; a forced release checks that the lock is byte for byte the one it read, so a lock released and re-acquired in between is put back, not freed; a back-out checks that the lock is still the one it wrote. Of several commands removing the same lock at once, exactly one wins the rename; the others find no lock. **The residual:** POSIX has no compare-and-delete, so on the refusal path the lock is absent from the rename until it is linked back. If another acquire takes the slot in that moment, the link back fails: the command says so loudly, names the newcomer, and keeps the lock it took out as its tombstone file, for you to inspect.

**An unreadable lock file** (one that does not parse as a lock) is refused by every `dev:*` script, by the pre-flight and by a plain release, whatever `HARNESS_HOLDER` or `--holder` says, naming the file; it is freed only with `--force --reason`. An acquire against it is refused as `already locked by "(unreadable lock file)"`.

`node scripts/harness-slot.mjs lock status` lists what is held. Every acquire, release and forced release appends a line to `~/.bitcorn-dev/locks/history.log`, which nothing rewrites. Status flags a lock **SUSPECT**, giving the reasons, when it was acquired over 24 hours ago, when its `host` is not this machine's hostname, or, for a slot lock, when nothing listens on any of the slot's ports (the ones `dev:kill` clears: API, web, loopd RPC and loopd REST; checked with `lsof`, which sees only your own user's processes; if `lsof` cannot answer, the line says the listener check could not run), or, for a slot lock taken with heavy, when that heavy is gone: its recorded holder pid no longer holds a heavy slot (`its heavy holder pid <n> no longer holds a heavy slot`), or, for a slot taken inside a job that held heavy already, that job's hold has ended (`the heavy job "<token>" it was taken under no longer holds heavy`). SUSPECT frees nothing and is not a verdict: the holder is an arc, not a process, and an arc holds its lock across stretches when nothing of it runs. Check with the holder, then free it, if at all, with `--force --reason`.

**Which lock for what.** This is the one statement of it; the sections below point here.

- **One network, that slot's lock:** `docker compose up` or `down` of a single network (`~/.polar/networks/<id>`), and anything else that touches only that network and its slot's processes, the `dev:*` scripts and the pre-flight included.
- **Anything shared, the setup lock** (`lock acquire --setup --holder <arc> --go "<text>"`, released with `lock release --setup --holder <arc>`): opening Polar's GUI (a running Polar can rewrite any network's compose file), `networks.json`, Docker images, and any step that brings up or takes down more than one network.

Setup is refused while any slot lock is held, its own holder's included. While it is held, no other holder can take a slot, and every slot's `dev:*` scripts refuse. **Its own holder can take a slot under it**, and that is how a setup window hands over to a slot with no gap. **The handoff:** hold setup, take the slot as the same holder, then release setup. history.log then reads `acquire setup`, `acquire slot N`, `release setup`, so the network is never left with neither lock. (2026-11-23: a repair of network 1 released setup *before* taking slot 1, because the pre-flight then refused under setup, and left network 1 unlocked from 17:24:14Z to 17:40:54Z.) The order is heavy, then setup, then the slot ([The lock order](#the-lock-order-heavy-first-then-the-slot)), so the full sequence is `heavy acquire --holder <arc>` (note its `HARNESS_HEAVY_JOB=<token>`), `lock acquire --setup --holder <arc> …`, `HARNESS_HEAVY_JOB=<token> lock acquire --slot N --holder <arc> …`, then `lock release --setup --holder <arc>`. Without the token, setup's holder's `lock acquire --slot` is refused at once (it would wait on heavy while holding setup).

**A stale lock** (its holder gone) is cleared only with a written reason, which the history keeps: `lock release --slot N --force --reason "<why>"`. A forced release also stops the slot's heavy holder process, if the lock recorded one.

### The lock order: heavy first, then the slot

One order for every job that needs both locks, so no two can deadlock on the pair: **heavy first, then the slot; released in reverse.** (Set 2026-11-20, after a capture took slot 1 and then waited 1 h 24 m on heavy while holding it. It reverses the earlier rule that a heavy holder never waits for a slot.)

- **`lock acquire --slot N`** from a command whose job holds no heavy (no live `HARNESS_HEAVY_JOB` token of its own) first takes **one heavy slot**, as any heavy job does — under the host's limit and the 4 GB memory check when another heavy slot is held, getting the worker cap if it shares the machine — by a small detached holder process (as `heavy acquire`'s), then the slot (Ethan's call, 2026-11-20). **`lock acquire --slot N --exclusive`** takes every heavy slot instead, for a run that needs the machine alone (a capture, a measurement run). The slot lock records that holder (`heavy: { pid, job }`); `heavy status` shows it as `slot-N/<arc>`. It waits for heavy as heavy waits — with no limit, or up to `--wait <seconds>`, after which it exits 2 with `heavy is already locked by …`, in words `browser-slot.py` waits on, whatever kept it out (every heavy slot held, the memory check, or an exclusive job waiting) — and **holds no slot while it waits**. A slot that is already held is refused **before** heavy is waited for, at once, with the slot's own `slot N is already locked by …`, so a busy slot never queues for heavy first. If the slot then cannot be had all the same (taken meanwhile, a setup window), it lets heavy go again and exits 2 with the slot's own refusal.
- **`lock release --slot N`** releases the slot, then its heavy. A plain `heavy release` refuses a slot's heavy (`heavy is held for slot N's lock; release that slot …`), and so does `heavy release --force` while the slot lock still records that holder (`… which still records it (holder pid <n>); free both, the slot first: lock release --slot N --force --reason "<why>"`): the slot's own `--force` frees both, the slot first. Once no slot lock records the holder, `heavy release --force` can stop it.
- **`--pid <pid>`** ties both to a process, as on `heavy acquire`: when that process exits, however it exits, the holder removes the slot lock (only if it is still the one taken) and then lets go of heavy. Without `--pid`, an arc holds both until it releases the slot, as an arc held its slot before.
- **The orphan:** with or without `--pid`, the holder looks at its slot lock every second, and once that lock has been gone, or been another lock, for 3 s, it lets go of heavy by itself and history.log's release line ends `reason="slot lock gone"` (or `"slot lock changed"`). Before this (2026-11-23), a slot lock that went any way but `lock release` or `--pid` — its file removed, a test's scratch lock home deleted with it — left its holder keeping a heavy slot with nothing to end it: `slot-1/workflow-app` held heavy-1 for 2.5 days. `lock status` and `heavy status` flag a slot's heavy holder whose slot lock is gone, or records another heavy, **ORPHANED**, naming the command that frees it, `heavy release --force --slot <k> --reason "<why>"` (a holder started by older code, which does not watch). The slot lock's home is recorded with the holder (`for_slot_home`), so a slot lock under another `$HOME` is still found.
- **A command whose job already holds heavy** (its `HARNESS_HEAVY_JOB` is a live holder's) just takes the slot, recording that job (`heavy: { job: <token> }`), and the slot's release leaves that heavy alone (`heavy: left to job "<token>", …`). Such a heavy holder **may wait for a slot**: a busy slot is refused with the usual `is already locked by …`, which `browser-slot.py` waits on.
- So **a slot holder never waits on heavy** (it took heavy first, and its own heavy jobs run inside its token). If a slot's heavy is gone while the slot lock stays (its holder process killed, or the job it was taken under ended), its holder would wait on heavy while holding the slot, so **`heavy run` and `heavy acquire` refuse at once** when `HARNESS_HOLDER` holds a slot whose heavy is not live (`heavy refused: HARNESS_HOLDER "<arc>" holds slot N (…, not live), and waiting on heavy while holding a slot breaks the lock order …`), and so does `lock acquire --slot` for its `--holder` (`slot M refused: "<arc>" holds slot N (…, not live) …`); release the slot and take it again, which takes heavy first. A slot lock with no heavy record at all counts as not live. `lock status` flags such a slot SUSPECT. On ubuntu-pc (limit 2) a slot holder and one ordinary heavy job run together, and a further job waits; on the OptiPlex (limit 1), or when every heavy slot is taken, a second `lock acquire --slot` waits on heavy, never on the slot.
- **Setup sits between heavy and the slot** (2026-11-23). Setup's holder takes heavy *before* setup (`heavy acquire`, keeping its token), then setup, then its slot with that token. Holding setup, `lock acquire --slot N --holder <setup's holder>` without a live token is refused at once, taking no heavy: `slot N refused: "<arc>" holds setup.lock, and waiting on heavy while holding setup breaks the lock order (heavy, then setup, then the slot) …`. `heavy run` and `heavy acquire` refuse the same way (`heavy refused: …`) when `HARNESS_HOLDER` holds setup. Another holder's `lock acquire --slot` under setup is unchanged: it takes heavy, meets `slot N refused: setup.lock is held by …`, and lets heavy go again.
- **The residual:** if the slot's holder process itself is killed (not the `--pid` process), the kernel frees heavy at once, but the slot lock file stays, as any slot lock does, until it is released or `--force`d. `lock status` flags it, and its holder's `heavy run` and `heavy acquire` refuse (above).
- **Rolling this out: old and new code take the locks in opposite orders.** A checkout from before this change takes the slot first and then waits on heavy; this code takes heavy first and then may wait on the slot. An old-code arc holding slot 1 while it waits on heavy, and a new-code arc holding heavy while it waits on slot 1, wait on each other for ever. So **every arc calls the main checkout's script by absolute path** (`scripts/harness-slot.mjs` in `~/Documents/BitCorn/bitcorn-lightning-application` on ubuntu-pc, `~/repos/bitcorn-lightning-application` on the OptiPlex), never a worktree's copy, and **a worktree cut before this change is rebased onto it or retired** before it takes either lock.

For slot N, use `--slot N` and the same `HARNESS_SLOT` as the scripts: slot 1's lock does not cover slot 2.

### The heavy lock: two heavy jobs at a time on ubuntu-pc, one on the OptiPlex

Full test suites (vitest, `node --test`), mutation and negative-control batches, and Polar gates and captures are **heavy**, and at most the host's limit of them run on a machine at once: **2 on ubuntu-pc, 1 on the OptiPlex** (vault: `decisions/2026-11-18-workflow-app-heavy-lock-and-rulings-…`, H1–H7, amended by Ethan's A1–A4; widened to two on ubuntu-pc by Ethan's ruling of 2026-11-20). Wrap the job:

```bash
node scripts/harness-slot.mjs heavy run -- <command> [args…]            # takes a free slot, or waits for one
node scripts/harness-slot.mjs heavy run --wait 600 -- <command> …       # gives up after 600 s, the command not run
node scripts/harness-slot.mjs heavy run --exclusive -- <command> …      # takes EVERY slot: Polar gates, captures, measurement runs
node scripts/harness-slot.mjs heavy status                              # each slot, and who holds it (ORPHANED: its slot lock is gone)
```

The wrapper takes a slot, starts the command holding it, and lets go when the command ends, however it ends; the wrapper's exit code is the command's (128 + the signal's number if a signal ended it; 127 if it could not start). The wrapper ends itself on that signal, except SIGUSR1 and SIGPIPE, which Node does not die of: for those it only exits with the code, since sending itself SIGUSR1 would start Node's inspector, which on Node 20 sometimes aborted the process (exit 134). When the command's top process exits, whatever it left running in its process group is ended (SIGTERM, then SIGKILL after 2 s). If a process that left the group still holds a slot (it inherited fd 9), the wrapper waits up to 3 s for it to let go; if it has not, the wrapper says `heavy-<k> NOT released: pid <n> (<name>) still holds its descriptor`, logs no release for that slot, and exits 2 if the command had succeeded; the slot frees when that process exits.

**No release is reported before the lock is free.** A process's pid can be gone while the lock is not: a probe (2026-11-20) caught a SIGKILLed Node holder whose main thread already read as a zombie while another of its threads still held the descriptor, and the flock with it, for about 5 ms more. So `heavy release` (and `--force`) and `lock release`'s heavy stop the holder process under the admission flock (so no job can take the slot meanwhile), wait for its pid to go, then wait up to 3 s until no process holds the lock (each process's `fdinfo` lock line, read through its threads when its leader has exited), and only then write and print the release. If the lock is still held then, they say `heavy NOT released: pid <n> (<name>) still holds the lock 3 s after holder pid <m> ended`, exit 2, and log nothing. The holder process gets SIGTERM (SIGKILL with `--force`), SIGKILL after 10 s if it is still there, and then at most 2 s more: a holder still running 2 s after its SIGKILL is reported the same way (`heavy NOT released: holder pid <m> (<name>) is still running 2 s after its SIGKILL`), never waited on without end. Callers in other repos run the main checkout's copy, `scripts/harness-slot.mjs` in `~/Documents/BitCorn/bitcorn-lightning-application` on ubuntu-pc, `~/repos/bitcorn-lightning-application` on the OptiPlex, under the Node pinned in `.nvmrc` (24), with an argument list.

- **One account per machine.** The slots are `heavy.lock` (slot 0, the single lock's own file) and `heavy-1.lock` (and `heavy-2.lock`, … for a higher limit) in the `locks/` directory of the machine's heavy-job account: `user` on ubuntu-pc, `harnessagent` on the OptiPlex (`bitcorn-harness`). That home comes from the password database, never `$HOME`, so a scratch `HOME` does not move it. A heavy job started as any other account (`arcagent`, `vaultagent`, …), or on a host not in the table, is refused.
- **The limit is the host table's** (`HEAVY_HOSTS` in `harness-slot.mjs`): ubuntu-pc 2, `bitcorn-harness` 1. `HARNESS_HEAVY_LIMIT` overrides it for tests only: it is honoured only beside `HARNESS_HEAVY_TEST_HOME`, and announced on stderr.
- **The memory check.** A job takes a slot while another slot is held only if `MemAvailable` (`/proc/meminfo`) is at least **4 GB** (4096 MB; set `HARNESS_HEAVY_MIN_FREE_MB` to change it); otherwise it waits, saying so (`heavy-1 is free, but MemAvailable is <n> MB, under the 4096 MB a job sharing the machine needs …`), and starts once it rises. A job that starts alone is never checked. The figure is **a snapshot taken at admission**, not a reservation and not a watch: nothing stops either job from growing afterwards. It is sized to leave room for the first job's measured peak, about **1,900 MB** for a full `app/web` vitest at vitest's default worker count (code-audit-2, below); **`app/api`'s peak is not yet measured.** Admission runs under a short flock of its own (`heavy-admit.lock`, held for milliseconds), so two jobs started together decide one at a time; a job waits for that flock no longer than its own `--wait` has left, and if it runs out there it exits 2 with `heavy not admitted: the admission lock (heavy-admit.lock) was held by another job's admission until this one's wait ran out`.
- **The load check.** A job takes a slot while another slot is held only if the 1-minute load average (`/proc/loadavg`'s first field) is **below** `HARNESS_HEAVY_MAX_LOAD`, by default **0.75 × the CPU count** (`os.availableParallelism()`), rounded down: **6** on ubuntu-pc's 8 CPUs. Otherwise it waits, as for memory, saying so (`heavy-1 is free, but the 1-minute load average is <n>, not under the 6 a job sharing the machine needs (HARNESS_HEAVY_MAX_LOAD) …`), and starts once the load drops below it; a `--wait` that runs out exits 2 with `heavy not admitted: …` and the same reason. A job that starts alone is never load-checked. The Stop hook goes through the same admission. It is read after the memory check, under the admission flock; a read that fails is an error, never a pass. Like the memory figure it is **a snapshot, and one that lags**: the kernel's average decays over about a minute, so a job started a few seconds ago may not show in it yet, and two jobs started together can both be admitted at a load the second would have been refused at a minute later. Why: code-audit-2 saw `app/web` full suites hit test timeouts at a load average of about **10.7 on 8 CPUs with two heavy jobs running** (2026-11-24). `HARNESS_HEAVY_TEST_LOADAVG` (a file in `/proc/loadavg`'s format) stands in for it in tests, honoured only beside `HARNESS_HEAVY_TEST_HOME`.
- **The disk floor.** No heavy job is admitted — the first or a second, exclusive or not — while a filesystem holding `/tmp` or the heavy lock's home has less than **5 GB** free (5120 MB, the space `statfs` says an unprivileged user can use; set `HARNESS_HEAVY_MIN_FREE_DISK_MB` to change it). The job waits, as for memory, and says which filesystem and how much is free (`the filesystem at / (holding /tmp and /home/user) has <n> MB free, under the 5120 MB every heavy job needs (HARNESS_HEAVY_MIN_FREE_DISK_MB); waiting …`), and starts once it rises; a `--wait` that runs out exits 2 with `heavy not admitted: …` and the same reason. Like the memory figure it is a snapshot at admission, read under the admission flock; a free-space read that fails is an error, never a pass. Why: ubuntu-pc's disk filled at 2026-11-21T23:52Z and stayed full about 41 hours, with no trace of what filled it, and the full disk emptied Polar network 1's bitcoind `settings.json` ([bitcoind settings.json](#bitcoind-settingsjson)). `HARNESS_HEAVY_TEST_DISKFREE` (a file holding a figure in MB) stands in for every filesystem's free space in tests, honoured only beside `HARNESS_HEAVY_TEST_HOME`.
- **The worker cap.** A job that takes its slot while another is held gets `VITEST_MAX_WORKERS=3` in its command's environment (`HARNESS_HEAVY_SHARED_WORKERS` to change it); a job that starts alone gets none. The cap is live: `app/web/vitest.config.ts` has read the variable since #433, and `app/api/vitest.config.ts` since code-audit-2's "vitest worker conflict and no-tests-ran" (2026-11-24). Both set **`maxWorkers` only**, with `minWorkers` fixed at 1, so an explicit `--maxWorkers=<n>` on the command line wins over the cap without error (before, `--maxWorkers=2` under the cap threw `options.minThreads and options.maxThreads must not conflict` and ran no test). Both configs also fail a run in which zero tests executed (`NO TESTS RAN`, exit 1), except a run given `--reporter=…`, which replaces the guard. `heavy acquire` prints it as a `VITEST_MAX_WORKERS=3` line when it applies, for the caller to set.
- **Exclusive.** `heavy run --exclusive`, `heavy acquire --exclusive` and `lock acquire --slot N --exclusive` take every slot, in order, holding each while waiting for the next, so they wait until all are free; while one waits, no other job is admitted to a slot it frees. Use it for Polar gates, captures and measurement runs. The Stop hook never takes it.
- **The kernel holds it.** Each slot is a `flock` on its file, taken with util-linux `flock(1)` (`/usr/bin/flock`, 2.39.3 on both machines). The command receives its slot as fd 9 (an exclusive command, its further slots as fd 10, 11, …), so it holds the slot even if the wrapper is SIGKILLed, and the kernel frees the slot the moment the last process holding that descriptor exits, however it exits — a crash frees exactly the crashed job's slot. There is no take-over and no stale lock to clear. A shell passes fd 9 on to what it starts; **a Node or Python process does not** (Node marks inherited descriptors close-on-exec; Python's `subprocess` closes every descriptor above 2 in its children unless it is named in `pass_fds`), so if such a command is SIGKILLed alone while its own children run on, its slot frees early. Never delete `heavy.lock` or a `heavy-<k>.lock`: a new file would be a second lock. Each slot's info file beside it (`heavy.info.json`, `heavy-<k>.info.json`) names its holder, for display (and the exclusive-waiting check) only. `history.log` lines name the slot: `lock="heavy"` for slot 0, `lock="heavy-1"` for slot 1.
- **The job token.** What belongs to a heavy job is carried in the environment, never by which process started which: `HARNESS_HEAVY_JOB=<holder>:<holder pid>`. `heavy run` sets it for its command, and the Stop hook for its checks; `heavy acquire` prints it. A process counts as inside the job when its `HARNESS_HEAVY_JOB` is some slot's live holder's (recorded in that slot's info file) and that holder still has the slot's file open. **A token holds exactly one slot** (every slot, if exclusive): inside the job, `heavy run` runs its command without acquiring again — never taking a second slot — and `heavy acquire` refuses at once (`already held by this job (<holder>); nothing acquired`). **Concurrency inside one token is the caller's job:** two `heavy run`s started with the same token both run, at once.
- **The lock order is heavy, then setup, then the slot** ([The lock order](#the-lock-order-heavy-first-then-the-slot)): `lock acquire --slot` takes one heavy slot (every slot with `--exclusive`) before the slot unless its job already holds heavy; a heavy holder may wait for a slot; a slot holder never waits on heavy, and neither does setup's holder (`heavy run`, `heavy acquire` and its own `lock acquire --slot` without a token refuse at once while `HARNESS_HOLDER`, or the `--holder`, holds setup).
- **Callers that cannot wrap** (a Polar gate driven across many separate commands): `heavy acquire --holder <h> [--pid <pid>] [--wait <s>] [--exclusive]` starts a small detached holder process that keeps its slot until `heavy release --holder <h>` stops it, and prints the token. Set it in every command of the job; a command without it is outside the job, and waits for heavy like anyone else. (A wrapper that builds its children's environment from scratch drops it: bitcorn-workflow's `tests/browser-slot.py` passes only `PATH`, `HOME` and `LC_ALL` to `lock acquire`, so inside a heavy job its acquire does not see the token, takes heavy for itself, and waits on the job it runs in.) With `--pid`, the holder also lets go when that process exits. Release refuses another job's slot; `heavy release --force --reason "<why>" [--slot <k>]` stops a holder process whoever it was acquired for (`--slot` picks one when several match); it cannot take a slot from a running `heavy run`, which frees only when its command ends.
- **The Stop hook** (`scripts/verify-gate.mjs`) takes a slot for its tsc and vitest by the same admission (limit, memory check, disk floor, worker cap), waiting up to 5 minutes, and hands it to each check as its fd 9, with its token. If none is admitted in time, the hook blocks once with `verification not run: heavy lock held by <holder> since <time> (heavy) and …; run it when the lock frees` (or, when the disk floor kept it out, `verification not run: the filesystem at … has <n> MB free, under the 5120 MB every heavy job needs …`); on the second try it waits at most 10 s more, then lets the session end, unverified. An error taking the lock takes the same path. It never reports a pass for checks that did not run.
- **Why a slot limit and a memory check, not just fewer workers.** code-audit-2's newer figures (2026-11-20): a full `app/web` suite on ubuntu-pc peaks at about 1,900 MB total at vitest's default worker count (the main process and its workers together), and about 1,052 MB at `VITEST_MAX_WORKERS=2`. A single suite is not the memory risk on this 15 GB machine; unbounded overlapping heavy jobs are. Two may overlap when the snapshot says there is room; a third waits.
- **Mixed versions while this rolls out.** Slot 0 is the single lock's own file, `heavy.lock`, so a checkout whose `harness-slot.mjs` predates the slots and a checkout after them exclude each other on it: an old-version job occupies slot 0 as far as new code can tell, and new code on slot 0 makes old code wait. What old code does not do is look at `heavy-1.lock`, the memory check or the admission lock, so an old-version job and a new-version job on slot 1 can overlap — two jobs, within the limit — and the new job's memory check still sees slot 0 held. `--exclusive` takes `heavy.lock` too, so it excludes old-version jobs as well.

## Captures

A capture is a screenshot set of the web UI, taken by a Claude Code session launched with `claude-capture`. That session loads two Playwright MCP servers from `~/.bitcorn-dev/playwright/capture-mcp.json`, both pinned at `@playwright/mcp@0.0.83`: `playwright` (Chromium, headed) and `playwright-webkit` (WebKit, headless). The OptiPlex's file has `playwright-webkit` only. A capture is heavy and needs the machine alone: run it under `heavy run --exclusive` ([the heavy lock](#the-heavy-lock-two-heavy-jobs-at-a-time-on-ubuntu-pc-one-on-the-optiplex)).

The capture files are versioned in `scripts/capture/` and copied into `~/.bitcorn-dev/playwright/` on each machine:

| File | What it does |
|------|--------------|
| `setup-done.js` | Init script. Sets `localStorage.bitcorn_setup_done` on `localhost:5173`–`5175`. The app no longer reads it: a treasury without a saved fee shows its setup page in a capture too, so save one first ([above](#once-per-fresh-slot-four-steps-before-its-first-gate-or-capture)). |
| `theme-probe.js` | Init script. Writes one line, `capture-probe scheme=<light\|dark> data-theme=<…> body-bg=<rgb(…)>`, into an element that is clipped out of sight but stays in the accessibility tree. `browser_snapshot` shows it; screenshots don't. It updates on load, on a `prefers-color-scheme` change and on a `data-theme` change. It has no role and no `aria-live`, and runs on `localhost:5173`–`5175` only. |
| `scheme-light.json`, `scheme-dark.json` | MCP config files: `{"browser":{"contextOptions":{"colorScheme":"light"}}}` (or `"dark"`). |
| `add-theme-probe.mjs` | Install helper. Adds `--init-script <theme-probe.js>` after `--init-script …/setup-done.js` in every server of a `capture-mcp.json`. Idempotent. |
| `prove-color-scheme.mjs` | The proof, without the MCP: WebKit headless against a page it serves itself. |

### Why the scheme is set at launch

The reasons, checked against the `playwright-core` that 0.0.83 runs (`1.64.0-alpha-1790635538000`, `lib/coreBundle.js`):

- **`browser_emulate_media` is page-scoped.** Its handler calls `tab.page.emulateMedia(…)` (`:68058`), so it never reaches a new tab. It was also seen not to survive a navigation when set on a page already loaded dark (kraken-autobuy, 2026-11-30, reproduced). Set on a blank browser before the first load, it held. Its reply is the same either way.
- **A config file sets it for the whole context.** `PLAYWRIGHT_MCP_CONFIG` names a config file (`:74470`). Its `browser.contextOptions` is passed to `browser.newContext(…)` for the isolated context (`:75625`), and every page falls back to the context's scheme (`:23866`). The CLI flags don't clobber it: `contextOptions` is merged key by key (`:74549`). There is no `--color-scheme` flag in 0.0.83.
- **With no scheme config, pages are light**, not the desktop's scheme: `contextOptions.colorScheme ?? "light"` (`:23866`). Forgetting the scheme gives a light set that looks right.
- **Both init scripts stay on the CLI** as repeated `--init-script` flags. A CLI `--init-script` *replaces* a config file's `initScript` list instead of adding to it (`:74542`), so splitting them across the two would silently drop one.
- **The variable reaches the servers** because Claude Code passes its whole environment to stdio MCP servers. Checked 2026-11-30 on ubuntu-pc with Claude Code 2.1.332: every variable of a running `claude-capture` process was present in its `playwright-mcp` child.

### Install

On **ubuntu-pc**, from a checkout that has `scripts/capture/`:

```bash
D="$HOME/.bitcorn-dev/playwright"
cp scripts/capture/setup-done.js scripts/capture/theme-probe.js scripts/capture/scheme-light.json scripts/capture/scheme-dark.json "$D/"
cp "$D/capture-mcp.json" "$D/capture-mcp.json.bak-$(date +%F)"
node scripts/capture/add-theme-probe.mjs "$D/capture-mcp.json" "$D/theme-probe.js"
```

On the **OptiPlex** (`harnessagent`), from the same checkout on ubuntu-pc. A non-interactive ssh has no `node` on PATH (nvm loads only in interactive shells), so the helper runs through nvm's path, and `~` expands on the OptiPlex:

```bash
N="v$(cat .nvmrc)"
scp scripts/capture/setup-done.js scripts/capture/theme-probe.js scripts/capture/scheme-light.json scripts/capture/scheme-dark.json harnessagent@bitcorn-harness:.bitcorn-dev/playwright/
ssh harnessagent@bitcorn-harness 'cp ~/.bitcorn-dev/playwright/capture-mcp.json ~/.bitcorn-dev/playwright/capture-mcp.json.bak-$(date +%F)'
ssh harnessagent@bitcorn-harness "~/.nvm/versions/node/$N/bin/node --input-type=module - ~/.bitcorn-dev/playwright/capture-mcp.json ~/.bitcorn-dev/playwright/theme-probe.js" < scripts/capture/add-theme-probe.mjs
```

Then, on each machine, replace the `claude-capture` function in that account's `~/.bashrc` with this one, and open a new shell:

```bash
claude-capture() {
  case "$1" in
    light|dark) ;;
    *) echo "usage: claude-capture light|dark [claude args…]" >&2; return 2 ;;
  esac
  local scheme="$1"; shift
  PLAYWRIGHT_MCP_CONFIG="$HOME/.bitcorn-dev/playwright/scheme-$scheme.json" \
    claude --mcp-config "$HOME/.bitcorn-dev/playwright/capture-mcp.json" \
    --settings '{"enabledPlugins":{"chrome-devtools-mcp@claude-plugins-official":true}}' "$@"
}
```

The server names stay `playwright` and `playwright-webkit`, so the `browser_evaluate` and `browser_run_code_unsafe` deny rules in `~/.claude/settings.json` still cover them. A new server name would not be covered until it had deny rules of its own.

### Launch with a scheme

```bash
claude-capture light      # every page and tab in this session: prefers-color-scheme light
claude-capture dark
```

Launch it with Node 24 first on PATH (CLAUDE.md § This machine). A session holds one scheme for both servers, so a light set and a dark set are two sessions. If the function is called without `light` or `dark`, it refuses and starts nothing.

### Rules

- **Never call `browser_emulate_media` during a capture.** It overrides the session's scheme for one page only, and that page's override doesn't carry over to new tabs.
- **Before shooting, read the probe.** Take a `browser_snapshot` and find the `capture-probe` line. Confirm all three values: `scheme=` is the session's scheme, `data-theme=` matches it, and `body-bg=` is `rgb(250, 247, 242)` for light or `rgb(10, 10, 12)` for dark (`--bg` in `app/web/src/styles.css`). Anything else means the shot is wrong: don't take it.
- **After any scheme change, check a light/dark pair.** A scheme change means a change to the scheme files, `theme-probe.js`, `capture-mcp.json`, `claude-capture`, or the `@playwright/mcp` version. To check, shoot one state in a light session and in a dark session, read both probe lines, and confirm the two shots differ as light and dark.
- **The probe line is not app content.** It is the last child of `<body>` on `localhost:5173`–`5175`, with no role, no `aria-live` and no ref. Leave it out of any count or comparison of what a snapshot shows.
- **Re-prove after changing a capture file** (each run starts a browser, so each takes the heavy lock):

  ```bash
  node scripts/harness-slot.mjs heavy run -- node scripts/capture/prove-color-scheme.mjs                          # 14 checks, exit 0
  node scripts/harness-slot.mjs heavy run -- node scripts/capture/prove-color-scheme.mjs --mutant display-none    # must fail: probe gone from the snapshot
  node scripts/harness-slot.mjs heavy run -- node scripts/capture/prove-color-scheme.mjs --mutant no-scheme       # must fail the DARK checks (falls back to light)
  node scripts/harness-slot.mjs heavy run -- node scripts/capture/prove-color-scheme.mjs --mutant visible-probe   # must fail P2 (the screenshot check)
  ```

- **chrome-devtools-mcp's `evaluate_script` is not denied.** `claude-capture` turns on the chrome-devtools-mcp plugin, and the deny list in `~/.claude/settings.json` names only the Playwright servers' tools. Whether to deny it is Ethan's decision, open in the vault's `BACKLOG.md` ("The user-scope Playwright MCP entry, and chrome-devtools' `evaluate_script`").

## Troubleshooting

**"External/degraded" view in a member tab.** The member instance can't see a channel to `TREASURY_PUBKEY`. Check that (a) the pubkey in `.env.dev.member-*` matches the actual treasury Polar node pubkey exactly, (b) channels are open between treasury and that member node in Polar, and (c) you've mined 6 blocks since opening the channel so it's confirmed.

**Channels stuck in "Pending" forever.** Polar's regtest doesn't auto-mine. Click the Bitcoin Core node → Actions → Mine 6 Blocks.

**API can't read the macaroon — "ENOENT: no such file"**. The `LND_DIR` path in your .env file is wrong. Run `ls ~/.polar/networks/<id>/volumes/lnd/<node>/` and confirm `tls.cert` and `data/chain/bitcoin/regtest/admin.macaroon` exist. Make sure `BITCOIN_NETWORK=regtest` in the env file (otherwise the macaroon path looks for the wrong subdirectory).

**EACCES on database init** — e.g. `Error: EACCES: permission denied, mkdir '/data/db'`. The API is falling back to the production `/data/db` path because `DB_DIR` isn't set in the env file (or wasn't loaded). Set `DB_DIR` in `.env.dev.<role>` to a writable path on your machine — e.g. `/home/<you>/.bitcorn-dev/<role>/db` — and re-run `npm run dev:all`. The directory will be auto-created with mode 0o700 on startup.

**EACCES on master key init** — e.g. `Error: EACCES: permission denied, mkdir '/data/secrets'` triggered the first time you exercise an autobuy credential flow. Same shape as the DB_DIR case: `SECRETS_DIR` isn't set, so the API is falling back to the production `/data/secrets` path. Set `SECRETS_DIR` in `.env.dev.<role>` to a per-role writable path (e.g. `/home/<you>/.bitcorn-dev/<role>/secrets`) and restart the affected instance. The directory will be created lazily on the next encrypt/decrypt call.

**Polar won't launch on Ubuntu 24.04 — "SUID sandbox" error.** Disable the AppArmor unprivileged user namespace restriction. See Prerequisites.

**Polar AppImage won't run — "AppImage requires FUSE".** `sudo apt install libfuse2t64` on Ubuntu 24.04.

**Port already in use.** Either `dev:all` is already running in another terminal, or another process has grabbed 3101–3103 / 5173–5175. The most common cause is orphan API processes from a prior `dev:all` that didn't shut down cleanly when you `Ctrl+C`'d the parent — `concurrently → npm → tsx → node` is enough indirection that SIGINT sometimes doesn't reach the leaf `node` processes. Run `npm run dev:kill` (with the slot's lock held, see [The harness lock](#the-harness-lock)) to force-clear all six dev ports, then re-run `dev:all`. `lsof -i :3101` shows what specifically owns a single port if you want to investigate before killing.

**Polar regtest recovery — symptom → action.**
Container names embed the Polar network id: `polar-n<id>-<Node>`, so `polar-n1-*` is network 1 (`ls ~/.polar/networks/`). The commands below use network 1 and the compose hostnames `Treasury`, `Farmer1`, `Merchant1`, `External-Peer-1`, `backend1` — substitute yours. Each symptom is something you observe directly; match on it, not on a similar-looking error.
- *All LND containers crash-loop (`Restarting (1)`) and log `lookup polar-n1-backend1 … server misbehaving`* → bitcoind is down. `docker start polar-n1-backend1`. Details in the next entry.
- *LNDs are up, `lncli getinfo` shows `synced_to_chain: false` even though `block_height` matches bitcoind, and the log shows `Syncing to block chain … best_block_time=<days ago> is_synced=false`* → the tip is stale. The stale tip was seen after the harness sat idle on both ubuntu-pc and the OptiPlex; the peer loss that comes with it, Treasury's peers dropping, was observed on the OptiPlex only, where one block fixed both. See [Polar regtest gate: stale tip](#stale-tip).
- *`-8: Block height out of range` after an unclean host stop* → bitcoind lost a block the LND wallet had already saved, so the wallet is ahead of bitcoind. Mine one block at a time (the command is in [Polar regtest gate: stale tip](#stale-tip)) and after each, re-check `docker logs --tail 50 polar-n1-<Node>`, until the `-8` lines stop and LND logs `Chain backend is fully synced!`. Don't use the `start_height=` value in LND's log as a target: it is bitcoind's height, not the wallet's. Extra regtest blocks are harmless. Precedent: 2026-10-09, when six blocks mined at once cleared it and the wallet rolled back the orphaned block.
- *After **any** Docker daemon restart* → Treasury can be missing peers, so check every time. See [Polar regtest gate: stale-IP peer drop](#stale-ip-peer-drop).
- *Checking any of the above in logs* → always `docker logs --tail N <container>`. A full read (no `--tail`, or `--since`) can stop silently at a corrupt json-file log entry; on the dev machine it stops at 2026-09-29, so a grep over it misses everything since and looks like "nothing logged".

**Polar bitcoind container exited; LND containers in restart loop.**
*Symptom:* `docker ps` shows all four `polar-n1-*` LND containers in `Restarting (1) X seconds ago`. `docker ps -a` shows `polar-n1-backend1` as `Exited (0)` rather than `Up`. LND logs (`docker logs polar-n1-Treasury --tail 20`) show repeated lines like `unable to create partial chain control: lookup polar-n1-backend1 on 127.0.0.11:53: server misbehaving`.
*Diagnosis:* A Docker daemon restart — routine `apt` upgrades of `docker-ce`/`containerd` trigger one — brings back only containers that have a restart policy; any container without one stays stopped. The LND containers have `restart: always`; bitcoind (`backend1`) had no policy, so it stayed `Exited (0)` and the LNDs crash-looped without a backend, unable to resolve it via Docker's internal DNS. On the dev machine this left bitcoind down from 2026-10-19 until 2026-10-28.
*Workaround:* `docker start polar-n1-backend1`. The LND containers recover on their next restart attempt (about once a minute) once bitcoind's DNS resolves. If they then sit at `synced_to_chain: false`, the tip is stale — mine one block (see [Polar regtest gate: stale tip](#stale-tip)). Confirm with `docker ps --format "{{.Names}} {{.Status}}" | grep polar`. Polar Desktop may briefly show the network as "stopped" in its UI until you click into it; the containers are running regardless.
*Restart policy:* see [Polar regtest gate: restart policy](#restart-policy).

**`lncli` inside a Polar LND container fails to find its files.** Run it as the `lnd` user: with `docker exec -u lnd polar-n1-<Node> lncli --network regtest …`, `--lnddir` isn't needed (observed 2026-10-28). Whether running as root needs `--lnddir=/home/lnd/.lnd` — the earlier advice, on the grounds that root's default `/root/.lnd` doesn't exist in the container — is unverified.

**`lncli closechannel` exits 1 with `latest fee proposal exceeds max fee`.** The channel may still close, at a higher fee. The exit code reports the first fee negotiation: the peer asked for more than your cap, which is 3 times your own fee unless you pass `--max_fee_rate`. When the peer reconnects, LND starts the close again at its own fee estimate, not yours. Seen on LND 0.20.0 on 2026-11-17: asked for 1 sat/vB, retried 8 seconds later, broadcast at about 25 sat/vB. So before you run it again, look for the close with `lncli pendingchannels`. A higher `--max_fee_rate` makes the first negotiation likelier to succeed (LND's help text; not tried here).

**`npm run dev:loopserver` fails or crash-loops.** It runs on Polar's bridge network (`polar-network-1_default`), so the Polar network must be up first; otherwise `docker run` fails with `network polar-network-1_default not found`. It reaches External-Peer-1 and backend1 by container name (`polar-n1-External-Peer-1:10009`, `polar-n1-backend1:18443`), and `docker logs bitcorn-loopserver --tail 20` shows which one it could not reach. Its embedded Postgres stays inside the container, so a Postgres on the host's 5432 no longer collides with it.

**No `sqlite3` CLI on the host (or installed version too old).**
*Symptom:* `sqlite3 ~/.bitcorn-dev/treasury/db/bitcorn.sqlite` returns `command not found`, or the installed CLI is older than the schema expects and some PRAGMA queries fail.
*Diagnosis:* The Bitcorn API uses `better-sqlite3` (Node) as its SQLite driver, so there's no project requirement on a host `sqlite3` binary. Most dev environments don't have one installed.
*Workaround:* Use `better-sqlite3` directly via `node -e` — it's already a project dependency under `app/api/node_modules`:
```bash
cd app/api
node -e "
const Database = require('better-sqlite3');
const db = new Database('/home/<you>/.bitcorn-dev/treasury/db/bitcorn.sqlite', { readonly: true });
console.log(db.prepare('SELECT * FROM subscription_policy').get());
"
```
Same pattern works for inspecting an Umbrel API container's DB when SSH is your only access:
```bash
sudo docker exec bitcorn-lightning-node_api_1 node -e "
const Database = require('better-sqlite3');
const db = new Database('/data/db/bitcorn.sqlite', { readonly: true });
console.log(db.prepare('SELECT scope, expires_at FROM subscription_local_token').get());
"
```
Note Umbrel containers using the older docker-compose underscore naming convention (`bitcorn-lightning-node_api_1`) vs the newer dash convention (`bitcorn-lightning-node-api-1`) — check `docker ps` if commands fail with "No such object."

**`gh pr edit <n> --base <branch>` silently fails to retarget the PR.**
*Symptom:* You run `gh pr edit 161 --base develop` to retarget a stacked PR after its parent merged. The command outputs a GraphQL deprecation warning about Projects (classic) and exits 0 with no further confirmation. `gh pr view 161 --json baseRefName` afterward still shows the OLD base. If you proceed to `gh pr merge 161 --merge`, the merge lands in the wrong base branch, stranding the work on a defunct intermediate branch.
*Diagnosis:* Observed in `gh` CLI version 3.114.x. The `--base` retargeting is implemented as a GraphQL mutation, and the (unrelated) Projects-classic deprecation warning short-circuits the actual mutation while still returning a success exit code. The REST endpoint for the same operation isn't affected.
*Workaround:* Bypass `gh pr edit` and call the REST endpoint directly:
```bash
gh api -X PATCH /repos/<owner>/<repo>/pulls/<n> -f base=<new-base-branch>
```
Returns the full updated PR object as JSON. `.base.ref` confirms the new base immediately.
*Verification (run after either retargeting method):*
```bash
gh pr view <n> --json baseRefName -q '.baseRefName'
```
Should print the NEW base. **Never trust the absence of an error message** — `gh pr edit --base` has shipped this silent-failure mode in at least one production gh CLI version, so verify the retarget took before proceeding to merge.
*Historical incident:* during the v1.14.0 release flow on 2026-05-11, PR #161's retarget from `feature/subscription-detection` to `develop` silently failed via this bug. The subsequent merge landed Stage 3's code on `feature/subscription-detection` (already a defunct branch since `feature/subscription-detection` itself had just merged to develop), so the Stage 3 commit was stranded one branch deep. Recovery required opening a fresh PR (#163) from the same head branch to develop. The lesson: verify with `gh pr view --json baseRefName` after every retarget, regardless of whether the retarget command appeared to succeed.

## Resetting state

**Soft reset (preserves channels and balances).** Stop the network in Polar, then start it again. Existing data persists across restarts.

**Hard reset (clean keys, fresh wallets, no channels).** Stop the network in Polar, click the network's three-dot menu and delete it, then create a new network with the same name. You'll need to re-deposit funds and reopen channels.

If you want to script a reset, the network state lives at `~/.polar/networks/<id>/` — Polar reconstructs from this on next start.

**Closing Polar may take the network down with it.** The two harness hosts have behaved differently:

- **On the OptiPlex** (Polar v4.0.0), quitting the GUI with SIGTERM did a full `docker compose down` of the network it was running: containers and the compose network removed, node data kept. A stopped network was left alone.
- **On ubuntu-pc**, Polar is not running, yet its network's containers have existed since 2026-09-24 (`backend1` since 2026-08-18) and were `Up 10 days` on 2026-11-12. There, the network has stayed up with Polar closed.

Why the two differ is not established, and neither machine's Polar settings mention stopping or shutdown. **So after closing Polar, check `docker ps`.** If the network is down, bring it up without the GUI, from `~/.polar/networks/<id>`:

```bash
USERID=$(id -u) GROUPID=$(id -g) docker compose up -d --pull never
```

This is the command run on the OptiPlex. `--pull never` uses the images already on the host. Then check Treasury's peers and reconnect any that are missing ([Stale-IP peer drop](#stale-ip-peer-drop)): on the OptiPlex, after one compose up Treasury had no peers until they were reconnected by name, and after another they returned on their own.

**Locks:** see [Which lock for what](#the-harness-lock): one network's `docker compose up`/`down` takes that slot's lock, and anything shared takes setup. Coming out of a setup window, hand over with no gap: take the slot before you release setup.

## Polar regtest gate

This section is the single statement of the gate procedure. `docs/RELEASE.md` only points here.

**When it applies.** Changes to money, subscription, rail or tier state.

**What it runs against.** The PR's own head, before merge. A Claude Code session carries it out.

**Where its conditions come from.** The arc's spec writes the pass and fail conditions before the run. The gate session never writes its own, and never adds, drops or softens one.

**The harness it expects.** Polar network 1 with the Step 1 nodes plus `External-Peer-1` and its Treasury channel (Steps A and B of the Loop Fidelity Layer below). That is five containers (`polar-n1-backend1`, `polar-n1-Treasury`, `polar-n1-Merchant1`, `polar-n1-Farmer1`, `polar-n1-External-Peer-1`) and three active Treasury channels, one to each other node, plus External-Peer-1's contact row on Treasury, tagged `external-peer` (Step C). The pre-flight does not check the contact row. On ubuntu-pc, network 1 may also carry its declared extension: a sixth container, `polar-n1-Farmer2`, with no channel, and a channel External-Peer-1 opened to Farmer1 ([Network 1's extension](#network-1s-extension-r-76-r-79-farmer2-and-member-c)). The pre-flight then expects six containers and checks that baseline too. Polar itself stays closed, because a running Polar can rewrite the compose file. Closing Polar has taken the network down on the OptiPlex, so after a setup window check `docker ps`, and bring the network back up without the GUI if it is down ([Resetting state](#resetting-state)).

**The lock.** The whole gate runs with the slot's lock held by the gate's arc ([The harness lock](#the-harness-lock)): acquired with the go before phase 1, the install check, released after the last pre-flight, its one-line report pasted to the orchestrator and kept with the evidence. It is taken before the install because `npm ci` deletes and rewrites `node_modules` in the checkout it runs in, and a slot's processes run from the `node_modules` of the checkout that started them. So no gate may install into a checkout whose slot another gate holds.

**The phases, in this order.**

1. Install check, right after `npm ci` in `app/api` ([Install check](#install-check)).
2. Pre-flight.
3. DB backup ([DB backup and restore](#db-backup-and-restore)).
4. The spec's checks. Before a check that swaps with Loop, run the "Verify reachability" commands in [Step F](#step-f-start-the-loop-layer) (slot N: its own loopd ports): the pre-flight looks at neither loopserver nor loopd.
5. Teardown: [stop the slot's processes](#stopping-a-slots-processes), then the [sha256 restore](#db-backup-and-restore), then the deposit sweep ([Teardown: sweep the deposit addresses](#teardown-sweep-the-deposit-addresses)).
6. Post-run harness state.
7. Pre-flight again.

### Install check

Every gate proves its install is complete by outcome, right after `npm ci` in `app/api` and before the first pre-flight (Ethan's ruling, 2026-12-11). The slot's lock is already held by then: `npm ci` runs under it (see **The lock**, above). Run it from `app/api`, under the Node pinned in `.nvmrc` by its full path, never bare `node`: the shell's default can be Node 20.

```bash
v=$(cat ../../.nvmrc) && case $v in ''|*[!0-9.]*) false;; esac && "$HOME/.nvm/versions/node/v$v/bin/node" -e 'const D=require("better-sqlite3");console.log("sqlite",new D(":memory:").prepare("select sqlite_version() v").get().v)' && ./node_modules/.bin/esbuild --version
```

It loads better-sqlite3 against an in-memory DB and prints `sqlite <version>`, then prints esbuild's version. Any failure means the gate stops as an install fault, not a code failure. That includes a non-zero exit, an error, or a missing line. npm 11's `install-scripts … not yet covered by allowScripts` warning after `npm ci` is expected and harmless today: on npm 11.19.1 the unlisted scripts still run, and npm only warns. If npm ever starts skipping those scripts, this check is what catches it.

### The pre-flight

```bash
node scripts/polar-preflight.mjs
```

It refuses unless the slot's lock is held by `HARNESS_HOLDER` (see [The harness lock](#the-harness-lock)). Run it immediately before each gate, not once per session, because a stale tip can arise while the nodes are up. It takes about 30 seconds, the window for comparing restart counts. It prints one timestamped line per check, then a summary, and writes nothing.

**After an idle stretch, expect it to fail.** With no new block for roughly 2 hours, the regtest tip is stale (see [Stale tip](#stale-tip)), so the first pre-flight after the harness sits idle fails on sync. The stale tip has been seen on both ubuntu-pc and the OptiPlex, and is expected, not a fault. The peer loss that comes with it, Treasury's peers dropping, was observed on the OptiPlex only; there, one block fixed both. It is still a non-zero exit, so in a gate the prompt's `--repair` line and its stop-and-report rule still decide what happens next.

| Exit | Meaning |
|---|---|
| 0 | Every check passed, or passed apart from a WARN (only `deposit-utxos-unledgered` prints one; it never sets the exit code) |
| 1 | At least one check failed |
| 2 | It could not look: docker unreachable, a container missing, or a command errored or printed output that does not parse. Wins over 1. Also: refused by the lock, before any check, with the refusal on stderr and nothing on stdout |

It checks the containers against the pinned set: the five, plus any extension LND the slot's network declares in `~/.polar/networks/networks.json` (today only `Farmer2`, only on network 1: [Network 1's extension](#network-1s-extension-r-76-r-79-farmer2-and-member-c)). An extra container the network does not declare fails. It also checks that Polar is not running, that the compose file still gives `backend1` `restart: unless-stopped`, that bitcoind's `settings.json` is non-empty and parses as a JSON object (`bitcoind-settings`; see [bitcoind settings.json](#bitcoind-settingsjson)), that restart counts hold steady across the window, that bitcoind answers with `blocks` equal to `headers`, that every LND (the four, plus a declared extension) reports `synced_to_chain: true`, and that Treasury's peers and active channels are exactly the three other nodes of the five; an extension node is never one of them. Those last two compare sets as well as counts, so a right count made of the wrong members fails. With `Farmer2` declared it adds one line, `extension:Farmer2`. Every slot resolves its network from `networks.json`, slot 1 included (by id 1, printing no `slot` line). If that file cannot be read, every check is CANNOT-LOOK. It uses the active docker context or `DOCKER_HOST`.

It also reads the slot's treasury DB (`~/.bitcorn-dev/treasury/db/bitcorn.sqlite`; slot N, `~/.bitcorn-dev/slot-N/treasury/db/bitcorn.sqlite`) and Treasury's `listunspent`. It never opens the live DB files: any SQLite open of a WAL-mode DB, read-only included, can write its `-shm`, beside files the restore verifies by sha256. It copies `bitcorn.sqlite` and, if present, its `-wal` (not the `-shm`, which SQLite rebuilds) into a fresh temp directory, reads the copy read-only with the `sqlite3` CLI, and deletes the directory, on failure too. If the live files' size or mtime changed during the copy, a writer was active and the copy may be torn. A slot's API can be running when the pre-flight runs (slot N's commands below run it after `dev:all`), so a torn copy is retried, up to 3 attempts 250 ms apart; a third torn copy is CANNOT-LOOK, never a count. The line reports `copy-attempts=N`. Its `deposit-utxos-unledgered` line lists every UTXO at a subscription deposit address whose outpoint is in neither `subscription_payment` nor `subscription_pending_attribution`: one the API's next scan would credit. It is non-blocking: any is a WARN, with the count and the outpoints, and does not change the exit code. The WARN is expected in a gate that deliberately reproduces a restore replay; otherwise it means the teardown sweep was skipped ([Teardown: sweep the deposit addresses](#teardown-sweep-the-deposit-addresses)). A DB or wallet it cannot read is still CANNOT-LOOK, which fails the run, never a zero. It writes nothing, `--repair` included.

The check needs the `sqlite3` CLI on the host; without it, the check reports CANNOT-LOOK. ubuntu-pc has `3.45.1-1ubuntu2.8`. The OptiPlex had none: `3.45.1-1ubuntu2.9` was installed there on 2026-11-13 under the outside-code adoption rule, pinned to that host's own `libsqlite3-0` version. Check a host with `dpkg-query -W sqlite3 libsqlite3-0`.

`--repair` is opt-in and makes exactly two writes, re-checking after each. It mines one block, only when every LND was read and every unsynced LND matches bitcoind's best height and hash; one mismatch and it mines nothing. It runs `lncli connect` by hostname, only for an expected peer missing from Treasury. After a mined block it first gives the missing peers about 10 seconds to return by themselves, so the report names the cause: `peer-returned:<node>` is a peer the block brought back ([Stale tip](#stale-tip)), and `repair-peer:<node>` is one it had to connect, usually for a stale IP. An unexpected peer stays a FAIL. It never restarts or stops a container or the daemon, never edits the compose file or bitcoind's `settings.json`, and never opens or closes a channel. A mined block advances the regtest chain, and the teardown does not undo it.

### Readiness probes

To wait for a slot's API, probe only routes with no side effects. A probe that mints an address advances the wallet's address index, which the restore does not put back ([Evidence](#evidence)). Source: kraken-autobuy's recon at `develop` 7d13a93 (2026-11-30); each line re-read against the handlers at that commit.

- **SAFE — API up:** `GET /health`. One `SELECT 1`; no role, LND or Worker (`app/api/src/index.ts:565`, the first route in `dispatchRequest`). 200 `{"status":"ok","db":"ok"}`, 500 if the DB fails.
- **SAFE — Auto-Buy routes live:** `GET /api/autobuy/alerts/badge-count`. One `SELECT` (a `COUNT(*)`) on `autobuy_alerts` after the role read (`index.ts:5182`, `getBadgeCount` in `app/api/src/autoBuy/alertStore.ts:175`). 403 `Node role required` until `lnd_node_info` has a row. The first LND read writes one (`persistNodeInfo`, `app/api/src/lightning/persist.ts:6`), with role `external` until the sync loop classifies the node. So a 200 means the row exists, not that the role is treasury or member.
- **NEVER — `GET /api/autobuy/status`:** when `autobuy_config.withdraw_address` is empty, it mints an LND address and writes it to that column (`index.ts:5015`, `ensureWithdrawAddress` in `app/api/src/autoBuy/scheduler.ts:1475`).
- **NEVER — `POST /api/node/address`:** mints a new address on every call (`createLndChainAddress` in `app/api/src/lightning/lnd.ts`).
- **NEVER — `POST /api/coinbase/onramp-session`:** mints a new address on every call and asks the Worker for a session token (`handleBitcoinOnrampSession` in `app/api/src/api/coinbase-onramp.ts`). When `COINBASE_APP_ID` or `COINBASE_WORKER_URL` is unset it returns 503 before minting, but don't rely on that.
- **NEVER, on a member's API — `GET /api/subscription/status`, `GET /api/subscription/pay-from-node/quote` and `GET /api/profile/auto-pay`:** each fetches the treasury's status and, when it verifies and the node has no deposit-address pin yet, writes the first one (`ensurePin` in `app/api/src/subscription/depositAddressPin.ts`, called from `memberStatusClient.ts` and `payFromNode.ts`). That fixes the address the node will pay. The auto-pay scheduler's tick writes it the same way with no probe at all, so a gate about the first pin reads `subscription_deposit_address_pin` before it starts the member's API.

### Auto-Buy in a gate

The API refuses every scheduled Auto-Buy tick unless `AUTOBUY_ENABLED=true` is in its process environment. `autoBuyEnabled: process.env.AUTOBUY_ENABLED === "true",` is read once, when the API starts (`app/api/src/config/env.ts:148`). Then `if (!ENV.autoBuyEnabled) return { ok: false, reason: "env_kill_switch" };` (`app/api/src/autoBuy/caps.ts:27`) runs first in each tick, which returns silently on it, writing no row, no alert and no log line (`app/api/src/autoBuy/scheduler.ts:286`). Catch-up refuses on it with `not_schedulable` (`scheduler.ts:934`). The dev env files deliberately do not set it (Ethan's ruling, via the arc chat). A gate that exercises Auto-Buy exports it in its `common.sh` before starting the APIs. That reaches the API because `run` starts the script's shell with the caller's environment (`scripts/harness-slot.mjs:2313`), and dotenv-cli never overrides a variable already set (`scripts/harness-slot.mjs:40-42`). This was checked on 2026-12-07 with the locked dotenv-cli 11.1.0: an exported `true`, run against an env file that set `false`, arrived as `true`. Record the evidence from the running API, not from the shell:

```bash
export AUTOBUY_ENABLED=true   # in common.sh, before any dev:* script
# Evidence, once the APIs are up (slot 1's treasury API listens on 3101):
tr '\0' '\n' < /proc/$(lsof -t -nP -iTCP:3101 -sTCP:LISTEN)/environ | grep '^AUTOBUY_ENABLED='
```

### Stopping a slot's processes

Never use `pkill -f`: its pattern is also in the command line of the shell running it, so it matches that shell too. Stop processes by exact PID, taken from `lsof` on the slot's listening ports (what `npm run dev:kill` does; `node scripts/harness-slot.mjs command dev:kill --print` lists the ports) or recorded at start. Killing only the listener leaves the API's `tsx watch` wrapper running (`app/api/package.json:9`). Once its child has died from a signal, the wrapper no longer exits on SIGTERM: it relays the signal to the dead child, prints `Process didn't exit in 5s. Force killing...`, and stays up. This was seen on 2026-12-07 under the locked tsx 4.23.15, on a throwaway script, not the API. With its child alive, the wrapper did exit on SIGTERM. So SIGKILL each listener's whole process group, then confirm the ports are free. The API has no SIGTERM handler (`grep -rn SIGTERM app/api/src` finds none), so SIGKILL loses nothing. Start the APIs with `setsid npm run dev:all … &`. Neither npm nor concurrently gives its children a group of their own, so without `setsid`, a background job from a non-interactive gate shell joins that shell's group. The snippet refuses to kill that group:

```bash
P=3101,3102,3103,5173,5174,5175   # slot 1's APIs and web; slot N: dev:kill --print
me=$(ps -o pgid= -p $$ | tr -d ' ')
for g in $(lsof -t -nP -iTCP:$P -sTCP:LISTEN | xargs -r ps -o pgid= -p | tr -d ' ' | sort -u); do
  if [ "$g" = "$me" ]; then echo "group $g is this shell's: not killed"; else kill -KILL -- "-$g"; fi
done
lsof -nP -iTCP:$P -sTCP:LISTEN || echo "ports free"
```

### DB backup and restore

One method, so every gate's "restored by sha256" means the same thing: a sha256 list and a tar of the slot's `db` directories, first used on 2026-11-17. **Stop the slot's processes first, both times** ([Stopping a slot's processes](#stopping-a-slots-processes)): a running API writes to these files.

**Backup** (phase 3), into a new directory outside the four:

```bash
cd ~   # the list's and the tar's paths are relative to it
B=<backup dir, absolute>; mkdir -p "$B"
DBS=(.bitcorn-dev/{treasury,member-a,member-b,alert-test}/db)   # slot N: (.bitcorn-dev/slot-N/{treasury,member-a,member-b}/db)
find "${DBS[@]}" -type f -print0 | sort -z | xargs -0 sha256sum > "$B/manifest.sha256"
tar -cpf "$B/db-dirs.tar" "${DBS[@]}"
```

Slot 1's fourth directory, `alert-test`, belongs to no script on this page; leave it out on a host that has none. Add `member-c` when the gate starts [member-c](#network-1s-extension-r-76-r-79-farmer2-and-member-c).

**Restore** (phase 5), with `B` and `DBS` set as above:

```bash
cd ~
tar -xpf "$B/db-dirs.tar"
sha256sum -c "$B/manifest.sha256"      # every line OK
find "${DBS[@]}" -type f | wc -l       # the same number as the next line
wc -l < "$B/manifest.sha256"
```

`tar` puts files back but removes none. A higher count means a file the gate made is still there, and a leftover `-wal` beside a restored `bitcorn.sqlite` can change what the DB holds. Delete each extra file by its exact name, then run the last three commands again, before anything opens the DB.

**`treasury/db-copy` isn't in the backup, and the restore doesn't touch it.** Within the hour the treasury's API puts a copy of its database there, beside `db` (`docs/DATABASE.md`, the safe copy; slot N: `~/.bitcorn-dev/slot-N/treasury/db-copy`). List the folder before the gate (`ls ~/.bitcorn-dev/treasury/db-copy`), and in the teardown delete by name the files that the gate added.

### Reading a backup

Never open a slot's SQLite backup in place, with any tool, `sqlite3 -readonly` included: an open of a WAL-mode DB writes its `-shm`, and the restore verifies the backup by sha256. This was seen on 2026-12-07 with sqlite3 3.45.1, on a scratch backup taken with its `-wal` and `-shm`: one `-readonly` `SELECT` changed the `-shm`'s sha256 and left the other two files alone. Copy the main file and its `-wal` if present (not the `-shm`, which SQLite rebuilds) into a fresh temp directory, and read the copy. Re-verify the backup's hashes after any inspection:

```bash
B=<backup dir>; T=$(mktemp -d)
cp "$B/bitcorn.sqlite" "$T/"; if [ -e "$B/bitcorn.sqlite-wal" ]; then cp "$B/bitcorn.sqlite-wal" "$T/"; fi
sqlite3 -readonly "$T/bitcorn.sqlite" "<query>"; rm -rf "$T"
sha256sum -c <the backup's sha256 list>   # every line OK, or the backup is no longer the one recorded
```

### bitcoind settings.json

*Symptom:* the pre-flight prints `FAIL bitcoind-settings file=<path> empty (0 bytes) repair=docs/dev-setup.md#bitcoind-settingsjson …` (or `does not parse`, `is not a JSON object`, `absent`), and `polar-n<id>-backend1` restart-loops: bitcoind will not start on a `settings.json` it cannot read.

The file is the one bitcoind reads, found from the network's compose file: `backend1`'s volume onto `/home/bitcoin/.bitcoin`, then `regtest/settings.json` (Bitcoin Core keeps it in the network's own data directory). For network 1 that is `~/.polar/networks/1/volumes/bitcoind/backend1/regtest/settings.json`; a copy at the volume's top level is not read and not checked. The pre-flight only reads it, `--repair` included.

*Cause seen:* a full disk. On 2026-11-21 ubuntu-pc's disk filled (see the heavy lock's [disk floor](#the-heavy-lock-two-heavy-jobs-at-a-time-on-ubuntu-pc-one-on-the-optiplex)) and network 1's `settings.json` was left at 0 bytes, which broke that network until it was repaired on 2026-11-23.

*Repair*, holding the slot's lock (a gate's arc holds it already). **These steps have not yet been run end to end as written.** They are assembled from the 2026-11-23 repair of network 1 and from Bitcoin Core writing a new `settings.json` when it starts without one.

1. Make room first: `df -h / /tmp`. A repair onto a full disk fails the same way.
2. From `~/.polar/networks/<id>`, stop the network: `docker compose stop`.
3. Move the bad file aside; never delete it (it is the evidence): `mv volumes/bitcoind/backend1/regtest/settings.json volumes/bitcoind/backend1/regtest/settings.json.corrupt-$(date -u +%F)`.
4. Start the network: `USERID=$(id -u) GROUPID=$(id -g) docker compose up -d --pull never`. bitcoind, finding no `settings.json`, writes a new one as it starts: a JSON object holding only a `_warning_` key (193 bytes on 2026-11-23).
5. Re-run the pre-flight. Expect what an unclean stop leaves behind: a stale tip ([Stale tip](#stale-tip)), and possibly `-8: Block height out of range` if bitcoind lost a block the wallets had ([Troubleshooting](#troubleshooting)). On 2026-11-23 one block was lost and is not recoverable, and a block was mined after the repair.

### Stale tip

*Symptom:* LNDs are up, `lncli getinfo` shows `synced_to_chain: false` even though `block_height` matches bitcoind, and the log shows `Syncing to block chain … best_block_time=<days ago> is_synced=false`.

`synced_to_chain` isn't only about height: LND also requires the tip's wall-clock timestamp to be recent (roughly 2 hours), and regtest only mines when you tell it to, so an idle network goes stale with every node on the same block. In the app, the `lnd_node_info.synced_to_chain` column shows the same flag, the API logs `membership_status: unsynced` for the local node, and code that gates on sync status (e.g. the autobuy scheduler, the rate-limited payment endpoint) treats the node as not ready. A treasury API started while its LND is unsynced answers members who aren't paid up with 503 `treasury_unreachable` until a block is mined (`subscription/firstLook.ts`).

Mine one block to an unspendable output, with `--repair` or by hand: `docker exec -u bitcoin polar-n1-backend1 bitcoin-cli -regtest generatetodescriptor 1 "raw(6a)"`. `-u bitcoin` because cookie auth only works as that user, and `raw(6a)` is a bare OP_RETURN, so no wallet is needed and nothing spendable is created. All LNDs flip to synced within seconds.

**The peers can go with it**, observed on the OptiPlex only. There, on 2026-11-11, with the newest block about 2h27m old, all four LNDs were unsynced, Treasury had no peers, and `lncli connect` failed with `server is still in the process of starting`. One block mined by hand with the command above fixed both: the LNDs synced, and peers and channels returned on their own, with no reconnect. That `--repair` clears both in one run is not verified.

### Stale-IP peer drop

After any Docker daemon restart, Treasury can be missing peers. Container IPs change on restart and LND redials the IPs it cached, so the spokes reconnect on their own only sometimes (on 2026-10-28 it happened once; after the next daemon restart two peers needed a manual reconnect). The redials show in the log as `connection refused`, `EOF`, or `chacha20poly1305: message authentication failed` — the last means the old IP now belongs to a different node.

Reconnect with `--repair` or by hand. Check with `docker exec -u lnd polar-n1-Treasury lncli --network regtest listpeers` (Farmer1, Merchant1 and External-Peer-1 on the gate's harness; a network without the Loop layer has only the first two). For each missing peer, take its pubkey from `docker exec -u lnd polar-n1-<Node> lncli --network regtest getinfo` (`identity_pubkey`), then `docker exec -u lnd polar-n1-Treasury lncli --network regtest connect <pubkey>@<Node>:9735` — the hostname resolves to the container's current IP. This treats the symptom on each run; it does not prevent it.

### Restart policy

As of 2026-10-28, `backend1` has `restart: unless-stopped` on the dev machine — in `~/.polar/networks/1/docker-compose.yml` and on the live container (`docker update --restart unless-stopped polar-n1-backend1`) — and came back by itself through a daemon restart the same day. A Polar rewrite of the compose file drops that line, so the pre-flight checks the file. To check the live container, `docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' polar-n1-backend1`.

### Teardown: sweep the deposit addresses

The sha256 restore puts back the app DBs, not Treasury's LND wallet. A payment made to a deposit address since the snapshot stays in the wallet as a UTXO, while the restored DB has no ledger row for it, so the API's first scan after the restore would credit it again. The teardown therefore spends every UTXO at a deposit address to a Treasury address that is not one (dev-safety R6). Do it after the restore is verified and before any API starts, with the slot's lock still held:

```bash
# 1. The deposit addresses, from a copy of the restored treasury DB, never the live files: an open
#    of the live DB can write its -shm beside the files the restore just verified. Copy the main
#    file and its -wal if present (not the -shm), and read the copy only if neither live file's
#    size or mtime changed during the copy. (Slot N: D=~/.bitcorn-dev/slot-N/treasury/db.)
D=~/.bitcorn-dev/treasury/db; T=$(mktemp -d)
before=$(stat -c '%n %s %y' "$D/bitcorn.sqlite" "$D/bitcorn.sqlite-wal" 2>/dev/null)
cp "$D/bitcorn.sqlite" "$T/"; if [ -e "$D/bitcorn.sqlite-wal" ]; then cp "$D/bitcorn.sqlite-wal" "$T/"; fi
after=$(stat -c '%n %s %y' "$D/bitcorn.sqlite" "$D/bitcorn.sqlite-wal" 2>/dev/null)
if [ "$before" = "$after" ]; then sqlite3 -readonly "$T/bitcorn.sqlite" "SELECT deposit_address FROM subscription"; else echo "the DB changed during the copy: is an API still running?"; fi
rm -rf "$T"
# The scan also looks for payments already spent, from the block in this table on (migration 110).
# Empty it, or the first start counts the gate's payments although the sweep spends them. "no such
# table" is fine: the restored copy is older, and the first start begins at today's block.
sqlite3 "$D/bitcorn.sqlite" "DELETE FROM subscription_deposits_seen"

# 2. Treasury's UTXOs. Note the outpoint of each one whose address is in that list.
docker exec -u lnd polar-n1-Treasury lncli --network regtest listunspent

# 3. The target: a taproot address. Deposit addresses are p2wpkh (createLndChainAddress in
#    app/api/src/lightning/lnd.ts), so this can never be one.
docker exec -u lnd polar-n1-Treasury lncli --network regtest newaddress p2tr

# 4. The sweep: every outpoint from step 2, one --utxo each, all of it to the step-3 address.
docker exec -u lnd polar-n1-Treasury lncli --network regtest sendcoins --sweepall --addr <p2tr address> --utxo <txid:vout> --utxo <txid:vout> --label "gate teardown: deposit sweep" --force

# 5. Confirm it.
docker exec -u bitcoin polar-n1-backend1 bitcoin-cli -regtest generatetodescriptor 1 "raw(6a)"
```

`sendcoins` spends only outpoints with at least one confirmation, so if step 2 shows one with 0, mine the step-5 block first. With no UTXO at a deposit address, skip steps 3 to 5. In a slot other than 1, the containers are `polar-n<id>-Treasury` and `polar-n<id>-backend1`. Phase 6's pre-flight checks the result: `deposit-utxos-unledgered` should PASS with `unledgered=0`. A WARN there, outside a gate that reproduces a restore replay on purpose, names the outpoints the sweep missed.

### Evidence

The gate session saves the pre-flight's full output to a dated file outside the repo. The gate record is a vault `investigations/` record. It holds that output verbatim, the DB backup path, its sha256 values and the session transcript id. If a run allocated (gate 1 advanced Treasury's regtest wallet address index by one) or mined a block under `--repair`, its record says the run is not fully restorable.

**What a restore cannot put back: the wallets.** After a restore, wallet payments made since the snapshot are re-processed at the first scan. The vault's `decisions/2026-11-13-recredit-check-ruling-b-credit-from-confirmation-time.md` governs both: its "## 2. What the recon found" describes the restore-replay mechanism, and its "## 3. The ruling, in two steps" says how those credits are dated, which it is changing. The [deposit sweep](#teardown-sweep-the-deposit-addresses), with the emptied `subscription_deposits_seen`, leaves that scan nothing to re-process, and the pre-flight's `deposit-utxos-unledgered` line reports any it missed. So a brief that tests tier behaviour seeds the tier state it needs after that first scan, not before it: the scan can move it.

### Gate prompt template

Fill in the blanks and give it to a Claude Code session in this repo.

```text
Polar regtest gate for PR #<number>, head <sha>. Work against that head, before merge.

Procedure: docs/dev-setup.md, section "Polar regtest gate". The phases are fixed:
install check; pre-flight; DB backup; the spec's checks; teardown with a sha256
restore, then the deposit sweep; post-run harness state; pre-flight again.
Install check: right after npm ci in app/api, run the block in "Install check"; any failure stops the gate as an install fault.

Arc spec: <path>
Pass and fail conditions, quoted from the spec, not paraphrased:
<conditions>

Do not add, drop or soften a condition, and do not write your own.

Slot lock: acquire slot <N> as <arc> with the go before phase 1 (the install check, so
before npm ci); release after the last pre-flight; paste the release report
(docs/dev-setup.md, "The harness lock").
Backup target: <path>
Evidence file, outside the repo: <path>
Vault gate record: <investigations/ path>
--repair allowed on this run: <yes or no>

If a pre-flight exits non-zero, stop and report it before going on.
```

### Network 1's extension (R-76, R-79): Farmer2 and member-c

D16 says every slot's network has the same five nodes. Ethan's rulings R-76 and R-79 (2026-12-18) amend it for ubuntu-pc's network 1 only. That network may declare **one** more LND, `Farmer2`, for the lightning-tx Polar gates. A network declares it by listing it as a lightning node in its own `networks.json`. `EXTRA_LND` in `scripts/harness-slot.mjs` pins the name and the slot. The OptiPlex's slots declare nothing, and their checks and command lines are unchanged. **An undeclared extra node is still refused,** by `resolveNetwork` and by the pre-flight's `containers` check. `ROLES`, the slot ports and every `dev:*` command ignore the extension.

While network 1's `networks.json` lists `Farmer2`, the checkout whose scripts run against it must carry this change. Without it, `resolveNetwork` refuses network 1, so slot 1's `dev:loopserver` and `dev:loopd-*` throw "…not the five…". The pre-flight's `containers` check FAILs on `polar-n1-Farmer2`. That includes the nightly, which runs the main checkout's pre-flight. If that checkout lacks the change, park the extension first (below).

**The node.**

| | Value |
|---|---|
| Container | `polar-n1-Farmer2` (`networks.json` node id 4, appended after External-Peer-1, with a chart node and a `Farmer2-backend1` link) |
| gRPC / REST / p2p | 10008 / 8088 / 9742 (the next numbers in Polar's sequence; no slot computes them) |
| Volume | `~/.polar/networks/1/volumes/lnd/Farmer2`. Create it as `user` **before** the first start: if it is missing, Docker creates it owned by root, and LND cannot write it |
| Compose service | a copy of `Merchant1`'s block with the name swapped everywhere, appended last |

Start only that service, so backend1 and the other LNDs do not restart. Run this from `~/.polar/networks/1`, under slot 1's lock:

```bash
USERID=$(id -u) GROUPID=$(id -g) docker compose up -d --no-deps --pull never Farmer2
```

**The baseline the pre-flight checks.** The `extension:Farmer2` line PASSes only when all four hold:

1. Farmer2 has no open channel and no pending one (opening, closing or force-closing).
2. Farmer2 is not a Treasury peer.
3. Farmer1's active channels are exactly {Treasury, External-Peer-1}.
4. On the External-Peer-1 channel Farmer1 is not the initiator: External-Peer-1 opened it, 5,000,000 sats with no push, so Farmer1's side starts near 0.

The line is report-only, `--repair` included. Its value names each part, for example `farmer2-open=0 farmer2-pending=0 farmer2-treasury-peer=no farmer1-active=2 missing=[] unexpected=[] ep1-channel-opened-by=External-Peer-1`. Farmer1 now has two peers, Treasury and External-Peer-1. The pre-flight checks only Treasury's peers.

**member-c: Farmer2's app instance.** It is started by hand, because `ROLES` is fixed at three and `dev:all` starts exactly T, A and B. Its env file, `.env.dev.member-c`, sits at the gate checkout's root and is gitignored by the `.env.dev.*` rule:

```
LND_GRPC_HOST=127.0.0.1:10008
LND_DIR=/home/user/.polar/networks/1/volumes/lnd/Farmer2
BITCOIN_NETWORK=regtest
TREASURY_PUBKEY=<slot 1's Treasury pubkey, as in the other three files>
PORT=3104
DB_DIR=/home/user/.bitcorn-dev/member-c/db
SECRETS_DIR=/home/user/.bitcorn-dev/member-c/secrets
TREASURY_API_URL=http://localhost:3101
LOOP_GRPC_HOST=127.0.0.1
LOOP_GRPC_PORT=11040
```

- **The ports:** API `3104` and web `5176`. Neither is a slot's computed port nor a reserved one.
- **`LOOP_GRPC_PORT=11040` is required.** Unset, it defaults to 11010, which is slot 1's treasury loopd. Unset, `LOOP_GRPC_HOST` defaults to a production container name (`app/api/src/config/env.ts`). Nothing listens on 11040.
- **`API_LISTEN_HOST` is not set in the file.** It goes on the command line, as the harness injects it.

**Starting member-c.** Treasury's API (`dev:treasury`) must be running first: it mints member-c's token and allocates its deposit address. From the gate checkout, under slot 1's lock, start each command with `setsid` and record its PID:

```bash
cd app/api && API_LISTEN_HOST=127.0.0.1 ../../node_modules/.bin/dotenv -e ../../.env.dev.member-c -- npm run dev
cd app/web && VITE_API_BASE=http://localhost:3104 npm run dev -- --port 5176 --strictPort
```

Readiness is `GET http://127.0.0.1:3104/health`.

**Stopping member-c.** `npm run dev:kill` does **not** clear 3104 or 5176, and `run`'s lock check does not cover these two processes. To stop them, run the [snippet above](#stopping-a-slots-processes) with `P=3104,5176`. When the whole slot stops, run it with `P=3101,3102,3103,3104,5173,5174,5175,5176`.

**The membership.** Farmer2 must hold a paid membership, or Treasury's ChannelAcceptor refuses its channel.

1. Pay it through the app: member-c's web at `:5176`, then Settings → Membership → "Pay from this node", and confirm.
2. Mine 6 blocks: `generatetodescriptor 6 "raw(6a)"`.
3. Poll `GET http://127.0.0.1:3104/api/subscription/status` until `open_channel_allowed` is `true`.

If the pay button fails, send the amount to the deposit address that panel shows, with `lncli sendcoins`. The treasury credits it the same way. The baseline record says which path was used.

One payment of the stated price buys **30 days**; other amounts buy pro rata (`app/api/src/subscription/paymentMath.ts`). `open_channel_allowed` stays `true` through the 30-day renewal grace after that ([API.md](API.md), `GET /api/subscription/status`). **Renew** before the grace ends: pay again the same way, mine 6 blocks, and check `open_channel_allowed`. The renewal is a new deposit, so take a DB backup after it, not before. Each gate's sha256 restore then keeps it.

**Parking.** Do this when a run's pre-flight lacks this change, for example the nightly on a main checkout that has not been fast-forwarded. Parking leaves network 1 at the five, so develop's pre-flight passes. Parking and un-parking copy these saved files into place, all in `~/.polar/networks` (made 2027-01-01):

| State | File | sha256 |
|---|---|---|
| Parked | `1/docker-compose.yml.lnd-0.21.8-without-farmer2` | `a203be00320863d7a1617aaac2052dcd58806b26f45c4b2193b5f2268fc95e7c` |
| Parked | `networks.json.lnd-0.21.8-without-farmer2` | `fda186b061e18bd889581e5dc6cfdb65f47035ab54d7cd70cc104ecc06e478b4` |
| Un-parked | `1/docker-compose.yml.lnd-0.21.8-with-farmer2` | `9254d6091d10bb03066855cbcfaa45bc7d57c012f925885f4332c65030c14e27` |
| Un-parked | `networks.json.lnd-0.21.8-with-farmer2` | `f3f80211da5f70d5fb50425b06666abf21caa082a1a39630e89184a9380ef072` |

⚠ Never use the older copies beside them (`.r76`, `.r86`, `.bak-…`): they name LND 0.20, which can't read the nodes' databases since 0.21.8 changed them.

1. Under slot 1's lock:
   - from `~/.polar/networks/1`, run `docker compose rm -sf Farmer2` (its data stays in the volume);
   - copy the parked `docker-compose.yml` into place (`cp -p`), and check its sha256 against the table;
   - run that checkout's pre-flight: it must exit 0, after at most one `--repair` block.
2. Release slot 1. Heavy stays held by the same job, so no other slot can acquire in between.
3. Under the setup lock:
   - copy the parked `networks.json` into place, and check its sha256 the same way;
   - release setup, then heavy.
4. Parking keeps Farmer2's volume, `~/.bitcorn-dev/member-c`, the membership row and the External-Peer-1→Farmer1 channel. That channel trips no check in develop's pre-flight.

**Un-parking:** take setup, copy the un-parked `networks.json` and compose file into place the same way, hand setup over to slot 1, run `docker compose up -d --no-deps --pull never Farmer2`, then run the pre-flight of a checkout that carries this change.

## Optional: Loop Fidelity Layer

Skip this entire section unless your work touches the Loop subsystem (`src/swaps/`, the rebalance cost ledger, the autobuy Loop Out path, the Member Liquidity Advisor's Loop In/Out recommendation flow). The base setup above is sufficient for everything else — UI work, channel management, contacts, payments, dashboard polish, valuation entry, the calendar, etc. all exercise their main code paths without ever calling `loopd`.

When you do need real swap fidelity in regtest, this layer adds:

- **A fourth LND node in Polar** (`External-Peer-1`) — the routing peer + `loopserver` anchor. Mirrors the role ACINQ plays in production.
- **A `loopserver` process** running outside Polar's container management, anchored to External-Peer-1's LND. Speaks the same gRPC interface that Lightning Labs' production Loop servers expose.
- **Per-role `loopd` processes** (one each for treasury, member-A, member-B). Polar's pure-LND nodes don't have litd embedded, so loopd has to run as a separate host process per role — see `bitcorn-research/specs/2026-04-29-local-loop-fidelity-via-loopserver.md` §3 for the design rationale.

After this layer is up, Member Liquidity Advisor recommendations on Farmer1 and Merchant1 trigger actual end-to-end Loop swaps against the local `loopserver`. Channel state transitions, the rebalance cost ledger, and every line of `src/swaps/` exercise their real code paths.

> **Note:** Spec §3 assumed `loopserver` was buildable from the `lightninglabs/loop` repo at `./cmd/loopserver`. **It isn't** — that path doesn't exist in any release of the repo (verified across v0.5.1-beta through v0.33.0-beta). `loopserver` was published only as a Docker image, `lightninglabs/loopserver`, documented in the loop repo's own `regtest/README.md`, and that image is now gone from Docker Hub; this harness pins `v0.9.221-beta` (Step D). The walkthrough below uses Docker for `loopserver` and a native Go binary (built from the same repo's `cmd/loopd`) for the per-role `loopd` clients, with verified `loopd v0.33.0-beta` flags. Step G records the Loop Out smoke test running end-to-end to `Success` on 2026-11-10; this page records no dated Loop In run.

### Step A: Add External-Peer-1 to Polar

In the Polar UI:

1. Stop the `bitcorn-dev` network (orange Stop button).
2. Click the **+** in the network sidebar to add a new node. Choose **LND** (NOT Terminal/litd — Polar's pure LND nodes are what we use; matches the production role's image).
3. Name it `External-Peer-1`.
4. Restart the network. Wait for green status on all five nodes (the existing four plus the new one).
5. Click `External-Peer-1` → Connect tab. Capture the **pubkey** (66-char hex): Step C tags it, and it goes into `LOOP_SERVER_PUBKEYS` in Step E.

Polar creates the LND data directory at `~/.polar/networks/<id>/volumes/lnd/External-Peer-1/`.

### Step B: Open and fund the Treasury↔External-Peer-1 channel

In the Polar UI:

1. Drag from the Treasury node onto External-Peer-1 to create a channel. Set capacity to **10,000,000 sats**, with **no push**: the whole balance starts on Treasury's side. This is the channel ubuntu-pc's harness had when read on 2026-11-11, and the OptiPlex's was built to match it; the Loop In caveat in Step F covers its one consequence.
2. Click the Bitcoin Core node → Actions → **Mine 6 Blocks**.
3. Click External-Peer-1 → Actions → **Deposit**. Deposit **500,000,000 sats (5 BTC)** so `loopserver` has on-chain liquidity for Loop In settlements.

Treasury and External-Peer-1 now form the regtest stand-in for the production Treasury↔ACINQ channel.

### Step C: Tag External-Peer-1 in contacts

On the Treasury web tab (`http://localhost:5173`):

1. Open the Contacts page.
2. Add (or edit) a contact for External-Peer-1's pubkey.
3. Set the tag to **`external-peer`** (or `external` — both work as of this PR; the lane-purpose alias was added so the doc's vocabulary matches the runtime classifier).

Refresh the Channels page. The Treasury↔External-Peer-1 channel should now surface under the **External Peers** section, not Unclassified.

### Step D: Pull `loopserver` (Docker) and build `loopd` (native)

Two binaries with different distribution methods:

- **`loopserver`** was published only as a Docker image, `lightninglabs/loopserver`, now gone from Docker Hub; this harness pins `v0.9.221-beta` (below). There is no Go source for it in the public `lightninglabs/loop` repo. Documented in the loop repo's `regtest/README.md`.
- **`loopd`** is the swap client; we build it from source against a pinned tag of `lightninglabs/loop`.

```bash
# The loopserver Docker image — pinned to v0.9.221-beta (Nov 2024).
# `latest` (v0.11.33-beta as of writing) and any v0.10+ tag have a buggy
# Postgres migration in the static-address feature path that fails at
# startup with "migration requires timezone to be UTC, got: UTC". The
# error is self-contradictory (the runtime timezone IS 'UTC' but the
# comparison fails) and has been present since the static-address
# tables were introduced in late 2024. v0.9.221-beta predates the
# feature, doesn't have those tables, so the broken migration can't
# run. Loop In and Loop Out work fine on this version (the only thing
# missing is the static-address Loop In variant, which we don't use).
#
# lightninglabs/loopserver is no longer on Docker Hub: a `docker pull` on the
# OptiPlex on 2026-11-11 failed. The OptiPlex's image was copied from ubuntu-pc
# with docker save into docker load, and the image IDs matched. Copy the pinned
# image from a machine that has it, running this on that machine. This assumes
# that machine can SSH to the new one:
docker save lightninglabs/loopserver:v0.9.221-beta | ssh <new-host> docker load
# Keep the image on every host that has it: there is no public source left.

# Build loopd, and the loop CLI that talks to it, from source (pinned tag — master is volatile)
LOOP_TAG=v0.33.0-beta
git clone --depth 1 --branch ${LOOP_TAG} https://github.com/lightninglabs/loop ~/.bitcorn-dev/loop-src
cd ~/.bitcorn-dev/loop-src
go build -o ~/.bitcorn-dev/loopserver/loopd ./cmd/loopd
go build -o ~/.bitcorn-dev/loopserver/loop ./cmd/loop
```

Verify: `~/.bitcorn-dev/loopserver/loopd --version` should print `loopd version 0.33.0-beta`. `docker image inspect lightninglabs/loopserver:v0.9.221-beta --format '{{.Id}}'`, run on the machine you copied from and on the new one, should print the same image ID. The `loop` CLI is what Step F's `getinfo` check uses; given `--loopdir` and `--network`, it finds that loopd's `tls.cert` and `loop.macaroon` under `<loopdir>/<network>/`. Neither ubuntu-pc nor the OptiPlex has the `loop` CLI built today (on ubuntu-pc, read 2026-11-12: not in `~/.bitcorn-dev/loopserver/`, not on `PATH`). There, read each loopd's own log instead, at `<loopdir>/logs/regtest/loopd.log`. That path was read on the OptiPlex for slots 1 and 2, and on ubuntu-pc for slot 1 (2026-11-12). Slot 1's are at `~/.bitcorn-dev/<role>/loopd/logs/regtest/loopd.log` for `treasury`, `member-a` and `member-b`.

You also need to be in the `docker` group to run the loopserver container — `sudo usermod -aG docker $USER && newgrp docker` (one-time, then either `newgrp docker` in your current shell or log out / log back in).

### Step E: Configure `.env.dev.*` with the Loop layer vars

Create the three loopd data directories: `mkdir -p ~/.bitcorn-dev/{treasury,member-a,member-b}/loopd`.

Then wire each role's API process to its corresponding loopd. Add these to each `.env.dev.*` file with role-specific values:

`.env.dev.treasury`:
```bash
LOOP_GRPC_HOST=127.0.0.1
LOOP_GRPC_PORT=11010
LOOP_TLS_CERT_PATH=/home/<you>/.bitcorn-dev/treasury/loopd/regtest/tls.cert
LOOP_MACAROON_PATH=/home/<you>/.bitcorn-dev/treasury/loopd/regtest/loop.macaroon
```

`.env.dev.member-a`:
```bash
LOOP_GRPC_HOST=127.0.0.1
LOOP_GRPC_PORT=11020
LOOP_TLS_CERT_PATH=/home/<you>/.bitcorn-dev/member-a/loopd/regtest/tls.cert
LOOP_MACAROON_PATH=/home/<you>/.bitcorn-dev/member-a/loopd/regtest/loop.macaroon
```

`.env.dev.member-b`:
```bash
LOOP_GRPC_HOST=127.0.0.1
LOOP_GRPC_PORT=11030
LOOP_TLS_CERT_PATH=/home/<you>/.bitcorn-dev/member-b/loopd/regtest/tls.cert
LOOP_MACAROON_PATH=/home/<you>/.bitcorn-dev/member-b/loopd/regtest/loop.macaroon
```

These tell the API where to find its loopd over gRPC. Both `tls.cert` and `loop.macaroon` live under the `regtest/` subdirectory loopd creates — the loopdir root only holds `logs/` and `macaroons.db`. Without them, the API falls back to the production-Umbrel defaults (`bitcorn-lightning-node_loopd_1:11010`) which don't exist locally — Loop UI surfaces will report "loop unavailable" and the §6 smoke tests will fail before reaching the swap server.

#### Loop In route preflight (one extra var per role)

The Loop In flow has a preflight that probes whether a Lightning route exists *from the Loop server back to the merchant's node*. In production that's Lightning Labs' Loop server pubkey; locally it must be **External-Peer-1's pubkey** because that's the LND node loopserver is anchored to. Without this override, the probe never finds a route and the UI surfaces `route_unavailable` ("Treasury has no inbound capacity…") even though loopd itself is healthy.

Add the same line to all three `.env.dev.*` files (capture the pubkey from External-Peer-1's Connect tab in Polar, or `lncli getinfo` inside the External-Peer-1 container):

```bash
LOOP_SERVER_PUBKEYS=<External-Peer-1 pubkey>
```

This is only used for the route preflight — it doesn't change which loopd or loopserver the API talks to.

### Step F: Start the Loop layer

In a separate terminal from the one running `npm run dev:all`:

```bash
# Start loopserver (Docker container, anchored to External-Peer-1)
npm run dev:loopserver

# Wait for loopserver's own log line, up to 60 s. Not `nc -z` on its port: Docker's proxy
# accepts on the host port before loopserver listens, so a port check passes early, and a
# loopd started then exits ("connection reset by peer"). On an empty Postgres, loopserver has
# taken from about 10 to 35 s to start listening; the wait allows 60. Only lines since the
# container's last start count: a container started again still holds its older logs.
LS=bitcorn-loopserver; [ "${HARNESS_SLOT:-1}" = 1 ] || LS="bitcorn-loopserver-$HARNESS_SLOT"
ready=; for i in $(seq 60); do
  if docker logs --since "$(docker inspect -f '{{.State.StartedAt}}' "$LS")" "$LS" 2>&1 | grep -q 'RPC server listening on'; then ready=1; break; fi
  sleep 1
done
if [ -n "$ready" ]; then echo "loopserver ($LS) is listening"
else echo "FAILED: $LS has not logged 'RPC server listening on' after 60 s; loopd not started. Read: docker logs $LS --tail 30"; fi

# Start the three per-role loopd clients, only once loopserver is listening (as background jobs)
if [ -n "$ready" ]; then
  npm run dev:loopd-T &
  npm run dev:loopd-A &
  npm run dev:loopd-B &
fi
```

What the scripts run:

- **`dev:loopserver`** runs the official `lightninglabs/loopserver:v0.9.221-beta` Docker image (pinned, see Step D) on Polar's bridge network, `--network polar-network-1_default`, with its RPC port published only on loopback: `-p 127.0.0.1:11009:11009`. Docker-published ports bypass ufw, hence `127.0.0.1` (for Polar's own ports, see [Harness hosts](#harness-hosts)); the status port (`1100`) is not published. On the bridge the container reaches LND and bitcoind by container name, at the **container's** ports, not the host ports Polar maps. Flags wired in:
  - `--lnd.host=polar-n1-External-Peer-1:10009 --lnd.macaroondir=/lnd/data/chain/bitcoin/regtest --lnd.tlspath=/lnd/tls.cert` — anchor to External-Peer-1's LND (read-only volume mounted at `/lnd`, NOT `/root/.lnd` — the loopserver image runs as `uid=100(loopserver)` which can't traverse the container's `/root/` directory; mounting at `/lnd` puts the data under a world-traversable path). External-Peer-1's TLS certificate names `polar-n1-External-Peer-1`, so dialing by container name verifies.
    **The host side needs loosening too, regtest only.** On the OptiPlex, LND had created External-Peer-1's `data`, `chain`, `bitcoin` and `regtest` directories `0700`, and loopserver (uid 100 in its image) could not read the macaroons until they were loosened. The end state read on both ubuntu-pc and the OptiPlex: those four directories at `o+rx` (`0705`), and every `regtest/*.macaroon` readable by others; of the macaroons, only `admin.macaroon` needed the change. To reach it, from External-Peer-1's LND directory (`~/.polar/networks/<id>/volumes/lnd/External-Peer-1`):
    ```bash
    chmod o+rx data data/chain data/chain/bitcoin data/chain/bitcoin/regtest
    chmod o+r data/chain/bitcoin/regtest/*.macaroon
    ```
    This makes External-Peer-1's admin macaroon readable by every local account: accepted for Polar's regtest harness only, never for a node with real funds.
  - `--bitcoin.host=polar-n1-backend1:18443 --bitcoin.user=polaruser --bitcoin.password=polarpass` — Polar's bitcoind RPC (default Polar credentials)
  - `--bitcoin.zmqpubrawblock=tcp://polar-n1-backend1:28334 --bitcoin.zmqpubrawtx=tcp://polar-n1-backend1:28335` — Polar's bitcoind ZMQ ports for raw block/tx notifications. **Required** — loopserver crashes at startup with `invalid config: zmqpubrawblock must be set` if these aren't passed. Inside the container rawblock is `28334` and rawtx `28335`; on the host they are `28335` and `29336`, so the host numbers must not be carried over.
  - `--maxamt=5000000` — caps any single swap at 5M sats, half of Step B's 10,000,000-sat channel
  - An existing `bitcorn-loopserver` container is started, not replaced, so its swap history stays; one is created only when there is none. It keeps the settings it was created with. To apply a changed `docker run` line, or if `docker start` refuses because the Polar network was recreated, remove the container yourself (`docker rm bitcorn-loopserver`) and run the script again: that starts with an empty swap history. The container is NOT auto-removed on crash (no `--rm`), so `docker logs bitcorn-loopserver` is available for post-mortem if it dies.
- **`dev:loopd-{T,A,B}`** runs `loopd --network=regtest --loopdir=<per-role dir> --rpclisten=localhost:<role port> --lnd.host=127.0.0.1:<that role's LND gRPC> --lnd.macaroonpath=<...> --lnd.tlspath=<...> --server.host=localhost:11009 --server.notls`. The `--server.notls` flag is required because the regtest loopserver doesn't run TLS.

Verify reachability:

```bash
# loopserver: its own log line, not nc -z on 11009 (Docker's proxy answers that port first)
LS=bitcorn-loopserver; [ "${HARNESS_SLOT:-1}" = 1 ] || LS="bitcorn-loopserver-$HARNESS_SLOT"
# It must also be running: a stopped container keeps the line in its logs.
[ "$(docker inspect -f '{{.State.Running}}' "$LS")" = true ] && docker logs --since "$(docker inspect -f '{{.State.StartedAt}}' "$LS")" "$LS" 2>&1 | grep -q 'RPC server listening on' && echo "loopserver OK" || echo "loopserver NOT listening: docker logs $LS --tail 30"
nc -z localhost 11010 && echo "loopd-T OK"
nc -z localhost 11020 && echo "loopd-A OK"
nc -z localhost 11030 && echo "loopd-B OK"
docker logs "$LS" --tail 20    # should show 'RPC server listening on [::]:11009'
# loopd-T's getinfo, through the loop CLI from Step D (member-a: 11020, member-b: 11030):
~/.bitcorn-dev/loopserver/loop --rpcserver=localhost:11010 --network=regtest --loopdir=$HOME/.bitcorn-dev/treasury/loopd getinfo
# No loop CLI (neither ubuntu-pc nor the OptiPlex has one built)? Read that loopd's own log
# instead; slot 1's treasury log (path read on the OptiPlex and ubuntu-pc):
tail -n 20 ~/.bitcorn-dev/treasury/loopd/logs/regtest/loopd.log
```

To stop just the loopserver container without killing other things: `npm run dev:loopserver-stop`.

Stopping the whole Loop layer: `npm run dev:kill` (kills the processes listening on the loopd ports 11010/11020/11030 and 8801–8803) plus `npm run dev:loopserver-stop` for the Docker container. `dev:kill` does not touch 11009: loopserver is a container, and `dev:loopserver-stop` stops it.

> **⚠ Channel-direction caveat for Loop In:** The current Treasury↔External-Peer-1 channel was opened by Treasury with all funds on Treasury's side (cap=10M, External-Peer-1 local=0). Loop Out from Farmer1 (the §6 first smoke test) works fine because Treasury → External-Peer-1 has full forward capacity. **Loop In from Merchant1 will fail until External-Peer-1 has some outbound capacity.** Two options: (a) run the Loop Out smoke test first, which moves sats to External-Peer-1's side via the off-chain HTLC, then attempt Loop In; (b) open a second channel from External-Peer-1 → Treasury funded from External-Peer-1's 5 BTC on-chain so the asymmetric provisioning the spec called for is in place. Option (a) matches the spec's §6 ordering and is simpler if you only need to validate end-to-end once.

### Step G: Smoke tests

Per spec §6. Two scenarios. Beyond the trigger, each needs **blocks mined by hand**: nothing mines on this regtest network by itself, and a swap waits for its on-chain transactions to confirm. Mine one block at a time, with the command from [Stale tip](#stale-tip), and read loopd's log between blocks:

```bash
docker exec -u bitcoin polar-n1-backend1 bitcoin-cli -regtest generatetodescriptor 1 "raw(6a)"
```

**Loop Out from Farmer1.** Pre-state: Farmer1's channel to Treasury has > 2,000,000 sats on Farmer1's side. Trigger from `localhost:5174` → **Withdraw** (`/cashout`): **Get Quote**, then **Confirm Withdrawal**, which opens a confirm modal; type the amount there and press **Withdraw**. Should route Farmer1 → Treasury → External-Peer-1, settle on-chain, and update Farmer1's UI + the rebalance cost ledger. It took two blocks in the 2026-11-10 run: one once loopserver published its HTLC (loopd logs `Waiting for either htlc on-chain confirmation`), and one once loopd published its sweep (`published sweep`); the swap then logs `Loop out swap state: Success`.

**Loop In from Merchant1.** Pre-state: Merchant1's channel to Treasury has < 500,000 sats on Merchant1's side, plus 1,000,000+ sats on-chain. Trigger from `localhost:5175` → **Top Up** (`/refill`), behind the same confirm modal. The member nav shows Top Up to a member whose channel role is merchant and Withdraw to the others. Should pay on-chain to `loopserver`'s swap address, refill Merchant1's outbound capacity, and update the cost ledger. Mine blocks as above until the swap reports success.

If either fails, the failure mode (which step, what error) is the input for a debug session before declaring the layer ready.

### Resetting / cleanup

`npm run dev:kill` clears all dev-stack ports, including loopd's (11010, 11020, 11030, 8801–8803), by killing the processes **listening** on them: a process that only holds a connection to one of those ports, such as a browser talking to another host's 3101, is not touched. It needs the slot's lock. `npm run dev:kill -- --print` lists exactly those listener PIDs, kills nothing, and needs no lock. loopserver stops with `npm run dev:loopserver-stop`. If you also want to wipe loopd state: `rm -rf ~/.bitcorn-dev/{treasury,member-a,member-b}/loopd && mkdir -p ...` (rerun the per-role mkdir from Step E).

To remove External-Peer-1: stop the network in Polar, delete the node, restart. The Treasury↔External-Peer-1 channel is lost; you'll need to redo Step B.

## Slots: a second harness on the same host

Everything above is **slot 1**, the default. A slot is one complete harness (three APIs, three web servers, loopserver, three loopd, one Polar network) whose ports, directories and names are computed from a slot number by `scripts/harness-slot.mjs`. The `dev:*` scripts and the pre-flight take the slot from `HARNESS_SLOT`; unset means 1, and slot 1's values are the ones this page uses.

| | Slot 1 | Slot N | Slot 2 |
|---|---|---|---|
| API ports | 3101–3103 | each + 10(N−1) | 3111–3113 |
| Web ports | 5173–5175 | each + 10(N−1) | 5183–5185 |
| loopserver (host side, `127.0.0.1`) | 11009 | + 100(N−1) | 11109 |
| loopd RPC | 11010, 11020, 11030 | each + 100(N−1) | 11110, 11120, 11130 |
| loopd REST | 8801–8803 | each + 100(N−1) | 8901–8903 |
| Worker stub (`127.0.0.1`, only with `HARNESS_WORKER_STUB=1`) | 8790 | + 100(N−1) | 8890 |
| Data directories | `~/.bitcorn-dev/<role>` | `~/.bitcorn-dev/slot-N/<role>` | `~/.bitcorn-dev/slot-2/<role>` |
| loopserver container | `bitcorn-loopserver` | `bitcorn-loopserver-N` | `bitcorn-loopserver-2` |
| Polar network | id 1 (`bitcorn-dev`) | the one named `bitcorn-dev-N` | `bitcorn-dev-2` |
| API env files | `.env.dev.<role>` | `.env.dev.slot-N.<role>` | `.env.dev.slot-2.<role>` |

Polar's own node ports are not computed: they are read from `~/.polar/networks/networks.json`. A slot is refused, with a message, when any computed port would be 3109 (the app's reserved port) or 13009 (lnagent's tunnel), which rules out slot 21; when no Polar network is named `bitcorn-dev-N` (there is no fallback to network 1); or when its network's nodes are not exactly `Treasury`, `Merchant1`, `Farmer1`, `External-Peer-1` and `backend1`, plus a declared extension. `EXTRA_LND` in `scripts/harness-slot.mjs` pins the only one: `Farmer2`, on slot 1's network ([Network 1's extension](#network-1s-extension-r-76-r-79-farmer2-and-member-c)). Any other extra node is refused, and so is `Farmer2` in any other slot.

**Setting up slot N, once, in a setup window.** The Polar GUI is opened only when no slot is mid-gate, because a running Polar can rewrite any network's compose file.

1. Start the other slots' networks first, and keep them running while you create and first start network N. On the OptiPlex, Polar v4.0.0 assigned a network's host ports when it started the network, choosing ones that were free then: `bitcorn-dev-2`, created while network 1 was stopped, got network 1's ports, and the two could not run at once. In Polar, create a network named `bitcorn-dev-N` with the five nodes above, named exactly so, and open and fund the same channels as slot 1 (Step 1 and Loop Steps A and B). Add `restart: unless-stopped` to its `backend1` service in `~/.polar/networks/<id>/docker-compose.yml` (see [Restart policy](#restart-policy)). Close Polar, then check `docker ps`. If network N is down (on the OptiPlex, closing the GUI tore down the network it was running), hand setup over to slot N's lock (take slot N as setup's holder, then release setup: [the handoff](#the-harness-lock)) and bring it back up without the GUI ([Resetting state](#resetting-state)).
2. Write the three env files `.env.dev.slot-N.treasury`, `.env.dev.slot-N.member-a` and `.env.dev.slot-N.member-b` at the repo root (gitignored by the `.env.dev.*` rule). They hold slot N's identity only:
   - `TREASURY_PUBKEY` — slot N's Treasury node pubkey, in all three;
   - `LOOP_SERVER_PUBKEYS` — slot N's External-Peer-1 pubkey, in all three;
   - `TREASURY_API_URL` — in the two member files, `http://localhost:<slot N's treasury API port>` (3111 for slot 2).

   Optional, in any of the three: `COINBASE_WORKER_URL` and `BASE_RPC_URL`. Without `COINBASE_WORKER_URL` the onramp answers `coinbase_not_configured`; without `BASE_RPC_URL`, wallet binding uses the BASE chain's public RPC.

   The scripts inject the rest for slot N, and the injected values win over the file: the computed `PORT`, `DB_DIR`, `SECRETS_DIR`, `LND_GRPC_HOST`, `LND_DIR`, `LOOP_GRPC_PORT`, `LOOP_TLS_CERT_PATH` and `LOOP_MACAROON_PATH`, plus `BITCOIN_NETWORK=regtest` and `LOOP_GRPC_HOST=127.0.0.1`, whose API defaults are production values. Every slot, slot 1 included, also gets `API_LISTEN_HOST=127.0.0.1` (the loopback bind, above); apart from that, slot 1 injects nothing: its `.env.dev.<role>` files stay authoritative.
3. Create the loopd directories: `mkdir -p ~/.bitcorn-dev/slot-N/{treasury,member-a,member-b}/loopd`.

**Running slot N.** Take slot N's own lock ([The harness lock](#the-harness-lock)), then set the slot on each command:

```bash
node scripts/harness-slot.mjs lock acquire --slot 2 --holder <arc> --go "<who gave the go>"
export HARNESS_HOLDER=<arc>
HARNESS_SLOT=2 npm run dev:all
HARNESS_SLOT=2 npm run dev:loopserver
HARNESS_SLOT=2 npm run dev:loopd-T     # and -A, -B
HARNESS_SLOT=2 node scripts/polar-preflight.mjs
HARNESS_SLOT=2 npm run dev:kill -- --print   # list the PIDs listening on the slot's ports; drop --print to kill them
HARNESS_SLOT=2 npm run dev:loopserver-stop
node scripts/harness-slot.mjs lock release --slot 2 --holder <arc>
```

`HARNESS_SLOT=2 node scripts/harness-slot.mjs command <script>` prints what any script would run. `dev:kill` acts only on its slot's ports and never on loopserver's. The pre-flight prints a `slot` line first for slot N, and its Polar-GUI check stays host-wide in every slot. On the OptiPlex (7.6 GiB RAM) on 2026-11-12, two complete slots ran in parallel and both pre-flights passed; available memory (`free -h`'s available column) bottomed out at 3.0 GiB. That is the stop line, the 3 GiB available-memory stop rule in the app repo's `CLAUDE.md`, applied on both machines, so it works there with no margin. Running two slots at once on ubuntu-pc has not been tried.

CI's API job runs the module's tests; the Stop hook does not. To run them here: `~/.nvm/versions/node/v$(cat .nvmrc)/bin/node --test scripts/harness-slot.test.mjs`.

### The Worker stub

A slot's APIs cannot reach the production Cloudflare Worker, and should not: on ubuntu-pc slot 1's env files name a `wrangler dev` Worker (`:8787`, `:9999`) that is not running, and on the OptiPlex no slot sets `COINBASE_WORKER_URL` at all. So commodity prices, corn history, Daybreak and treasury-info answer their designed 503s in every gate and capture. `scripts/worker-stub.mjs` stands in for the Worker's four read routes, on loopback, from fixed fixtures (`scripts/worker-stub-fixtures/`). Rulings: workflow-app arc chat, 2026-12-04.

**Opt-in per run.** Set `HARNESS_WORKER_STUB=1` for every command of the run; a gate records it in its `common.sh`. With it, each slot's three APIs get `COINBASE_WORKER_URL=http://127.0.0.1:<8790 + 100(N−1)>` injected (it wins over the env files, as every injected value does), `dev:kill` clears the stub's port too, and `dev:workerStub` starts the stub on it. Without it, nothing changes: every command line is byte-identical to the scripts without the stub, and `dev:workerStub` is refused. Any other value is refused.

```bash
export HARNESS_HOLDER=<arc> HARNESS_WORKER_STUB=1
npm run dev:workerStub      # in its own terminal, beside dev:all; it logs each request
npm run dev:all
```

**What it serves**, GET only: `/prices` (`updated_at` stamped when served), `/prices/corn-history`, `/daybreak/edition` (a "Fixture edition", its Z closes' `fetchedAt` stamped when served) and `/treasury-info` (every field null, so the members' JWT trust key stays unset, as it is with no Worker). Everything else is 404 `not_stubbed`: Onramp's `POST /`, the Daybreak editor and draft routes, `/valuation/*`, `/fees` (asked on mainnet only, so never by a slot) and `/base/*`. The editor and Onramp routes still answer 503 before they reach it (no `DAYBREAK_EDITOR_SECRET` or `COINBASE_APP_ID` on a slot).

**The BASE loop.** A Worker URL is also the API's switch for the BASE sync loop (`app/api/src/index.ts`, `startBaseSyncLoop`). With the stub on, the loop runs, gets 404 for `/base/*` every 10 minutes (every minute while the Stablecoin page or the treasury's dashboard is open), and records each failed attempt in the slot's own DB; that is accepted (ruling 4). **A rail gate runs with the stub off.**

**What it never does**, each guarded by `scripts/worker-stub.test.mjs` (run in CI's API job): proxy anything (its only imports are `node:fs`, `node:http`, `node:path`, `node:url`), listen anywhere but `127.0.0.1` (the host is a constant; no argument changes it), answer a write, or log a header (each request logs its method, path and status only; the `Authorization` header carries the slot's JWT). It cannot reach a member node: it lives in `scripts/`, outside the API image's build context (`./app/api`), and both composes pin the production Worker URL.

### The BitCorn wallet with real nodes

Everything real but the chain (a local copy of Base's test network), the sponsor, the passkey and MetaMask. First run on 2026-12-28. `wallet/checks/app.ts` needs none of this: use this setup for what only real nodes show, the membership and the node's own reading of the chain.

It runs as a gate: slot 1 with its phases ([Polar regtest gate](#polar-regtest-gate): lock, install check, pre-flight, backup). Also `npm ci` in the root, `app/api`, `app/web`, `app/web/runtime`, `wallet` and `cloudflare-worker`, Foundry, and Chrome. **The Worker stub stays off** ([The Worker stub](#the-worker-stub)): it answers 404 to every `/base/*`. Everything listens on 127.0.0.1.

1. **The chain copy, first and in a process of its own,** so that it outlives the servers. From `wallet/local`: `startFork(8755)`, its `setFee(25)`, then `startSponsor(<its url>)`. Note its block number. Then `evm_setIntervalMining [1]`: the node only reads blocks 64 deep, and without this none are made. Serve the sponsor over HTTP too, for step 4.
2. **The treasury's API:** `npm run dev:treasury`. Read its key, `public_key_b64url` in `GET http://127.0.0.1:3101/api/admin/subscription/public-key`.
3. **The app's Worker,** in `cloudflare-worker`: `npx --no-install wrangler dev --local --ip 127.0.0.1 --port 8787`, with a `--var NAME:value` for each of `SUBSCRIPTION_PUBLIC_KEY` (step 2), `BASE_RPC_URL` (the copy), `BASE_CHAIN_ID` (84532), `SETTLEMENT_ROUTER_ADDRESS` and `USDC_TOKEN_ADDRESS` (`ROUTER` and `USDC` in `wallet/src/config.ts`), and `SETTLEMENT_ROUTER_DEPLOY_BLOCK` (the number from step 1, or it searches the public node's whole history).
4. **The wallet's server.** `wallet/local/serve.ts` can't be used as it is: it makes a treasury key of its own, and real nodes then get no ticket. A launcher does it, run in `wallet/`:
   ```ts
   // node launcher.mts <file with the treasury's public key> <folder for the book>
   import { readFileSync } from "node:fs";
   const { certificate, chainAt, PORTS } = await import(`${process.cwd()}/local/serve.ts`);
   const { startWorker } = await import(`${process.cwd()}/local/worker.ts`);
   const worker = await startWorker(
     { chain: chainAt("<the copy>"), sponsor: chainAt("<the sponsor from step 1>") },
     { bindings: { SUBSCRIPTION_PUBLIC_KEY: readFileSync(process.argv[2], "utf8").trim() }, keep: process.argv[3], https: { ...certificate(), port: PORTS.wallet } });
   setInterval(() => { const l = worker.logs.splice(0).join(""); if (l) console.log(l); }, 500);
   ```
5. **The member's API:** `npm run dev:memberA` with `BITCORN_WALLET_URL=https://localhost:8752`, `COINBASE_WORKER_URL=http://127.0.0.1:8787`, `BASE_RPC_URL` (the copy), `BASE_CHAIN_ID=84532` and `NODE_EXTRA_CA_CERTS=<checkout>/wallet/.run/ca.crt` (step 4 makes that file). Give the treasury the same settings to show that the wallet stays off there. Wait until `treasury_signature` in `/api/subscription/status` is `verified`.
6. **The page:** `buildWeb` and `serveWeb` from `wallet/local/app.ts`, on 5174: the built app, served as the image does. In the browser map `umbrel.local` to 127.0.0.1, set `window.__API_BASE__` to the member's API before the page loads, trust the wallet's certificate, and send `https://sepolia.base.org` to the copy.
7. **A member who isn't one yet:** pay by the page's own button and mine one block. (Farmer1's time on slot 1 had run out by December 2026.)
8. **The node's second reading** ("complete_to", `docs/API.md`) comes 30 minutes after the API's start and covers only the blocks read by then. Restart the API after the payments that it should cover, and then leave it alone.
9. **Teardown** as in every gate. Also remove what the treasury's API left in `treasury/db-copy` ([DB backup and restore](#db-backup-and-restore)).

A phone, a real passkey, the real MetaMask and Coinbase's sponsor are for a person to try.

## When to use this vs the real test nodes

This local setup is for the bulk of day-to-day work — most code changes can be exercised here in seconds. Use the real test Umbrel nodes (treasury, farmer, merchant) when:

- Reproducing something that only manifests with real network conditions (mainnet/testnet peering, slow channel updates, etc.)
- Testing the actual Umbrel update flow before a release (the manifest version bump → Umbrel detects → user clicks update path)
- Validating cross-machine integration that local Polar can't simulate

The release path itself is unchanged by any of this. **Releases DO carry git tags** — CI creates `vX.Y.Z` on a push to `main`, and every historical version was backfilled; this sentence used to claim the repo had zero tags, which was true only until 2026-08-11. A release is: bump the version everywhere it is pinned, in one commit (`umbrel-app.yml`'s `version:` plus **every** `image: ghcr.io/…` tag in `bitcorn-lightning-node/docker-compose.yml` — enumerate them, don't count from memory), open the PR into `main`, whose CI builds and publishes the images, merge once its image check is green, then refresh the Umbrel host's app-store clone so farmers see the update. Full procedure, with the verification step that prevents a half-installed node: **[docs/RELEASE.md](RELEASE.md)**.

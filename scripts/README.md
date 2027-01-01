# scripts/

Dev tools.

## state-snapshot.mjs — STATE.md generator

Generates `STATE.md` at the repo root from **actual current reality** — git, code,
chain, deployment — to kill "what's implemented/deployed vs. what I remember" drift.
Strictly read-only: the only write is the output file.

```bash
node scripts/state-snapshot.mjs             # full snapshot: writes STATE.md
node scripts/state-snapshot.mjs --fast      # Tier 1 only — fast/local; Tier 2 carried
                                            # over from the last full run with its
                                            # timestamp (--tier1 is an alias)
node scripts/state-snapshot.mjs --selftest  # keccak/selector self-test only
```

A committed SessionStart hook (`.claude/settings.json`) runs `--fast` and surfaces
STATE.md into Claude Code session context on every session start. It never blocks a
session: any failure degrades to a one-line message, and Tier 2 is never fetched at
session start (no network waits) — run a full snapshot to refresh chain/deployment.

**Tier 1 (always populates, pure local):** git state for this repo and (if present)
the sibling `bitcorn-stablecoin-rail` checkout — branch tips, main↔develop
ahead/behind, unmerged/local-only branches; plus a generated features inventory —
API route guards scanned from `app/api/src/index.ts`, web pages/components, DB
migrations and the tables they create.

**Tier 2 (best-effort, config-driven, degrades to "skipped/unavailable"):**

| Section | Config (env var / `state-snapshot.config.json` key) |
|---|---|
| Base chain — SettlementRouter `owner/feeRecipient/feeBps/paused/maxTxAmount/dailyVolumeCap`, Safe `getOwners/getThreshold` | `STATE_RPC_URL` / `rpc_url`, `STATE_ROUTER_ADDRESS` / `router_address`, `STATE_SAFE_ADDRESS` / `safe_address` |
| Deployment — treasury tunnel `/health`, Worker `/treasury-info` (published `api_url`) | `STATE_TREASURY_HEALTH_URL` / `treasury_health_url`, `STATE_WORKER_URL` / `worker_url` |
| Sibling repo path (default `../bitcorn-stablecoin-rail`) | `STATE_SIBLING_REPO` / `sibling_repo_path` |
| Output path (default `STATE.md`) | `STATE_OUTPUT` / `output_path` |

Copy `state-snapshot.config.example.json` → `state-snapshot.config.json` (gitignored)
and fill in what you have; env vars override the file. `STATE.md` is also gitignored
on purpose — a committed snapshot goes stale, which is the exact drift this tool
exists to kill. Regenerate whenever you need ground truth.

Chain reads use raw JSON-RPC `eth_call` with selectors computed by an embedded,
self-tested keccak-256 — no web3 dependency. Requires Node ≥ 18. Getter names are
verified against `bitcorn-stablecoin-rail/src/SettlementRouter.sol`.

## loopd-guard-static.py + loopd-guard-exec.sh — app/loopd guard control

Proves that the guards in `app/loopd/Dockerfile` actually fire: the wrong-architecture
one, and the signature on the release's list of digests.
The first is the only thing standing between upstream's mislabelled multi-arch
image and a Bitcorn release (see `learnings.md`, 2026-08-25), and until this was
committed it had been verified only by scratch scripts in `/tmp`.

- **loopd-guard-static.py** — parses the Dockerfile (folds `\` continuations,
  strips comments including ones inside a continued instruction), locates the
  RUN containing `sha256sum -c`, and asserts over its literal text: `set -eu`
  heads it, the verify is not piped/`||`-ed/backgrounded, extraction happens
  after verification, the signature is checked before the tarball is fetched,
  both `case` arms carry their own correct `EXPECT_EM`, and
  the `mv` into `/out` comes after both ELF guards. Emits that RUN body verbatim
  with `--emit` for the executed half — extraction, never transcription.
- **loopd-guard-exec.sh** — runs that emitted body unmodified in a bubblewrap
  sandbox, varying only the environment, per arch: **A** correct digest + correct
  arch must SUCCEED (the positive control — without it the others prove nothing),
  **B** a changed download must ABORT at the checksum, **C** valid digest with
  the OTHER arch's binaries inside must ABORT at `e_machine` with `/out` empty.
  The signature: **D** a changed list, **E** a list signed by another key, **F** that
  key put in the key file too, **G** no signature, **H** a pinned digest that is not
  on the list, must each ABORT.
  Each scenario pins the *reason* it must abort, so aborting for the wrong cause
  is a deviation rather than a pass.

```bash
scripts/loopd-guard-exec.sh                   # both arches, A to H
scripts/loopd-guard-exec.sh --arch amd64      # one arch
scripts/loopd-guard-exec.sh --mutants         # + mutation discrimination matrix
python3 scripts/loopd-guard-static.py         # static assertions alone
```

Exit codes are three-valued on purpose: **0** all scenarios as expected, **1** a
scenario deviated (the guard is wrong), **2** could not run (missing bwrap,
tarballs, or a shim failure). The third exists because a dead harness once
reported non-zero exits with an empty `/out` — indistinguishable from clean
aborts — so classification is by output, and a run reaching no verdict line is
never allowed to read as either pass or fail.

`--mutants` re-runs scenario C against three deliberately weakened copies of the
guard and reports which side sees which. `transpose` is caught from either arch;
`dup-b7` (both arms expecting `b7 00`) is caught **only** from amd64 and aborts
indistinguishably from a correct guard on arm64; `dup-3e` is its mirror. That
asymmetry is why both arches are run — and a `MISSED` line is the evidence, not
a failure. The real body is never edited; its sha256 is printed before and after.

Needs `bwrap`, `python3`, `gpg`, `gpgv`, and both release tarballs for the pinned
`LOOP_VERSION`; the first run populates a cache (default
`/tmp/loopd-guard-cache`, override with `--cache` or `LOOPD_GUARD_CACHE`) via
`gh release download` and digest-checks each tarball against the Dockerfile's
own pins. Nothing outside the sandbox and that cache is written.

## lnd-fault-probe.mjs — what LND answers to each fault

`app/api/src/lightning/lndHealth.ts` names a fault from the text LND answers with, and this repo
doesn't pin LND (Umbrel owns that container). Run this against a new LND version before relying on
those names there. It breaks the connection to one Polar node in each way the classifier names, puts
each through the app's own probe from source (`runTimeoutBoundLndProbe`), and prints the answer as
LND gave it, the kind, and the treasury's alert.

```bash
cd app/api
npx --no-install tsx ../../scripts/lnd-fault-probe.mjs --network 2              # credentials and a closed port
npx --no-install tsx ../../scripts/lnd-fault-probe.mjs --network 2 --interrupt  # also pauses and restarts the node
```

`--node` (default `Farmer1`) is the node asked, `--other` (default `Merchant1`) the one whose
macaroon and certificate are the wrong ones. Exit codes: **0** every fault named as expected, **1** one
was not, **2** could not run.

- **Polar regtest only**, under the slot's lock (`docs/dev-setup.md` § The harness lock).
- It works on copies in a temporary folder that it deletes, and prints no credential. The two macaroons
  it bakes use the node's existing root key, so nothing is written on the node.
- **`--interrupt` takes the node away from its peers for some seconds.** On a stale tip they don't come
  back by themselves: mine one block first (`docs/dev-setup.md` § Stale tip), and compare `getinfo`
  before and after. The restarted node may also connect to peers it has no channel with: `lncli disconnect` them.
- **Each start-up answer lasts a fraction of a second**, so one run can miss one. Run it twice.
- **Not covered:** `malformed`. A sound LND gives no answer that the app can't read, so only the unit
  tests in `lndHealth.test.ts` cover it.

## test-hooks.mjs — safety-hook regression tests

Tests the two agent-safety mechanisms so a future edit (or Claude Code update)
that weakens them is caught mechanically:

- **verify-gate.mjs (Stop hook):** 22 behavioral cases from its decision table,
  driven against a throwaway fixture git repo in a temp dir with a stub `npx`
  on `PATH` — no real tsc/vitest runs, so the whole suite takes seconds. Exit
  codes are read from `spawnSync().status` directly (no pipes to mask them).
  Cases 15–22 cover test selection (`verify-gate-select.mjs`, whose own unit
  controls are `node --test scripts/verify-gate-select.test.mjs`): one file →
  `vitest related` on it; a shared file, a deletion, an undeclared read or a
  missing selector → the full `vitest run`; a declared read reruns its
  reader; "No test files found" is a pass; a `related` that cannot select
  falls back to the full suite, whose verdict stands.
  Cases 9–14 cover the heavy lock (A4) — both slots held → "verification not
  run"; one slot held → the gate takes the other with `VITEST_MAX_WORKERS=3`
  (11b) — in a scratch lock home (`HARNESS_HEAVY_TEST_HOME`) with a fake
  meminfo (`HARNESS_HEAVY_TEST_MEMINFO`), never the account's real
  `heavy.lock` and `heavy-<k>.lock` files. The lock itself — at most the host's limit of heavy
  jobs (2 on ubuntu-pc, 1 on the OptiPlex), a second admitted only with
  MemAvailable ≥ 4096 MB (`HARNESS_HEAVY_MIN_FREE_MB`), none admitted while
  the filesystem holding `/tmp` or the lock's home has under 5120 MB free
  (`HARNESS_HEAVY_MIN_FREE_DISK_MB`; case 13b, with a fake figure,
  `HARNESS_HEAVY_TEST_DISKFREE`), `--exclusive` for
  every slot — is documented in `docs/dev-setup.md` § The heavy lock
  (`scripts/harness-slot.test.mjs` tests part of it). So is the lock order,
  heavy first, then the slot (`docs/dev-setup.md` § The lock order):
  `lock acquire --slot N` from a command whose job holds no heavy takes one
  heavy slot (every slot with `--exclusive`) before the slot, under the same
  limit, memory check and disk floor as any heavy job, and `lock release --slot N` lets go of the slot
  and then that heavy; a heavy holder (by its `HARNESS_HEAVY_JOB` token) just
  takes the slot, and may wait for it.
- **permissions.deny (.claude/settings.json):** parses the deny array and
  pattern-matches it against tables of commands that must be blocked
  (push/PR/broadcast/deploy, incl. compound and `-C`/`-c` bypass forms) and
  commands that must stay allowed (commit/status/build/cast call/etc., incl.
  a commit message containing the word "push"). The matcher reimplements the
  Bash-rule semantics live-verified 2026-07-22 on Claude Code 2.1.217 — it
  catches settings regressions exactly; harness semantic drift still needs a
  live re-check.

```bash
node scripts/test-hooks.mjs                    # exit 0 = all pass, 1 = failures
node scripts/test-hooks.mjs --settings <path>  # alternate settings.json (break-demo)
node scripts/test-hooks.mjs --gate-src <path>  # alternate gate script (break-demo)
```

Read-only toward real state: fixtures live under the OS temp dir and are removed
on exit; the real repo, settings, and git state are never touched.

## treasury-read.sh — subscription ledger read (treasury, read-only)

Run by hand on the treasury Umbrel node, as the umbrel user: `bash treasury-read.sh`.
It opens the API's database read-only inside the running api container
(`readonly: true` plus `PRAGMA query_only`) and prints counts and anomalies only — no
pubkeys, addresses or txids. Checks: duplicate credits, days over what an amount
buys, **check 3** (each member's `paid_through` against a replay of the ledger in id
order, on-chain rows from `confirmed_at`), **3b** (`confirmed_at` at most 2 h after
`received_at`) and **3c** (no on-chain row without `confirmed_at`), and multi-credit
scans. Each check prints synthetic controls beside it.

No CI job runs `treasury-read.sh`, so check 3's replay rule is pinned from
`app/api/src/subscription/treasuryReadReplay.test.ts`, which reads the rule from this
file between its `REPLAY RULE` markers and checks it against `computeNewPaidThrough`.

## polar-preflight.mjs — Polar regtest gate pre-flight

Checks the local Polar harness immediately before and after a gate run. The
procedure, including what each check means, is `docs/dev-setup.md` § Polar regtest
gate.

```bash
node scripts/polar-preflight.mjs            # report only, writes nothing
node scripts/polar-preflight.mjs --repair   # opt-in: mine one block and/or
                                            # reconnect missing expected peers
```

`bitcoind-settings` FAILs when the network's bitcoind `settings.json` (found from
the compose file's `backend1` volume, then `regtest/`) is absent, empty, or does not
parse as a JSON object, naming the file and the repair in `docs/dev-setup.md`
§ bitcoind settings.json; neither run, `--repair` included, touches it.

Exit codes are three-valued, as in `loopd-guard-exec.sh`: **0** every check passed,
**1** at least one failed, **2** it could not look. 2 wins over 1, and a check that
could not run never prints PASS.

**polar-preflight.test.mjs** covers the ledger check, network 1's declared
extension and what `--repair` says about peers, through fakes, so it needs no
harness. Run the pinned Node 24 binary (`.nvmrc`) by its path; `npx` and `npm`
re-resolve `node` from `PATH`:

```bash
~/.nvm/versions/node/v$(cat .nvmrc)/bin/node --test scripts/polar-preflight.test.mjs
```

CI's API job runs it. The Stop hook does not watch `scripts/`, so run it yourself
after changing the script.

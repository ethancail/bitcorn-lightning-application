# learnings.md

Scars, newest first. One failure per entry: what happened, what it generalizes to, and where the
enforcement actually lives.

**The rule this file exists to serve:** every failure exits as a test, a gate, a gotcha-line, or a
capture-checklist line — never as an apology. A test only for a failure on a listed guard (money,
trust, integrity, protocol, consent-text); a one-off copy or layout scar exits as a capture-checklist
line (`docs/TEST_GUARDS.md`). Add entries with `/retro` at the end of a session that produced one.

**Disposition tags:**

- `[PROMOTED → <where>]` — the lesson is enforced somewhere real: a test, a gate/hook, a skill line, a
  CLAUDE.md rule, a code comment. **That place is the source of truth; the entry here is an index card
  pointing at it, not the enforcement.**
- `[RECORDED]` — there was nowhere to promote it. This file *is* the enforcement, which is the weak
  form and should feel like it.

Some entries were promoted in a sibling repo (the insurance platform, or its vault's `CONVENTIONS.md`),
which this repo does not carry. The index spans the workflow, not just this codebase — a lesson earned
here is worth reading even when the fix landed elsewhere.

**This is not an archive.** It is a file someone re-reads while about to make a mistake. Newest first;
anything fully enforced elsewhere gets pruned to a one-line pointer. If it stops being re-readable, it
has stopped working.

---

## 2026-12-24

### A state named in a list is not a state that can occur

**Scar:** The admin roster declares, counts and sorts a `no_channel` subscription state that it can never
show. A roster row comes from a channel or a subscription row (`listRosterPubkeys`): with a subscription
row the state is its tier, and with only a channel it is one of the other reasons. The same value is real
in `GET /api/subscription/status`, where a member with neither gets it, so it can't simply be deleted.

**Lesson:** Before building on a state, or removing one, find what produces it on that path. A type or a
zero-filled counter proves only that someone listed it.

**Disposition:** `[RECORDED]`

### The external-peer list is kept by hand in three places

**Scar:** ACINQ's pubkey is the curated external-peer list in `app/api/src/subscription/lanePurpose.ts`,
in `app/web/src/components/liquidity/types.ts`, and inline in `app/web/src/App.tsx`. A peer added to only
one is external on one screen and unclassified on another; the API copy also decides who is billed.

**Lesson:** Change all three together: `grep -rn 03864ef025 app/api/src app/web/src`. That also prints
migrations 031 and 038 and some tests, which are not copies to keep in step.

**Disposition:** `[RECORDED]` — the comment in `lanePurpose.ts` says so; no check compares them.

## 2026-09-29

### A test run killed with exit 137 is the machine running out of memory, not a test result

**Scar:** A Claude Code session's baseline Worker test run was killed outright with exit 137 while the
machine had about 8.5 GB in use [RELAYED — from the previous Daybreak session's report; not re-observed].
137 is 128 + SIGKILL: no test failed and no assertion ran to completion, so the run proved nothing about
the tree, and a baseline is precisely the run everything after it is compared against. Running each suite
under a memory cap, one at a time, prevented it recurring:
`systemd-run --user --scope -p MemoryMax=5G <node20>/bin/node ./node_modules/vitest/vitest.mjs run --root
<abs>/cloudflare-worker --no-file-parallelism`. Measured under exactly that command on 2026-09-29, with
`free -g` showing 9 of 15 GiB in use at the start: 43 files / 653 tests passed, exit 0.

**Lesson:** On this machine the test runner's memory is a precondition of the run, like its timezone
(2026-09-23 below): a suite that fits on an idle machine does not fit once other sessions, Docker and LND
are resident. An exit code above 128 is a signal, and says nothing about the code under test. Read it as
could-not-run, never as a failure to investigate and never as a result, and rerun under the cap rather
than trusting any partial output.

**Disposition:** `[RECORDED]` — nothing enforces the cap. `cloudflare-worker/package.json`'s `test`
script is a bare `vitest run`, and runs here invoke `vitest.mjs` directly, bypassing it anyway.

### The parallel Worker suite times out under load on this machine, so it runs serially

**Scar:** Run in parallel on this machine under load, the Worker suite times out, and the timeouts are
the pool's, not the tests' [RELAYED — prior sessions' finding; not re-measured 2026-09-29]. That is why
every Worker run passes `--no-file-parallelism`.

**Lesson:** A timeout under parallel load reads like a failing test and is not one: rerun the same files
serially before treating it as a result. The flag is load-bearing, and it exists only in the invocation.
`cloudflare-worker/vitest.config.ts` sets no `fileParallelism`, so a bare `vitest run` gets the
parallel default.

**Disposition:** `[RECORDED]` — the serial requirement lives in the invocation and in this entry, not in
the config.

## 2026-09-23

### The local Worker test pool ran in the host's timezone, not production's

**Scar:** Daybreak computes "today" in `America/Chicago`. A probe inside the Worker test pool
(`@cloudflare/vitest-pool-workers` 0.5.x, workerd) reported `new Intl.DateTimeFormat().resolvedOptions()
.timeZone === "America/Chicago"` and `getTimezoneOffset() === 300` on Ethan's CDT machine; the same probe
under `TZ=UTC` reported `"UTC"` / `0`. Deployed Workers run in UTC. The negative control made it concrete:
a "Central date" mutant built on `getFullYear/getMonth/getDate` **passed the whole Daybreak suite, 80/80, on
the host — and failed it under `TZ=UTC`.** A local-getter date bug was undetectable on the one machine the
suite is run on, and would have been wrong in production from the first deploy.

**Lesson:** A local emulator is faithful to the runtime's *APIs*, not to its *environment*: the process it
spawns inherits the developer's timezone (and locale, and env) unless something pins them. For any
date/time code, "the tests pass" means "the tests pass in this zone" — so the zone is part of the test's
preconditions and belongs in the config, where every invocation gets it. A `package.json`-script `TZ=UTC`
would not have worked here: runs in this repo invoke `vitest.mjs` directly and bypass npm scripts.

**Disposition:** `[PROMOTED → cloudflare-worker/vitest.config.ts]` — `process.env.TZ = "UTC"` at the top
of the config, which vitest's main process evaluates before the pool spawns workerd. Proven, not assumed:
with the pin and no `TZ` in the shell, the local-getters mutant goes RED (6 failed / 74); with the pin line
commented out, the same mutant is GREEN (80/80). Re-derive by reapplying that mutant to
`src/daybreak/dates.ts` `centralDateOf` and running the Worker suite both ways.

### A run is evidence only about the tree and directory it actually ran in — read both from its output

**Scar:** Two runs in one session reported results for a tree they did not test. (1) A `cd
…/cloudflare-worker && … vitest.mjs run tests/daybreak` negative-control run did not stay in the directory:
the shell's cwd was the worktree root, so vitest resolved no Worker config and ran the tests in **plain
Node, outside workerd** — same pass/fail shape, no Worker pool. Caught only because the log had no `vpw`
(vitest-pool-workers) lines and its `RUN v2.1.9 <root>` path was the worktree root. (2) A compound
"restore the pin, remove the mutant" command was **refused whole by the session's worktree-isolation
check**; the next command, a full-suite run, went ahead and reported 36 files / 417 tests passing — on the
tree with the pin still off and the mutant still in. The green was real and meant nothing.

**Lesson:** A test result carries its preconditions only if you read them *from the run*, not from the
command you intended. Pass the root explicitly (`vitest.mjs run --root <abs>/cloudflare-worker`) so cwd
cannot matter; check each Worker log for the pool's lines and the `RUN … <root>` path; and after any
mutate/restore step, re-read the tree state (`grep -c MUTATION`, `git status --short`) before trusting the
run that follows — a refused or partially-applied restore leaves no error in the run itself.

**Disposition:** `[RECORDED]` — nothing enforces `--root` or the post-restore re-read; this entry is the
weak form.

## 2026-09-03

### An absolute-path `node` invocation pins the process you launch, never the toolchain it spawns

**Scar:** A fresh worktree needed `app/api` dependencies to run one test. `npm install` was invoked by
the ABSOLUTE Node 20 binary path — `~/.nvm/versions/node/v20.20.2/bin/node …/npm-cli.js install` —
precisely to avoid the machine's default Node 22. It produced a `better_sqlite3.node` built at
`NODE_MODULE_VERSION` **127** (Node 22) loaded by a runtime requiring **115** (Node 20). The obvious
repair, `npm rebuild better-sqlite3 --build-from-source` invoked the same way, **exited 0, printed
"rebuilt dependencies successfully", rewrote the artifact — and produced 127 again.** Twice: a second
attempt prefixing `npm_config_build_from_source=true` changed nothing. It came out at 115 only once Node
20 was FIRST ON PATH, because node-gyp resolves `node` from PATH for its child process and never saw the
outer binary. Symptom before the fix: **17 test files / 42 tests failing, every failure a `bindings.js`
ABI error** thrown from `new Database(":memory:")` — which reads as a broken data layer, not a toolchain
mismatch. After: 53 files / 856 tests, 0 failures (measured at `bc665d1`, re-measured unchanged at
`b2a0848`; re-derive with `<node20>/bin/node ./node_modules/vitest/vitest.mjs run` from `app/api`).

**Lesson:** "Which node" is not one setting — it is one per process in the tree, and pinning the root
pins only the root. An absolute-path invocation *looks* like the strongest available pin and is the
weakest one for anything that shells out. Worse, **the documented escape hatch lies**: exit 0, a success
line, and a fresh mtime are all fully satisfied by a rebuild that produced the wrong ABI, so the repair
is indistinguishable from the failure by every cheap signal. The only distinguishing read is loading the
module and catching the version error — do that, and do not trust the rebuild's own report. **Watch the
direction, because this repo's existing note points the opposite way:**
`app/api/src/runtime.probe.test.ts`'s header warns that prepending Node 20 to PATH does NOT prove the
test runner used it, since `npx vitest` resolves node through the shebang — so pin the runner by
absolute path. Both are true; they govern different processes and their remedies invert. A reader who
has internalised the probe's lesson will reach for the absolute path at the build step and get a silent
wrong-ABI compile — the shape the 2026-08-25 manifest scar named, where an adjacent record of a
*different* failure lets an unwritten one pass for known. That scar's generalization is the parent of
this one: a declared platform or ABI is metadata, and metadata is the layer that can be wrong while
everything downstream keeps agreeing with it.

**Disposition:** `[RECORDED]` — the weak form, and it should feel like it. Nothing in the repo carried
this: `grep -rn 'node-gyp\|NODE_MODULE_VERSION\|build-from-source\|prebuild-install'` over tracked files
returned zero hits, and `CLAUDE.md`'s worktree paragraph says only that `better-sqlite3` "compiles
native bindings each time" — not which runtime it compiles against, nor that pinning the invocation
fails to pin the compile. The promotion this wants is a check that the loaded module's ABI matches the
running node and fails as one loud line rather than as 42 unrelated-looking test failures; the runtime
probe is the natural home. Deliberately not done here — this turn records the trap and does not touch
the Node setup.

## 2026-08-25

### A Docker manifest claiming an architecture is not evidence the binary inside it is that architecture

**Scar:** `2dc6e8a` (2026-03-27) reverted the standalone loopd sidecar back to litd because
`lightninglabs/loop`'s arm64 image died with "exec format error" on aarch64 — "despite manifest claiming
arm64 support," in its own commit message. The cause went unfound for five months and the image was
written off as upstream breakage. Root cause, 2026-08-25: upstream's Dockerfile pins BOTH stages to
`--platform=${BUILDPLATFORM}` while its publish workflow requests both platforms, so both manifest
entries carry the same amd64 filesystem [RELAYED — recon read at `lightninglabs/loop` v0.31.8-beta and
master `341d844`, 2026-08-25; not read from this repo]. Proven without downloading anything: the two
per-arch entries share byte-identical layer digests and their config blobs differ in exactly one
string, `"architecture"`. Identical layers means identical bytes, so at most one of the two labels can
be true. The repo-side facts are checkable here — `git show -s 2dc6e8a`, and
`git log -S'ARM64-compatible' -- app/api/src/config/env.ts` — and that pair was the entire written
record: `grep -rn -i 'exec format'` over tracked files returns nothing, this file had zero hits for
arm64/manifest/loopd, and `docs/LOOP_SETUP.md` none either. **The env.ts pointer used to be
`sed -n '69p'`, which stopped resolving when v1.18.9 replaced that comment** — the `-S` search is
given instead because it survives the line moving, and finds both the commit that wrote the claim and
the one that retired it.

**Lesson:** A multi-arch index is a set of *claims*, and it is **falsifiable with two small HTTP reads**
— no pull, no emulator, no target hardware. Compare the per-arch entries: shared layer digests mean one
filesystem wearing two labels. The check is on the artifact, never on the claim. This generalizes well
past Docker: a declared platform, target triple, or ABI is metadata, and metadata is exactly the layer
that can be wrong while everything downstream keeps agreeing with it. Note what made the gap feel
covered — the repo *did* carry an ARM64 gotcha (`CLAUDE.md:145`, QEMU/musl `signal 4`) for an unrelated
cause. An adjacent record of a *different* failure is what lets an unwritten one pass for known.

**Disposition:** `[PROMOTED → app/loopd/Dockerfile header + its ELF e_machine check (2ef2130)]` — the
header's standing rule is "⚠ VERIFY THE ARTIFACT, NEVER THE MANIFEST," and the ELF read enforces it
mechanically at build time. **This entry used to say that file existed only on `feature/loopd-image`
and that the branch was unmerged. Both were false by 2026-08-31:** `2ef2130` is on `main` and
`develop`, and `feature/loopd-image` no longer exists on the remote. Re-derive rather than trusting
this sentence — `git branch -a --contains 2ef2130` and `git ls-remote --heads origin` — because branch
position is exactly the class of fact CLAUDE.md says to query, and this entry is the proof of why: it
kept asserting a stale one for weeks after the merge.

### When digest-pinning a base image, pin the index digest — never a per-arch manifest digest

**Scar:** Hardening `app/loopd/Dockerfile` against the same-tag hazard (CLAUDE.md § Umbrel Gotchas)
meant pinning `debian:12-slim` by digest. A registry exposes two different digests at that reference
and they are indistinguishable by shape — both are `sha256:` plus 64 hex. Pinning the amd64 *manifest*
digest rather than the *index* digest would make every platform entry of the resulting image resolve to
amd64: the scar above, reproduced from the opposite direction, in the act of hardening against it.

**Lesson:** A digest pin buys reproducibility and silently spends the tag's platform dispatch if you
pin the wrong level. An index digest still resolves per target platform; a per-arch manifest digest is
a platform decision wearing the costume of a version pin. Because the two are shape-identical, the pin
must record *which kind it is* and how that was checked — a bare digest is unverifiable by the next
reader, who has no way to see the mistake. General form: when one identifier can name either a set or a
member of that set, the pin has to say which, because nothing downstream will complain.

**Disposition:** `[PROMOTED → inline ⚠ beside the BASE_IMAGE pin in app/loopd/Dockerfile (2ef2130)]` —
records the media type it was verified as, the date, and a one-command bump. The branch caveat that
used to sit here is withdrawn with the one above: `2ef2130` is on `main` and `develop`.

### `--help` proves a flag was declared, never that it is read

**Scar:** Bitcorn's March standalone-loopd compose passed `--tlsautorefresh` to loopd in good faith
(introduced `d874a72`, 2026-03-26; carried through `df71d92` and `baf01f8`; removed by the litd revert
`2dc6e8a` — `git log --all -S'tlsautorefresh'`). The flag does nothing: declared at
`loopd/config.go:167` and read nowhere, while its siblings `TLSExtraIPs`, `TLSExtraDomains`,
`TLSDisableAutofill` are consumed at `config.go:479-480` [RELAYED — same recon; upstream line numbers
not read from this repo]. It still appears in `loopd --help`, so a CLI-existence test passes it and a
reviewer checking the help output has the flag confirmed back to them.

**Lesson:** `--help` is generated from the flag *declaration*, so it proves registration and says
nothing about consumption. The sound test greps for **reads** of the field the flag binds to; a flag
with a declaration and no reader is inert forever, and the config passing it looks correct forever.
Same class as the manifest scar above — `--help` output, a manifest entry, and a green build are all
cheap checks on *claims*, and each one is fully satisfied by a system that does not do the thing.
Whenever a check is cheap, ask what it reads: if it reads a declaration, it cannot see a missing
implementation.

**Disposition:** `[PROMOTED → inline ⚠ at app/loopd/Dockerfile:263 (2ef2130)]` — names the three March
commits that passed the flag, so the next person wiring compose does not re-add it. Branch caveat
withdrawn, as above. Re-verify the upstream line numbers before relying on them; they are relayed, not
read here. **The warning did its job:** the v1.18.9 compose swap wired standalone loopd back up and
did not re-add the flag; `bitcorn-lightning-node/docker-compose.yml` now carries the same prohibition
inline, where the next person editing that command list will actually be looking.

## 2026-08-11

### A scar recorded in one instruction surface is invisible to every session that doesn't load it

**Scar:** Unresolved merge and cherry-pick hunks have been committed in this repo before. That fact
lived in exactly one place — `.claude/skills/build-with-verification/SKILL.md:34` — and nowhere else:
`grep -in "conflict\|marker\|cherry-pick" learnings.md` returned zero hits, and no CI job checked for
one. Meanwhile the failure it describes is fleet-wide: migrations are filename-keyed and run at API
startup on every member node, and `app/api/src/db/migrate.ts:46-57` swallows only "duplicate column" /
"already exists", so a marker's SQLite syntax error rethrows and crashes the boot — and because the
applied-insert runs only *after* `db.exec` succeeds, it rethrows again on every restart. It does not
self-heal.

**Lesson:** A scar is only as reachable as the surface holding it. A skill file is loaded by sessions
that invoke that skill and by no others, so a lesson parked there alone enforces nothing everywhere
else. Finding a known failure recorded in exactly one surface *is* the finding: it is evidence that
nobody ever asked what would make it fire mechanically. Ask that first, and treat the lone record as an
unfinished promotion rather than as coverage.

**Disposition:** `[PROMOTED → .github/workflows/pr-checks.yml, conflict-markers job (5ccb1fb)]` ·
behavioural proofs in `scripts/test-hooks.mjs` § C (aa5e957)

### A verification artifact that is discarded takes its own lesson with it

**Scar:** PR #255 flipped four CI thresholds to strict and proved each could FAIL — a harness extracted
the real `run:` text out of the YAML and executed it under `bash -e` against stubbed violating counts,
19/19 cases. That harness was never committed: `git show 100374f --stat` is one file, the workflow
itself, and no test file exists in any ref. Its result survives only as prose in `217e08f`'s message.
So the lesson it established — that a green CI run cannot prove a threshold change, because green is
exactly what a vacuous gate looks like — became the one thing that could not be re-checked, and the
next arc rebuilt the mechanism from nothing.

**Lesson:** Scratch verification and committed verification are different artifacts, and only the
second is still verification a month later. A negative control that existed once, in a session, is an
anecdote about the past; the same control committed is a claim that stays true or goes red on its own.
If proving a gate can fail was worth doing, it was worth committing — and if it feels too rough to
commit, that roughness is what the next person inherits either way.

**Disposition:** `[PROMOTED → scripts/test-hooks.mjs § C (aa5e957)]` — 20 cases, extraction-from-source
rather than transcription, plus a `--workflow` override so the suite can be pointed at a deliberately
weakened copy and shown to go red.

### Verification code fails like code — and when it fails it must report, not abort

**Scar:** Two in one arc. (1) Running the new suite against a tree where the gate does not yet exist
crashed it: the variant builder's locator returned `runIdx -1`, indexing threw a `TypeError`, and the
run died before printing its summary — so "the gate is absent" surfaced as a stack trace instead of as
failing cases. (2) The proof scripts shipped two bugs of their own, both caught only by running them: a
bash-syntax-error contrast that exited **0** and therefore contrasted nothing, and a "is this a bash
diagnostic" regex that matched the gate's own explanatory prose about a SQLite *syntax error*.

**Lesson:** The harness is not a privileged observer — it is more code, with the same defect rate and
no test of its own. Two consequences worth holding separately. A suite must FAIL on a broken subject,
never crash on one: an abort skips the summary, which is could-not-run wearing a different mask and
reads as "something went wrong over there" rather than "this is red." And a proof must itself be run
against a case it is supposed to reject before its green means anything, because an assertion written
to demonstrate something is exactly as likely to be wrong as the code it examines.

**Disposition:** `[PROMOTED → scripts/test-hooks.mjs (aa5e957)]` — the locator now throws a sentence,
and `mustThrow` takes a thunk so variant-build failures surface as failed cases instead of killing the
run.

### A discriminating fixture has to sit ON the boundary being mutated

**Scar:** The sabotage that weakens the gate's comparison from `-gt 0` to `-gt 1` can only flip a case
whose count is exactly 1. The `.sql` fixture was nearly written as a realistic full conflict hunk —
three marker lines — which stays red under that mutation (`3 -gt 1` is still true), passes, and proves
nothing about the boundary it was meant to test. It carries exactly one marker on purpose.

**Lesson:** A mutation test proves only what its fixtures can distinguish, and a fixture sitting
comfortably past the boundary survives the mutation and reports green — which reads identically to "the
mutation was caught." Pick the fixture from the mutation you intend to apply, not from realism. Then
keep a stronger fixture beside it deliberately, so a *total* break can be told apart from a *partial*
one: here the three-marker case staying red is the only thing showing the sabotaged copy was not simply
broken everywhere.

**Disposition:** `[PROMOTED → code comment at the C2 fixture in scripts/test-hooks.mjs (aa5e957)]`

## 2026-07-29

### A green test proves the assertion holds — never that it holds for the stated reason

**Scar:** Three in one stretch. (1) A boundary test asserting "opening the identity store throws when
the store is absent" passed with the guard under test *removed* — the setup deleted the parent
directory, so the constructor threw on that instead. (2) A `.gitignore` assertion collapsed git's
non-zero exit to `false`, so all fourteen must-NOT-ignore cases passed vacuously. (3) Two hook-test
gates carried comments claiming to prove behavior the pathspec made unreachable.

**Lesson:** An assertion is satisfied by *any* path that produces the asserted outcome, and a coarse
setup supplies several. Before trusting a safety test, break the thing it guards, confirm the test
fails, **and confirm it fails for the right reason** — the negative control, not the green run, is what
ties the test to the property. A comment asserting what a test proves is a claim requiring the same
check.

**Disposition:** `[PROMOTED → /build-with-verification, false-green traps]`

### Volatile facts must be stored as a query, not as an answer

**Scar:** Three errors from the same root. A commit was recorded as "not pushed" and cited that way two
weeks after it had reached origin. A runbook was cited by the wrong date because the date was
transcribed instead of looked up. And — one layer up, while writing this very file — a trap was stated
confidently to be already documented in `/build-with-verification`; a grep found zero hits, and it had
to be added rather than generalized.

**Lesson:** Before writing a fact down, ask whether it can change without anyone editing the note. If
yes, it is volatile and does not get stored — store the *invocation* that answers it. "Not pushed"
should never have been a note; it should have been `git log origin/main..HEAD`. This covers beliefs
about file contents too: what a doc, skill, or config *says* is volatile, and confidence about it is
not evidence — grep it. Durable facts (decisions, architecture, preferences, why something is the way
it is) get stored; volatile ones get re-queried, or stored as a pointer to their source.

**Disposition:** `[PROMOTED → CLAUDE.md § STATE.md — Generated Ground Truth]` — as "volatile state is a
query, not a fact — cite the invocation, never the value," beside the existing rule to trust STATE.md
over memory. The insurance vault's `CONVENTIONS.md` §3 carries the fuller convention; this repo does
not carry that file.

### Capture the exit code of the process you care about, not the pipeline's last stage

**Scar:** This repo's own hook tests ran `echo … | node hook.mjs | head` and read `PIPESTATUS[0]` —
which is `echo`'s exit code. `echo` always succeeds, so every gate reported green regardless of what
the hook did.

**Lesson:** In a pipeline, the shell's `$?` is the *last* stage and `PIPESTATUS[n]` is positional — both
are easy to point at a process that cannot fail. Invoke the thing under test directly and read its
status (`spawnSync().status`), or index `PIPESTATUS` deliberately and prove the index by making the
process fail on purpose.

**Disposition:** `[PROMOTED → /build-with-verification, false-green traps]` · fix in
`scripts/test-hooks.mjs` (see its header note on `spawnSync`)

### A broad safety rule can fail in the direction nobody tested

**Scar:** A PII control proposed ignoring `identifying/` at any depth. It would have done its job —
and also silently swallowed any source file under a `src/**/identifying/` path. No error, no warning;
code simply never commits.

**Lesson:** Ignore rules, filters, and denylists have two failure directions, and the harmless-looking
one is usually the untested one. Enumerate what the rule catches that it should not, not just what it
misses. Resolution here: **reserve the name** — forbid the directory name project-wide — rather than
narrowing the safety rule and weakening it.

**Disposition:** `[PROMOTED → decision record in the insurance vault]`

### Printed precision is a property of the document, not of the number

**Scar:** A tolerance check inferred a source's precision from the parsed value. `111.0` parses to
`111`, so a figure stated to one decimal was indistinguishable from a whole-number one and silently
received a 10× looser tolerance.

**Lesson:** Parsing discards precision — trailing zeros, decimal places, significant figures all
vanish into the same float. If downstream logic depends on how precisely a value was *stated*, carry
that from the raw input alongside the number. Never re-derive it from the parsed result.

**Disposition:** `[PROMOTED → code + test in the insurance platform]`

### With a checksummed migration runner, fix the original migration — don't append a correction

**Scar:** A column that should never have been nullable. The reflex fix was an `002` ALTER; that
carries the mistake forward permanently in the ledger and in every future reader's mental model.

**Lesson:** When the runner checksums migrations, editing `001` and dropping the local database is the
honest fix and leaves no scar in the schema history. **Only safe while no real data exists anywhere** —
once any deployed database has run the migration, editing it is off the table and the ALTER is correct.
Decide which regime you are in before reaching for either.

**Disposition:** `[RECORDED]` — insurance-platform-specific; this repo's runner and deployed member
databases put it in the opposite regime.

### React Testing Library does not auto-clean when its functions are imported explicitly

**Scar:** Queries began failing with "found multiple elements," at counts of exactly N × tests-run-so-
far. RTL's automatic cleanup only registers when its test functions are injected as globals; the suite
imported them explicitly, so renders accumulated across tests in the file.

**Lesson:** Test-framework auto-cleanup is conditional on how the framework was wired, not guaranteed
by installing it. A failure count that scales with test-execution order is leaked state, not a broken
assertion — read the count before debugging the query.

**Disposition:** `[PROMOTED → test-setup.ts in the insurance platform]`

# RELEASE — how a version reaches farmers' nodes

The procedure below has been identical across every release. It has never been
written down until now. **How many releases that is, and which commit published
each, is recorded in `docs/release-history.md`** — reconstructed from build
evidence rather than from memory or branch names. Read the count there; do not
record one here, because a number written on this page is stale the next time
anything ships.

**Releases now carry a git tag, created by CI.** That is new, and it reverses what
this page used to say: until 2026-08-11 the repo had no tags at all, and this
paragraph asserted a count of zero. Tags were then backfilled by hand for every
historical version, and step 3 below makes the pipeline create them going
forward. Ask the remote for the count rather than trusting a number here:

```bash
git ls-remote --tags origin | grep -v '\^{}' | wc -l
```

Provenance of the backfilled set, and the version → publishing-commit mapping:
`docs/release-history.md`.

**Read this end to end before your first release.** Steps 1–2 are reversible.
From step 3 onward you are publishing immutable-by-convention image tags and
offering an update to real nodes running real money. There is **no tested rollback
path** — see [Rollback](#rollback-untested).

No single commit vouches for this whole page: each part was checked when it was
last edited (`git blame docs/RELEASE.md`). Line numbers move; the file paths don't.

Two claims here are **not** tree-derived and cannot be: step 4's automatic refresh
and step 6's pending-update behaviour come from observing a live node on 2026-08-03.
Both are labelled with what that observation does and does not cover — the repo
cannot tell you how `umbreld` behaves at runtime.

---

## The steps

| # | Step | Who |
|---|---|---|
| 1 | Bump the version everywhere it is pinned, in one commit | **MANUAL** |
| 2 | Release PR into `main` | **MANUAL** |
| **2.5** | **CI builds and publishes the images from the PR; the merge waits for them** | AUTOMATED |
| 2.6 | Merge | **MANUAL** |
| 3 | CI tags the release and re-points `latest`; it builds nothing | AUTOMATED |
| **3a** | **Verify the images and the tag actually landed** | **MANUAL — do not skip** |
| 4 | Umbrel host's app-store clone refreshes from `main` | AUTOMATED |
| 5 | `umbreld` sees the higher version, offers the update | AUTOMATED |
| 6 | User clicks Update | **MANUAL (the farmer) — ⚠ [the real gap](#updates-reach-nodes-automatically-they-apply-only-when-someone-clicks)** |
| 7 | `umbreld` re-serializes compose, pulls the pinned tags | AUTOMATED |
| 8 | `exports.sh` sources the operator `.env`; compose starts | AUTOMATED |
| 9 | API boots; migrations run | AUTOMATED |
| **10** | **Back-merge `main` into `develop`**, right after step 3a | **MANUAL — do not skip** |

---

### Step 1 — Bump the version everywhere it is pinned, in ONE commit · MANUAL

**The set, not a count:** the `version:` in `umbrel-app.yml`, plus **every Bitcorn
image tag in `docker-compose.yml`** — that is, every `image: ghcr.io/…` line. All of
them must read the same `X.Y.Z`, in the same commit.

Do not memorise how many that is. It was three strings until v1.18.9 and is four
since, because the compose file gained a `loopd` pin — and the next component to
join the set will falsify any number written here too. Enumerate it instead:

```bash
grep -c 'image: ghcr.io' bitcorn-lightning-node/docker-compose.yml   # how many compose pins exist
```

⚠ `cloudflare/cloudflared:latest` is deliberately **not** in that set — it is
unpinned on purpose ([gotcha](#cloudflared-floats-on-latest)), which is why the
command greps `ghcr.io` rather than `image:`.

Also add the release notes to `umbrel-app.yml`'s `releaseNotes:` field in the same
commit — farmers read it in the Umbrel update prompt, and there is no later chance
to edit it for a version that has shipped.

**Why one commit, not two:** a tree where they differ is not a release. The builds and
the merge gate refuse it (`scripts/release-images.mjs`), and so does `Version triplet
agrees`.

**Verify before moving on:**
```bash
grep -n '^version:' bitcorn-lightning-node/umbrel-app.yml
grep -n 'image: ghcr.io' bitcorn-lightning-node/docker-compose.yml
```
**PASS:** every tag the second command prints is identical to the version the first
prints. Count the lines it actually returns — do not stop after a remembered
number, which is how a stale `loopd` pin ships unnoticed (nothing downstream
catches that one: see [step 5](#step-5--umbreld-offers-the-update--automated)'s
version-string-only comparison). Then confirm they're in the same commit:
```bash
git show --stat HEAD
```

### Step 2 — open the release PR into `main` · MANUAL

Branch, push, open a PR. **Opening it publishes the images (step 2.5)**, so open it when the
change is final, and merge nothing into its head branch while it is open. Merging is what
shows the version to nodes.

**Which branch:** work gathered on `develop` ships as a `develop` → `main` PR, or from a
`release/X.Y.Z` branch cut from `develop`; one small change can go from its own branch
straight to `main`. See what recent releases did:

```bash
git log --first-parent --merges --oneline -15 origin/main
```

Read [Releasing from `develop`](#releasing-from-develop) first: a missing version bump is
easiest to forget there.

**Verify before moving on:** the PR's diff contains every version string from
[step 1](#step-1--bump-the-version-everywhere-it-is-pinned-in-one-commit--manual)
and nothing you didn't intend. **`pr-checks.yml`'s jobs are required status checks, so
the gate now blocks the merge** — which it did not always do. Do not take that from
this page, and do not take the list of what is required from here either; both are
settings that change without touching the repo. Ask, per
[Scope](#what-this-doc-does-not-cover):

```bash
gh api repos/ethancail/bitcorn-lightning-application/rulesets
gh api repos/ethancail/bitcorn-lightning-application/branches/main/protection
```

**⚠ The images do not wait for the tests.** `docker-publish.yml` runs no tests, and it
publishes in parallel with `pr-checks.yml`. A red test blocks the merge, not the publish. See
[No test gate runs on the RELEASE path](#no-test-gate-runs-on-the-release-path--the-pr-gate-is-a-different-thing).

### Step 2.5 — CI publishes the images from the PR · AUTOMATED

**Why before the merge:** a node offers the new version as soon as `main` names it (step 4).
The images used to be built after the merge, for about 7 minutes. On v1.18.52 the treasury
pressed Update in that window and the update failed.

A PR into `main` runs `docker-publish.yml`:

1. `get-version` runs the preconditions (the chain variable, the lockfile age) and asks
   whether `v<version>` already has a git tag. A new version that has one is refused.
2. `build-api`, `build-web` and `build-loopd` build the PR's merge tree for
   `linux/amd64,linux/arm64` and push **the version tag only**. The web build bakes in
   `VITE_BASE_CHAIN_ID`.
3. **`Release images published (hard gate)`** reads GHCR as a node does, without a login. It is
   red unless every image compose pins exists for both arches and was built from this source.
   It holds the merge **only while the ruleset on `main` requires it**:

   ```bash
   gh api repos/ethancail/bitcorn-lightning-application/rulesets/20756755 | grep -o 'Release images published[^"]*'
   ```

**"This source"** is the git tree of the image's build context (`app/api`, `app/web`,
`app/loopd`), plus the chain id for web, stored in the image as the label
`biz.bitcorn.source`. It does not depend on the commit or the merge method. A docs change
leaves it as it was.

**A published version tag is never replaced.** A re-run finds the image and skips the build.
If the PR's app code changes after its images were published, that image's job fails: **bump
to the next version and update the PR.** The number is spent. Replacing the tag instead would
let an older commit's green check approve images it was not built from.

If a build fails, `gh run rerun <run-id> --failed`. The images that did publish are kept.

A PR from a fork publishes nothing: GitHub gives it a read-only token and the build jobs skip
it, so a fork's release PR stays red. A PR that keeps `main`'s version (docs, CI) publishes
nothing, and the gate only checks that the released images are there.

### Step 2.6 — merge · MANUAL

Merge when every check is green, including `Release images published (hard gate)`.

### Step 3 — CI tags the release · AUTOMATED

The push to `main` fires `docker-publish.yml`, but **only** when the changed files match one
of its `push:` `paths:` entries. Every release does, because `umbrel-app.yml` changed. Print
the filter rather than trusting a list on this page:

```bash
sed -n '/^    paths:/,/^[a-z]/p' .github/workflows/docker-publish.yml | grep -E '^      - '
```

It builds nothing. It runs the preconditions and the image check again on `main`'s own tree,
then the `release` job:

1. asserts that `v<version>` does not exist. An unreadable manifest and a checkout with no
   tags at all are failures too, not passes;
2. points `latest` and `<short-sha>` of the merge commit at the released images: the same
   digest, not a rebuild;
3. creates and pushes the annotated tag `v<version>` at the merge commit.

A failure before 3 leaves no git tag, so `gh run rerun <run-id> --failed` is enough. The
images are already there, so nodes can update meanwhile.

⚠ **The `allow-same-tag-republish` PR label does not reach the assert.** It skips
`pr-checks.yml`'s `version-bump` job and nothing else.

**Note the tag prefix.** Image tags are bare (`1.18.3`); git tags are `v`-prefixed
(`v1.18.3`). The workflow adds the `v`.

### Step 3a — VERIFY THE IMAGES AND THE TAG LANDED · MANUAL — do not skip

The images exist before the merge when the gate is required (step 2.5). This step confirms it
from outside CI, and catches a merge made while the gate was not required. If an image is
missing, a farmer who clicks Update gets an install that flips back to "Install" at 0% and
needs the recovery in [Gotchas](#half-installed-after-an-early-user-click).

```bash
gh run list --branch main --limit 5
```
The run must be `completed / success`. If a job failed, `gh run rerun <run-id> --failed`.

Then confirm the tags are actually pullable, which is the real check rather than a
proxy for it:
```bash
docker manifest inspect ghcr.io/ethancail/bitcorn-lightning-application/api:X.Y.Z >/dev/null && echo API OK
docker manifest inspect ghcr.io/ethancail/bitcorn-lightning-application/web:X.Y.Z >/dev/null && echo WEB OK
docker manifest inspect ghcr.io/ethancail/bitcorn-lightning-application/loopd:X.Y.Z >/dev/null && echo LOOPD OK
```

**Check one line per image the compose file pins** — derive that set from
[step 1](#step-1--bump-the-version-everywhere-it-is-pinned-in-one-commit--manual)
rather than from the number of lines above. `loopd` was absent from this check for
its first release, which is the omission that matters most here: a missing `loopd`
tag produces exactly the flips-back-to-Install-at-0% failure this step exists to
catch.

Every one must print OK. If any does not, a farmer can already click a broken update: ship
the next version, whose PR publishes its images first.

**Then confirm the tag reached `origin` and points where you think it does.** The images come
first and the tag second, so the images can be there without the tag.

```bash
git ls-remote --tags origin "refs/tags/vX.Y.Z"     # the tag exists on origin
git fetch origin --tags && git rev-list -n1 vX.Y.Z # ...and points at the merge commit
```

### Step 4 — App-store clone refreshes from `main` · AUTOMATED

The Umbrel host holds a git clone of this repo as a community app store, under
`~/umbrel/app-stores/`. **The directory name carries a per-node suffix — derive it,
never paste one:**

```bash
ls ~/umbrel/app-stores/
STORE=$(echo ~/umbrel/app-stores/*bitcorn-lightning-application*)
echo "$STORE"
```

On the treasury node in 2026-08 that resolved to
`…/ethancail-bitcorn-lightning-application-github-020f9ee0/`, but the suffix is
assigned per install. The farmer is the operator here and there is no second
machine to normalise against, so a pasted path is wrong on every node but one.

It tracks `main`, and it is a **grafted (shallow) checkout** — `git log` there shows
truncated history, and anything needing full history will not work in it. Refreshing
it is what surfaces the new manifest version to `umbreld`.

**This refresh happens without operator action.** This step used to be documented as
MANUAL with the cadence unknown; that was the largest hole in this doc, because
whether a release reached nodes at all depended on it. It is now observed.

**Observed 2026-08-03:** minutes after PR #242 merged to `main`, the clone on the
treasury node was already at `19a667c`, with
`bitcorn-lightning-node/umbrel-app.yml` reading `1.17.20`, and **no manual
`git pull` had been run** `[RELAYED — Ethan's terminal, 2026-08-03]`.

⚠ **What that observation does and does not establish.** It is one data point, taken
minutes after one merge, on one node — the treasury. Read it for exactly that much:

- **Established:** the clone advances on its own. The manual `git pull` this step
  used to require is **not** required.
- **NOT established — the interval.** "Minutes" is the observed latency of a single
  refresh, not a bound on the next one.
- **NOT established — timer or event-driven.** Nobody has read the mechanism. A
  scheduled fetch, a webhook, and a fetch triggered by opening the app store in the
  UI would all look identical from this one observation.
- **NOT established — that member nodes behave identically.** Only the treasury was
  observed. Members run the same `umbreld`, so the same behaviour is *expected*;
  expected is not observed.

Forcing it is still safe, and is still how you make the refresh immediate rather
than eventual:

```bash
cd "$(echo ~/umbrel/app-stores/*bitcorn-lightning-application*)"
sudo git pull
```

**Verify the state rather than trusting the paragraph above.** On the node, compare
the clone's HEAD and its advertised version against `main`:

```bash
STORE=$(echo ~/umbrel/app-stores/*bitcorn-lightning-application*)

# What the clone is at, and what it is advertising to umbreld
sudo git -C "$STORE" rev-parse HEAD
grep '^version:' "$STORE"/bitcorn-lightning-node/umbrel-app.yml

# What main is actually at. Ask the remote — the clone is shallow, so its own log
# is not a reliable comparison. Uses the URL rather than a remote name, so it also
# runs from your dev machine.
git ls-remote https://github.com/ethancail/bitcorn-lightning-application refs/heads/main
```

HEAD matching the `ls-remote` hash, and the version matching the release you just
merged, means the refresh has landed. If HEAD is behind, either it has not fired yet
or it does not fire on this node — `sudo git pull`, and **record which**, because
that is the observation this step is still missing.

### Step 5 — `umbreld` offers the update · AUTOMATED

`umbreld` compares the manifest version in the store clone against the installed
version and surfaces an Update button. This is version-string comparison only — it
knows nothing about whether the images exist. Hence step 2.5.

### Step 6 — Farmer clicks Update · MANUAL (not you)

You do not control the timing. Assume it can happen within minutes of the merge,
because step 4 puts it there on its own.

#### Updates reach nodes automatically. They apply only when someone clicks.

⚠ **This is the real gap in the update path.** It is larger than the step-4 refresh
cadence question it replaced, and it points the opposite way from what that question
assumed. The worry used to be that a release might never reach a node. Releases do
reach nodes, on their own. What they do not do is **install**.

`umbreld` renders a pending-update tile and waits. Indefinitely. Nothing expires,
nothing escalates, nothing forces.

**Observed 2026-08-03:** the treasury node was sitting on a pending update tile for
`1.17.20` that the operator had not clicked. The version `main` offered and the
version the node was running had already diverged, and nothing anywhere reported
that they had.

What follows from that:

- **"Released" is not "running."** The two diverge by however long an operator waits
  before clicking. For the treasury that is one person. For a fleet of member nodes
  it is every farmer, independently, with no coordination between them.
- **A release can sit unapplied indefinitely** — including one carrying a security or
  money-affecting fix. Shipping it is not deploying it.
- **You cannot see the divergence.** There is currently **no way to know what version
  a member node is actually running.** No telemetry, no version report, no check-in.
  The treasury knows its own version and nothing else's, so fleet version state is
  not merely stale — it is unobserved.
- **No mechanism exists to prompt or to verify.** Not "the existing one is
  unreliable" — there is none.

⚠ **Launch consideration, recorded as a gap and nothing more.** Whether to change
any of this, and how, is an unmade design decision. Nothing here proposes or implies
a chosen direction; do not read one out of it.

### Step 7 — `umbreld` re-serializes compose and pulls · AUTOMATED

`umbreld` regenerates the deployed compose file from the store clone's copy,
merging its own fragment, then pulls the image tags **written in that file** — the
`X.Y.Z` pins from step 1, not `latest`.

The deployed copy lands at:
```
/home/umbrel/umbrel/app-data/bitcorn-lightning-node/docker-compose.yml
```

### Step 8 — `exports.sh` sources the operator `.env` · AUTOMATED

Umbrel's legacy-compat `source_app` runs `bitcorn-lightning-node/exports.sh` before
invoking compose. It sources
`${UMBREL_ROOT}/app-data/bitcorn-lightning-node/.env` inside `set -a` / `set +a`
so every assignment auto-exports and compose's `${VAR:-}` interpolation picks it up.

This exists because compose's `env_file:` directive **does not work here**: under
`umbreld`'s multi-`--file` invocation, a relative `.env` resolves against
umbreld's fragment directory rather than the app's, so the file isn't found.

⚠ **`exports.sh` fails silently.** This is the most dangerous behaviour in the
release path — see the dedicated [gotcha](#exportssh-fails-silently-and-there-is-no-built-in-detection).

The operator `.env` lives in `app-data/` and **survives updates** — it is not part
of the release and you do not need to recreate it per release.

### Step 9 — API boots; migrations run · AUTOMATED

`runMigrations()` is called by `bootSideEffects()` in `app/api/src/index.ts`,
immediately after `initDb()`, and `main()` calls that first — so it runs on every
container start, before the HTTP server is listening. No manual migration step exists in the release procedure, and
none should be added.

The runner is **filename-keyed**: it reads applied filenames from a `migrations`
table and skips any file already recorded. Files are sorted, but because the key is
the filename string, the runner is **order-tolerant** — a numbering gap or an
out-of-order addition still runs each file exactly once, ever. Each file runs
in one transaction with its `migrations` row (code-audit-2 F03), so a file
applies completely or not at all; a container killed mid-migration re-runs that
whole file on the next start. The exception is `072`, which carries its own
`BEGIN`/`COMMIT` and is listed in `SELF_TRANSACTING` (`migrate.ts`). The runner
also tolerates re-application of `ALTER TABLE … ADD COLUMN` by catching
"duplicate column" / "already exists", logging, and marking the file applied —
after rolling the whole file back, so none of its statements run. See
`docs/DATABASE.md` § Migrations Overview.

Migrations must still be idempotent. Never mutate schema by hand.

**Verify the release landed:**
```bash
sudo docker ps --format '{{.Names}}\t{{.Image}}' | grep bitcorn   # every Bitcorn image at X.Y.Z
```
That also gives you the API container's **actual** name, which you need below.

> ⚠ **The API container's name depends on the host.** Both live nodes ran
> `bitcorn-lightning-node_api_1` (underscores) on 2026-11-20. A Compose version that
> joins names with hyphens would make it `bitcorn-lightning-node-api-1`. **Read the
> name off `docker ps` rather than typing either form.** Below, `$API` stands for
> whichever it is:
> ```bash
> API=$(sudo docker ps --format '{{.Names}}' | grep -E 'bitcorn.*api')
> ```

```bash
sudo docker logs "$API" 2>&1 | grep '\[db\] applied migration'
```

### Step 10 — back-merge `main` into `develop` · MANUAL — do not skip

Do it as soon as step 3a passes, after every release and whichever branch it came from; it
does not wait for nodes to update. It ships nothing. Skipping it is how `develop` has fallen
releases behind `main` before.

Open a PR from `main` into `develop`, titled "Back-merge main into develop: release vX.Y.Z",
and merge it with a merge commit, not a squash: a squash copies the changes and leaves
`develop` still missing `main`'s commits.

**Verify:**
```bash
git fetch origin && git rev-list --left-right --count origin/main...origin/develop
```
**PASS:** the left number, what `main` has that `develop` lacks, is `0`.

---

## Releasing from `develop`

The path for work that gathers on `develop` before it ships (`CLAUDE.md` § Branching &
Deployment). To see how often it is used, list recent merges as in
[step 2](#step-2--open-the-release-pr-into-main--manual).

### ⚠ THE FOOTGUN: merging `develop` → `main` without a version bump

`develop` normally carries the **same** version string as `main`, because a bump
only happens as part of a release commit. Check rather than assume — the two can
also differ, and which it is changes what happens next:

```bash
git show origin/main:bitcorn-lightning-node/umbrel-app.yml    | grep '^version:'
git show origin/develop:bitcorn-lightning-node/umbrel-app.yml | grep '^version:'
```

When they match, merging `develop` → `main` as-is **fires the build on the existing
version string** `X.Y.Z`. **Since `ce0080d` (2026-08-12) that build no longer
republishes — it red-builds:** Step 3's assert refuses because `vX.Y.Z` already
exists, and nothing is pushed. What follows is the damage that ordering caused
before the assert existed, and it is still exactly what a same-tag republish does
when someone deletes the tag to force one deliberately. The damage is quiet:

- Nodes already on `X.Y.Z` see **no update** — the version didn't change, so
  `umbreld` has nothing to offer. They keep running the old code.
- Any **fresh install** or any **re-pull** (force-pull recovery, container
  recreate, a new farmer onboarding) gets the *new* code under the *old* tag.
- The fleet silently splits into two populations both reporting `X.Y.Z`.

There is no way to distinguish them afterwards from the version string alone, and
the overwritten tag cannot be recovered — the previous `X.Y.Z` images are gone
from that tag.

**Two gates now catch this, and neither existed when it happened.**
[Step 3](#step-3--ci-tags-the-release--automated)
refuses to release when `vX.Y.Z` already exists, and `pr-checks.yml`'s
`Version bumped` job fails a PR to `main` that changes `app/api`/`app/web` without
a bump. Note the residual gap rather than trusting them completely: that PR check
diffs `app/api` and `app/web` **only**, so a merge touching just `app/loopd/**`,
`umbrel-app.yml`, or `docker-publish.yml` fires the workflow without that check
objecting — those paths are in the publish filter but outside the check's diff.
Step 3 is what covers all three: with the version unchanged its tag already
exists, so the assert refuses and **nothing is published**. The two gates
genuinely disagree about what counts as a release, and Step 3 is the one that
decides whether anything ships.

### THE FIX — required ordering, not a suggestion

**Put the version-bump commit on `develop` BEFORE merging to `main`.**

```
1. On develop: commit the step-1 bump — every pinned version string → push
2. Open develop → main PR
3. Merge
4. Back-merge main → develop (step 10)
```

The PR then publishes the new version's images, overwriting nothing, and the merge waits for
them. **Merge nothing into `develop` while the release PR is open:** `develop` is its head, so
an app change there needs another bump (step 2.5). `umbreld` sees a higher version and offers
the update normally.

Doing it the other way — merge first, bump second — means **two** builds: one on
the unchanged version string, and one that publishes the new version. Since
`ce0080d` the first fails at Step 3's assert and publishes nothing, so the cost
is a red build and a blocked release rather than an overwritten tag. That is a
failed release someone still has to notice and unpick; the required ordering
avoids it entirely.

### `develop` also carries Worker source

Check whether this release does:

```bash
git diff --name-only origin/main origin/develop -- cloudflare-worker/
```

If it prints files, the release carries that Worker source into `main` **without
deploying it**: the path is **not** in CI's `paths:` filter. The Worker is deployed by
hand, so what it runs can differ from `main` either way.

Do not read "Worker code merged to main" as "Worker change shipped". See
[Scope](#what-this-doc-does-not-cover).

---

## Gotchas

### Every pinned version string must agree
`umbrel-app.yml`'s `version:`, and every `image: ghcr.io/…` tag in
`docker-compose.yml` — enumerate them per
[step 1](#step-1--bump-the-version-everywhere-it-is-pinned-in-one-commit--manual)
rather than counting from memory.
**Drift causes:** `umbreld` offers version X.Y.Z but compose pins the old tags, so
farmers "update" to a new version number running the previous code. Nothing errors.
`Version triplet agrees` and the image gate refuse a PR where they differ.

### Bumping only the compose file triggers no build
`bitcorn-lightning-node/docker-compose.yml` is not in the push `paths:` filter, and a PR where
it disagrees with `umbrel-app.yml` is refused. Bump both in one commit.

### `latest` is not a pointer to the current release
The `release` job re-points `latest` once per release, after the merge, so it lags the version
tag. Nothing consumes it: compose pins exact versions. A manual `workflow_dispatch` builds
nothing; on `main` it does what the push does, on any other ref it only runs the checks.

### A new settlement contract
The web ships our SettlementRouter's address for each chain (`ROUTER_ADDRESS_BY_CHAIN` in
`app/web/src/stablecoin/contract.ts`) and sends to no other. So a new contract goes: a release that
names it, then the Worker's `SETTLEMENT_ROUTER_ADDRESS`. From that change on, nodes on an older
release can't send, and nodes on the new one couldn't before it. Take the address from the deploy
record in the rail's repository, not from the Worker.

### A new member-facing route goes in two lists
A route that members' nodes call on the treasury arrives through its public tunnel,
where two lists each let three routes through and refuse the rest:

1. **In the app, the source of truth:** `PUBLIC_NAME_ROUTES` in
   `app/api/src/index.ts`. Add the method and path in the PR that adds the route.
   Missing: the treasury answers members **421 `host_not_served`**.
2. **In Cloudflare, the mirror:** the `treasury-3101-allowlist` rule
   ([operator-runbook.md](operator-runbook.md), step 5). Ethan adds the path in the
   dashboard; no repo or CI carries it. Missing: members get Cloudflare's **403**.

Update both before the release that makes members call the route. Every Polar and
dev caller uses `localhost`, so neither list is exercised there: a missing entry
shows only on the live tunnel. Only a route that authenticates its caller itself
belongs on the lists; no Daybreak CMS path is ever added.

### `exports.sh` fails silently, and there is no built-in detection

The entire body of `bitcorn-lightning-node/exports.sh` sits inside:

```bash
if [[ -f "${APP_ENV_FILE}" ]]; then
```

A missing `.env`, a wrong `UMBREL_ROOT`, or a typo'd path is therefore a **no-op
that exits 0 and prints nothing**. Compose then interpolates every `${VAR:-}` to
empty and services start with silently-blank operator config.

**Note the shape of the failure:** because compose uses `${VAR:-}`, the variable is
always *defined* in the container — just empty. So checking whether the key exists
tells you nothing; you must check the **value**.

**How to detect it after a release.** There is no aggregate check.
`GET /api/node/preflight` sounds like it would cover this and does **not** — it
tests exactly one thing, whether keysend is enabled, and nothing about operator
config. That absence is itself worth knowing.

The only reliable check is to read the container's environment directly:

```bash
API=$(sudo docker ps --format '{{.Names}}' | grep -E 'bitcorn.*api')   # see step 9 note
sudo docker exec "$API" sh -c \
  'for v in DAYBREAK_EDITOR_SECRET BASE_RPC_URL; do
     eval "val=\$$v"; [ -n "$val" ] && echo "$v: SET" || echo "$v: EMPTY"; done
   echo "BASE_CHAIN_ID: $BASE_CHAIN_ID"'
```

`TUNNEL_TOKEN` is set only on the `cloudflared` container, which runs only with
`COMPOSE_PROFILES=tunnel` (the treasury). That image has no shell, so read it from outside:

```bash
sudo docker inspect bitcorn-tunnel --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | grep -q '^TUNNEL_TOKEN=.' && echo "TUNNEL_TOKEN: SET" || echo "TUNNEL_TOKEN: EMPTY"
```

Any `EMPTY` for a var the operator set in `.env` means `exports.sh` didn't load.
`BASE_CHAIN_ID` is always set, because compose defaults it to `8453`, so that it is set proves
nothing: check that the number is the one you meant.

Per-variable symptoms, ordered loudest to quietest — the quiet end is why the
direct check matters:

| Variable | Symptom when blank |
|---|---|
| `TUNNEL_TOKEN` | **Loud** — `cloudflared` can't connect; visible in `docker logs` |
| `DAYBREAK_EDITOR_SECRET` | Quiet — treasury only: the Daybreak Editor page can't load (proxies return 503 `editor_not_configured`); members' Daybreak is unaffected. **EMPTY is correct on a member node** — the compose line ships to every node, and the value must never be set there |
| `BASE_RPC_URL` | Almost none — linking a smart wallet falls back to the chain's public RPC (`siweRpcUrl`, `stablecoin/siwe.ts`), which can be slow or busy. Other wallets are checked on the node and never use it. Normal on a member node |
| `BASE_CHAIN_ID` | Never blank — compose supplies `8453`. A garbage override in `.env` is **silent and dangerous**: `config/env.ts` falls back to `84532` (Sepolia), which on a mainnet node is the wrong chain for wallet sign-in |
| `BITCOIN_NETWORK` | None — compose supplies a `mainnet` default |

So: **no good aggregate detection exists**, and the most dangerous variable is the
one with no symptom. Run the direct check as part of post-release verification
rather than waiting for a report.

### Install fails, flipping back to "Install" at 0%
An image of that version is missing from ghcr.io. Step 2.5's gate prevents it. If it happens,
find which one with step 3a, and ship the next version.

### Install reaches ~50% then resets
Port conflict.
```bash
sudo journalctl -u umbreld -n 100 | grep -i "already allocated"
sudo docker rm -f <conflicting-container>
```
Then retry the install.

### Half-installed after an early user click
The farmer clicked Update before the images existed: a release up to v1.18.53, or a merge made
without the gate. Once they exist:
```bash
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/api:X.Y.Z
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/web:X.Y.Z
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/loopd:X.Y.Z
sudo umbreld client apps.restart.mutate --appId bitcorn-lightning-node
```

Three images since v1.18.9, not two. Miss the `loopd` pull and the node comes
back running the previous release's Loop daemon against the current release's
api — with nothing on the node reporting the mismatch.

### Hotfix under the same tag
**To build it:** CI never replaces a published version, so remove the old one first. Delete the
git tag (`git push origin :refs/tags/vX.Y.Z`) and the `X.Y.Z` version of the `api`, `web` and
`loopd` packages on GitHub, then open the PR into `main` with the `allow-same-tag-republish`
label. Until its builds finish a fresh install of `X.Y.Z` fails, and the old images are gone.

**To load it on a node:** `umbreld` won't detect image changes for an unchanged tag. Force-pull **every**
Bitcorn image, then restart — the same commands as
[Half-installed](#half-installed-after-an-early-user-click) above, one pull per
image the compose file pins. **Prefer a version bump** — a same-tag hotfix leaves
the fleet split across two different builds of one version, with no way to tell them
apart. (This is the same damage as the `develop` footgun, arrived at deliberately.)

### `cloudflared` floats on `:latest`
Every other image is pinned (`api:X.Y.Z`, `web:X.Y.Z`, and since v1.18.9
`loopd:X.Y.Z`). `cloudflare/cloudflared:latest` is not, so its
content can change under a node on any container recreate — including during an
unrelated release. **Prevents:** attributing a tunnel regression to your release
when the tunnel image changed underneath it.

### `scripts/init-secrets.sh` does nothing — do not add it to a checklist
It generates `db.key`, `jwt.key`, `hmac.key` under `/data/secrets`. **All three are
read nowhere in the repo**, and the script is **invoked nowhere** — not by compose,
by any Dockerfile, by CI, or by any npm script. It also carries a `TODO` at the top
("Generate and store required secrets"), which makes it read like pending work
rather than dead code. It is dead code.

Secrets that actually exist at runtime are written lazily by the API, on first need,
mode `0600` under a `0700` directory:
- `app/api/src/subscription/treasuryKeypair.ts` — Ed25519 signing key
- `app/api/src/autoBuy/credentials.ts` — auto-buy master key

**Prevents:** adding a "run init-secrets" step to a release or recovery checklist
and believing the node is provisioned because it printed success.

### `scripts/migrate.sh` is never invoked
It exists; the only reference anywhere is prose in `scripts/README.md`. Migrations
run via `runMigrations()` when the API starts (step 9). **Prevents:** a manual
migration step in a release checklist that does nothing, or worse, is expected to
have done something.

---

## Rollback (UNTESTED)

**Be honest with yourself reading this at 2am: no rollback has ever been performed
or tested in this repo, and no rollback procedure is documented anywhere else.**
Every recovery mechanism that does exist pushes *forward* — force-pull, restart,
rebuild, bump-and-rerelease. That is a real gap, not an oversight in this doc.

### What the mechanisms make possible

These are facts about the pipeline, from which a rollback *should* follow. None of
it has been exercised.

- **Prior images still exist in GHCR.** Every release published `X.Y.Z` tags, and
  nothing prunes them. Older versions should still be pullable:
  ```bash
  docker manifest inspect ghcr.io/ethancail/bitcorn-lightning-application/api:1.17.18
  ```
  Confirm this before relying on it.
- **Compose pins exact tags**, so pointing a node at an older version is an edit to
  every `image: ghcr.io/…` line of its deployed compose file plus a restart — not a
  rebuild. Edit them all: leaving one behind mixes releases on one node.
- **The operator `.env` lives in `app-data/` and survives**, so a downgrade does not
  lose operator config.

### The forward fix, which IS exercised

**Prefer this.** Ship `X.Y.Z+1` containing the revert. It uses the tested path
end to end, farmers get a normal update prompt, and the fleet converges on one
known build. Slower, but it is the only route with every past release behind it —
`docs/release-history.md` has the run tally and the version → commit mapping.

### The untested downgrade, if you cannot wait

Sketch only. Read every line before running any of it.

```bash
# On the Umbrel host
cd /home/umbrel/umbrel/app-data/bitcorn-lightning-node
sudo cp docker-compose.yml docker-compose.yml.bak     # you will want this
sudo sed -i 's|/api:X.Y.Z|/api:X.Y.Z-PREV|' docker-compose.yml
sudo sed -i 's|/web:X.Y.Z|/web:X.Y.Z-PREV|' docker-compose.yml
sudo sed -i 's|/loopd:X.Y.Z|/loopd:X.Y.Z-PREV|' docker-compose.yml
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/api:X.Y.Z-PREV
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/web:X.Y.Z-PREV
sudo docker pull ghcr.io/ethancail/bitcorn-lightning-application/loopd:X.Y.Z-PREV
sudo umbreld client apps.restart.mutate --appId bitcorn-lightning-node
```

⚠ **One `sed` per `image: ghcr.io/…` line the file actually has** — check with
`grep -c 'image: ghcr.io' docker-compose.yml` before assuming the three above are
all of them.

⚠ **The `loopd` line only swaps cleanly back to v1.18.9 or later.** Earlier
releases ran Lightning Terminal in that service slot — same service *name*, a
completely different command list and a required `LIT_PASSWORD` — so a target
below v1.18.9 is **not** an image-tag swap at all; it is a whole-service-block
restore. The identical service name makes two incompatible configurations look
interchangeable. Do not `sed` your way across that boundary.

### ⚠ Genuinely unknown — do not guess at these

1. **Whether `umbreld` overwrites your hand-edited compose file.** Step 7 says
   `umbreld` *re-serializes* the deployed compose from the store clone. If it does
   that on restart — not only on update — your edit is reverted and the node comes
   back on the new version. **Unknown. This is the single biggest risk in the
   procedure above.**
2. **Whether `umbreld` will then re-offer the update**, since the store clone still
   advertises the newer version. It probably will, meaning the downgrade is
   unstable and a farmer could re-update at any time. To hold a node down you would
   likely also need to roll back the store clone, which affects **every** node.
3. **Migrations do not roll back.** There is no down-migration mechanism: no file in
   `app/api/src/db/migrations/` has one, and the runner has no concept of reversing. A newer
   version's schema changes **persist** across a downgrade. Whether the older code
   tolerates the newer schema is per-migration and unknown. Additive changes
   (`ADD COLUMN`, `CREATE TABLE IF NOT EXISTS`) are likely fine; anything that
   rewrote or reinterpreted existing data is not. **Check what the release's
   migrations did before downgrading.**
4. **A rolled-back node is a fleet fork.** It reports an older version while the
   store advertises a newer one.

### If you do attempt a downgrade

Write down what happened and update this section. It is the only way this stops
being untested.

---

## What this doc does NOT cover

### The Cloudflare Worker is a separate artifact — decoupled in BOTH directions
`cloudflare-worker/` is deployed by hand with `npm run deploy`. It has **no deploy
CI, no version number, and no coupling to the app release cycle.**

"No *deploy* CI" is the precise claim, and the qualifier is load-bearing: Worker
code **is** test-gated on pull requests. This line read "no CI" until 2026-08-11,
which was true of publishing and false of testing — the same conflation that
retitled § No test gate runs on the RELEASE path below. Take the gate list from
that section's query, not from here.

- **A Worker change does not reach nodes via an app release.** Merging
  `cloudflare-worker/**` to `main` ships nothing — that path is not in CI's `paths:`
  filter, so no build even runs. Someone must run `npm run deploy` there.
- **And the reverse:** the deployed Worker can be *ahead of* `main`, because a direct
  `wrangler deploy` doesn't wait for merges. `main` is not a record of what
  the Worker is running.

⚠ `wrangler deploy` ships the **working tree**, not a committed ref. That mechanism is
how unreleased code reached production on 2026-07-16. So `npm run deploy`
(`cloudflare-worker/scripts/deploy.mjs`) refuses unless the tree is clean, HEAD is
`origin/main`, and the Worker's typecheck and tests pass. Typing `wrangler deploy`
directly skips that check, and nothing stops it. Worker *configuration* is set with `wrangler secret put`,
which needs no deploy — keep it that way so deploy day never requires one.

**One ordering does connect them:** the in-app update notice (below) needs the
Worker's `GET /app-release`. Deploy the Worker before the first release that carries
it. A node on that release against an older Worker gets a 404, reads it as "nothing
to say", and shows its version on Settings with no notice until the Worker is deployed.

### The in-app update notice follows `main`, after a 2-hour hold

From the release that carries it (app-update-notice B2), every node shows its
version on Settings, and a member's dashboard says "A newer BitCorn Lightning is
available" when one is out. "Out" means the Worker's `/app-release` reports it: the
`version:` line of `bitcorn-lightning-node/umbrel-app.yml` on `main`, once the Worker
has seen it there for **2 hours**. The hold was added when
the images were built after the merge. They now exist before it (step 2.5), so the hold is
time to revert the bump on `main` if a release turns out bad. The hold counts from the
Worker's first read that saw the version, never from the merge, so it is never
shorter than 2 hours. The Worker reads `main` at most every 30 min, and only when a
node asks; each node asks every 12 h. So a member sees the notice no sooner than 2
hours after the merge, and with nodes asking through the day, usually within about
14½. Details: `docs/API.md` § App release.

Worker specifics: `docs/COINBASE_INTEGRATION.md`.

### Reserved names are not set by a release
`blocked_aliases` ships empty, and an empty table blocks nothing. The treasury checks the
names members send against its own table, so its operator adds the reserved names there with
SQL. No step or check enforces this. **Never commit the names: the repo is public.**

### Mainnet stablecoin-rail cutover
Worker rail configuration, per-node `base_sync_cursor` reset, clearing
`base_settlement_event`, and the fee-activation Safe transaction are **one-off
launch steps, not release steps.** They live in
`bitcorn-research/runbooks/2026-07-01-mainnet-deploy-preflight.md` and are
deliberately not duplicated here — a launch runbook and a release procedure have
different lifetimes, and copying the former into the latter guarantees it goes
stale.

### No test gate runs on the RELEASE path — the PR gate is a different thing
State this plainly to yourself before every merge: **`docker-publish.yml` runs no
tests.** On the PR it builds and pushes; it does not invoke `vitest`, `tsc` or `npm test`.
Every line this prints should be a comment:

```bash
grep -niE "vitest|tsc|npm test" .github/workflows/docker-publish.yml
```

A green merge and a green build mean the images compiled, nothing more.

⚠ **This section used to be titled "No test gate runs in CI." That is no longer
true.** `.github/workflows/pr-checks.yml` exists on both `main` and `develop` and
runs on pull requests. The narrower claim above still holds, and it is the one that
matters here: **a PR gate is not a release gate.** The images publish while the tests run.

**Money, subscription, rail and tier changes need the Polar regtest gate before
merge.** No CI job runs it. The procedure is in
[`docs/dev-setup.md`](dev-setup.md#polar-regtest-gate).

Do not read the job list off this page — it has been rewritten twice already. Ask
the file:

```bash
grep -nE "^  [a-z-]+:$|    name:|continue-on-error" .github/workflows/pr-checks.yml
```

⚠ **These jobs ARE required status checks on `main` — the gate now prevents, not
just reports.** That is a reversal: this paragraph used to say the opposite, and it
was correct when written.

**Do not read the answer off this page, and do not read the list of required jobs
off it either.** This flips with a settings toggle and nothing in the repo records
it — which is exactly how the previous version of this paragraph went wrong, and it
will happen again to whatever is written here. Ask both endpoints:

```bash
gh api repos/ethancail/bitcorn-lightning-application/rulesets
gh api repos/ethancail/bitcorn-lightning-application/branches/main/protection
```

**Both, not either.** A repo can carry legacy branch protection and rulesets at the
same time, and they are served separately — so a `404 Branch not protected` from the
second command means only that *legacy* protection is absent. Reading that 404 as
"nothing is required" is the specific mistake this section used to make, while
required checks were in force via a ruleset the command never consulted. Either
endpoint returning enforcement means checks are required.

⚠ **The thresholds went fully strict in PR #255 (2026-08-07)** — the ceilings went
to zero and every *test* suite gained a collection floor. (The count of each is
itself a moving number — the grep below is the answer, not this sentence. A third
floor was added after this paragraph was written, and it went on saying "two" for
both until 2026-09.) They were branch-aware between PRs #244 and #255,
keyed on `github.base_ref`, because the two trees genuinely differed then. v1.18.0
converged the branches and those arms became pure slack — a `main`-based PR was
still being allowed a tree's worth of errors that no longer existed — so they were
collapsed. Read the current values from the file, never from here:

```bash
grep -nE "TSC_CEILING:|MAX_FAILURES:|MIN_TOTAL:" .github/workflows/pr-checks.yml
```

A floor is not a ceiling. `MIN_TOTAL` asserts enough tests were **collected**,
which is the failure a passing exit code cannot catch — see the note below on why
the numbers here kept rotting.

⚠ **Check whether the two branches' copies agree; do not assume either way.** They
have diverged before, which is why this warning exists, and they are identical as
of 2026-08-07. One command settles it:

```bash
git diff origin/main origin/develop -- .github/workflows/pr-checks.yml   # empty = identical
```

Tests exist and are worth running — locally, before you open the PR:
```bash
cd app/api && npx --no-install tsc --noEmit && npx --no-install vitest run
cd app/web && npx --no-install tsc --noEmit && npx --no-install vite build && npx --no-install vitest run
cd cloudflare-worker && npm run typecheck && npm test
```

⚠ **Distinguish could-not-run from failed.** All of those commands run on both
trees today — `main` gained the web vitest standup (`vitest` devDependency, `test`
script, `vitest.config.ts`) and the Worker `typecheck` script at v1.18.0. Until
then, two of them did not exist on `main` at all, and **a "command not found" is
not a red suite.** The specific instance is gone; keep the habit, because it is
exactly how the tsc discrepancy below went unnoticed for weeks.

#### Derive the numbers. Do not read them off this page.

This section has gone stale three times by recording values — twice as a single
number, once as a per-tree table. It no longer records any. **Get the current
figures:**

```bash
cd cloudflare-worker && npx --no-install vitest run 2>&1 | grep -E "Test Files|Tests "
cd app/api          && npx --no-install vitest run 2>&1 | grep -E "Test Files|Tests "
cd app/web          && npx --no-install vitest run 2>&1 | grep -E "Test Files|Tests "
cd app/web          && npx --no-install tsc --noEmit  2>&1 | grep -c "error TS"
```

The instruction is now simply **"must be clean"**. The older "compare against *that
tree's* baseline, never must be zero" was correct only while the two trees differed
and the thresholds tolerated a per-tree backlog; both of those ended at v1.18.0 and
PR #255.

What is worth carrying forward is *why* the numbers here kept rotting, because it
was a different mechanism each time:

- **A recorded count is stale the moment anyone adds a test.** Store the command
  that answers it, not the answer. This is the general rule in CLAUDE.md § STATE.md
  — volatile state is a query, not a fact.
- **A threshold conditioned on a branch does not break when its premise dies — it
  silently becomes slack.** The `main` arms went on allowing a backlog of tsc errors
  and Worker failures after convergence had removed every one of them, and nothing
  went red to say so. If you add a branch-conditional threshold, write its
  retirement condition beside it, as those arms did.
- **`main`'s tsc count was once far higher than what you would measure locally** —
  CI installed from `main`'s own `package.json`, which then carried no `vitest`
  devDependency, while `main` still tracked the test files, so `tsc` added a
  TS2307 per file plus a knock-on TS7006. An audit scoped to what a job *measures*
  can miss what its environment *provides*.

None of it stops the images publishing — `docker-publish.yml` runs no tests. It does block the
*merge*, which is what shows them to nodes, per the
branch-protection note above; confirm with the two `gh api` commands there rather
than from this sentence.

---

## Open questions

| Question | Status | How to resolve |
|---|---|---|
| ~~Is the manual `git pull` of the app-store clone required, or does it refresh on its own?~~ | **CLOSED 2026-08-03 — it refreshes on its own.** Was the largest hole in this doc; the manual pull is not required. See [step 4](#step-4--app-store-clone-refreshes-from-main--automated) | Resolved by observation, not by test — one data point, minutes after PR #242, on the treasury node |
| What is the refresh interval, is it timer- or event-driven, and do member nodes behave the same? | **Unknown** — the residual of the row above. Does not block a release: the refresh is no longer the bottleneck (the [update click](#updates-reach-nodes-automatically-they-apply-only-when-someone-clicks) is) | `systemctl cat umbreld`; `journalctl -u umbreld \| grep -i "app-store\|git"`; and repeat the step-4 HEAD comparison on a **member** node after a release |
| How do you know what version a member node is actually running? | **You cannot.** No telemetry, no version report, no check-in exists. Named as a launch consideration under [step 6](#updates-reach-nodes-automatically-they-apply-only-when-someone-clicks) | Not a question to resolve by investigation — it is an unmade design decision |
| Does `umbreld` overwrite a hand-edited deployed compose file on restart, or only on update? | **Unknown** — blocks any reliable downgrade | Edit a harmless value in the deployed compose, `apps.restart.mutate`, check whether the edit survives |
| Will `umbreld` re-offer an update to a manually downgraded node? | **Unknown** | Falls out of the above |

# Test guards — what earns a test here

Ruled by Ethan, workflow-app arc chat, 2026-12-03 ("yes to the stricter version"). Loosened by Ethan,
2026-12-18 ("lets chagne that to allow other testing as well so that we are more flexible", R-85): the
`logic` key below, for a test that catches a bug a person would not see by looking. Enforced in CI by the
`Test guards` job in `.github/workflows/pr-checks.yml`, which runs `scripts/test-guards-check.mjs`.

## The approved list

A test earns its place only by guarding one of these. The first five are always tested; `logic` is
allowed, not required. The table between the two markers is read by the checker; it is the single list of
valid keys. Adding, removing or renaming a key is a ruling, not an edit.

<!-- guard-keys:start -->
| Key | Guards |
|-----|--------|
| `money` | Amounts, fees, balances, limits and reserves: what moves, how much, and whether it may. |
| `trust` | Auth, origin, confirmation and lane checks: who may do a thing and whether they agreed to it. |
| `integrity` | Migrations, sync and ledgers: stored state stays correct and consistent. |
| `protocol` | LND, Loop, the stablecoin rail and the Worker's scopes: what we send to or accept from another system. |
| `consent-text` | Text that carries money or consent meaning: a fee shown equals the fee proposed; "Nothing was sent". |
| `logic` | Calculations, decision and state logic, and parsers: a bug a person would not see by looking. |
<!-- guard-keys:end -->

## The rule

1. **Always test money, trust or security, data integrity, a protocol, and consent text. Other tests are
   allowed when they catch a bug a person would not see by looking at the screen** (a calculation, a
   decision or state logic, a parser, a bug that has already bitten once): those are `logic`. **No copy,
   colour, CSS, layout or snapshot tests, ruled or not, unless they are `consent-text`,** and no test pins
   a value someone will change on purpose (a model constant, a price, a limit). A ruling on wording or
   layout is honoured by the code and checked at capture, not pinned by a test.
2. **Test one behaviour once, at the lowest layer that can see it.** A pure function's rule is tested on
   the function, not again through the page that renders it.
3. **Every test file a PR adds or modifies starts with a header line naming what it guards:**

   ```ts
   // guards: money, trust
   ```

   The first line, exactly `// guards: ` then one or more keys from the list above, separated by commas.
   A file tagged `logic` names what it catches on its second line, in a few words:

   ```ts
   // guards: logic
   // catches: a fee rounded down instead of up when the rate has a fraction
   ```

A copy or layout scar that happened once does not become a test. It exits as a line in the capture
checklist below, which is what a capture reviewer reads before looking at the screens.

## What the CI job checks

`Test guards` is red when:

- a test file the PR adds or modifies does not start with a `// guards:` line, or names an unknown key
  (the `logic` file's second line is for the reviewer: the job does not read it);
- such a file, **not** tagged `consent-text`, holds a **read** (not data) anywhere in it. Old lines count
  as well as added ones (ruled 2026-12-09): touching a file means its old snapshots go too, and the
  message says "new" or "old". A file nobody touches is left alone. The reads:
  - a snapshot matcher named in code (`toMatchSnapshot`, `toMatchInlineSnapshot`, `toMatchFileSnapshot`,
    or the `toThrowErrorMatching…Snapshot` pair);
  - an import of `styleRules.testutil`: the specifier of an `import`, `export … from`, `require()` or
    `import()`;
  - a `.css` file read: the specifier of one of those imports (`?raw` and other `?` suffixes included),
    or a string anywhere in the arguments of
    - an fs read call: `readFile`, `readFileSync`, `createReadStream`, `open`, `openSync`;
    - a helper read (ruled 2026-12-03, workflow-app arc chat): a call whose name starts with `read`
      (`read("styles.css")`), contains `css` in any case (`cssRules(…)`, `loadCSS(…)`), or is `join` or
      `resolve` (`path.join` and `path.resolve` included, so `join(__dirname, "styles.css")` counts).

The checker tokenizes the file, so it tells a read from data. The same names sitting in an array, an
object, a fixture text, a regex or any other call are data and pass. **Not seen:** a `.css` path that only a
variable carries into the read (`const f = "x.css"; load(f)`), or one built without a `.css` literal.
**Seen though not a read:** a `.css` label passed to a `*css*` helper that reads nothing
(`cssSizes(rules, "planted.css")`). **Fail-closed:** a file the tokenizer cannot parse (an unterminated string,
template, comment or regex, or unbalanced brackets, as an apostrophe in JSX text can cause) is scanned
line by line instead, and every match counts, whether data or read.
- an untagged test file is not in `scripts/test-guards-frozen.txt`;
- the frozen file lists a path that is not an untagged test file (tagged, deleted or renamed — take it
  out), lists one twice, or gains a path that the PR's base did not list. **The frozen file may only
  shrink.**

Comments are not scanned for reads (in the line-by-line fallback, lines starting `//`, `/*` or `*`). Test files are every
tracked `*.test.*` / `*.spec.*` with a `js`, `ts`, `jsx`, `tsx`, `mjs`, `cjs`, `mts` or `cts` extension.

### The frozen file

`scripts/test-guards-frozen.txt` lists the test files that existed untagged when the rule was ruled. They
may stay untagged while nobody touches them. Modifying one means tagging it, and the job then requires
removing its line. No existing test was deleted to adopt the rule.

### The escape hatch

The `tests-unguarded-ok` label is Ethan's. With it on the PR the job passes, but prints every violation
as a warning so the exception stays on the record (`gh pr list --label tests-unguarded-ok` finds them).
The job reads the PR's labels when it runs, so after adding the label, re-run the job. The label does not
cover a check that could not run (a git or read failure): that stays red.

### Running it locally

```bash
node --test scripts/test-guards-check.test.mjs          # the fixtures and controls
node scripts/test-guards-check.mjs --base origin/develop --head HEAD
```

## Capture checklist

One line per one-off copy, colour, CSS or layout scar: the screen, the state, and what to look at. A
capture reviewer reads this before the screens. Newest first.

- Settings, Membership panel (settings-layout-shift, 2026-12-17): with the status read slow, "Go to
  Stablecoin" must not move when the status lands for not active, paid up or due, at 390 and 1440 (lapsed
  moves by its "still open" paragraph and "What's paused?" row, which no skeleton can know), nor when the
  rate or the auto-pay read lands. Until auto-pay's read lands the switch has no position and says
  "Checking…", never "Off"; a failed status read shows its message centred, not above an empty box.

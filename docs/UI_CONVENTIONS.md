# UI Conventions & Polish Brief

Brief for any agent or developer picking up frontend polish work in this repo. Written 2026-04-22 — verify against current code if the date is >1 month old.

## Mission

Make the UI **seamless, readable, engaging** without breaking real-money flows, role gating, or the Umbrel app lifecycle. Polish existing pages; don't redesign the whole product.

---

## Do NOT touch without explicit approval

The recently-shipped work below has been validated end-to-end and should stay intact:

- **`app/web/src/pages/AutoBuy.tsx`** + everything under `app/web/src/components/autoBuy/` — powerlaw-dca replaced the Z-score gauge, zones and distribution stats with the power-law model display, read from `GET /api/autobuy/model`. The web holds no copy of A, B or the tiers (S4).
- **`bitcorn-lightning-node/docker-compose.yml`** + **`bitcorn-lightning-node/exports.sh`** — v1.11.3 fixed the Umbrel app lifecycle by routing operator `.env` through `exports.sh` instead of compose's `env_file`. Do not revert, do not remove `exports.sh`.
- **Auto-Buy real-money paths** — anything in `app/api/src/autoBuy/*` and the routes for `/api/autobuy/*`. Scheduler, Coinbase client, credential vault, caps. These are exercised by production operators and place market orders with real money.
- **`cloudflare-worker/src/valuation/*`** — no longer read by nodes on the powerlaw-dca release; kept live for older nodes until a removal date is ruled (S6). `powerLaw*.ts` there is Daybreak's. Don't change shape without a spec.

If you find a genuine bug in any of these, fix it and flag in your PR description. But no speculative rewrites.

---

## Design tokens (actual CSS vars in `src/styles.css`)

Use these — don't hardcode hex values.

### Colors

The values are in `styles.css` (`:root` for dark, `[data-theme="light"]`); read them there. What each colour may mean is ruled (the UI redesign's D3, D8 and the colour round):

| Token | Use |
|---|---|
| `--bg`, `--bg-1`…`--bg-3` | Surfaces: page, panel, raised, inputs and bar tracks |
| `--text`, `--text-2` | Words, in two colours (look A, 2026-12-30). Both pass 4.5:1 on every surface, in both themes. `--text-3` is a kept name for `--text-2` |
| `--border` | Panels and dividers, which bound no control |
| `--border-control` | The edge of a field, a button or a switch: 3:1 against its surface |
| `--red` | **Errors and destructive actions only.** A node that isn't synced is catching up, which is no error: its dot is grey. A negative number, a closing channel, an expired quote are not errors: `--text` with a sign, or a neutral badge |
| `--blue` | **Information only.** Not a direction (sent/received, inbound) and not a category (Loop In, a lane) |
| `--green` | Healthy, success |
| `--amber` | **A mark only — never a word.** Warnings and charts: an amber icon or dot beside `--text` (`.alert.warning`, `.badge-amber`, `.badge-caution`, `.warn-mark`). What is pressed or current is marked with a dark line (`--text`), not with amber |
| `--orange` | `routing_lapsed` only |
| `--yellow` | The gold ticker, and three older marks. No new warning takes it: that is amber |
| `--chart-*` | Chart series, per theme (3:1). Charts read these, never hex |

Glow variants (`--green-glow`, `--red-glow`, etc.) are 10–12% backgrounds for coloured badges and alerts; each state colour passes 4.5:1 on its own glow.

The primary button (`.btn-primary`) is an ink button: `--text` fill, `--bg` word. One on a page's main thing; the others are outlined (`.btn-outline`). Both are 3rem high, `.btn-sm` 2.75rem.

No test holds the colour, type, input-size or table rules on this page: those tests were removed on purpose (`docs/TEST_GUARDS.md`). Check them on the screen, in both themes. Daybreak's own files are exempt from the amber-word rule until Daybreak adapts.

### Typography

- `--font`: Inter — the one UI font, for text, labels and numbers (tabular digits). `--sans` and `--mono` are both `var(--font)`; `--mono` is a kept name, not a monospace.
- `--font-id`: IBM Plex Mono — identifiers only: node IDs, pubkeys, txids, addresses, invoices, hashes. The `.ident` class sets it.
- Both are set in `font.css`, the only file that names a face. There is no font setting. In JSX use these variables, never a face's name.
- Sizes (look A, 2026-12-30): text `1rem`, small text `0.875rem`, **and nothing smaller**; section heading `1.25rem`, page title and a box's figure `1.5rem`, the page's main figure `2.25rem`. Written as literal values, not `var()`. Outside them: Daybreak's gauge, whose SVG text is judged by its rendered size at 390px and 1440px.
- The root is `calc(16px * var(--text-scale))`: the member's own text size works on top. Daybreak inherits it; a change re-values every screen.
- Text-entry controls are at least 16px on a touch screen, so iOS Safari does not zoom the page when one takes focus. Under `@media (pointer: coarse)` every text-entry `input`, every `select` and every `textarea` is `max(16px, 1rem)` — at least 16px, and never smaller than its own size; checkboxes, radios, sliders and button inputs are untouched. A desktop (a fine pointer) renders at the control's own size. So: **give a text-entry control its size with a class, never an inline `fontSize`** (an inline size beats the floor), and keep that class rule under 1rem and under the floor's specificity, `(0,2,2)`. The viewport is not locked (no `maximum-scale` / `user-scalable=no`). The Auto-Buy page's selects and textarea (`components/autoBuy/`, no-touch above) take their sizes from classes too, by a style-only exception Ethan approved for this change; no control anywhere carries an inline size. Decision: `decisions/2026-10-16-member-ui-fixes-item-2-ios-input-zoom-coarse-pointer-16px-floor-inline-sizes-removed.md` (member-ui-fixes item 2, ruling S2).

### Layout

- Corners: the `--radius-*` ladder; a box is `--radius-lg`, a button or field `--radius-md`
- Pages use the whole width, up to `--d-maxw`. Two layouts: below 1100px one column with the menu sliding in, from 1100px the menu stands open and things that belong side by side stand so
- Text scale: `--text-scale` CSS var (set via Settings) — sizes in rem follow it; nothing may be cut at 200%

### Icons

`components/icons.tsx` has them all: inline SVG in one style (a 24-unit square, a line of 1.75, round ends, the colour of the words beside them). `<Icon name="…" />`, and `<Tick />` for the check. No icon package, and no new characters (⚠ ✓ ◈) as icons; a few old ones remain.

### Motion

- The curves and times are tokens (`--ease-*`, `--dur-*`). Only `transform` and `opacity` move; a colour, a border or a shadow may fade.
- **No number rolls or counts, and nothing that is pressed waits for a movement.**
- A page's parts (`.fade-in`) rise once, when it is opened (`components/shell/PageFrame.tsx`). Figures read anew never play it again.
- `prefers-reduced-motion`: the movement goes, fades may stay. The rules stand at the end of `styles.css`.

---

## Layout primitives (use these, don't reinvent)

### `.panel` + `.panel-header` + `.panel-title` + `.panel-body`

The standard containing element: a thin line on the page's own colour. `.panel.tile` is filled (`--bg-1`), for the one thing on the page that you act on. Always use a panel instead of raw `<div>` for sectioning. A panel is ONE level of containment (3B): `.panel-header` is a title row inside it, with no background strip or rule of its own, and its spacing assumes a `.panel-body` follows. A header followed by something else, or alone, still spaces correctly, but don't put a box inside a panel to re-create a strip.

```tsx
<div className="panel">
  <div className="panel-header">Section Title</div>
  <div className="panel-body">
    {/* content */}
  </div>
</div>
```

### `.stat-grid` + `.stat-grid-2|3|4` + `.stat-card`

For 2/3/4-column stat displays.

```tsx
<div className="stat-grid stat-grid-3">
  <div className="stat-card">
    <div className="stat-label">Label</div>
    <div className="stat-value positive">123.45</div>
    <div className="stat-sub">optional subtext</div>
  </div>
  {/* … */}
</div>
```

`.stat-value` takes `.positive` (green). `.negative` and `.amber` render in `--text`: a negative number is said by its sign, and amber is never a word.

### `.alert` (critical / warning / info / healthy)

```tsx
<div className="alert warning">
  <span className="alert-icon" aria-hidden><Icon name="warn" /></span>
  <div className="alert-body">
    <div className="alert-type">Short headline</div>
    <div className="alert-msg">Longer explanation with what to do next.</div>
  </div>
</div>
```

Write `.alert-type` headings in sentence case ("Channel opening submitted"); the rule no longer uppercases them (P6-2). The mark carries the colour, the words are plain. On the treasury dashboard an alert is a compact `AlertRow` (heading on one line, detail one tap away) instead.

```tsx
<AlertRow severity="warning" heading={alert.heading || "Treasury alert"} detail={alert.message} action={<Link …>Enter now →</Link>} />
```

### `.badge-green` / `-red` / `-amber` / `-blue` / `-muted`

Pill tags for statuses. Used in history tables, peer tags, etc.

```tsx
<span className="badge badge-green">CONFIRMED</span>
```

### Phone tables: `.phone-card`, `.phone-fit` (UI redesign PR 7, X4b/X4c)

On a phone (< 768px) a table is one line per row only if every row fits; otherwise it is a card — the title cell on its own line, then each value with its column's name beside it. Opt-in, by class:

- `.phone-card` — always a card on a phone. On ChannelsPage's four lane tables, the membership payments table, Auto-Buy's purchases and alerts (`.autobuy-table`; `td-wrap` on a cell whose words may take more than a line), and Payments' history (drive-mode P2, R34 item 4; its With and Memo values may wrap, having no length limit).
- `.phone-fit` inside a `.phone-fit-wrap` size container — one line where the widest possible row fits, a card otherwise, at the reader's text size. Top Up's history and Withdraw's (same columns, date format and badges; R34 item 4); its threshold `calc(18.6em + 122px)` was measured from the widest row the code can produce. Change that row (a higher refill or withdrawal cap, a new status label, the date format), or the root font size, and the threshold must be re-measured.
- The hooks every opted-in table needs: `td-primary` on each row's title cell, `data-label="<column header>"` on every other cell, `col-secondary` on a column a one-line table may hide, `row-detail` on an expanded detail row. Each `data-label` must match its column's header; nothing checks that for you.

Any other `.data-table` keeps the old phone behaviour: a 600px minimum, scrolling sideways in its wrapper.

### `.channel-card` + balance bar primitives

For channel listings — use if you're touching channel UIs (Channels page, RefillChannel, WithdrawBitcoin).

### `.tag-pill`

For contact tags, input labels. Smaller than badges.

### `.loading-shimmer`

Placeholder while async data loads. Set a height via inline style:
```tsx
<div className="loading-shimmer" style={{ height: 320, borderRadius: 6 }} />
```

---

## Component library (existing reusables — don't duplicate)

| Component | Purpose | Where used |
|---|---|---|
| `CommodityPricesPanel` | BTC/gold/corn/soy/wheat ticker strip | Charts page |
| `PowerLawChart` | BTC log-price with rainbow bands | Charts |
| `MovingAveragesChart` | 50/100/200-day MA overlays | Charts |
| `CornBitcoinChart` | Corn-bushels-per-BTC over time | Charts |
| `CornMovingAveragesChart` | Corn MA overlays | Charts |
| `BitcoinPriceGraph` | Standalone BTC price, which draws itself at load and at each time span; at the top beside the member's bitcoin, beneath the treasury's headline numbers | Dashboards |
| `Switch` | A choice of a few, with one mark that slides to the pressed one | The chart's time spans, Payments, Auto-Buy |
| `home/usePolled`, `home/parts` | One read again and again in four states (reading, couldn't read, read, old), and the boxes and rows that show them | My Dashboard |
| `AlertRow` | A treasury alert as one compact row, detail in `<details>` | Treasury dashboard |

Under `components/autoBuy/`: `CoinbaseCard`, `HistoryTable`, `StrategyTab`, `ValuationTab`. Do not import these outside the Auto-Buy page — they carry page-specific assumptions.

If you need something similar to an existing component, **import it and pass props**. Don't fork. If props don't cover your case, add a prop before copying the file.

---

## Role gating

Two shells in `App.tsx`:

- **`AppShell`** (treasury) — wraps treasury dashboard, full rebalance/Swap controls, etc.
- **`MemberShell`** (member/spoke) — wraps member dashboard, Refill Channel, Cash Out, etc.

Both have independent `<Routes>` + `navItems` arrays. Changes to one shell must consider whether the same change applies to the other.

**Shared routes** (appear in both shells): `/dashboard`, `/charts`, `/contacts`, `/channels`, `/payments`, `/deposit`, `/settings`, `/auto-buy`.

**Treasury-only**: `/peers`, `/liquidity`, `/swaps`.

**Member-only**: `/refill` (merchants), `/cashout` (farmers).

**Current role detection**: `api.getNode()` returns `{ node_role: "treasury" | "node" }`. Don't invent new role values.

---

## Quirks & landmines (non-negotiable)

### Clipboard

`navigator.clipboard.writeText()` silently fails on plain HTTP (Tailscale IPs). Copy with `copyText` (`components/copyText.ts`): it falls back to `document.execCommand('copy')` and resolves true only when the text was copied. Show "Copied" only on true.

### Async decodePaymentRequest

From `ln-service`: `decodePaymentRequest({ lnd, request })` — **async** and requires `lnd` parameter. The type declaration is wrong; don't trust it. Without `await`, `.tokens` reads as `undefined`.

### `fmtSats` / `truncPubkey` / `resolveContactName`

These formatting helpers in `api/client.ts` can receive `undefined` from API responses. Always call them defensively; they handle nullish inputs gracefully. Don't duplicate the logic inline.

### `resolveContactName(pubkey, contacts)`

Use this everywhere a pubkey is displayed. Resolves to a friendly contact name if one exists, else a truncated pubkey. Requires fetching `api.getContacts()` in the parent component and passing down.

### Number inputs — scroll behavior disabled globally

Browsers change `type=number` input values on mouse-wheel scroll. We've disabled this globally via a wheel-event handler in `App.tsx`. Don't add a second `onWheel` override per-input.

### Dark + light theme

Both themes are supported. Never hardcode a color for one theme — always use CSS vars. Test changes in both via Settings → theme toggle.

---

## Page inventory (status as of 2026-04-22)

### ✅ Polished / recently shipped — leave alone unless fixing a bug

| Page | Why polished |
|---|---|
| `AutoBuy.tsx` + `components/autoBuy/*` | v1.12.0 gauge + panels, just landed |
| `RefillChannel.tsx` | v1.10.0 Merchant Refill flow, treated as finished |
| `WithdrawBitcoin.tsx` | v1.9.52-53 Max button + Available card redesign |
| `Payments.tsx` | v1.9.38 decluttered, v1.9.39 input formatting |

### 🟡 Mid-aged / OK — improve if clearly beneficial, don't redesign

| Page | Last touched | Notes |
|---|---|---|
| `Dashboard.tsx` | UI redesign PR 6 | Treasury. Headline numbers, price chart, alert rows, detail grid. |
| `MemberDashboard.tsx` | Look A, 2026-12-30 | Member. Built after Ethan's drawing: don't rearrange. `docs/IMPLEMENTATION.md` § Dashboards. |
| `Charts.tsx` | Stable | Chart strip + power law. Clean already. |
| `SwapOperations.tsx` | v1.9.37-38 revamp | Treasury. Channel picker is dense. |

### 🔴 Rough — high polish impact

| Page | Notes |
|---|---|
| **Settings (`SettingsPage` in App.tsx)** | v1.9.40-43 made it compact, which packed everything in — now feels dense. Clear winner for polish. |
| `Contacts.tsx` (638 lines) | Table-heavy; inline editing needs visual separation from display rows. |
| `Peers.tsx` | Treasury-only; "recommended peers" cards could be more informative. |
| `Wizard.tsx` | Treasury-only first-run setup; members never see it. Feels dated. |
| `DepositBitcoin.tsx` | Simple but QR + address layout is cramped. |
| **Channels page (defined in App.tsx as `ChannelsPage`)** | Lane tables got column-alignment fixes in v1.9.31-32 but still a lot of information density. |
| **Liquidity page (`LiquidityPage`)** | v1.9.35 reduced it to just the network graph, which is great, but the graph itself could use tooltips/legend polish. |

---

## Suggested attack order (highest impact first)

1. **Settings** — operators see it on every install, high frequency, currently dense.
2. **Wizard (treasury first-run setup)** — a new treasury operator's first impression; members go straight to their dashboard.
3. **Dashboard (treasury + member)** — daily-use pages, subtle polish compounds.
4. **Channels page** — lane tables are the operator's main read of node state.
5. **Contacts** — frequent for anyone using the address book.
6. **Charts ticker strip** — small tweaks possible.

Ignore the low-frequency pages (DepositBitcoin, Peers) unless you're already in the file.

---

## Workflow for each page

1. Create a new branch: `feature/ui-<page-name>` off `main` (not develop — main is current).
2. Run `npm run dev` in `app/web/` and navigate to the page.
3. Screenshot current state for the PR description.
4. Brainstorm options (use `superpowers:brainstorming` skill) — present 2-3 visual directions before editing.
5. Get user approval on direction.
6. Implement. **Tiny, reviewable commits.** One concept per commit.
7. Build: `cd app/web && npm run build`. Must be clean.
8. Test both dark and light theme. Screenshot both for the PR.
9. Test on a Tailscale IP (plain HTTP) to catch clipboard / HTTPS-only bugs.
10. Open PR with before/after screenshots. Do not merge without user review.

---

## Accessibility baseline

Current repo ships without ARIA roles on tab bars, dialogs, or menus. Matching precedent is fine — but if you add a new interactive pattern, add ARIA. Specifically:

- Tab bars: `role="tablist"`, each button `role="tab"` + `aria-selected`
- Modals (currently none): trap focus, ESC to close
- Form inputs: wrap in `<label>` (most already do)

Don't add a global accessibility overhaul in one PR; it becomes a massive diff. Layer it in with each page you touch.

---

## Version / release rules

- **Bump `bitcorn-lightning-node/umbrel-app.yml` + `docker-compose.yml` image tags together.** Drift causes Umbrel to pull stale images.
- UI-only changes → patch bump (v1.12.X).
- New feature → minor bump (v1.13.0).
- Breaking compose or data shape → major bump (v2.0.0). Discuss first.
- Always add a release-notes paragraph to `umbrel-app.yml`.

---

## When in doubt

1. Read `CLAUDE.md` at the repo root.
2. Read `docs/IMPLEMENTATION.md` for file-by-file routing map.
3. Read `docs/ARCHITECTURE.md` for data flow.
4. Ask before touching: auth, Lightning flows, rebalance logic, Coinbase flows, Umbrel manifests, or anything under `app/api/src/autoBuy/`.

This is a production Lightning application with real-money capital allocation. Polish the wrapper; don't touch the engine.

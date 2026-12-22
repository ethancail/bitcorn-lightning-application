// Bitcorn Lightning — Cloudflare Worker (thin router).
//
// Endpoints:
//   POST /                    — Coinbase Onramp session token (handlers/onramp.ts)
//   GET  /prices              — Commodity futures prices (handlers/prices.ts)
//   GET  /prices/corn-history — Historical monthly corn prices (handlers/prices.ts)
//   GET  /recommended-peers   — Curated external peer list (handlers/recommendedPeers.ts)
//   GET  /treasury-info       — Treasury node connection info (handlers/treasuryInfo.ts)
//   GET  /app-release         — Newest BitCorn Lightning release on main, after a 2 h hold (handlers/appRelease.ts)
//   GET  /valuation/current   — Latest composite Z-score + zone (handlers/valuation.ts)
//   GET  /valuation/history   — Daily composite history series (handlers/valuation.ts)
//   GET  /valuation/inputs    — Per-input snapshot map (handlers/valuation.ts)
//   POST /valuation/manual    — Treasury-signed manual metric entries (HMAC; handlers/manualInput.ts)
//   POST /valuation/refresh   — Manually trigger the engine cron (HMAC; handlers/refresh.ts)
//   GET  /daybreak/edition    — Subscriber-base; Daybreak member read: current edition + held-over status (handlers/daybreak.ts)
//   POST /daybreak/draft      — Drafting agent (Radar) writes the next due date's draft (bearer secret; handlers/daybreakDraft.ts)
//   GET  /daybreak/editor          — CMS read: N's and P's editable editions (editor bearer secret; handlers/daybreakEditor.ts)
//   POST /daybreak/editor/save     — CMS save of Kevin's working copy (editor bearer secret; handlers/daybreakEditor.ts)
//   POST /daybreak/editor/publish  — CMS publish (editor bearer secret; handlers/daybreakEditor.ts)
//
//   ─── Stablecoin rail (per spec §5) ───
//   GET  /base/contract-info  — Public; SettlementRouter address + live state (handlers/base.ts)
//   POST /base/contract-state — FULL-scope; allowlisted ABI read wrapper (handlers/base.ts)
//   GET  /base/balance        — FULL-scope; convenience ERC-20 balanceOf (handlers/base.ts)
//   POST /base/events         — FULL-scope; allowlisted eth_getLogs wrapper (handlers/base.ts)
//   POST /base/onramp-session — FULL-scope; Coinbase session for USDC or ETH on Base (handlers/onramp.ts)
//   (the three gated reads moved payment→full when the rail became a
//    subscription benefit — see the rationale block at the route definitions)
//
// Deploy runbook, secret management, and architecture: docs/COINBASE_INTEGRATION.md.
// Valuation engine runs on cron (wrangler.toml [triggers]); see valuation/cron.ts.

import { handleBaseOnramp, handleOnramp } from "./handlers/onramp";
import { handlePrices, handleCornHistory } from "./handlers/prices";
import { handleFees } from "./handlers/fees";
import { handleRecommendedPeers } from "./handlers/recommendedPeers";
import { handleTreasuryInfo } from "./handlers/treasuryInfo";
import { handleAppRelease } from "./handlers/appRelease";
import {
  handleValuationCurrent,
  handleValuationHistory,
  handleValuationInputs,
} from "./handlers/valuation";
import { handleManualInput } from "./handlers/manualInput";
import { handleValuationRefresh } from "./handlers/refresh";
import { handleDaybreakEdition } from "./handlers/daybreak";
import { handleDaybreakDraft } from "./handlers/daybreakDraft";
import {
  handleDaybreakEditorPublish,
  handleDaybreakEditorRead,
  handleDaybreakEditorSave,
} from "./handlers/daybreakEditor";
import {
  handleBaseBalance,
  handleBaseContractInfo,
  handleBaseContractState,
  handleBaseEvents,
} from "./handlers/base";
import { handleScheduled } from "./valuation/cron";
import { CORS_HEADERS } from "./lib/cors";
import { withJwtGate } from "./lib/jwt";
import type { Env } from "./lib/types";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // ── PUBLIC endpoints (setup-flow, no token required) ───────────
    // Members need these BEFORE they have any entitlement token.
    if (request.method === "GET" && url.pathname === "/recommended-peers") {
      return handleRecommendedPeers();
    }
    if (request.method === "GET" && url.pathname === "/treasury-info") {
      return handleTreasuryInfo(env);
    }
    // /app-release is public (app-update-notice B2): the newest release is
    // public on GitHub anyway, and the node sends nothing about itself.
    if (request.method === "GET" && url.pathname === "/app-release") {
      return handleAppRelease(env);
    }
    // /base/contract-info is public per spec §5.2: contract addresses and
    // live fee/pause state are on-chain-public anyway, and members need
    // them for sync before they hold any entitlement token.
    if (request.method === "GET" && url.pathname === "/base/contract-info") {
      return handleBaseContractInfo(env);
    }
    // /fees is public per fee-estimates O10: projected mempool blocks are
    // public data, and a member opens their first channel before it holds any
    // token. The treasury's channel cards read it too.
    if (request.method === "GET" && url.pathname === "/fees") {
      return handleFees(env);
    }

    // ── HMAC-gated endpoints (treasury-only writes, unchanged) ────
    // Per spec §6.6 "The existing HMAC-signed manual-input contract
    // (treasury → Worker) is untouched; member auth is a new
    // orthogonal mechanism."
    if (request.method === "POST" && url.pathname === "/valuation/manual") {
      return handleManualInput(request, env);
    }
    if (request.method === "POST" && url.pathname === "/valuation/refresh") {
      return handleValuationRefresh(request, env);
    }

    // ── DRAFTING-AGENT endpoint (bearer secret; Daybreak draft write) ──
    // Radar, the external drafting agent, holds DAYBREAK_DRAFT_SECRET and
    // nothing else — no HMAC key, no entitlement token — so this is neither of
    // the sections either side of it (spec §3.4.4). The handler checks the
    // bearer itself, before it reads the body. A member's JWT arrives in the
    // same `Authorization: Bearer` header and is, here, just a wrong secret.
    if (request.method === "POST" && url.pathname === "/daybreak/draft") {
      return handleDaybreakDraft(request, env);
    }

    // ── CMS EDITOR endpoints (bearer secret; Daybreak read, save, publish) ──
    // The treasury API proves itself with DAYBREAK_EDITOR_SECRET — a different
    // secret from Radar's, and not an entitlement token, so these are not
    // JWT-gated either (spec §3.4.5, R3). Each handler checks the bearer itself,
    // before it reads the body or KV.
    if (request.method === "GET" && url.pathname === "/daybreak/editor") {
      return handleDaybreakEditorRead(request, env);
    }
    if (request.method === "POST" && url.pathname === "/daybreak/editor/save") {
      return handleDaybreakEditorSave(request, env);
    }
    if (request.method === "POST" && url.pathname === "/daybreak/editor/publish") {
      return handleDaybreakEditorPublish(request, env);
    }

    // ── SUBSCRIBER-BASE endpoints (Onramp, commodity prices, Daybreak) ──
    // Any valid subscriber token is accepted — payment-scope (prepay +
    // all lapsed tiers) and full-scope (current) both work. Two different
    // reasons put routes here:
    //   - Onramp and prices serve the recovery path, per decisions/
    //     2026-05-11-subscription-stage-5a-architectural-deltas.md
    //     decision #1 (Onramp lets a lapsed member acquire BTC to renew;
    //     prices give them the BTC/USD context to size the purchase);
    //   - Daybreak sits here by its arc's scope decision (see its route).
    if (request.method === "POST" && (url.pathname === "/" || url.pathname === "")) {
      return withJwtGate(request, env, "payment", () => handleOnramp(request, env));
    }
    if (request.method === "GET" && url.pathname === "/prices") {
      return withJwtGate(request, env, "payment", () => handlePrices(env));
    }
    if (request.method === "GET" && url.pathname === "/prices/corn-history") {
      return withJwtGate(request, env, "payment", () => handleCornHistory(env));
    }
    // Daybreak's scope was decided by Ethan at the arc's open (bitcorn-research
    // BACKLOG.md §0). It is not a recovery path: a lapsed member keeps reading
    // the edition by choice, not as renewal leverage.
    if (request.method === "GET" && url.pathname === "/daybreak/edition") {
      return withJwtGate(request, env, "payment", () => handleDaybreakEdition(env));
    }
    // ── BASE state-read endpoints: FULL scope (the stablecoin rail is a
    //    subscription benefit) ───────────────────────────────────────
    //
    // SUPERSEDES the original payment-scope placement, which read:
    // "Recovery-path-adjacent — lapsed members must be able to see their USDC
    // balances to decide whether to renew." That rationale is deliberately
    // retired. The rail is a subscription benefit: available to nodes that are
    // `current`, blocked for every lapsed tier and for never-paid nodes past
    // their fresh-grace window.
    //
    // Why `full` is what the tier ladder already implies: these reads ARE a
    // hosted service (the Worker's RPC budget, its Alchemy key, its cache), and
    // the ladder lapses hosted services at +7 days (`worker_lapsed`).
    // Payment-scope was the exception here, not the rule.
    //
    // Blocking traps nobody's funds. The rail is non-custodial: USDC balances
    // are on-chain public, and a lapsed member can transact against the
    // SettlementRouter directly (the app says so itself — see the web app's
    // RailErrorBanner "Why?" copy). What lapses is Bitcorn's *view* of the
    // chain, not the member's access to it.
    //
    // ⚠ FRESH-GRACE ACCESS IS INTENDED, NOT AN OVERSIGHT. A never-paid node
    // inside its 30-day `grace_days_fresh` window (migration 042) computes to
    // tier `current` and therefore holds a full-scope token, so it reaches
    // these endpoints. That is the decision, for three reasons:
    //   1. The rail is revenue-generating per settlement. At the launch rate of
    //      25 bps a fresh-grace member pays BitCorn on every transaction, so
    //      trial access produces fee revenue rather than freeloading.
    //   2. The 30-day window runs from `subscription.created_at`, written on
    //      first token request. Every existing member's row is already old, so
    //      an existing never-paid node sits at `prepay` and IS blocked. Fresh
    //      grace reaches only genuinely new nodes — the trial case it was
    //      built for.
    //   3. Blocking trial members would re-create the "pay first to evaluate
    //      whether you want to pay" loop that migration 042 exists to remove.
    // Scope alone cannot express "paid only": paid-`current` and
    // fresh-grace-`current` are the same tier string and mint identical
    // full-scope tokens. Excluding trials needs a new scope or JWT claim —
    // a separate arc, deliberately not built here.
    //
    // ⚠ KNOWN CONSEQUENCE, accepted: `worker_lapsed` fires at +7 days past
    // `paid_through`. A PAYING merchant 8 days late on a 50,000-sat
    // subscription therefore loses the ability to send a six-figure grain
    // settlement — the send path needs `routerAddress`, which comes from the
    // API's contract-state cache, which is populated via the payment-scoped
    // `feeRecipient()` read below. The +7-day threshold was sized for
    // Lightning-side hosted services (prices, valuation, Onramp) where losing
    // access is proportionate; losing settlement capability over a ~$40 late
    // payment is a different proportion, and the ladder never contemplated it.
    // Shipping +7 anyway: the cohort is small and trusted, it would be noticed
    // fast, and the fix is a one-line scope change. Revisit if it bites.
    if (request.method === "POST" && url.pathname === "/base/contract-state") {
      return withJwtGate(request, env, "full", () => handleBaseContractState(request, env));
    }
    if (request.method === "GET" && url.pathname === "/base/balance") {
      return withJwtGate(request, env, "full", () => handleBaseBalance(request, env));
    }
    if (request.method === "POST" && url.pathname === "/base/events") {
      return withJwtGate(request, env, "full", () => handleBaseEvents(request, env));
    }
    // Buying USDC or ETH on Base is part of the rail, so it takes the rail's
    // scope. It is not a recovery path like POST /: a lapsed member renews with
    // bitcoin, which stays at payment scope.
    if (request.method === "POST" && url.pathname === "/base/onramp-session") {
      return withJwtGate(request, env, "full", () => handleBaseOnramp(request, env));
    }

    // ── TIER-GATED endpoints (valuation reads) ────────────────────
    // payment-scope tokens are rejected with 403; only `current`-tier
    // members hold full-scope tokens, so these endpoints are limited
    // to actively-paid subscribers. Consumed services, not recovery
    // paths.
    if (request.method === "GET" && url.pathname === "/valuation/current") {
      return withJwtGate(request, env, "full", () => handleValuationCurrent(env));
    }
    if (request.method === "GET" && url.pathname === "/valuation/history") {
      return withJwtGate(request, env, "full", () => handleValuationHistory(env, url));
    }
    if (request.method === "GET" && url.pathname === "/valuation/inputs") {
      return withJwtGate(request, env, "full", () => handleValuationInputs(env));
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleScheduled(env));
  },
};

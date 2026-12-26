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
    // `current`, blocked for every other tier.
    //
    // Why `full` is what the tier ladder already implies: these reads ARE a
    // hosted service (the Worker's RPC budget, its Alchemy key, its cache), and
    // hosted services end 30 days past `paid_through`: a member stays `current`
    // until then (grace_days_worker, migration 071; app/api/src/subscription/
    // policy.ts and tierDispatch.ts).
    //
    // Blocking traps nobody's funds. The rail is non-custodial: USDC balances
    // are on-chain public, and a lapsed member can transact against the
    // SettlementRouter directly (the app says so itself — see the web app's
    // RailErrorBanner "Why?" copy). What lapses is Bitcorn's *view* of the
    // chain, not the member's access to it.
    //
    // There is no free period. A node that has never paid is `prepay` from its
    // first token request and holds a payment-scope token, so it is refused here
    // until its first payment.
    //
    // ⚠ KNOWN CONSEQUENCE, accepted: a merchant more than 30 days late also loses
    // the ability to send a settlement from the app: the send path needs
    // `routerAddress`, from the API's contract-state cache, which is filled by the
    // full-scope `feeRecipient()` read below.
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

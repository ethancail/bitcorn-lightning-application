// Per-action confirmation for capital-moving routes on port 3101.
//
// WHAT THIS IS. A capital-moving route requires the caller to send a
// confirmation value derived from that same request's own consequential
// caller-supplied fields. The server recomputes the value from what ACTUALLY
// ARRIVED and compares. Nothing is stored, nothing is issued, no login.
//
// WHAT IT PROVES, precisely: PARAMETER KNOWLEDGE. It stops a blind scanner, a
// replay carrying different parameters, and a mis-click. It does NOT stop an
// in-page script, and it does NOT stop a determined caller on the tailnet who
// can read the request they are about to send — such a caller can compute the
// value as easily as the UI can. That is understood and accepted: treasury
// reads stay open, and anyone on the LAN or tailnet can read the dashboard.
//
// DO NOT "STRENGTHEN" THIS INTO AN AUTH MECHANISM. It is not one, and dressing
// it up as one would be worse than leaving it honest — a secret in this shape
// would live in the page and in shell history. Caller authentication and the
// capital-guardrail layer are separate arcs; this module must not grow into
// either. See utils/capital-guardrails.ts for the limits that DO bind
// automation, which this cannot and must not replace.
//
// Decision recorded 2026-08-18 (Alternative B, no-secret form).

import crypto from "crypto";

/** Header carrying the caller-computed confirmation value. */
export const CONFIRMATION_HEADER = "x-bitcorn-confirm";

// ─────────────────────────────────────────────────────────────────────────────
// Route table — DATA, not control flow.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `number` fields are normalised through Number() before hashing, so a caller
 * may send 250000 or "250000" and get the same value — which is exactly what
 * the routes themselves do (`Number(parsed.capacity_sats)`). `text` fields are
 * hashed as they arrived, with NO trimming: trimming would map " " to "" and
 * reopen the empty-collapse hole this module exists partly to close.
 *
 * `boolean` mirrors the route's own test rather than the literal value. Every
 * boolean flag here is read as `parsed.x === true`, so `"true"` (a string) and
 * `1` both mean FALSE to the route — and the hash says `false` for them too.
 * Hashing the literal would bind a value the route does not act on.
 */
export type FieldKind = "text" | "number" | "boolean";

export type Field = {
  name: string;
  from: "body" | "path";
  kind: FieldKind;
  /**
   * See CANONICAL FORM below. In short: ABSENT contributes no token at all,
   * PRESENT always contributes one — so omitting a field and sending it empty
   * are different requests with different confirmations.
   */
  optional?: boolean;
};

export type Matcher =
  | { kind: "exact"; url: string }
  /** Dispatch matches these with startsWith(url) alone. */
  | { kind: "prefix"; url: string }
  /** Dispatch matches these with startsWith(prefix) && endsWith(suffix). */
  | { kind: "wrap"; prefix: string; suffix: string };

export type ConfirmedRoute = {
  method: "POST" | "PATCH" | "DELETE" | "PUT";
  match: Matcher;
  /** 1 = parameter echo (body carries the consequence). 2 = selector echo. */
  shape: 1 | 2;
  fields: Field[];
  /**
   * Body fields this route no longer takes. A request that carries one is
   * refused by name BEFORE the hash is checked: an old page hashes the field it
   * sends, so without this it would be told confirmation_mismatch, "a bug".
   */
  refusedFields?: Array<{ name: string; error: string; detail: string }>;
  /** Why these fields and not others. */
  note: string;
};

// The swap execute routes' echoed ceilings (loop-fee-ceilings spec §6, F4), in
// the order the quote response's `ceilings` lists them.
//
// OPTIONAL HERE ON PURPOSE (Ethan's ruling d): a quote stored before the
// ceiling columns has no ceilings for a client to echo, and must be answered
// requote_required by the handler — not a bare 400 from this gate. Optional
// changes nothing for a body that carries them (a present field hashes exactly
// as a required one), and absent ≠ present, so a confirmation computed without
// them does not authorise a body with them. A body without them passes the
// gate and is refused by initiateSwap before any loopd call: requote_required
// for a pre-migration quote, ceiling_mismatch for any other.
const LOOP_OUT_CEILING_FIELDS: Field[] = [
  { name: "max_swap_fee_sat", from: "body", kind: "number", optional: true },
  { name: "max_prepay_amt_sat", from: "body", kind: "number", optional: true },
  { name: "max_miner_fee_sat", from: "body", kind: "number", optional: true },
  { name: "max_swap_routing_fee_sat", from: "body", kind: "number", optional: true },
  { name: "max_prepay_routing_fee_sat", from: "body", kind: "number", optional: true },
];
const LOOP_IN_CEILING_FIELDS: Field[] = [
  { name: "max_swap_fee_sat", from: "body", kind: "number", optional: true },
  { name: "max_miner_fee_sat", from: "body", kind: "number", optional: true },
];

// ═══════════════════════════════════════════════════════════════════════════
// DRY-RUN — why `dry_run` is hashed on the two routes that accept it
//
// expansion/execute and rotation/execute each read
// `parsed.dry_run === true` and, when it is set, return a preview WITHOUT
// moving anything. Nothing else in the body distinguishes a preview from the
// real act — so before this field was hashed, a confirmation computed for
// `{channel_id, dry_run: true}` was BYTE-IDENTICAL to one for `{channel_id}`,
// which closes the channel for real.
//
// That is squarely inside the threat this mechanism claims to cover: a replay
// carrying different parameters. It is also the largest such flip available
// anywhere in the route table — preview versus execute — which is why it is
// worth the field rather than being waved off as a modifier.
//
// Both sites test it IDENTICALLY (`=== true`, at index.ts:2508 and :2664, each
// gating `if (isDryRun)` / `if (!isDryRun)`). That was checked, not
// assumed; had they diverged, the divergence would be the bug to fix rather
// than something for this map to paper over.
//
// Hashed as a `boolean`, so it mirrors what the route DOES: only the literal
// `true` is a preview, and `"true"` / `1` hash as `false` exactly as the route
// treats them.
//
// Because absent contributes nothing, adding this field changed NO existing
// confirmation. Asserted directly in action-confirmation.test.ts rather than
// argued here.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The eleven capital-moving routes that take a confirmation.
 *
 * Derived from dispatch reachability to an outflow primitive — see
 * action-confirmation.coverage.test.ts, which re-derives this set from the
 * TypeScript AST and fails if it drifts from what is written here.
 *
 * ONE reachable route is deliberately absent, and its absence is enforced as an
 * EXEMPT_MUTATIONS entry rather than left implicit: /api/autobuy/execute-now takes
 * NO consequential caller-supplied parameter, so there is nothing to prove
 * knowledge of. Ruled by
 * bitcorn-research/decisions/2026-11-10-treasury-price-trust-lnd-signed-status-
 * cap-address-pin-and-sibling-exemption-ground.md D8, which
 * decisions/2026-11-10-treasury-price-trust-no-parameter-outflow-routes-exempt-
 * amends-2026-09-03-domain.md places inside the 2026-09-03 domain. This code
 * earlier also claimed that an intent nonce was considered for them and
 * declined; that is the code's claim, not a vault ruling (D8 leaves it
 * unruled). /api/subscription/pay-from-node used to be
 * the third; it is confirmed by echo of the server-derived values the member
 * was shown (bitcorn-research/decisions/2026-11-05-pay-from-node-confirmation-
 * by-echo-settlement-guard-and-price-ceiling.md, D1), below.
 */
export const CONFIRMED_ROUTES: ConfirmedRoute[] = [
  {
    method: "POST",
    match: { kind: "exact", url: "/api/treasury/expansion/execute" },
    shape: 1,
    fields: [
      { name: "peer_pubkey", from: "body", kind: "text" },
      { name: "capacity_sats", from: "body", kind: "number" },
      { name: "fee_rate", from: "body", kind: "number", optional: true },
      { name: "dry_run", from: "body", kind: "boolean", optional: true },
    ],
    note:
      "Opens a channel to peer_pubkey for capacity_sats. Both are the consequence.\n" +
      "fee_rate (sat/vB) is hashed so a confirmed rate is the rate sent (fee-estimates " +
      "O5). It is optional HERE only because a dry_run preview sends nothing to LND and " +
      "does not require it (D4); the route requires it on every real open and refuses " +
      "anything but a positive JSON integer up to 200.\n" +
      "dry_run is hashed for the reason given at DRY-RUN below: preview and execute " +
      "are the largest difference this route has, and nothing else in the body " +
      "distinguishes them.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/treasury/rotation/execute" },
    shape: 1,
    fields: [
      { name: "channel_id", from: "body", kind: "text" },
      { name: "is_force_close", from: "body", kind: "boolean", optional: true },
      { name: "fee_rate", from: "body", kind: "number", optional: true },
      { name: "dry_run", from: "body", kind: "boolean", optional: true },
      { name: "member_agreed", from: "body", kind: "boolean", optional: true },
    ],
    note:
      "Closes channel_id. is_force_close is in the hash because it changes WHAT " +
      "HAPPENS, not merely what it costs: a force close pays on-chain fees now and " +
      "locks the balance behind a timelock. Same channel, materially different act. " +
      "fee_rate (sat/vB, the rate proposed to the peer) is hashed so a confirmed rate " +
      "is the rate sent (fee-estimates O5). The table marks it optional because the " +
      "rule is conditional (F1, D1): the route requires it unless is_force_close is " +
      "true, refuses it when is_force_close is true, and does not require it on a " +
      "dry_run preview. member_agreed is the operator's word that the other side " +
      "agreed to pay the closing fee; the route requires it when LND says they opened " +
      "the channel.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/treasury/rebalance/loop-out" },
    shape: 1,
    fields: [
      { name: "channel_id", from: "body", kind: "text" },
      { name: "amount_sats", from: "body", kind: "number" },
    ],
    note: "Loop Out of amount_sats from channel_id.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/pay" },
    shape: 1,
    fields: [{ name: "payment_request", from: "body", kind: "text" }],
    note: "The invoice fixes destination and amount; it is the whole consequence.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/subscription/pay-from-node" },
    shape: 1,
    fields: [
      { name: "amount_sats", from: "body", kind: "number" },
      { name: "deposit_address", from: "body", kind: "text" },
      { name: "fee_rate", from: "body", kind: "number" },
      { name: "estimated_fee_sats", from: "body", kind: "number" },
      { name: "repeat_acknowledged", from: "body", kind: "boolean", optional: true },
      { name: "price_acknowledged", from: "body", kind: "boolean", optional: true },
    ],
    note:
      "Sends the subscription price on-chain from the member's own wallet to their own " +
      "deposit address. Confirmed BY ECHO, like /api/autobuy/catch-up: the body carries " +
      "the price and address the member was shown, the server re-derives both from the " +
      "treasury's status and refuses a mismatch (409 pay_target_changed), and it sends " +
      "only its own values — the caller still chooses neither address nor amount " +
      "(decisions/2026-11-05-pay-from-node-confirmation-by-echo-settlement-guard-and-" +
      "price-ceiling.md, D1).\n" +
      "fee_rate (sat/vB) and estimated_fee_sats are what the member was shown for the " +
      "network fee. The payment goes out at that rate, but only while the fee it makes, and " +
      "the fee at the server's own rate of now, are still about the one shown (409 " +
      "fee_changed otherwise), so the caller can't name a rate of its own.\n" +
      "The two acknowledgements are hashed because each changes what happens, as " +
      "dry_run does: repeat_acknowledged lets a send proceed while an earlier payment " +
      "is uncredited (D2), and price_acknowledged lets it proceed above the last " +
      "acknowledged price and records the new one (D3). Absent contributes no token, " +
      "so a confirmation computed without a flag does not authorise a body carrying it. " +
      "Like every confirmation here, they guard against stale or buggy UI paths, not a " +
      "determined local caller.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/autobuy/catch-up" },
    shape: 1,
    fields: [
      { name: "expected_intervals", from: "body", kind: "number" },
      { name: "expected_usd", from: "body", kind: "number" },
    ],
    note:
      "Buys the passed-over Auto-Buy intervals the member confirmed, as ONE market " +
      "order. Classified by this map's OWN criterion rather than by preference: it " +
      "reaches placeMarketBuy (a named outflow primitive) AND carries consequential " +
      "caller-supplied parameters — which is exactly the property whose ABSENCE made " +
      "the neighbouring /api/autobuy/execute-now an exemption instead.\n" +
      "Both fields are hashed and both are REQUIRED. expected_usd alone would leave " +
      "the interval count unconfirmed, and the count is what the member is actually " +
      "choosing — the dollar figure is derived from it. The server re-derives both " +
      "and answers 409 catch_up_amount_changed if either moved, so this hash proves " +
      "the member saw the number and that 409 proves the number is still true.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/member/open-channel" },
    shape: 1,
    fields: [
      { name: "capacity_sats", from: "body", kind: "number" },
      { name: "fee_rate", from: "body", kind: "number" },
      { name: "partner_socket", from: "body", kind: "text", optional: true },
    ],
    note:
      "Peer is ENV.treasuryPubkey (server-side), so capacity_sats is the caller's " +
      "consequence. fee_rate (sat/vB) is required and hashed so a confirmed rate is " +
      "the rate sent (fee-estimates O5, P16); the route refuses anything but a positive " +
      "JSON integer up to 200. partner_socket is an optional connect hint and is " +
      "covered when sent.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/network/pay" },
    shape: 1,
    fields: [{ name: "payment_request", from: "body", kind: "text" }],
    note: "As /api/pay — the invoice is the consequence.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/swaps/loop-out" },
    shape: 2,
    fields: [
      { name: "swap_request_id", from: "body", kind: "text" },
      { name: "destination_address", from: "body", kind: "text" },
      ...LOOP_OUT_CEILING_FIELDS,
    ],
    note:
      "Selector echo plus destination: the amount comes from the stored quote, but " +
      "destination_address is caller-supplied and is where the coins land; the handler " +
      "takes only one of the node's own wallet. The quote's " +
      "ceilings are echoed and hashed too (loop-fee-ceilings F4), and the handler refuses " +
      "any that differ from the stored quote.",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/swaps/loop-in" },
    shape: 2,
    fields: [{ name: "swap_request_id", from: "body", kind: "text" }, ...LOOP_IN_CEILING_FIELDS],
    note:
      "Selector echo: amount comes from the stored quote; Loop In has no destination. The " +
      "quote's ceilings are echoed and hashed (loop-fee-ceilings F4).",
  },
  {
    method: "POST",
    match: { kind: "exact", url: "/api/admin/swaps/loop-out" },
    shape: 2,
    fields: [
      { name: "swap_request_id", from: "body", kind: "text" },
      ...LOOP_OUT_CEILING_FIELDS,
    ],
    refusedFields: [
      {
        name: "destination_address",
        error: "destination_address_not_accepted",
        detail:
          "The treasury's Loop Out now always pays the treasury's own wallet, so it takes no address. " +
          "Nothing was sent. Reload the page and try again.",
      },
    ],
    note:
      "Selector echo, as /api/swaps/loop-out, without an address: the server makes one in the " +
      "treasury's own wallet (Ethan's ruling, 2026-12-22).",
  },
];

/**
 * Mutation dispatch sites that do NOT take a confirmation.
 *
 * DERIVED, not authored: this is the complement of CONFIRMED_ROUTES within the
 * full mutation-dispatch enumeration of index.ts, and the coverage test
 * re-derives that enumeration from the AST and asserts this list matches it
 * exactly. Adding a mutation route to index.ts without classifying it here
 * fails the test; it also fails CLOSED at runtime (see classifyMutation).
 *
 * DERIVED, BUT THE DOMAIN IS NOW DECIDED. The derivation still produces this
 * list — that has not changed. What changed is that its BOUNDARY is no longer
 * merely a by-product of where the seed happens to sit. As of
 * bitcorn-research/decisions/2026-09-03-confirmation-coverage-domain-narrow.md,
 * the domain stays "reaches an outflow primitive" BY DECISION and does not
 * extend to "governs what an outflow may do". So a route that governs what an
 * outflow may do — the capital-policy write below is the worked example — is
 * exempt BY DECISION, not merely by falling out of the rule. Read its
 * "policy config" tag as a recorded position, not an accident of taint
 * direction.
 *
 * ONE RESIDUAL IS OPEN: /api/autobuy/credentials, POST and DELETE, and since
 * kraken-autobuy P4d its Kraken counterpart /api/autobuy/kraken/credentials,
 * POST and DELETE (same nature: storing or removing a key that can move funds).
 * Its disposition is unmade. The decision above does not settle it in either
 * direction and neither does this comment — do not read its presence in this
 * list as the answer.
 */
export const EXEMPT_MUTATIONS: Array<{ method: string; match: Matcher; why: string }> = [
  // ── Reachable outflow, but no consequential caller-supplied parameter.
  //    Ground: decisions/2026-11-10-treasury-price-trust-lnd-signed-status-
  //    cap-address-pin-and-sibling-exemption-ground.md D8 — each route takes
  //    no parameters, and per-action confirmation proves only that the caller
  //    knows the request's parameters, so for a route with none it would
  //    prove nothing. decisions/2026-11-10-treasury-price-trust-no-parameter-
  //    outflow-routes-exempt-amends-2026-09-03-domain.md places that
  //    exemption inside the 2026-09-03 domain. (This comment used to cite a
  //    "decision 2026-08-18"; no vault record of it exists.) Pay-from-node's
  //    D4 (decisions/2026-11-05-pay-from-node-confirmation-by-echo-settlement-
  //    guard-and-price-ceiling.md) left this one as it is; pay-from-node, once
  //    in this group, left it by its D1 and is in CONFIRMED_ROUTES. So did
  //    the treasury's automatic Loop Out, whose route is gone.
  //    execute-now does carry one field since 2026-12-28, expected_next_run_at: which
  //    scheduled buy the press is for. It can only refuse (409), never choose what is
  //    bought, so it isn't a consequential parameter and nothing changes here.
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/execute-now" }, why: "group3-no-parameter" },

  // ── No outflow reachable: config, local state, quotes, reads-with-side-effects.
  { method: "POST", match: { kind: "exact", url: "/lnd/sync" }, why: "sync only" },
  { method: "POST", match: { kind: "exact", url: "/api/admin/subscription/acknowledge-first-run" }, why: "local flag" },
  { method: "POST", match: { kind: "exact", url: "/api/subscription/token" }, why: "token exchange" },
  { method: "POST", match: { kind: "wrap", prefix: "/api/profile/auto-pay/alerts/", suffix: "/dismiss" }, why: "alert state" },
  { method: "POST", match: { kind: "exact", url: "/api/profile/auto-pay" }, why: "config" },
  // The acknowledged price is the ceiling both subscription payment paths
  // enforce (pay-from-node D3), so this route GOVERNS an outflow — and stays
  // exempt by decision: decisions/2026-09-03-confirmation-coverage-domain-
  // narrow.md keeps "governs outflow" out of this map's domain. Its handler
  // validates the body (the price shown must equal the current price), which
  // is not a confirmation.
  { method: "POST", match: { kind: "exact", url: "/api/profile/acknowledge-price-change" }, why: "local flag" },
  { method: "POST", match: { kind: "exact", url: "/api/profile/alias" }, why: "node alias" },
  { method: "DELETE", match: { kind: "exact", url: "/api/profile/alias" }, why: "node alias" },
  { method: "POST", match: { kind: "exact", url: "/api/profile/name" }, why: "local profile field" },
  // Daybreak editor (spec §3.4.5 R5): an edition's text and its publication.
  // Exempt does NOT authenticate — assertTreasury is the node-role check, and
  // the login is tailnet membership.
  { method: "POST", match: { kind: "exact", url: "/api/daybreak/editor/save" }, why: "edition text, no money moves" },
  { method: "POST", match: { kind: "exact", url: "/api/daybreak/editor/publish" }, why: "edition publish, no money moves" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/screen" }, why: "sanctions check, no funds" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/wallet/challenge" }, why: "SIWE nonce" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/wallet" }, why: "wallet registration" },
  { method: "DELETE", match: { kind: "exact", url: "/api/stablecoin/wallet" }, why: "wallet removal" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/wallet/ticket" }, why: "who BitCorn pays a network fee for; only the wallet's own key moves money" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/payments/note" }, why: "the member's own note, no funds" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/payments/ended" }, why: "how a payment ended, no funds" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/names" }, why: "the member's name for an address; the wallet's own window checks where money goes" },
  { method: "DELETE", match: { kind: "prefix", url: "/api/stablecoin/names/" }, why: "removes such a name, no funds" },
  { method: "POST", match: { kind: "exact", url: "/api/node/address" }, why: "a new address of this node's own wallet; no funds move" },
  { method: "POST", match: { kind: "exact", url: "/api/coinbase/onramp-session" }, why: "opens a Coinbase page; no node funds move" },
  { method: "POST", match: { kind: "exact", url: "/api/stablecoin/onramp-session" }, why: "opens a Coinbase page; no node funds move" },
  { method: "POST", match: { kind: "exact", url: "/api/treasury/peers/connect" }, why: "peer connect, no funds" },
  { method: "POST", match: { kind: "exact", url: "/api/treasury/fee-policy" }, why: "fee policy" },
  { method: "POST", match: { kind: "exact", url: "/api/treasury/capital-policy" }, why: "policy config" },
  { method: "PATCH", match: { kind: "exact", url: "/api/liquidity/config" }, why: "config" },
  // Drive-mode P3 (R40(4)): automatic-transfer settings govern what an outflow
  // may do, so exempt BY the 2026-09-03 decision; P3 moves nothing on them.
  { method: "PATCH", match: { kind: "exact", url: "/api/transfers/settings" }, why: "policy config" },
  { method: "POST", match: { kind: "exact", url: "/api/network/sync-settlements" }, why: "sync only" },
  { method: "DELETE", match: { kind: "prefix", url: "/api/network/payments/" }, why: "ledger row delete" },
  { method: "POST", match: { kind: "exact", url: "/api/network/decode" }, why: "decode only" },
  { method: "POST", match: { kind: "exact", url: "/api/network/invoice" }, why: "invoice creation, inbound" },
  { method: "POST", match: { kind: "exact", url: "/api/contacts/sync-peers" }, why: "contact sync" },
  // Classification accepted by Ethan, 2026-09-25 (spec 2026-09-24-public-alias-
  // refresh §6.1): same class as sync-peers — a gossip read plus a local cache write.
  { method: "POST", match: { kind: "exact", url: "/api/admin/members/public-aliases/refresh" }, why: "public alias refresh" },
  { method: "POST", match: { kind: "exact", url: "/api/contacts" }, why: "contact CRUD" },
  { method: "PATCH", match: { kind: "prefix", url: "/api/contacts/" }, why: "contact CRUD" },
  { method: "DELETE", match: { kind: "prefix", url: "/api/contacts/" }, why: "contact CRUD" },
  { method: "POST", match: { kind: "exact", url: "/api/swaps/loop-out/quote" }, why: "quote only" },
  { method: "POST", match: { kind: "exact", url: "/api/swaps/loop-in/quote" }, why: "quote only" },
  { method: "POST", match: { kind: "exact", url: "/api/admin/swaps/loop-out/quote" }, why: "quote only" },
  { method: "POST", match: { kind: "exact", url: "/api/admin/swaps/loop-in/quote" }, why: "quote only" },
  { method: "POST", match: { kind: "exact", url: "/api/admin/swaps/loop-in" }, why: "410 deprecated, no body" },
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/enable" }, why: "config" },
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/pause" }, why: "config" },
  // kraken-autobuy P4b (ruling D-P4-2): the provider switch. It decides which
  // exchange later buys go to but carries no amount, and it pauses Auto-Buy;
  // exempt as config, by the same position as the capital-policy write above.
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/provider" }, why: "config" },
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/credentials" }, why: "credential storage" },
  { method: "DELETE", match: { kind: "exact", url: "/api/autobuy/credentials" }, why: "credential removal" },
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/credentials/verify" }, why: "credential check" },
  // kraken-autobuy P4d: Kraken's credential routes, the same position as
  // Coinbase's three above. They are INSIDE the open residual described at
  // the head of this list; their presence here does not settle it.
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/kraken/credentials" }, why: "credential storage" },
  { method: "DELETE", match: { kind: "exact", url: "/api/autobuy/kraken/credentials" }, why: "credential removal" },
  { method: "POST", match: { kind: "exact", url: "/api/autobuy/kraken/credentials/verify" }, why: "credential check" },
  { method: "POST", match: { kind: "wrap", prefix: "/api/autobuy/alerts/", suffix: "/dismiss" }, why: "alert state" },
  { method: "PATCH", match: { kind: "exact", url: "/api/autobuy/config" }, why: "config" },
];

// ─────────────────────────────────────────────────────────────────────────────
// Matching
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mirrors how index.ts dispatch matches, deliberately: on the RAW req.url, with
 * no query stripping. Dispatch compares `req.url === "/api/pay"`, so a URL
 * carrying a query string does not reach that handler and must not match here
 * either — otherwise the gate and the dispatch would disagree about which route
 * a request is, which is the one way this can fail open.
 */
function matches(m: Matcher, url: string): boolean {
  switch (m.kind) {
    case "exact":
      return url === m.url;
    case "prefix":
      return url.startsWith(m.url);
    case "wrap":
      return url.startsWith(m.prefix) && url.endsWith(m.suffix);
  }
}

export function findConfirmedRoute(method: string, url: string): ConfirmedRoute | null {
  for (const r of CONFIRMED_ROUTES) {
    if (r.method === method && matches(r.match, url)) return r;
  }
  return null;
}

/** The first field in `body` that `route` no longer takes, or null. Present at
 *  all counts, empty and null included. */
export function findRefusedField(route: ConfirmedRoute, body: unknown): { error: string; detail: string } | null {
  if (typeof body !== "object" || body === null) return null;
  const hit = route.refusedFields?.find((f) => f.name in body);
  return hit ? { error: hit.error, detail: hit.detail } : null;
}

export type Classification = "confirm" | "exempt" | "unknown";

/**
 * FAILS CLOSED. A mutation matching neither table classifies as "unknown", and
 * the caller treats that as confirmation-required. A newly added mutation route
 * therefore refuses traffic until someone classifies it — which is the point of
 * default-require, and is why this is not opt-in on ten routes.
 */
export function classifyMutation(method: string, url: string): Classification {
  if (findConfirmedRoute(method, url)) return "confirm";
  for (const e of EXEMPT_MUTATIONS) {
    if (e.method === method && matches(e.match, url)) return "exempt";
  }
  return "unknown";
}

// ─────────────────────────────────────────────────────────────────────────────
// Derivation
// ─────────────────────────────────────────────────────────────────────────────

export type DeriveFailure =
  | { ok: false; reason: "not_an_object" }
  | { ok: false; reason: "missing_field"; field: string }
  | { ok: false; reason: "bad_number"; field: string }
  | { ok: false; reason: "unsafe_value"; field: string };

export type DeriveResult = { ok: true; value: string; canonical: string } | DeriveFailure;

/**
 * `&` and `=` frame the canonical string and a newline would break the shell
 * idiom, so a value containing one is REFUSED rather than escaped. No legitimate
 * value here can contain them — bech32 invoices, hex pubkeys, numeric channel
 * ids, `host:port` sockets and base58/bech32 addresses all exclude them — so
 * refusing costs nothing and removes the ambiguity instead of making it unlikely.
 */
const UNSAFE = /[&=\r\n]/;

// ═══════════════════════════════════════════════════════════════════════════
// CANONICAL FORM — the rule every caller must implement identically
//
// The canonical string is `name=value` tokens joined by `&`, in the order the
// route's `fields` array declares. Not alphabetical, and not the order the keys
// happen to appear in the caller's JSON.
//
// ── ABSENT vs PRESENT-AND-EMPTY are DIFFERENT REQUESTS. ────────────────────
//
//   ABSENT  — key missing, or explicitly `undefined` / `null`
//             → contributes NO TOKEN AT ALL. The field vanishes from the string.
//   PRESENT — any other value, INCLUDING the empty string
//             → always contributes a token; an empty text value yields the
//               bare `name=`.
//
//   { channel_id: "111" }                     -> "channel_id=111"
//   { channel_id: "111", is_force_close: "" } -> "channel_id=111&is_force_close=false"
//   { channel_id: "111", is_force_close: false } -> same as the line above
//
// Why the distinction is drawn here and not elsewhere: an earlier version
// treated present-and-empty as absent for optional fields, which made the two
// hash IDENTICALLY. That is the empty-collapse family of bug — the same shape
// as sync.ts:15 — and it hides a caller sending a field it thinks is being
// verified. Absent and empty are now distinguishable and each is deterministic.
//
// ── Required fields do not participate in this at all. ─────────────────────
// Absent OR empty on a required field is a REFUSAL (400), never a hash. There
// is no input for which a required field silently contributes nothing.
//
// ── Empty is never coerced into a value. ───────────────────────────────────
// An optional NUMBER that arrives empty is refused rather than hashed, because
// `Number("")` is 0 and `String(0)` is "0" — hashing that would let
// `max_fee_sats: ""` read as a deliberate zero. Optional TEXT may legitimately
// be empty, so it hashes as the empty token instead.
//
// ⚠ A UI must hash EXACTLY WHAT IT SENDS. Sending `is_force_close: false`
// explicitly is a different request from omitting it, and produces a different
// confirmation. Both are valid; they are simply not interchangeable.
// ═══════════════════════════════════════════════════════════════════════════

/** Absent = contributes nothing. Everything else = contributes a token. */
function isAbsent(raw: unknown): boolean {
  return raw === undefined || raw === null;
}

function pathSegment(m: Matcher, url: string): string | null {
  if (m.kind !== "wrap") return null;
  return url.slice(m.prefix.length, url.length - m.suffix.length);
}

/** Recompute the expected confirmation from what actually arrived. */
export function deriveConfirmation(
  route: ConfirmedRoute,
  ctx: { url: string; body: unknown }
): DeriveResult {
  const body = ctx.body;
  const needsBody = route.fields.some((f) => f.from === "body");
  if (needsBody && (typeof body !== "object" || body === null || Array.isArray(body))) {
    return { ok: false, reason: "not_an_object" };
  }
  const bag = (body ?? {}) as Record<string, unknown>;

  const parts: string[] = [];
  for (const f of route.fields) {
    const raw = f.from === "path" ? pathSegment(route.match, ctx.url) : bag[f.name];

    // ABSENT: an optional field contributes no token; a required one refuses.
    if (isAbsent(raw)) {
      if (f.optional) continue;
      return { ok: false, reason: "missing_field", field: f.name };
    }

    // PRESENT from here on — the field WILL contribute a token, or the whole
    // derivation refuses. It can no longer silently vanish.
    let normalised: string;
    if (f.kind === "boolean") {
      // Mirrors the route's own `parsed.x === true` test, not the literal value.
      normalised = raw === true ? "true" : "false";
    } else if (f.kind === "number") {
      // Refuse empty BEFORE coercion: Number("") is 0, and hashing "0" would
      // turn an empty field into a deliberate-looking zero.
      if (raw === "") return { ok: false, reason: "bad_number", field: f.name };
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, reason: "bad_number", field: f.name };
      normalised = String(n);
    } else {
      if (typeof raw !== "string") return { ok: false, reason: "missing_field", field: f.name };
      normalised = raw;
      // A REQUIRED text field that arrived empty is still missing. An OPTIONAL
      // one is a legitimate empty value and hashes as the bare `name=` token.
      if (normalised === "" && !f.optional) {
        return { ok: false, reason: "missing_field", field: f.name };
      }
    }

    if (UNSAFE.test(normalised)) return { ok: false, reason: "unsafe_value", field: f.name };

    parts.push(`${f.name}=${normalised}`);
  }

  if (parts.length === 0) return { ok: false, reason: "missing_field", field: "(all)" };

  const canonical = parts.join("&");
  const value = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  return { ok: true, value, canonical };
}

// ─────────────────────────────────────────────────────────────────────────────
// Verification
// ─────────────────────────────────────────────────────────────────────────────

export type VerifyResult =
  | { ok: true }
  | { ok: false; status: 400; error: "confirmation_required"; detail: string }
  | { ok: false; status: 409; error: "confirmation_mismatch"; detail: string };

/**
 * ⚠ THE COMPARISON MUST REJECT EMPTY ON BOTH SIDES.
 *
 * `env.ts`'s `|| ""` idiom plus a naive `===` gives `"" === ""` → pass. That
 * exact bug was live in sync.ts:15. Here the supplied value is rejected for
 * emptiness BEFORE any comparison happens, and the derived side can never be
 * empty (a sha256 hex digest is always 64 characters) — so there is no input
 * on which both sides are empty and the comparison is reached. The unit tests
 * assert this directly rather than trusting the argument.
 */
export function verifyConfirmation(
  route: ConfirmedRoute,
  ctx: { url: string; body: unknown },
  supplied: string | string[] | null | undefined
): VerifyResult {
  // Never coalesce to "". An absent header, an empty header, and a repeated
  // header are all refusals, not a value.
  if (typeof supplied !== "string" || supplied.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "confirmation_required",
      detail: `send ${CONFIRMATION_HEADER}: sha256 of ${route.fields
        .filter((f) => !f.optional)
        .map((f) => `${f.name}=<value>`)
        .join("&")}`,
    };
  }

  const derived = deriveConfirmation(route, ctx);
  if (!derived.ok) {
    return {
      ok: false,
      status: 400,
      error: "confirmation_required",
      detail:
        derived.reason === "missing_field"
          ? `cannot derive confirmation: ${derived.field} is missing or empty`
          : derived.reason === "bad_number"
            ? `cannot derive confirmation: ${derived.field} is not a finite number`
            : derived.reason === "unsafe_value"
              ? `cannot derive confirmation: ${derived.field} contains a reserved character`
              : "cannot derive confirmation: body is not a JSON object",
    };
  }

  const a = Buffer.from(derived.value, "utf8");
  const b = Buffer.from(supplied, "utf8");
  const equal = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!equal) {
    return {
      ok: false,
      status: 409,
      error: "confirmation_mismatch",
      detail: "confirmation does not match the parameters in this request",
    };
  }
  return { ok: true };
}

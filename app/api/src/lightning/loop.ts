// Loop gRPC client — communicates with Bitcorn's standalone loopd sidecar.
// loopd runs as a dedicated service in Bitcorn's own Docker stack, wired
// straight to LND, and serves the Loop RPC on port 11010. Its TLS cert and the
// Loop macaroon both sit under <loopdir>/<network>/. No litd in the path.
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { FAILED_BUT_PENDING } from "./loopPending";
import { ENV } from "../config/env";

// ─── Proto loading ───────────────────────────────────────────────────────────

export const PROTO_DIR = path.resolve(__dirname, "../../proto");

export const packageDef = protoLoader.loadSync(
  path.join(PROTO_DIR, "looprpc/client.proto"),
  {
    includeDirs: [PROTO_DIR],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  }
);

const proto = grpc.loadPackageDefinition(packageDef) as any;

// ─── Client singleton ────────────────────────────────────────────────────────

/**
 * The longest wait between two tries to reach loopd again. grpc-js's own wait
 * grows by 1.6 each time, up to two minutes, so Loop stayed unavailable for half
 * as long again as loopd had been away; and it looks the name up again only
 * every 30 s, which matters when Docker gives the container a new address.
 */
const LOOP_RECONNECT_MAX_MS = 2_000;

let swapClient: any = null;
/** sha256 of the certificate and macaroon bytes `swapClient` was made from. */
let swapClientFilesHash: string | null = null;

/**
 * The client for the next call. It is made anew when the certificate or the
 * macaroon has changed on disk (loopd writes both itself, on its own schedule),
 * and only then: the rule of lnd.ts's getLndClient(), content and never a failed
 * call. A replaced client is not closed, because a call under way still uses it;
 * grpc-js drops its connection once it has been idle.
 */
function getSwapClient(): any {
  const certPath = ENV.loopTlsCertPath;
  const macPath = ENV.loopMacaroonPath;

  if (!fs.existsSync(certPath)) {
    throw new Error(`Loop TLS cert not found: ${certPath}`);
  }
  if (!fs.existsSync(macPath)) {
    throw new Error(`Loop macaroon not found: ${macPath}`);
  }

  const cert = fs.readFileSync(certPath);
  const macaroon = fs.readFileSync(macPath).toString("hex");
  const filesHash = crypto.createHash("sha256").update(cert).update("\0").update(macaroon).digest("hex");
  if (swapClient && swapClientFilesHash === filesHash) return swapClient;

  const sslCreds = grpc.credentials.createSsl(cert);
  const macCreds = grpc.credentials.createFromMetadataGenerator(
    (_params, callback) => {
      const metadata = new grpc.Metadata();
      metadata.add("macaroon", macaroon);
      callback(null, metadata);
    }
  );
  const combinedCreds = grpc.credentials.combineChannelCredentials(
    sslCreds,
    macCreds
  );

  const host = `${ENV.loopGrpcHost}:${ENV.loopGrpcPort}`;
  // loopd's auto-generated TLS cert uses "localhost" as SAN.
  // Override the target name so gRPC accepts the cert when connecting via Docker DNS.
  const replaced = swapClient !== null;
  swapClient = new proto.looprpc.SwapClient(host, combinedCreds, {
    "grpc.ssl_target_name_override": "localhost",
    "grpc.max_reconnect_backoff_ms": LOOP_RECONNECT_MAX_MS,
    "grpc.dns_min_time_between_resolutions_ms": LOOP_RECONNECT_MAX_MS,
  });
  swapClientFilesHash = filesHash;
  if (replaced) console.warn("[loop] loopd's certificate or macaroon changed on disk; connecting with the new one");
  return swapClient;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Convert ln-service short channel ID (e.g. "939318x1492x1") to the uint64
 * string that loopd's proto expects. Channel ID uint64s exceed
 * Number.MAX_SAFE_INTEGER, so we use BigInt for the calculation.
 */
function shortChannelIdToUint64(scid: string): string {
  const parts = scid.split("x");
  if (parts.length !== 3) return scid; // already numeric — pass through
  const [block, tx, output] = parts.map(Number);
  const id =
    (BigInt(block) << 40n) | (BigInt(tx) << 16n) | BigInt(output);
  return id.toString();
}

/** Wrap a gRPC unary call in a Promise with a deadline. */
function rpcCall<T>(
  method: string,
  request: Record<string, unknown>,
  deadlineMs = 30_000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const client = getSwapClient();
    const deadline = new Date(Date.now() + deadlineMs);
    client[method](request, { deadline }, (err: any, res: T) => {
      if (err) {
        reject(
          // `code` is gRPC's status, for refundIfNotStarted (utils/loss-cap.ts).
          Object.assign(
            new Error(
              `Loop RPC ${method} failed: ${err.details || err.message} (code ${err.code})`
            ),
            { code: err.code }
          )
        );
      } else {
        // B11's "connect": the first success after start, or after an
        // unavailable spell, starts the autoloop check (F8, below).
        noteLoopCallSucceeded();
        resolve(res);
      }
    });
  });
}

// ─── Exported functions ──────────────────────────────────────────────────────

/**
 * WHY loopd could not be reached — derived from WHICH BRANCH of
 * `isLoopAvailable()` below produced the failure, never from the error text.
 *
 * ⚠ STRUCTURAL BY DECISION, not by preference. Classifying from `error`'s
 * wording would re-derive downstream a fact this function already knows for
 * free, and would depend on a string a dependency can reword — see
 * `decisions/2026-09-02-loop-unavailability-classification-taxonomy-and-copy.md`
 * D1. So there is deliberately no `includes()`, no `match()`, and no comparison
 * against a message anywhere in this function, and nothing downstream needs one.
 *
 * COARSE ON PURPOSE (D2): two failure reasons, not four. Splitting `unreachable`
 * into timeout / refused / auth-denied / expired-cert would require inspecting
 * the error, and nothing in this repository has measured which of those members
 * actually hit — a finer taxonomy today would be argued rather than derived.
 * The third daemon state, `available`, needs no member here: it is `available:
 * true` with no reason set.
 */
export type LoopUnavailableReason = "credentials_absent" | "unreachable";

// unavailableReason is API-internal: see the ⚠ on memberAdvisor/loopAvailability.ts's LoopAvailability (2026-09-02 D2(b)).
export type LoopAvailability = {
  available: boolean;
  version?: string;
  error?: string;
  /**
   * Set on every `available: false` return, absent when available.
   *
   * ⚠ ADDITIVE, AND THAT IS A SCOPE BOUND rather than a style note. The three
   * fields above are byte-compatible with what five caller files across ten
   * call sites already read, and every one of them selects fields explicitly
   * (no call site spreads this object). So those callers receive a richer
   * object, ignore this field, and need no edit. REPLACING the shape instead
   * would turn all ten sites into edits — six of them wire-format changes on
   * HTTP responses, two member-reachable — against no existing test coverage of
   * the `available: false` branch. A later arc wanting that supersedes the
   * spec's §1 amendment by reference.
   */
  unavailableReason?: LoopUnavailableReason;
};

/**
 * Check whether loopd is reachable and authenticated.
 * Never throws — always returns a result.
 */
export async function isLoopAvailable(): Promise<LoopAvailability> {
  try {
    if (
      !fs.existsSync(ENV.loopTlsCertPath) ||
      !fs.existsSync(ENV.loopMacaroonPath)
    ) {
      // The filesystem branch. Reachable transiently as well as permanently:
      // loopd deletes and regenerates the Loop macaroon on first start, and
      // start-to-listening measured 120ms/135ms on a Pi 5, so a check racing a
      // container restart lands here on a node that is otherwise fine.
      noteLoopUnavailable();
      return {
        available: false,
        error: "Loop credentials not found",
        unavailableReason: "credentials_absent",
      };
    }
    const info = await rpcCall<{ version?: string }>("GetInfo", {}, 5_000);
    return { available: true, version: info.version };
  } catch (err: any) {
    // The catch branch: everything else, deliberately undifferentiated. An
    // expired or rotated LND cert lands here, as do a refused connection and
    // this call's own 5s deadline.
    noteLoopUnavailable();
    return {
      available: false,
      error: err.message,
      unavailableReason: "unreachable",
    };
  }
}

// ─── F8: autoloop is switched off, whoever set it ───────────────────────────
//
// loop-fee-ceilings spec §4 "Every site", F8 and ruling (a). Bitcorn's
// ceilings (F1–F3) bound Bitcorn's own calls only; autoloop's swaps would
// not be bounded by them, so autoloop is turned off.
//
// WHEN (B11): on the first successful loopd call after the process starts,
// and again on the first success after isLoopAvailable() has classified
// loopd unavailable — the existing structural classification, no new hook.
//
// HOW (Q4, B12): `autoloop` is the master switch. SetLiquidityParams replaces
// the whole parameter set, so the switch-off writes back exactly the set
// GetLiquidityParams returned with only `autoloop` changed (D17). The proto
// is vendored at the shipped v0.33.0-beta, so fields 25–27 survive the
// round-trip. Two side effects are accepted (B12): loopd reports the sweep
// fee rate in whole sat/vB, so a fractional rate is truncated on the way
// back; and an autoloop swap already dispatched keeps its retries (loopd's
// retry loop does not re-check autoloop).
//
// FAILURE (ruling 2): logged, never thrown and never awaited by a swap path,
// so a loopd hiccup cannot block swaps. Retried at the next of B11's points,
// and also (Ethan's later ruling) on the next successful loopd call at least
// AUTOLOOP_RETRY_INTERVAL_MS after the failure — at most once per interval,
// so a persistent failure costs one GetLiquidityParams every 10 minutes.

const AUTOLOOP_RETRY_INTERVAL_MS = 10 * 60_000;

let loopReachability: "unknown" | "available" | "unavailable" = "unknown";
let autoloopCheck: Promise<void> = Promise.resolve();
let autoloopCheckRunning = false;
/** When the last check failed; null once a check has succeeded (or none ran). */
let autoloopCheckFailedAt: number | null = null;

function noteLoopCallSucceeded(): void {
  if (loopReachability !== "available") {
    loopReachability = "available";
    startAutoloopCheck();
    return;
  }
  // The retry of a failed check, rate-limited. The check's own RPCs land here
  // too; the running flag keeps them from starting another.
  if (
    autoloopCheckFailedAt !== null &&
    !autoloopCheckRunning &&
    Date.now() - autoloopCheckFailedAt >= AUTOLOOP_RETRY_INTERVAL_MS
  ) {
    startAutoloopCheck();
  }
}

function startAutoloopCheck(): void {
  autoloopCheckRunning = true;
  autoloopCheck = ensureAutoloopOff().finally(() => {
    autoloopCheckRunning = false;
  });
}

function noteLoopUnavailable(): void {
  loopReachability = "unavailable";
}

async function ensureAutoloopOff(): Promise<void> {
  try {
    const params = await rpcCall<Record<string, unknown>>("GetLiquidityParams", {});
    if (params.autoloop) {
      await rpcCall("SetLiquidityParams", { parameters: { ...params, autoloop: false } });
      console.log(
        "[loop] autoloop was on; switched it off (loop-fee-ceilings F8). " +
          "The full parameter set was written back with only autoloop changed."
      );
    }
    autoloopCheckFailedAt = null;
  } catch (err: any) {
    autoloopCheckFailedAt = Date.now();
    console.error(
      "[loop] autoloop check failed; swaps are not blocked, and it is retried at the next connect:",
      err?.message ?? String(err)
    );
  }
}

/** Resolves once the autoloop check in flight (if any) has finished. It never
 *  rejects. For tests and diagnostics; no swap path waits on it. */
export function whenAutoloopCheckSettles(): Promise<void> {
  return autoloopCheck;
}

export type LoopOutTerms = {
  min_swap_amount: number;
  max_swap_amount: number;
};

/** Get the minimum and maximum swap amounts for Loop Out. */
export async function getLoopOutTerms(): Promise<LoopOutTerms> {
  const res = await rpcCall<{
    min_swap_amount: number;
    max_swap_amount: number;
  }>("LoopOutTerms", {});
  return {
    min_swap_amount: Number(res.min_swap_amount),
    max_swap_amount: Number(res.max_swap_amount),
  };
}

export type LoopOutQuote = {
  swap_fee_sat: number;
  prepay_amt_sat: number;
  miner_fee: number;
  /** Swap fee and miner fee. Not the prepay: it is part of the amount swapped. */
  total_cost_sats: number;
  conf_target: number;
  /** The node the swap payment goes to, hex pubkey. loopd documents it for
   *  testing connectivity before initiating; the pre-initiation route probe
   *  targets it first (loop-fee-ceilings spec §4, B13). "" if loopd sent none. */
  swap_payment_dest: string;
};

/** Get a cost quote for a Loop Out swap of a given amount. */
export async function getLoopOutQuote(
  amountSats: number,
  confTarget?: number
): Promise<LoopOutQuote> {
  const target = confTarget ?? ENV.loopConfTarget;
  const res = await rpcCall<{
    swap_fee_sat: number;
    prepay_amt_sat: number;
    htlc_sweep_fee_sat: number;
    swap_payment_dest?: Buffer | Uint8Array;
  }>("LoopOutQuote", { amt: amountSats, conf_target: target });

  const swapFee = Number(res.swap_fee_sat);
  const minerFee = Number(res.htlc_sweep_fee_sat);

  return {
    swap_fee_sat: swapFee,
    prepay_amt_sat: Number(res.prepay_amt_sat),
    miner_fee: minerFee,
    total_cost_sats: swapFee + minerFee,
    conf_target: target,
    swap_payment_dest: Buffer.from(res.swap_payment_dest ?? []).toString("hex"),
  };
}

export type LoopOutSwapResult = {
  swap_hash: string;
  id: string;
  server_message: string;
};

/**
 * The routing-fee ceiling for one Loop Out payment (the swap or the prepay):
 * the cap setting times that payment's amount, rounded down so it never
 * exceeds the cap (loop-fee-ceilings spec §4, D13). Also the bound the
 * pre-initiation route probe checks against.
 */
export function routingFeeCeilingSat(amountSat: number): number {
  return Math.floor((amountSat * ENV.loopRoutingFeeCapPpm) / 1_000_000);
}

/** Initiate a Loop Out swap. */
export async function executeLoopOutSwap(params: {
  amt: number;
  dest: string;
  outgoing_chan_set: string[];
  max_swap_fee: number;
  max_miner_fee: number;
  max_prepay_amt: number;
  sweep_conf_target: number;
  /** Kept by loopd and listed with the swap; not sent to Loop's server. */
  label?: string;
}): Promise<LoopOutSwapResult> {
  // Convert short channel IDs (e.g. "939318x1492x1") to uint64 strings for loopd proto
  const chanSet = params.outgoing_chan_set.map(shortChannelIdToUint64);
  const request = {
    amt: params.amt,
    dest: params.dest,
    outgoing_chan_set: chanSet,
    max_swap_fee: params.max_swap_fee,
    max_miner_fee: params.max_miner_fee,
    max_prepay_amt: params.max_prepay_amt,
    sweep_conf_target: params.sweep_conf_target,
    // Each routing ceiling is the cap on its own payment, separate from
    // max_swap_fee (which used to be reused for both).
    max_prepay_routing_fee: routingFeeCeilingSat(params.max_prepay_amt),
    max_swap_routing_fee: routingFeeCeilingSat(params.amt),
    label: params.label,
  };
  // Ruling r (D25): the ceilings sent, from the request itself, amounts only.
  console.log("[loop] LoopOut initiation, ceilings sent (sats):", {
    amt: request.amt,
    max_swap_fee: request.max_swap_fee,
    max_miner_fee: request.max_miner_fee,
    max_prepay_amt: request.max_prepay_amt,
    max_swap_routing_fee: request.max_swap_routing_fee,
    max_prepay_routing_fee: request.max_prepay_routing_fee,
  });
  const res = await rpcCall<{
    id_bytes: Buffer | string;
    server_message: string;
  }>(
    "LoopOut",
    request,
    60_000 // longer deadline for swap initiation
  );

  const hashHex =
    typeof res.id_bytes === "string"
      ? res.id_bytes
      : Buffer.from(res.id_bytes).toString("hex");

  return {
    swap_hash: hashHex,
    id: hashHex,
    server_message: res.server_message || "",
  };
}

// Swap state strings returned by loopd
export type SwapState =
  | "INITIATED"
  | "PREIMAGE_REVEALED"
  | "HTLC_PUBLISHED"
  | "SUCCESS"
  | "FAILED"
  | "INVOICE_SETTLED"
  | string;

export type SwapInfo = {
  id: string;
  type: string;
  state: SwapState;
  amount: number;
  cost_server: number;
  cost_onchain: number;
  cost_offchain: number;
  initiation_time: number;
  last_update_time: number;
  /** loopd's FailureReason as its raw enum name (client.proto SwapStatus
   *  field 14), e.g. "FAILURE_REASON_OFFCHAIN"; null when loopd gives none
   *  (FAILURE_REASON_NONE, or absent). Drive-mode P1 item 9. */
  failure_reason: string | null;
  /** The channels a Loop Out may pay from. Empty: any channel. */
  outgoing_channels: string[];
  /** What the swap was started with; "" when it had none. */
  label: string;
  /** Where a Loop In's bitcoin was sent; "" when loopd names none. */
  htlc_address: string;
};

/** Whether loopd may still move sats for this swap. */
export function loopSwapMayBeRunning(swap: Pick<SwapInfo, "state" | "failure_reason">): boolean {
  if (swap.state === "FAILED") return FAILED_BUT_PENDING.includes(swap.failure_reason ?? "");
  return swap.state !== "SUCCESS";
}

/** The inverse of shortChannelIdToUint64. */
function uint64ToShortChannelId(id: string): string {
  const n = BigInt(id);
  return `${n >> 40n}x${(n >> 16n) & 0xffffffn}x${n & 0xffffn}`;
}

/** List all Loop swaps (in-flight and completed). */
export async function listLoopSwaps(): Promise<SwapInfo[]> {
  const res = await rpcCall<{ swaps: any[] }>("ListSwaps", {});
  return (res.swaps || []).map((s) => ({
    id:
      typeof s.id_bytes === "string"
        ? s.id_bytes
        : Buffer.from(s.id_bytes || "").toString("hex"),
    type: s.type || "LOOP_OUT",
    state: s.state || "UNKNOWN",
    amount: Number(s.amt || 0),
    cost_server: Number(s.cost_server || 0),
    cost_onchain: Number(s.cost_onchain || 0),
    cost_offchain: Number(s.cost_offchain || 0),
    initiation_time: Number(s.initiation_time || 0),
    last_update_time: Number(s.last_update_time || 0),
    failure_reason:
      typeof s.failure_reason === "string" && s.failure_reason && s.failure_reason !== "FAILURE_REASON_NONE"
        ? s.failure_reason
        : null,
    outgoing_channels: (s.outgoing_chan_set || []).map((id: unknown) => uint64ToShortChannelId(String(id))),
    label: typeof s.label === "string" ? s.label : "",
    htlc_address: s.htlc_address_p2tr || s.htlc_address_p2wsh || s.htlc_address || "",
  }));
}

// ─── Loop In ────────────────────────────────────────────────────────────────

export type LoopInTerms = {
  min_swap_amount: number;
  max_swap_amount: number;
};

/** Get the minimum and maximum swap amounts for Loop In. */
export async function getLoopInTerms(): Promise<LoopInTerms> {
  const res = await rpcCall<{
    min_swap_amount: number;
    max_swap_amount: number;
  }>("GetLoopInTerms", {});
  return {
    min_swap_amount: Number(res.min_swap_amount),
    max_swap_amount: Number(res.max_swap_amount),
  };
}

export type LoopInQuote = {
  swap_fee_sat: number;
  /** null when loopd's estimate failed (it answers −1, MinerFeeEstimationFailed).
   *  Never clamped to 0: a failed estimate is not a free one (drive-mode P1
   *  item 10, R18(13)). */
  htlc_publish_fee_sat: number | null;
  cltv_delta: number;
  conf_target: number;
  /** null whenever htlc_publish_fee_sat is. */
  total_cost_sats: number | null;
};

/**
 * Get a cost quote for a Loop In swap of a given amount.
 *
 * Ruling l (spec §4 D, D26): the quote asks what executeLoopInSwap will ask —
 * the same last hop (QuoteRequest.loop_in_last_hop = 5, LoopInRequest.last_hop
 * = 4) and the same private setting (private = 7 / = 10, so loopd generates
 * the hop hints on both; explicit route hints are sent on neither). The
 * ceiling is bound to this quote, so a quote that priced a different request
 * than execute would let loopd's re-quote at LoopIn exceed it.
 */
export async function getLoopInQuote(
  amountSats: number,
  confTarget?: number,
  lastHop?: string
): Promise<LoopInQuote> {
  const target = confTarget ?? ENV.loopConfTarget;
  const res = await rpcCall<{
    swap_fee_sat: number;
    htlc_publish_fee_sat: number;
    cltv_delta: number;
    conf_target: number;
  }>("GetLoopInQuote", {
    amt: amountSats,
    conf_target: target,
    loop_in_last_hop: lastHop ? Buffer.from(lastHop, "hex") : undefined,
    private: true, // as executeLoopInSwap
  });

  const swapFee = Number(res.swap_fee_sat);
  const raw = Number(res.htlc_publish_fee_sat);
  // −1 means estimation failed: null, not 0 (drive-mode P1 item 10).
  const htlcFee = Number.isFinite(raw) && raw >= 0 ? raw : null;

  return {
    swap_fee_sat: swapFee,
    htlc_publish_fee_sat: htlcFee,
    cltv_delta: Number(res.cltv_delta),
    conf_target: Number(res.conf_target) || target,
    total_cost_sats: htlcFee == null ? null : swapFee + htlcFee,
  };
}

export type LoopInSwapResult = {
  swap_hash: string;
  id: string;
  server_message: string;
  htlc_address: string;
};

/** Initiate a Loop In swap. Sends on-chain, receives Lightning inbound. */
export async function executeLoopInSwap(params: {
  amt: number;
  max_swap_fee: number;
  max_miner_fee: number;
  htlc_conf_target: number;
  last_hop?: string;
  label?: string;
}): Promise<LoopInSwapResult> {
  const request = {
    amt: params.amt,
    max_swap_fee: params.max_swap_fee,
    max_miner_fee: params.max_miner_fee,
    htlc_conf_target: params.htlc_conf_target,
    last_hop: params.last_hop ? Buffer.from(params.last_hop, "hex") : undefined,
    label: params.label || `bitcorn-loop-in-${Date.now()}`,
    initiator: "bitcorn",
    private: true, // hub-and-spoke: loopd auto-generates route hints from local channels
  };
  // Ruling r (D25): the ceilings sent, from the request itself, amounts only.
  console.log("[loop] LoopIn initiation, ceilings sent (sats):", {
    amt: request.amt,
    max_swap_fee: request.max_swap_fee,
    max_miner_fee: request.max_miner_fee,
  });
  const res = await rpcCall<{
    id_bytes: Buffer | string;
    server_message: string;
    htlc_address: string;
    htlc_address_p2wsh: string;
    htlc_address_p2tr: string;
  }>("LoopIn", request, 60_000);

  const hashHex =
    typeof res.id_bytes === "string"
      ? res.id_bytes
      : Buffer.from(res.id_bytes).toString("hex");

  return {
    swap_hash: hashHex,
    id: hashHex,
    server_message: res.server_message || "",
    htlc_address: res.htlc_address_p2tr || res.htlc_address_p2wsh || res.htlc_address || "",
  };
}

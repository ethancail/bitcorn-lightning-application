// Type declarations for ln-service: only what the app uses. Compared on 2026-12-30
// with the types and code of lightning 11.1.0, which ln-service 58.1.0 re-exports:
// every function, argument and field here exists there. A field that the library
// always sends may be optional here; one that it can leave out may not be required.
// updateAlias takes `alias`: the library's own types say `node`, its code reads `alias`.
declare module "ln-service" {
  export interface AuthenticatedLndGrpc {
    lnd: any;
  }

  export function authenticatedLndGrpc(options: {
    cert: string;
    macaroon: string;
    socket: string;
  }): AuthenticatedLndGrpc;

  export interface WalletInfo {
    public_key?: string;
    alias?: string;
    version?: string;
    active_channels_count?: number;
    peers_count?: number;
    current_block_height?: number;
    current_block_hash?: string;
    is_synced_to_chain?: boolean;
    is_synced_to_graph?: boolean;
    features?: Array<{
      bit: number;
      is_known: boolean;
      is_required: boolean;
      type: string;
    }>;
  }

  export function getWalletInfo(options: {
    lnd: any;
  }): Promise<WalletInfo>;

  // 👇 ADD THESE
  export interface Peer {
    public_key: string;
    socket?: string;
    bytes_sent?: number;
    bytes_received?: number;
    ping_time?: number;
  }

  export function getPeers(options: {
    lnd: any;
  }): Promise<{ peers: Peer[] }>;

  export interface Channel {
    id: string;
    partner_public_key: string;
    capacity: number;
    local_balance: number;
    remote_balance: number;
    is_active: boolean;
    is_private?: boolean;
    transaction_id: string;
    transaction_vout: number;
    // lightning/lnd_responses/rpc_channel_as_channel.js (lightning 11.1.0).
    // Read by persist-channels.ts for drive-mode P1 items 2 and 8.
    local_reserve?: number;
    remote_reserve?: number;
    commit_transaction_fee?: number;
    /** "anchor" | "original" | "anchor_with_lease_constraint" |
     *  "simplified_taproot" | "original_with_static_to_remote" */
    type?: string;
    pending_payments?: Array<{ id: string; is_outgoing: boolean; tokens: number }>;
    /** !lnd initiator — the peer opened the channel (R23(i), migration 070). */
    is_partner_initiated?: boolean;
  }

  export function getChannels(options: {
    lnd: any;
  }): Promise<{ channels: Channel[] }>;

  /** One channel as the graph has it: each side's own policy. */
  export function getChannel(options: {
    lnd: any;
    id: string;
  }): Promise<{ policies: Array<{ public_key: string; cltv_delta?: number; base_fee_mtokens?: string; fee_rate?: number }> }>;

  export function payViaPaymentRequest(options: {
    lnd: any;
    request: string;
    // No singular outgoing_channel: lightning@11.1.0 sends it as
    // SendPaymentRequest field 8, which LND ≥0.21 reserves and silently
    // ignores, dropping the pin. The list goes out as field 19, read by LND
    // 0.20 and 0.21 alike (outgoing-channel-pin, D2b). tsc rejects the old
    // field only when written directly: pay.ts's conditional spread escapes
    // the excess-property check, so pay.outgoingChannelPin.test.ts is the guard.
    outgoing_channels?: string[];
    max_fee_mtokens?: string;
  }): Promise<{
    id: string;
    tokens: number;
    fee: number;
    fee_mtokens: string;
    confirmed_at?: string;
  }>;

  export function decodePaymentRequest(options: {
    lnd: any;
    request: string;
  }): Promise<{
    id: string;
    destination: string;
    tokens: number;
    mtokens: string;
    description?: string;
    expires_at?: string;
    cltv_delta?: number;
    payment?: string;
    features?: Array<{ bit: number }>;
    routes?: unknown[];
  }>;

  export interface Invoice {
    id: string;
    received?: number;
    is_confirmed?: boolean;
    confirmed_at?: string;
  }

  export function getInvoices(options: {
    lnd: any;
  }): Promise<{ invoices: Invoice[] }>;

  export function getPayments(options: {
    lnd: any;
    created_after?: string;
    created_before?: string;
  }): Promise<{ payments: Array<{ id: string; is_confirmed: boolean; tokens: number }>; next?: string }>;

  export interface Forward {
    created_at: string;
    fee: number;
    fee_mtokens?: string;
    incoming_channel: string;
    mtokens?: string;
    outgoing_channel: string;
    tokens: number;
  }

  export function getForwards(options: {
    lnd: any;
    after?: string;
    before?: string;
    limit?: number;
    token?: string;
  }): Promise<{ forwards: Forward[]; next?: string }>;

  export function closeChannel(args: {
    lnd: any;
    transaction_id: string;
    transaction_vout: number;
    is_force_close?: boolean;
    tokens_per_vbyte?: number; // chain fee rate for cooperative close
    // Fail a cooperative close above this rate (LND max_fee_per_vbyte); ignored
    // when closing a peer-initiated channel (lightning close_channel.js:19, :34).
    max_tokens_per_vbyte?: number;
  }): Promise<{ transaction_id?: string }>;

  export function updateRoutingFees(args: {
    lnd: any;
    base_fee_mtokens?: string;
    fee_rate?: number;
    cltv_delta?: number;
    transaction_id?: string;
    transaction_vout?: number;
  }): Promise<{ failures?: Array<{ failure: string }> }>;

  export function getChainBalance(options: {
    lnd: any;
  }): Promise<{ chain_balance: number }>;

  export function getPendingChainBalance(options: {
    lnd: any;
  }): Promise<{ pending_chain_balance: number }>;

  export interface ChainTransaction {
    block_id?: string;
    confirmation_count?: number;
    confirmation_height?: number;
    created_at: string;
    description?: string;
    fee?: number;
    id: string;
    is_confirmed: boolean;
    is_outgoing: boolean;
    output_addresses: string[];
    /** What the wallet gained or, when is_outgoing, lost. */
    tokens: number;
    /** The raw transaction, hex. */
    transaction?: string;
    /** What it spends; is_local: an output of this wallet. */
    inputs: Array<{ is_local: boolean; transaction_id: string; transaction_vout: number }>;
  }

  export function getChainTransactions(options: {
    lnd: any;
    after?: number;
    before?: number;
  }): Promise<{ transactions: ChainTransaction[] }>;

  /** chainrpc. Raw 80-byte header as hex. Not supported on LND 0.17.0 and below. */
  export function getBlockHeader(options: {
    lnd: any;
    height?: number;
    id?: string;
  }): Promise<{ header: string }>;

  /** chainrpc. Raw block as hex. Not supported on LND 0.15.5 and below. */
  export function getBlock(options: {
    lnd: any;
    height?: number;
    id?: string;
  }): Promise<{ block: string }>;

  export interface ChainUtxo {
    address: string;
    address_format: string;
    confirmation_count: number;
    output_script: string;
    tokens: number;
    transaction_id: string;
    transaction_vout: number;
  }

  export function getUtxos(options: {
    lnd: any;
    min_confirmations?: number;
    max_confirmations?: number;
  }): Promise<{ utxos: ChainUtxo[] }>;

  export function addPeer(options: {
    lnd: any;
    public_key: string;
    socket?: string;
    timeout?: number;
  }): Promise<void>;

  export function signMessage(options: {
    lnd: any;
    message: string;
  }): Promise<{ signature: string }>;

  export function verifyMessage(options: {
    lnd: any;
    message: string;
    signature: string;
  }): Promise<{ signed_by: string }>;

  export function openChannel(options: {
    lnd: any;
    partner_public_key: string;
    local_tokens: number;
    is_private?: boolean;
    chain_fee_tokens_per_vbyte?: number;
    min_confirmations?: number;
    partner_socket?: string;
  }): Promise<{
    transaction_id: string;
    transaction_vout: number;
  }>;

  /**
   * One inbound channel open, as subscribeToOpenRequests emits it
   * (lightning/lnd_methods/offchain/subscribe_to_open_requests.js, lightning
   * 11.1.0 under ln-service 58.1.0). Only the fields the app reads, plus the
   * two answers. An unanswered request is refused by LND after a short delay.
   */
  export interface OpenRequest {
    accept: (params?: {
      cooperative_close_address?: string;
      is_trusted_funding?: boolean;
      min_confirmations?: number;
      remote_csv?: number;
      remote_reserve?: number;
      remote_max_htlcs?: number;
      remote_max_pending_mtokens?: string;
      remote_min_htlc_mtokens?: string;
    }) => void;
    /** `reason` is passed to the opener, limited to 500 characters. */
    reject: (params?: { reason?: string }) => void;
    capacity: number;
    id: string;
    is_private: boolean;
    partner_public_key: string;
  }

  /**
   * Registers an LND ChannelAcceptor. Needs `offchain:write` and
   * `onchain:write`. Emits 'channel_request' (OpenRequest), 'error' (dropped
   * unless a listener is attached) and 'end' (the stream does not reconnect).
   * Removing the last 'channel_request' listener cancels the stream.
   */
  export function subscribeToOpenRequests(options: {
    lnd: any;
  }): import("events").EventEmitter;

  export interface PendingChannel {
    capacity: number;
    is_opening?: boolean;
    is_closing?: boolean;
    partner_public_key: string;
    // lightning/lnd_responses/pending_as_pending_channels.js, read by api/onTheWay.ts.
    is_partner_initiated: boolean;
    /** True only for a forced close whose transaction has confirmed. */
    is_timelocked: boolean;
    local_balance: number;
    /** LND's limbo_balance; undefined when it is 0. */
    pending_balance?: number;
    /** The payments still in a forced close, and the output that holds each. */
    pending_payments?: Array<{ tokens: number; transaction_id: string; transaction_vout: number }>;
    close_transaction_id?: string;
    /** The funding output. */
    transaction_id: string;
    transaction_vout: number;
  }

  /** A finished close (lightning/lnd_responses/rpc_closed_channel_as_closed.js); only what the app reads. */
  export interface ClosedChannel {
    capacity: number;
    close_confirm_height?: number;
    /** Absent when no closing transaction exists. */
    close_transaction_id?: string;
    /** The opening never went through. */
    is_funding_cancel: boolean;
    /** The channel's id; absent for one that never confirmed. */
    id?: string;
    is_partner_initiated?: boolean;
    partner_public_key: string;
    /** The funding transaction. */
    transaction_id: string;
  }

  export function getClosedChannels(options: { lnd: any }): Promise<{ channels: ClosedChannel[] }>;

  export function getPendingChannels(options: {
    lnd: any;
  }): Promise<{ pending_channels: PendingChannel[] }>;

  export function createInvoice(options: {
    lnd: any;
    tokens?: number;
    mtokens?: string;
    description?: string;
    expires_at?: string;
  }): Promise<{
    id: string;
    request: string;
    secret: string;
    tokens?: number;
    mtokens?: string;
    payment?: string;
  }>;

  /** Reads a request by itself, without LND. Throws on one it can't read. */
  export function parsePaymentRequest(options: { request: string }): { expires_at: string };

  export interface RouteHop {
    channel: string;
    public_key: string;
    forward: number;
    fee: number;
    timeout: number;
  }

  export interface Route {
    fee: number;
    fee_mtokens?: string;
    hops: RouteHop[];
    tokens: number;
    timeout: number;
  }

  export function getRouteToDestination(options: {
    lnd: any;
    destination: string;
    tokens: number;
    outgoing_channel?: string;
    incoming_peer?: string;
    max_fee?: number;
    payment?: string;
    total_mtokens?: string;
    start?: string; // source pubkey — probe route FROM this node (uses gossip graph)
    mtokens?: string;
    cltv_delta?: number;
    features?: Array<{ bit: number }>;
    routes?: unknown[];
  }): Promise<{ /** None when there is no way to pay it. */ route?: Route }>;

  export function getNode(options: {
    lnd: any;
    public_key: string;
    is_omitting_channels?: boolean;
  }): Promise<{ alias: string; color: string; updated_at?: string }>;

  export function createChainAddress(options: {
    lnd: any;
    format: 'p2wpkh' | 'np2wpkh' | 'p2tr';
    is_unused?: boolean;
  }): Promise<{ address: string }>;

  // lnd_methods/onchain/sign_chain_address_message.d.ts
  export function signChainAddressMessage(options: { lnd: any; address: string; message: string }): Promise<{ signature: string }>;

  export function getChainAddresses(options: { lnd: any }): Promise<{
    addresses: Array<{ address: string; is_change: boolean; tokens: number }>;
  }>;

  // Transcribed verbatim from the `lightning` package typedefs
  // (lnd_methods/onchain/send_to_chain_address.d.ts and
  // .../get_chain_fee_rate.d.ts), which ln-service@58 re-exports.
  // Both are ASYNC and require `lnd`. Declaring them locally from
  // memory is how the decodePaymentRequest production bug happened —
  // these match the library's own signatures. Two foot-guns the
  // upstream types make explicit and a hand-written declaration would
  // get wrong:
  //   - sendToChainAddress returns the txid as `id`, NOT `txid`.
  //   - getChainFeeRate takes `confirmation_target` (NOT
  //     `target_confirmations`) and returns a per-vByte RATE, not a
  //     total fee.
  // Narrowed to the fields we actually use; full upstream surface is
  // larger (utxo_selection, is_send_all, wss/log, etc.).
  export function sendToChainAddress(options: {
    lnd: any;
    address: string;
    tokens: number;
    target_confirmations?: number;
    fee_tokens_per_vbyte?: number;
    description?: string;
  }): Promise<{
    id: string; // transaction id hex (the txid)
    confirmation_count: number;
    is_confirmed: boolean;
    is_outgoing: boolean;
    tokens: number;
  }>;

  export function getChainFeeRate(options: {
    lnd: any;
    confirmation_target?: number;
  }): Promise<{ tokens_per_vbyte: number }>;

  // The backend's minimum relay fee rate. LND 0.18.3 and later.
  export function getMinimumRelayFee(options: { lnd: any }): Promise<{ tokens_per_vbyte: number }>;

  // Updates the node alias advertised in the graph (BOLT 7 node_announcement).
  // Re-exported by ln-service@58 from the `lightning` package
  // (lnd_methods/peers/update_alias.js). Library validates only that
  // `alias !== undefined` (empty string passes the library but LND rejects it
  // as a no-op — see lnd.ts updateNodeAlias). Requires the `peersrpc` build tag
  // and `peers:write` permission; unsupported on LND <= 0.14.5. Resolves with no
  // value.
  export function updateAlias(options: {
    lnd: any;
    alias: string;
  }): Promise<void>;

  // A past payment's state (TrackPaymentV2). Rejects [404, 'SentPaymentNotFound']
  // when LND has no record of the hash (lightning-tx A3/A4).
  export function getPayment(options: {
    lnd: any;
    id: string;
  }): Promise<{
    is_confirmed?: boolean;
    is_failed?: boolean;
    is_pending?: boolean;
    payment?: { confirmed_at: string; fee: number; fee_mtokens: string; id: string; tokens: number };
  }>;

  // LND CancelInvoice: any open invoice, not only hold invoices; fails on a
  // settled one (lightning-tx A7).
  export function cancelHodlInvoice(options: {
    lnd: any;
    id: string;
  }): Promise<void>;

  // One invoice by payment hash (LookupInvoice). LND cancels an unpaid invoice
  // when it expires: is_canceled (lightning-tx findings 5, 6).
  export function getInvoice(options: {
    lnd: any;
    id: string;
  }): Promise<{
    id: string;
    confirmed_at?: string;
    is_canceled?: boolean;
    is_confirmed: boolean;
    received: number;
  }>;
}

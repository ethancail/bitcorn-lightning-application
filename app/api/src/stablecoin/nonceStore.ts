// SQLite read/write helpers for siwe_challenge_nonce.
//
// Spec: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §2
//
// The nonce table is per-(member_pubkey, wallet_address) with the
// UNIQUE constraint on that pair (migration 048). A second challenge
// for the same pair REPLACES the first via UPSERT — convenient for the
// case where a member retries the wallet-connect flow after a wallet
// disconnection or timeout, without leaving stale rows lying around.
//
// Idempotency expectation matches the base/store.ts pattern: every
// function accepts an optional `database` parameter that defaults to
// the singleton import. Production callers omit it; tests pass an
// in-memory db with migration 048 applied.

import type Database from "better-sqlite3";
import { db as defaultDb } from "../db";
import type { SiweChallengeNonceRow } from "./types";

type Db = Database.Database;

/**
 * Most outstanding challenges kept per member. The challenge route takes any
 * wallet address, so without a cap distinct addresses would each add a row
 * until expiry + the hourly sweep. Floor is 2 (migration 048: a member may
 * challenge a second wallet before signing the first); 5 covers the UI's
 * wallet tiles plus a Replace.
 */
export const MAX_CHALLENGES_PER_MEMBER = 5;

/**
 * Insert or replace a challenge nonce. A second challenge for the same
 * (member, wallet) replaces the first — the older nonce is invalidated.
 *
 * In the same transaction, trims the member's rows to
 * MAX_CHALLENGES_PER_MEMBER: the row just written plus the newest others by
 * (issued_at DESC, id DESC). The just-written pair is never deleted, even if
 * its issued_at is older than the rest (a wall-clock step backwards).
 */
export function upsertChallengeNonce(
    memberPubkey: string,
    walletAddress: string,
    nonce: string,
    issuedAt: number,
    expiresAt: number,
    database: Db = defaultDb,
): void {
    const member = memberPubkey.toLowerCase();
    const wallet = walletAddress.toLowerCase();
    const upsert = database.prepare(
        `INSERT INTO siwe_challenge_nonce
             (member_pubkey, wallet_address, nonce, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(member_pubkey, wallet_address) DO UPDATE SET
             nonce = excluded.nonce,
             issued_at = excluded.issued_at,
             expires_at = excluded.expires_at`,
    );
    const cap = database.prepare(
        `DELETE FROM siwe_challenge_nonce
         WHERE member_pubkey = ?
           AND wallet_address != ?
           AND id NOT IN (
               SELECT id FROM siwe_challenge_nonce
               WHERE member_pubkey = ? AND wallet_address != ?
               ORDER BY issued_at DESC, id DESC
               LIMIT ?
           )`,
    );
    const txn = database.transaction(() => {
        upsert.run(member, wallet, nonce, issuedAt, expiresAt);
        cap.run(member, wallet, member, wallet, MAX_CHALLENGES_PER_MEMBER - 1);
    });
    txn();
}

/**
 * Look up an outstanding challenge for a member+wallet pair. Returns null
 * if no row exists or if the row has expired. This read does NOT delete
 * expired rows — they linger until the hourly sweep that bootSideEffects
 * (index.ts) schedules, until a new challenge UPSERTs over them, or until
 * the per-member cap in upsertChallengeNonce evicts them.
 */
export function getChallengeNonce(
    memberPubkey: string,
    walletAddress: string,
    nowMs: number = Date.now(),
    database: Db = defaultDb,
): SiweChallengeNonceRow | null {
    const row = database
        .prepare(
            `SELECT id, member_pubkey, wallet_address, nonce, issued_at, expires_at
             FROM siwe_challenge_nonce
             WHERE member_pubkey = ? AND wallet_address = ?`,
        )
        .get(memberPubkey.toLowerCase(), walletAddress.toLowerCase()) as
        | {
              id: number;
              member_pubkey: string;
              wallet_address: string;
              nonce: string;
              issued_at: number;
              expires_at: number;
          }
        | undefined;
    if (!row) return null;
    if (row.expires_at <= nowMs) return null;
    return {
        id: row.id,
        memberPubkey: row.member_pubkey,
        walletAddress: row.wallet_address,
        nonce: row.nonce,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
    };
}

/** Consume (delete) a challenge after successful verification. One-shot use. */
export function consumeChallengeNonce(
    memberPubkey: string,
    walletAddress: string,
    database: Db = defaultDb,
): void {
    database
        .prepare(
            `DELETE FROM siwe_challenge_nonce
             WHERE member_pubkey = ? AND wallet_address = ?`,
        )
        .run(memberPubkey.toLowerCase(), walletAddress.toLowerCase());
}

/** Janitorial sweep: delete all expired challenges. Safe to call periodically. */
export function sweepExpiredChallenges(
    nowMs: number = Date.now(),
    database: Db = defaultDb,
): number {
    const result = database
        .prepare(`DELETE FROM siwe_challenge_nonce WHERE expires_at <= ?`)
        .run(nowMs);
    return result.changes;
}

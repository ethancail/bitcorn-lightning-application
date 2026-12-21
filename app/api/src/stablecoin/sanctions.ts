// Sanctions screening for the stablecoin rail: is an address on the US
// Treasury's (OFAC's) list of blocked persons?
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.5
// Ethan's decisions 2026-12-21 (R-100): OFAC's own SDN file, read by each node;
// the last good copy is used for up to 7 days, then sends are refused; one row
// per hit on this node, nothing sent to Bitcorn.
//
// ─── THE LIST ───────────────────────────────────────────────────────────────
//
// Read at boot and every 6 h with a GET (~30 MB, streamed), and reduced to every
// 0x address in it. The GET names the version this node already has (its ETag and
// Last-Modified), so an unchanged file is a 304 with no download: a good read
// that only moves checked_at. A 304 never re-parses, so a release that changes
// what parseSdnXml keeps must also clear those two columns. The match is on the address, never on the currency
// label: some 0x addresses are listed under a label other than ETH, and the same
// address works on every Ethereum-style chain.
//
// The addresses are kept in SQLite, so a node restarted with no way to reach
// OFAC still has its last good copy.
//
// ─── WHAT MAY REPLACE THE LAST GOOD COPY ────────────────────────────────────
//
// Only a file that proves itself complete: a publish date, as many entries as
// OFAC's own Record_Count (which a cut-off download fails), and at least one 0x
// address. Anything else (a failed read, a cut-off download, a changed format) is logged
// as an error and leaves the copy, its version and its checked_at alone. The
// version is only ever stored with the list it names: a rejected file's ETag would
// turn the next read into a 304 and make the old copy look current. If the format really
// changed, sends therefore stop 7 days later; the list never goes quietly empty.
//
// ─── WHAT A PASS MEANS ──────────────────────────────────────────────────────
//
// "Not listed", never "safe": OFAC says its address listings are not exhaustive.
// And a check in the member's own app is not a barrier: a wallet can still send
// without it. What it guarantees is that this software does not help.

import type Database from "better-sqlite3";
import { db as defaultDb } from "../db";

type Db = Database.Database;

export const OFAC_SDN_URL =
    "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";

const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Counted from the last good read, not from OFAC's publish date. */
export const MAX_LIST_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Least time between the extra reads a check without a usable list asks for. */
const RETRY_SPACING_MS = 2 * 60 * 1000;
/** For the whole download: a slow rural line needs minutes for 30 MB. */
const FETCH_TIMEOUT_MS = 10 * 60 * 1000;

export interface SdnList {
    addresses: string[];
    publishDate: string;
}

/** The server's names for one version of the file; null when it sent none. */
interface FileVersion {
    etag: string | null;
    lastModified: string | null;
}

export type HitRole = "recipient" | "own_wallet";

export type ScreenOutcome =
    | { result: "clear" }
    | { result: "listed"; role: HitRole }
    /** No list, or none read successfully in the last 7 days. */
    | { result: "unavailable" };

/** Longer than any single thing matched below, so none is lost across chunks. */
const CARRY_CHARS = 128;

/** Every 0x address in OFAC's file, lowercased. Throws unless the file is complete. */
export async function parseSdnXml(chunks: AsyncIterable<Uint8Array>): Promise<SdnList> {
    const decoder = new TextDecoder();
    const addresses = new Set<string>();
    let publishDate: string | null = null;
    let recordCount: number | null = null;
    let entries = 0;
    let carry = "";

    for await (const chunk of chunks) {
        const text = carry + decoder.decode(chunk, { stream: true });
        publishDate ??= /<Publish_Date>\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*<\/Publish_Date>/.exec(text)?.[1] ?? null;
        const count: RegExpExecArray | null =
            recordCount === null ? /<Record_Count>\s*(\d+)\s*<\/Record_Count>/.exec(text) : null;
        if (count) recordCount = Number(count[1]);
        for (const m of text.matchAll(/0x[0-9a-f]{40}/gi)) addresses.add(m[0].toLowerCase());
        // A tag that ends inside the carried text was counted with the last chunk.
        for (const m of text.matchAll(/<\/sdnEntry>/g)) {
            if (m.index + m[0].length > carry.length) entries++;
        }
        carry = text.slice(-CARRY_CHARS);
    }

    if (!publishDate) throw new Error("no publish date in the file");
    if (recordCount === null || entries !== recordCount) {
        throw new Error(`the file has ${entries} entries but says ${recordCount ?? "nothing"}`);
    }
    if (addresses.size === 0) throw new Error("no 0x addresses in the file");
    return { addresses: [...addresses].sort(), publishDate };
}

interface StoredList {
    addresses: Set<string>;
    publishDate: string;
    checkedAt: number;
}

function readStoredList(database: Db): StoredList | null {
    const row = database
        .prepare("SELECT addresses_json, publish_date, checked_at FROM sanctions_list WHERE id = 1")
        .get() as { addresses_json: string; publish_date: string; checked_at: number } | undefined;
    if (!row) return null;
    return {
        addresses: new Set(JSON.parse(row.addresses_json) as string[]),
        publishDate: row.publish_date,
        checkedAt: row.checked_at,
    };
}

export function storeSanctionsList(
    list: SdnList & Partial<FileVersion>,
    checkedAt: number,
    database: Db = defaultDb,
): void {
    database
        .prepare(
            `INSERT INTO sanctions_list (id, addresses_json, publish_date, checked_at, etag, last_modified)
             VALUES (1, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 addresses_json = excluded.addresses_json,
                 publish_date = excluded.publish_date,
                 checked_at = excluded.checked_at,
                 etag = excluded.etag,
                 last_modified = excluded.last_modified`,
        )
        .run(
            JSON.stringify(list.addresses),
            list.publishDate,
            checkedAt,
            list.etag ?? null,
            list.lastModified ?? null,
        );
}

let inFlight: Promise<void> | null = null;
let lastAttemptAt = 0;
let intervalHandle: ReturnType<typeof setInterval> | null = null;

/** One read of OFAC's file. Never throws; a failure keeps the last good copy. */
export function refreshSanctionsList(): Promise<void> {
    inFlight ??= readAndStore().finally(() => {
        inFlight = null;
    });
    return inFlight;
}

async function readAndStore(): Promise<void> {
    lastAttemptAt = Date.now();
    try {
        const have = defaultDb
            .prepare("SELECT etag, last_modified AS lastModified FROM sanctions_list WHERE id = 1")
            .get() as FileVersion | undefined;
        const headers: Record<string, string> = {};
        if (have?.etag) headers["If-None-Match"] = have.etag;
        if (have?.lastModified) headers["If-Modified-Since"] = have.lastModified;

        const res = await fetch(OFAC_SDN_URL, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        // Only an answer to a version we named; a 304 out of nowhere is a failure.
        if (res.status === 304 && Object.keys(headers).length > 0) {
            defaultDb.prepare("UPDATE sanctions_list SET checked_at = ? WHERE id = 1").run(Date.now());
            console.log("[sanctions] OFAC list unchanged since the last good read (304, not downloaded)");
            return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const list = await parseSdnXml(res.body);
        storeSanctionsList(
            { ...list, etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified") },
            Date.now(),
        );
        console.log(
            `[sanctions] OFAC list read: ${list.addresses.length} addresses, published ${list.publishDate}`,
        );
    } catch (err: any) {
        const cause = err?.cause?.message ? ` (${err.cause.message})` : "";
        console.error(
            `[sanctions] OFAC list NOT updated: ${err?.message ?? err}${cause}. ` +
                "The last good copy, if any, is kept; stablecoin sends stop 7 days after its last good read.",
        );
    }
}

/** Boot read, then every 6 h. */
export function startSanctionsListRefresh(): void {
    if (intervalHandle) return;
    void refreshSanctionsList();
    intervalHandle = setInterval(() => void refreshSanctionsList(), REFRESH_INTERVAL_MS);
    intervalHandle.unref?.();
}

/**
 * Check addresses against this node's copy of the list; nothing leaves the node.
 * Every listed one gets a sanctions_hit row. When both are listed the answer
 * names the member's own wallet, since no other recipient would help.
 */
export function screenAddresses(
    check: {
        recipient?: string;
        ownWallet: string;
        context: "send" | "link";
        amountUnits?: string;
    },
    now: number = Date.now(),
    database: Db = defaultDb,
): ScreenOutcome {
    const list = readStoredList(database);
    // A negative age is a clock set back since the read: its real age is unknown.
    const age = list ? now - list.checkedAt : -1;
    if (!list || age < 0 || age > MAX_LIST_AGE_MS) {
        // So that "try again in a few minutes" is true, not up to 6 h off.
        if (Math.abs(now - lastAttemptAt) >= RETRY_SPACING_MS) void refreshSanctionsList();
        return { result: "unavailable" };
    }

    const hits: Array<{ role: HitRole; address: string }> = [];
    for (const [role, raw] of [
        ["own_wallet", check.ownWallet],
        ["recipient", check.recipient],
    ] as const) {
        const address = raw?.toLowerCase();
        if (address && list.addresses.has(address)) hits.push({ role, address });
    }
    if (hits.length === 0) return { result: "clear" };

    for (const hit of hits) {
        try {
            database
                .prepare(
                    `INSERT INTO sanctions_hit
                         (hit_at, address, role, context, amount_units, list_publish_date)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                )
                .run(now, hit.address, hit.role, check.context, check.amountUnits ?? null, list.publishDate);
        } catch (err: any) {
            // The refusal stands whether or not the row could be written.
            console.error(`[sanctions] hit NOT recorded: ${err?.message ?? err}`);
        }
    }
    return { result: "listed", role: hits[0].role };
}

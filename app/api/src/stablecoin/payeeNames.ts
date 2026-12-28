// The member's names for the addresses they pay with the BitCorn wallet.
//
// THESE NAMES ARE NOT TO BE TRUSTED WITH MONEY. This API has no login, so any
// device on the member's network can change one here, or point it at an address of
// its own. The wallet's own window shows the address each time and compares the
// name with what that browser remembers (wallet/SECURITY.md, "A saved name").
//
// Off, like the wallet's other routes, wherever this node doesn't offer it.

import type { ServerResponse } from "http";
import { db } from "../db";
import { ENV } from "../config/env";
import { bitcornWalletUrl } from "./bitcornWallet";
import { isName, nameKey } from "./names";
import type { SavedName, SavedNameRequest, SavedNamesResponse } from "./types";

/** Anything on the network can ask for one. */
const MOST = 500;

type Row = { address: string; name: string; place: 0 | 1 };
const isAddress = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-f]{40}$/i.test(x);
const saved = (r: Row): SavedName => ({ address: r.address, name: r.name, place: r.place === 1 });

function answer(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}
const off = (res: ServerResponse): boolean => {
    if (bitcornWalletUrl()) return false;
    answer(res, 404, { error: "wallet_off", detail: "the BitCorn wallet is not turned on for this node" });
    return true;
};

// GET /api/stablecoin/names
export function handleNames(res: ServerResponse): void {
    if (off(res)) return;
    const rows = db.prepare("SELECT address, name, place FROM stablecoin_name WHERE chain_id = ? ORDER BY name COLLATE NOCASE").all(ENV.baseChainId) as Row[];
    answer(res, 200, { names: rows.map(saved) } satisfies SavedNamesResponse);
}

// POST /api/stablecoin/names: a name for an address, or another one for it. It never
// moves a name from one address to another: that takes removing it first.
export function handleSaveName(body: Partial<SavedNameRequest> | null, res: ServerResponse): void {
    if (off(res)) return;
    const { address, name, place } = body ?? {};
    if (!isAddress(address)) return answer(res, 400, { error: "invalid_address", detail: "address must be 0x and 40 letters or numbers" });
    if (!isName(name)) return answer(res, 400, { error: "invalid_name", detail: "a name has 1 to 40 plain letters, numbers and signs" });
    if (place !== undefined && typeof place !== "boolean") return answer(res, 400, { error: "invalid_place", detail: "place must be true or false" });
    const at = { chain: ENV.baseChainId, address: address.toLowerCase(), name, key: nameKey(name), place: place ? 1 : 0, now: Date.now() };
    const other = db.prepare("SELECT address FROM stablecoin_name WHERE chain_id = @chain AND name_key = @key AND address <> @address").get({ chain: at.chain, key: at.key, address: at.address }) as Pick<Row, "address"> | undefined;
    if (other) return answer(res, 409, { error: "name_taken", detail: "another address has this name", address: other.address });
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM stablecoin_name WHERE chain_id = @chain AND address <> @address").get({ chain: at.chain, address: at.address }) as { n: number };
    if (n >= MOST) return answer(res, 409, { error: "too_many_names", detail: `this node keeps ${MOST} names` });
    db.prepare(
        `INSERT INTO stablecoin_name (chain_id, address, name, name_key, place, saved_at) VALUES (@chain, @address, @name, @key, @place, @now)
         ON CONFLICT (chain_id, address) DO UPDATE SET name = excluded.name, name_key = excluded.name_key, place = excluded.place, saved_at = excluded.saved_at`,
    ).run(at);
    answer(res, 200, { address: at.address, name, place: place === true } satisfies SavedName);
}

// DELETE /api/stablecoin/names/0x…
export function handleRemoveName(address: string, res: ServerResponse): void {
    if (off(res)) return;
    if (!isAddress(address)) return answer(res, 400, { error: "invalid_address", detail: "address must be 0x and 40 letters or numbers" });
    db.prepare("DELETE FROM stablecoin_name WHERE chain_id = ? AND address = ?").run(ENV.baseChainId, address.toLowerCase());
    res.writeHead(204);
    res.end();
}

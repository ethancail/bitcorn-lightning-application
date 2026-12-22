-- 091_sanctions_screening.sql — sanctions screening before a stablecoin send
-- (rail spec §8.5; Ethan's decisions 2026-12-21, R-100).
--
-- sanctions_list   the last good copy of the 0x addresses in OFAC's SDN file
--                  (one row). checked_at is the last good read, which the 7-day
--                  limit counts from; publish_date is OFAC's own, as written.
--                  etag and last_modified are the server's names for the file
--                  this copy came from, sent back to ask "changed since?";
--                  NULL when it sent none.
-- sanctions_hit    one row per listed address found by a check, on this node
--                  only (D5). Checks that pass are not recorded.
--
-- amount_units is USDC base units as TEXT; NULL when linking a wallet.

CREATE TABLE IF NOT EXISTS sanctions_list (
    id             INTEGER PRIMARY KEY CHECK (id = 1),
    addresses_json TEXT NOT NULL,
    publish_date   TEXT NOT NULL,
    checked_at     INTEGER NOT NULL,
    etag           TEXT,
    last_modified  TEXT
);

CREATE TABLE IF NOT EXISTS sanctions_hit (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    hit_at            INTEGER NOT NULL,
    address           TEXT NOT NULL,
    role              TEXT NOT NULL CHECK (role IN ('recipient', 'own_wallet')),
    context           TEXT NOT NULL CHECK (context IN ('send', 'link')),
    amount_units      TEXT,
    list_publish_date TEXT NOT NULL
);

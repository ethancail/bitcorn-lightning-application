-- 106_drop_coinbase_onramp_sessions.sql — the old Coinbase purchase links go.
--
-- Before v1.18.41 every press on Buy Bitcoin stored its link here (migration 019),
-- with the session token in it. Nothing ever read them, and nothing has written one
-- since. The links ran out long ago; no payment or address is only recorded here:
-- the address belongs to the node's own wallet.
DROP TABLE IF EXISTS coinbase_onramp_sessions;

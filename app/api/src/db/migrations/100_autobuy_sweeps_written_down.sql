-- 100_autobuy_sweeps_written_down.sql — a withdrawal is written down before it is
-- sent (bug hunt 3, 2026-12-28), as an autobuy_sweeps row with status 'sending'.
--
-- idem        a UUID sent with it: Coinbase creates no second transaction for an
--             `idem` it already has. Kraken has no such field and ignores it.
-- to_address  where it was sent to, so that it is never sent again to an address
--             the node no longer uses.
--
-- NULL on every sweep from before this migration: none of those is 'sending'.
ALTER TABLE autobuy_sweeps ADD COLUMN idem TEXT;
ALTER TABLE autobuy_sweeps ADD COLUMN to_address TEXT;

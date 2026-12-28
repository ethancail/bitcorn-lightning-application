-- Migration 095: the BASE sync reads every block a second time
--
-- It read each block once, about 13 seconds after it was made, and never went
-- back. A payment was then missing from the list for good when the Base node that
-- answered the search was a little behind, when the chain dropped its newest blocks
-- and the payment came back in another one, or when this node was moved to another
-- network or router and its place was kept. (093 and 094 are feature/wallet-simple's.)
--
-- base_sync_cursor
--   complete_to_block  the second place: every block up to it was read when it was
--                      at least 30 minutes old. 0: none yet. An existing node starts
--                      here at 0, so it reads its whole history once more.
--   chain_id,          whose place it is, both readings'. With another network or
--   router_address     another router both start anew. An existing node's router is
--                      the one its last run cached; its network was never written
--                      down, so that stays NULL until the next run.
ALTER TABLE base_sync_cursor ADD COLUMN complete_to_block INTEGER NOT NULL DEFAULT 0;
ALTER TABLE base_sync_cursor ADD COLUMN chain_id INTEGER;
ALTER TABLE base_sync_cursor ADD COLUMN router_address TEXT;
UPDATE base_sync_cursor
   SET router_address = (SELECT settlement_router_address FROM base_contract_state_cache WHERE id = 1)
 WHERE last_synced_block_number > 0;

-- base_settlement_event
--   chain_id,          where the row was read. NULL: before this migration, and not
--   router_address     found again since.
--   missing_since      the second reading didn't find this payment where it was
--                      stored: when it first didn't. Nothing removes such a row, and
--                      nothing shows it differently.
ALTER TABLE base_settlement_event ADD COLUMN chain_id INTEGER;
ALTER TABLE base_settlement_event ADD COLUMN router_address TEXT;
ALTER TABLE base_settlement_event ADD COLUMN missing_since INTEGER;

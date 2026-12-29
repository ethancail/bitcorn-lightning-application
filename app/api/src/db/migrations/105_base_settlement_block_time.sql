-- 105_base_settlement_block_time.sql — when a stablecoin payment happened.
--
-- block_made_at: when the network made the block the payment is in, Unix ms, as the
-- Worker's /base/events gives it (block_timestamp). NULL: not known. So it is for
-- every payment stored before this, and while the Worker or its provider gives none.
-- The second reading (migration 095) fills it in for a payment it reads again.
--
-- settled_at and discovered_at both stay what they always were: when this node read
-- the payment, which can be days later. Never show either as the payment's time.
ALTER TABLE base_settlement_event ADD COLUMN block_made_at INTEGER;

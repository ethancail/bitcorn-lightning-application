-- Migration 099: which transaction a channel's fee row is for
--
-- The fee of a channel the treasury opens or closes is charged to the loss
-- record as an estimate, before anything is sent (types channel_open and
-- channel_close; tokens is the channel's capacity). chain_txid is the opening or
-- closing transaction while the estimate stands; it is cleared once the row holds
-- the real fee (utils/loss-cap.ts, settleChannelFees). NULL on every older row.
ALTER TABLE treasury_rebalance_costs ADD COLUMN chain_txid TEXT;

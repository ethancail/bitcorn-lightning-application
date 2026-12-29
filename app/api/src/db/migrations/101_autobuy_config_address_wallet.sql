-- 101_autobuy_config_address_wallet.sql — the node whose wallet made
-- withdraw_address (bug hunt 2, finding 4). When the node's identity is another one,
-- Auto-Buy stops and drops the address (autoBuy/scheduler.ts, checkWallet).
--
-- NULL: not known yet. A node from before this migration learns it at its first tick,
-- by looking the address up among its wallet's own.
ALTER TABLE autobuy_config ADD COLUMN withdraw_address_pubkey TEXT;

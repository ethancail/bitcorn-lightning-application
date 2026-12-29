-- Migration 098: the treasury's last known address, on a member's node
--
-- The Worker names the address of the treasury's API at every token renewal. This
-- column keeps the last one where the treasury proved itself, by an answer signed
-- with the key in the release (subscription/memberStatusClient.ts), and is used
-- when the Worker gives no answer. NULL until the first such answer; a node without a
-- row here has no token yet, and gets both at its first renewal.
ALTER TABLE subscription_local_token ADD COLUMN treasury_api_url TEXT;

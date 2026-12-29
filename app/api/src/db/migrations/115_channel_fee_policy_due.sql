-- 115_channel_fee_policy_due.sql — which channels the treasury's saved routing fee still
-- has to be set on (Ethan, 2026-12-29: each new connection gets it by itself).
--
-- fee_policy_due  1 from the moment a channel is first stored, and again on every channel
--                 when the policy is saved; 0 once LND has the saved fee on it. The sync
--                 loop sets the fee where it is 1 (lightning/fees.ts). A channel that is
--                 open at this update starts at 0: the update changes no fee, the next
--                 save does. On a member's node nothing reads it.
ALTER TABLE lnd_channels ADD COLUMN fee_policy_due INTEGER NOT NULL DEFAULT 1;
UPDATE lnd_channels SET fee_policy_due = 0;

-- Which swap a loss-record row is for, so a swap that fails at no cost can give
-- its charge back (utils/loss-cap.ts, settleLoopOutLosses).
--
-- swap_id: loopd's swap hash. Set once loopd has accepted the swap, cleared when
--   the row is settled. NULL on older rows and on a start loopd did not answer,
--   which keep their charge.
-- prepay_sat: the quoted prepay. loopd leaves a lost prepay out of a failed
--   swap's cost, so LND's payments are checked for this amount.
ALTER TABLE treasury_rebalance_costs ADD COLUMN swap_id TEXT;
ALTER TABLE treasury_rebalance_costs ADD COLUMN prepay_sat INTEGER;

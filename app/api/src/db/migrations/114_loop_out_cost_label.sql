-- 114_loop_out_cost_label.sql — which swap at Loop a charge in the loss record is for,
-- written with the charge, before Loop is asked (utils/loss-cap.ts, chargeDailyLoss).
--
-- swap_label  the label the swap carries at loopd. After a stop, or an answer that never
--             came, the poller finds the swap by it and sets swap_id (092). A charge with a
--             label and no swap_id is a Loop Out that isn't confirmed. Cleared when the row
--             is settled; NULL on every other and older row.
ALTER TABLE treasury_rebalance_costs ADD COLUMN swap_label TEXT;

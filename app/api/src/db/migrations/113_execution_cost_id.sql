-- 113_execution_cost_id.sql — which charge in the loss record an opening or a close has.
--
-- cost_id  the row in treasury_rebalance_costs charged for it before anything was sent.
--          An attempt left unfinished (the app stopped) is settled later by asking LND,
--          and its charge goes with one that never happened (treasury-expansion.ts,
--          treasury-rotation.ts). NULL when nothing was charged, and on every older row.
ALTER TABLE treasury_expansion_executions ADD COLUMN cost_id INTEGER;
ALTER TABLE treasury_rotation_executions ADD COLUMN cost_id INTEGER;

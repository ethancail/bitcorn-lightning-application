-- 090_autobuy_runs_power_law.sql — each run records the power-law decision
-- behind it (powerlaw-dca spec §4; rulings R10, R14).
--
-- decision_price_usd  the spot price the decision used (R6)
-- model_a, model_b    the release's A and B (R2)
-- fair_value_usd      A × t^B on the run's UTC date
-- ratio               decision price ÷ fair value
--
-- The tier itself goes in the existing `multiplier` column (R14). `z_score` and
-- `zone` stay, and are left NULL from now on (S7). All five are nullable: rows
-- from before this migration have no decision, and their cells stay empty.
--
-- FIVE STATEMENTS IN ONE FILE, against 084's one-statement habit, because R10
-- asks for one migration. The runner commits the file and its record together
-- or not at all (F03), so a crash cannot leave some columns behind; the habit
-- guards only against a column that really pre-exists, and none of these names
-- exists on autobuy_runs (034, 049, 054, 085).
ALTER TABLE autobuy_runs ADD COLUMN decision_price_usd REAL;
ALTER TABLE autobuy_runs ADD COLUMN model_a REAL;
ALTER TABLE autobuy_runs ADD COLUMN model_b REAL;
ALTER TABLE autobuy_runs ADD COLUMN fair_value_usd REAL;
ALTER TABLE autobuy_runs ADD COLUMN ratio REAL;

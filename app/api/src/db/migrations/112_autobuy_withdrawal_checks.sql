-- 112_autobuy_withdrawal_checks.sql — what the member is told about a withdrawal that
-- can't be followed (Ethan, 2026-12-28).
--
-- check_failing_since  when the exchange first gave no answer about this withdrawal, epoch
--                      seconds; NULL while it answers. After a day of that the member is
--                      told. NULL on every sweep from before: its day starts with the first
--                      failed look after the update.
ALTER TABLE autobuy_sweeps ADD COLUMN check_failing_since INTEGER;

-- A refused key is one notice per outage now, and a dismissed one stays away while its
-- outage is open (resolved_at IS NULL). A notice dismissed before this is over: left open,
-- it would keep the next outage quiet.
UPDATE autobuy_alerts SET resolved_at = dismissed_at
 WHERE type = 'AUTOBUY_AUTH_FAILURE' AND status = 'dismissed' AND resolved_at IS NULL;

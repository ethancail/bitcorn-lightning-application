-- 112_autobuy_withdrawal_checks.sql — a withdrawal that can't be followed is told, and
-- after a refused address the withdrawals wait (Ethan, 2026-12-28).
--
-- check_failing_since  when the exchange first gave no answer about this withdrawal, epoch
--                      seconds; NULL while it answers. After a day of that the member is
--                      told. NULL on every sweep from before: its day starts with the first
--                      failed look after the update.
ALTER TABLE autobuy_sweeps ADD COLUMN check_failing_since INTEGER;

-- withdrawals_wait  1 once the exchange has refused the withdrawal address, until the
--                   member turns Auto-Buy on again. A column of its own: a later key
--                   problem replaces paused_reason. A node paused for that now waits too.
ALTER TABLE autobuy_config ADD COLUMN withdrawals_wait INTEGER NOT NULL DEFAULT 0;
UPDATE autobuy_config SET withdrawals_wait = 1 WHERE paused_reason = 'address_not_whitelisted';

-- A refused key is one notice per outage now, and a dismissed one stays away while its
-- outage is open (resolved_at IS NULL). A notice dismissed before this is over: left open,
-- it would keep the next outage quiet.
UPDATE autobuy_alerts SET resolved_at = dismissed_at
 WHERE type = 'AUTOBUY_AUTH_FAILURE' AND status = 'dismissed' AND resolved_at IS NULL;

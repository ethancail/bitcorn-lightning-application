-- 103_autobuy_failed_withdrawal_notices.sql — one notice for each failed withdrawal
-- (bug hunt 3, finding 1). Before this, a later failure overwrote the open notice, and a
-- later success took it away, with the bitcoin still at the exchange.
--
-- 1. An open notice names one sweep: it gets that sweep's date and exchange back (a
--    Coinbase failure that overwrote a Kraken notice kept "kraken").
-- 2. A failed sweep that no open or dismissed notice names gets its own. A notice the
--    member dismissed stays dismissed.
--
-- CASE, not AND: SQLite may evaluate json_extract first, and it throws on bad JSON.
UPDATE autobuy_alerts
   SET context_json = (
     SELECT json_set(
              CASE s.provider WHEN 'kraken' THEN json_set(autobuy_alerts.context_json, '$.provider', 'kraken')
                              ELSE json_remove(autobuy_alerts.context_json, '$.provider') END,
              '$.sent_at', s.swept_at)
       FROM autobuy_sweeps s
      WHERE s.id = json_extract(autobuy_alerts.context_json, '$.sweep_id'))
 WHERE type = 'AUTOBUY_SWEEP_FAILED' AND status = 'active'
   AND CASE WHEN json_valid(context_json)
            THEN EXISTS (SELECT 1 FROM autobuy_sweeps s WHERE s.id = json_extract(autobuy_alerts.context_json, '$.sweep_id'))
            ELSE 0 END;

INSERT INTO autobuy_alerts (type, severity, status, consecutive_count, latest_run_id, context_json, created_at, updated_at)
SELECT 'AUTOBUY_SWEEP_FAILED', 'critical', 'active', 1, NULL,
       CASE s.provider
         WHEN 'kraken' THEN json_object('sweep_id', s.id, 'btc_amount', s.btc_amount, 'error_code', s.error_code, 'error_message', s.error_message, 'sent_at', s.swept_at, 'provider', 'kraken')
         ELSE json_object('sweep_id', s.id, 'btc_amount', s.btc_amount, 'error_code', s.error_code, 'error_message', s.error_message, 'sent_at', s.swept_at) END,
       s.swept_at, s.swept_at
  FROM autobuy_sweeps s
 WHERE s.status = 'failed'
   AND NOT EXISTS (
     SELECT 1 FROM autobuy_alerts a
      WHERE a.type = 'AUTOBUY_SWEEP_FAILED' AND a.status IN ('active', 'dismissed')
        AND CASE WHEN json_valid(a.context_json) THEN json_extract(a.context_json, '$.sweep_id') = s.id ELSE 0 END);

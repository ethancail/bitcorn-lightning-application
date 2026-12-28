-- Migration 096: a payment at the old price counts for 48 hours after a raise
--
-- The treasury kept one price, today's, and measured every payment against it, so
-- a payment sent before a raise and confirmed after it was set aside. (093 and 094
-- are the wallet arc's.)
--
-- subscription_price_change: every price that has been in force, oldest first.
--   old_price_sats  NULL on the first row only: the price found when this
--                   migration ran. Since when it had been in force isn't known.
--   changed_at      from when price_sats counted (ms, whole seconds).
--
-- Written by the two triggers, so a price changed by a migration, by hand in the
-- database or by an older version of the app is recorded alike. The one on INSERT is
-- for a policy row that is replaced and not updated.
CREATE TABLE subscription_price_change (
  id              INTEGER PRIMARY KEY,
  old_price_sats  INTEGER,
  price_sats      INTEGER NOT NULL,
  changed_at      INTEGER NOT NULL
);

INSERT INTO subscription_price_change (old_price_sats, price_sats, changed_at)
SELECT NULL, price_sats, strftime('%s','now') * 1000 FROM subscription_policy WHERE id = 1;

CREATE TRIGGER subscription_price_updated
AFTER UPDATE OF price_sats ON subscription_policy
WHEN NEW.price_sats IS NOT (SELECT price_sats FROM subscription_price_change ORDER BY id DESC LIMIT 1)
BEGIN
  INSERT INTO subscription_price_change (old_price_sats, price_sats, changed_at)
  VALUES ((SELECT price_sats FROM subscription_price_change ORDER BY id DESC LIMIT 1),
          NEW.price_sats, strftime('%s','now') * 1000);
END;

CREATE TRIGGER subscription_price_replaced
AFTER INSERT ON subscription_policy
WHEN NEW.price_sats IS NOT (SELECT price_sats FROM subscription_price_change ORDER BY id DESC LIMIT 1)
BEGIN
  INSERT INTO subscription_price_change (old_price_sats, price_sats, changed_at)
  VALUES ((SELECT price_sats FROM subscription_price_change ORDER BY id DESC LIMIT 1),
          NEW.price_sats, strftime('%s','now') * 1000);
END;

-- subscription_pending_attribution: payments set aside.
--   price_sats   the price when it was set aside. NULL: set aside by a version
--                before this one, so the price at the time isn't known.
--   resolved_at, the operator dealt with it (cli/count-payment.ts): 'counted'
--   resolution   has a row in subscription_payment too, 'left' doesn't. The row stays.
ALTER TABLE subscription_pending_attribution ADD COLUMN price_sats INTEGER;
ALTER TABLE subscription_pending_attribution ADD COLUMN resolved_at INTEGER;
ALTER TABLE subscription_pending_attribution ADD COLUMN resolution TEXT CHECK (resolution IN ('counted', 'left'));

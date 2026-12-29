-- Migration 110: how far the treasury has looked for membership payments
--
-- LND's list of coins leaves out a payment its wallet has already spent, so the
-- scan also reads LND's transactions from this block on (subscription/
-- spentDeposits.ts). One row, on the treasury only: every payment confirmed up to
-- block_height is counted or set aside. No row: nothing was marked yet, and the
-- next scan starts at the block of that moment. What was spent uncounted before
-- then is not looked for.
CREATE TABLE subscription_deposits_seen (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  block_height INTEGER NOT NULL
);

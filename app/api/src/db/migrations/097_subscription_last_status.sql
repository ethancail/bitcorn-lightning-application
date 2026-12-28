-- Migration 097: what BitCorn last told this member about its own membership
--
-- One row, on a member's node only: the newest status that passed the signature
-- check (subscription/offlineMembership.ts). Read only while BitCorn gives no
-- answer at all, to say whether anything is due and where to pay it. Nothing moves
-- money on it, and the node's own payments never read it. (096 is
-- fix/money-old-price's.)
CREATE TABLE subscription_last_status (
  member_pubkey     TEXT PRIMARY KEY,
  current_tier      TEXT NOT NULL,
  paid_through      INTEGER NOT NULL,
  price_sats        INTEGER NOT NULL,
  period_days       INTEGER NOT NULL,
  deposit_address   TEXT NOT NULL,
  last_payment_at   INTEGER,
  last_payment_txid TEXT,
  checked_at        INTEGER NOT NULL,
  -- BitCorn has answered since, but not with a checked status ("I'm still looking
  -- for payments", say). This row is then no longer its last word.
  doubted_at        INTEGER
);

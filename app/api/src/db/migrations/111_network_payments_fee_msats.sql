-- Migration 111: a payment's exact network fee, in thousandths of a sat
--
-- fee_sats holds whole sats, rounded down, so a fee under 1 sat reads as none.
-- fee_msats is the same fee as LND gives it. NULL on every payment sent before
-- this migration and on a receive; fee_sats stays what every total adds up.
ALTER TABLE network_payments ADD COLUMN fee_msats INTEGER;

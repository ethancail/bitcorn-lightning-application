-- Migration 107: no stored zero switches a protection off
--
-- A cooldown or a wallet reserve of 0 means no protection at all, and the
-- cooldown check is skipped (utils/capital-guardrails.ts). Zeros have been
-- refused on writing for a while (api/treasury-capital-policy.ts), but one stored
-- before that stayed. It becomes the standard value of migration 013; any other
-- value stays as it is.
UPDATE treasury_capital_policy SET peer_cooldown_minutes = 720 WHERE peer_cooldown_minutes <= 0;
UPDATE treasury_capital_policy SET min_onchain_reserve_sats = 300000 WHERE min_onchain_reserve_sats <= 0;

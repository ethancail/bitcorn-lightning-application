-- 102_autobuy_runs_account_key.sql — a buy belongs to the exchange account it was
-- made in. After a new key is connected, each buy from before it is looked up once in
-- the account that key opens; found, this column holds that key's connected_at.
--
-- NULL: not looked up. It is needed only for a buy that is not newer than the key, so
-- buys from before this migration need nothing else.
ALTER TABLE autobuy_runs ADD COLUMN account_key_since INTEGER;

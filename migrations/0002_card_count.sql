-- Migration number: 0002 	 2026-12-14T14:30:00.000Z
-- how many distinct cards each collection owns (decision D-C9): the quota
-- check reads this one row instead of counting every owned card.
-- NEVER edit this file once it has been applied anywhere: write a new migration.
--
-- additive ("expand"): code that does not know the column keeps working,
-- because a new collection row gets the DEFAULT. so this migration can run
-- before the code that uses it is deployed, which is the safe order.

ALTER TABLE collections
  ADD COLUMN card_count INTEGER NOT NULL DEFAULT 0 CHECK (card_count >= 0);

-- backfill: make the counter true for rows that already exist. no route could
-- create a card before this migration, so this sets 0 everywhere today, but a
-- migration must be correct for whatever data it finds, not for the data we
-- expect.
UPDATE collections
SET card_count = (
  SELECT COUNT(*) FROM owned_cards WHERE owned_cards.collection_id = collections.id
);
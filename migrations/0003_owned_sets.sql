-- Migration number: 0003 	 2026-12-24T05:40:29.471Z
-- one row per set a collection owns cards of, kept up to date by every card
-- write (decision D-C17). the summary reads these rows (about one per set)
-- instead of every owned card (two rows read per card before this table).
-- NEVER edit this file once it has been applied anywhere: write a new migration.
--
-- derived data: every value here can be recomputed from owned_cards (the
-- backfill below does exactly that). owned_cards stays the source of truth;
-- this table is a running total of it, like collections.card_count.
--
-- invariant, after every transaction: a collection has a row for a set if and
-- only if it owns at least one card of that set, and the row's owned and
-- copies equal COUNT(*) and SUM(quantity) of those cards. owned is allowed to
-- be 0 only inside a transaction, between the decrement and the delete of an
-- emptied row (src/store.ts).
--
-- additive ("expand"): code that does not know the table keeps working.

CREATE TABLE owned_sets (
  collection_id  INTEGER NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  set_id         TEXT    NOT NULL CHECK (length(set_id) BETWEEN 1 AND 40),
  set_name       TEXT    NOT NULL CHECK (length(set_name) BETWEEN 1 AND 100),
  set_total      INTEGER NOT NULL CHECK (set_total BETWEEN 1 AND 9999),
  owned          INTEGER NOT NULL CHECK (owned >= 0),
  -- every owned card has a quantity from 1 to 99, so a set's copies lie
  -- between its owned count and 99 times it: a counter that drifts outside
  -- that range is refused by the database
  copies         INTEGER NOT NULL CHECK (copies BETWEEN owned AND 99 * owned),
  PRIMARY KEY (collection_id, set_id)
) STRICT, WITHOUT ROWID;

-- backfill: one row per (collection, set) that owns cards today, computed by
-- the same aggregation the summary used to run on every request. it runs once,
-- here, and is correct for whatever data the database holds.
INSERT INTO owned_sets (collection_id, set_id, set_name, set_total, owned, copies)
SELECT collection_id, set_id, MAX(set_name), MAX(set_total), COUNT(*), SUM(quantity)
FROM owned_cards
GROUP BY collection_id, set_id;

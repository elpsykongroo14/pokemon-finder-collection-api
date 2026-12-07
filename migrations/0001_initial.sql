-- Migration number: 0001 	 2026-12-07T07:44:20.394Z
-- the initial schema. Decisions: integer ids, integer ms UTC;
-- STRICT tables, WITHOUT ROWID for composite keys.
-- NEVER edit this file once it has been applied anywhere: write a new migration.

-- one row per collection, i.e. per collection token
CREATE TABLE collections (
  id          INTEGER PRIMARY KEY,
  token_hash  TEXT    NOT NULL UNIQUE
              CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  created_at  INTEGER NOT NULL CHECK (created_at > 0),
  updated_at  INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

-- one row per card a collection owns
CREATE TABLE owned_cards (
  collection_id  INTEGER NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  card_id        TEXT    NOT NULL CHECK (length(card_id) BETWEEN 1 AND 40),
  quantity       INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  set_id         TEXT    NOT NULL CHECK (length(set_id) BETWEEN 1 AND 40),
  set_name       TEXT    NOT NULL CHECK (length(set_name) BETWEEN 1 AND 100),
  set_total      INTEGER NOT NULL CHECK (set_total BETWEEN 1 AND 9999),
  added_at       INTEGER NOT NULL CHECK (added_at > 0),
  PRIMARY KEY (collection_id, card_id)
) STRICT, WITHOUT ROWID;

-- which Pokémon each owned card shows (a card can show two or three)
CREATE TABLE owned_card_pokemon (
  collection_id  INTEGER NOT NULL,
  card_id        TEXT    NOT NULL,
  dex_number     INTEGER NOT NULL CHECK (dex_number BETWEEN 1 AND 9999),
  PRIMARY KEY (collection_id, card_id, dex_number),
  FOREIGN KEY (collection_id, card_id)
    REFERENCES owned_cards (collection_id, card_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- serves "owned cards showing Pokémon N" (GET /v1/collection/cards?dex=N)
CREATE INDEX owned_card_pokemon_by_dex ON owned_card_pokemon (collection_id, dex_number);
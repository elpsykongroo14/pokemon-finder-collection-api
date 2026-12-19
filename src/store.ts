//the data access layer: every SQL statement the API runs lives in this file
//
//handlers never write SQL themselves; they call a named function here, so:
//- each query is written once, with bound parameters (never pasted input);
//- tests can import the exact SQL and check its query plan, so a query that
//stops using its index fails CI instead of quietly reading more rows;
//- the rest of the code speaks in intentions ("find the collection for this
// hash"), not in tables and collumns.
//
//functions take the D1Database, not the whole env: they need nothing else.

import type {
  OwnedCardQuantity,
  PutCardRequest,
  SummaryResponse,
} from "./contract";

//one indexed read: the unique constraint on token_hash created an index
//(sqlite_autoindex_collections_1) that holds token_hash and the rowid (id)
//so this query never touches the table itself (a covering index).
export const FIND_COLLECTION_BY_TOKEN_HASH =
  "SELECT id FROM collections WHERE token_hash = ?";

//the id of the collection whose token hashes to tokenHash, or null if none
export async function findCollectionIdByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<number | null> {
  //first() returns the first row, or null when there is none
  const row = await db
    .prepare(FIND_COLLECTION_BY_TOKEN_HASH)
    .bind(tokenHash)
    .first<{ id: number }>();
  return row?.id ?? null;
}

//a new collection row. "RETURNING id" hands back the id SQLite assigned in
//the same statement: no second query, and no way to read another request's
//row by mistake (as "SELECT MAX(id)" could, if two requests interleaved).
//cost: 2 rows written (the row, and its entry in the UNIQUE index on
//token_hash) and 1 row read (the uniqueness check in that index).
export const INSERT_COLLECTION =
  "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, ?, ?) RETURNING id";

//store a new collection whose token hashes to tokenHash; returns its id.
//'now' is passed in (milliseconds since 1970, UTC), never read from the clock
//here: the caller owns time so tests can fix it.
export async function insertCollection(
  db: D1Database,
  tokenHash: string,
  now: number,
): Promise<number> {
  const row = await db
    .prepare(INSERT_COLLECTION)
    .bind(tokenHash, now, now)
    .first<{ id: number }>();
  //an INSERT ...RETURNING that succeeded always returns its rows; a failed
  //one throws instead. so null here would be a bug in D1 or in this code.
  if (row === null) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

//owned cards
//
//every value below reaches SQLite as a bound parameter("?1", "?2"...), never
//as SQL text. "?NNN" is a numbered parameter: ?1 is the first value given to
//bind(), and it can appear  several times in one statement.

//before a write: how many distinct cards the collection owns, and whether it
//already owns this one. both come from primary keys: 1 row of collections
//and one lookup in owned_cards.
export const CARD_STATE = `
  SELECT card_count,
         EXISTS (
           SELECT 1 FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
         ) AS owned
  FROM collections
  WHERE id = ?1`;

export interface CardState {
  cardCount: number; //distinct cards the collection owns
  owned: boolean; //whether it owns this card already
}

//null when the collection no longer exists (deleted since authentication)
export async function getCardState(
  db: D1Database,
  collectionId: number,
  cardId: string,
): Promise<CardState | null> {
  const row = await db
    .prepare(CARD_STATE)
    .bind(collectionId, cardId)
    .first<{ card_count: number; owned: number }>();
  if (row === null) return null;
  //SQLite has no boolean type: EXISTS gives the integer 0 or 1
  return { cardCount: row.card_count, owned: row.owned === 1 };
}

//1) the collection's row: +1 to card_count if the card is NEW, and the time
//of the change. it runs FIRST in the batch, while the card is still absent
//if it is new: after the upsert below, NOT EXISTS would always be false.
//"(NOT EXISTS ...)" is 1 or 0; the parentheses are needed because NOT binds
//more loosely than "+" in SQL.
//max(): updated_at never goes backwards, even if this Worker's clock is a
//little behind the one that created the row (the CHECK updated_at >=
//created_at would otherwise turn a clock difference into a failed write).
export const TOUCH_COLLECTION_FOR_CARD = `
  UPDATE collections
  SET card_count = card_count + (NOT EXISTS (
        SELECT 1 FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
      )),
      updated_at = max(updated_at, ?3)
  WHERE id = ?1`;

//2) the card itself: an "upsert" (update or insert). INSERT tries to add the
//row; if the primary key (collection_id, card_id) already exists, the
//conflict is handled by updating that row instead of failing. "excluded" is
//the row the INSERT tried to add. added_at is kept from the first insert;
//set_id is not updated because it is part of the card id and cannot differ.
export const UPSERT_OWNED_CARD = `
  INSERT INTO owned_cards
    (collection_id, card_id, quantity, set_id, set_name, set_total, added_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  ON CONFLICT (collection_id, card_id) DO UPDATE SET
    quantity = excluded.quantity,
    set_name = excluded.set_name,
    set_total = excluded.set_total`;

//3) the card's Pokémon rows that are NOT in the new list. with an unchanged
//list (the usual case: only the quantity changed) nothing is deleted, so
//nothing is rewritten. the list always has three slots: unused slots are
//0, a dex number no row can have (CHECK dex_number >= 1). never NULL:
//"x NOT IN (25, NULL)" is NULL, not true, for every x but 25, so a NULL in
//the list would silently delete nothing.
export const DELETE_STALE_POKEMON = `
  DELETE FROM owned_card_pokemon
  WHERE collection_id = ?1 AND card_id = ?2 AND dex_number NOT IN (?3, ?4, ?5)`;

//4) one per dex number in the new list: add it unless it is already there.
//"DO NOTHING" on a conflict makes it free for rows that exist.
export const INSERT_POKEMON = `
  INSERT INTO owned_card_pokemon (collection_id, card_id, dex_number)
  VALUES (?1, ?2, ?3)
  ON CONFLICT DO NOTHING`;

//the statements that store `card` as the collection's state for `cardId`, in
//the order they must run. exported so tests can run them and read each
//statement's cost; the API runs them through putCard below.
export function putCardStatements(
  db: D1Database,
  collectionId: number,
  cardId: string,
  card: PutCardRequest,
  now: number,
): D1PreparedStatement[] {
  //the validator allows at most 3 dex numbers; unused slots become 0
  const [first = 0, second = 0, third = 0] = card.dexNumbers;
  return [
    db.prepare(TOUCH_COLLECTION_FOR_CARD).bind(collectionId, cardId, now),
    db
      .prepare(UPSERT_OWNED_CARD)
      .bind(
        collectionId,
        cardId,
        card.quantity,
        card.setId,
        card.setName,
        card.setTotal,
        now,
      ),
    db
      .prepare(DELETE_STALE_POKEMON)
      .bind(collectionId, cardId, first, second, third),
    ...card.dexNumbers.map((dex) =>
      db.prepare(INSERT_POKEMON).bind(collectionId, cardId, dex),
    ),
  ];
}

//store `card` as the collection's state for `cardId`: all statements in one
//batch, which D1 runs as one transaction. either every statement takes
//effect, or (if any fails) none does: never a card without its Pokémon rows,
//never a counter that disagrees with the cards.
export async function putCard(
  db: D1Database,
  collectionId: number,
  cardId: string,
  card: PutCardRequest,
  now: number,
): Promise<void> {
  await db.batch(putCardStatements(db, collectionId, cardId, card, now));
}

//remove a card from the collection. two statements, one batch:
//1) the collection's row: -1 and the time, but ONLY if the card is owned.
//   it runs FIRST, while the card still exists. for a card that is not
//   owned it matches no row, so unmarking twice writes nothing the second
//   time. if the counter ever disagreed with the cards and reached 0 with a
//   card left, CHECK (card_count >= 0) would refuse this write: the drift
//   would surface as an error instead of a negative count.
export const TOUCH_COLLECTION_FOR_REMOVAL = `
  UPDATE collections
  SET card_count = card_count - 1,
      updated_at = max(updated_at, ?3)
  WHERE id = ?1
    AND EXISTS (
      SELECT 1 FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
    )`;

//2) the card. its Pokémon rows go with it: owned_card_pokemon's foreign key
//   is ON DELETE CASCADE, so the database deletes them in the same statement.
export const DELETE_OWNED_CARD = `
  DELETE FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2`;

export function deleteCardStatements(
  db: D1Database,
  collectionId: number,
  cardId: string,
  now: number,
): D1PreparedStatement[] {
  return [
    db.prepare(TOUCH_COLLECTION_FOR_REMOVAL).bind(collectionId, cardId, now),
    db.prepare(DELETE_OWNED_CARD).bind(collectionId, cardId),
  ];
}

//unmark a card: the counter, the card and its Pokémon change together or not
//at all. unmarking a card that is not owned changes nothing.
export async function deleteCard(
  db: D1Database,
  collectionId: number,
  cardId: string,
  now: number,
): Promise<void> {
  await db.batch(deleteCardStatements(db, collectionId, cardId, now));
}

//GET /v1/collection/cards?dex=N: the owned cards that show Pokémon N, with
//their quantities, in card id order. written in C2 (test/schema.test.ts) and
//moved here, where the API runs it; the tests import it from here.
//
//the plan: the dex index finds this collection's rows for Pokémon N. a
//WITHOUT ROWID table's index also holds the primary key, so those rows come
//out sorted by card_id. then each card is found by its primary key.
//ORDER BY p.card_id, NOT c.card_id (found in C2): both name the same value,
//but only p.card_id is the order the index already gives; with c.card_id the
//planner walks every owned card of the collection to avoid a sort.
//"AS cardId" names the column as the contract does, so rows need no mapping.
export const OWNED_BY_DEX = `
  SELECT c.card_id AS cardId, c.quantity
  FROM owned_card_pokemon AS p
  JOIN owned_cards AS c
    ON c.collection_id = p.collection_id AND c.card_id = p.card_id
  WHERE p.collection_id = ?1 AND p.dex_number = ?2
  ORDER BY p.card_id`;

export async function listOwnedByDex(
  db: D1Database,
  collectionId: number,
  dex: number,
): Promise<OwnedCardQuantity[]> {
  const { results } = await db
    .prepare(OWNED_BY_DEX)
    .bind(collectionId, dex)
    .all<OwnedCardQuantity>();
  return results;
}

//the whole collection

//GET /v1/collection/summary: one row per set the collection owns cards of.
//GROUP BY set_id gathers the collection's cards into one group per set, and
//each aggregate turns a group into one value:
//- COUNT(*): how many rows (distinct cards, the primary key guarantees it);
//- SUM(quantity): how many copies;
//- MAX(set_name), MAX(set_total): every row of a set carries the same name
//  and total (copied from the card when it was marked), so any row's value
//  would do. a column that is not grouped must still be aggregated: standard
//  SQL refuses it otherwise, and SQLite would silently take it from an
//  arbitrary row. MAX makes the choice explicit and deterministic, and for
//  set_total it is also the right one: if the TCG API's total for a set grew
//  after some of its cards were marked, the largest is the newest.
//
//the plan: the collection's rows through the primary key (collection_id is
//its first column), then a temporary B-tree to group and sort by set_id.
//cost: about 2 rows read per owned card (10,000 for a 5,000-card collection),
//measured. an index on (collection_id, set_id) would remove the temporary
//B-tree and halve that, at one more written row per new card: not created
//revisit when the app's real use of this route is known.
export const SUMMARY_BY_SET = `
  SELECT set_id AS setId,
         MAX(set_name) AS setName,
         COUNT(*) AS owned,
         MAX(set_total) AS total,
         SUM(quantity) AS copies
  FROM owned_cards
  WHERE collection_id = ?1
  GROUP BY set_id
  ORDER BY set_id`;

export async function getSummary(
  db: D1Database,
  collectionId: number,
): Promise<SummaryResponse> {
  const { results } = await db.prepare(SUMMARY_BY_SET).bind(collectionId).all<{
    setId: string;
    setName: string;
    owned: number;
    total: number;
    copies: number;
  }>();

  //the totals are sums over the sets: no second query. a collection with no
  //cards has no groups, so both sums start at 0
  let cards = 0;
  let copies = 0;
  for (const set of results) {
    cards += set.owned;
    copies += set.copies;
  }
  return {
    cards,
    copies,
    sets: results.map(({ setId, setName, owned, total }) => ({
      setId,
      setName,
      owned,
      total,
    })),
  };
}

//DELETE /v1/collection: one statement deletes everything. the collection's
//row goes; owned_cards' foreign key is ON DELETE CASCADE, so its cards go in
//the same statement; owned_card_pokemon's foreign key to owned_cards is
//ON DELETE CASCADE too, so their Pokémon rows go with them. the token's hash
//goes with the row, so the token stops working at once.
//cost, measured: about 2 rows written per owned card (10,001 for a
//5,000-card collection: 10% of the free plan's daily writes in one request).
export const DELETE_COLLECTION = "DELETE FROM collections WHERE id = ?1";

export async function deleteCollection(
  db: D1Database,
  collectionId: number,
): Promise<void> {
  await db.prepare(DELETE_COLLECTION).bind(collectionId).run();
}

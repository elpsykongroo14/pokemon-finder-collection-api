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

//whether the collection still exists: 1 row read, through the primary key.
//used after a failed write, to tell "the collection was deleted meanwhile"
//from a real error (src/cards.ts)
export const COLLECTION_EXISTS =
  "SELECT 1 AS found FROM collections WHERE id = ?1";

export async function collectionExists(
  db: D1Database,
  collectionId: number,
): Promise<boolean> {
  const row = await db.prepare(COLLECTION_EXISTS).bind(collectionId).first();
  return row !== null;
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

//2) the card's set in owned_sets (decision D-C17): +1 owned if the card is
//NEW, and copies changed by the difference between the new quantity and the
//card's current one (0 if it has none yet). like the counter above, it runs
//BEFORE the card's upsert: both subqueries must see the card as it was.
//- no row for the set yet: the collection owns no card of it, so this card
//  is new, and the INSERT adds the set with owned 1 and copies = quantity.
//- a row already: ON CONFLICT turns the INSERT into an UPDATE of that row.
//  in DO UPDATE SET, a bare column name ("owned") is the existing row's
//  value, "excluded.x" the value the INSERT tried to add.
//  "coalesce(x, 0)": a subquery that finds no row gives NULL, and NULL in
//  arithmetic gives NULL; coalesce turns it into 0.
//set_name follows the latest write; set_total keeps the largest seen, as the
//summary's MAX() did: if the TCG API's total for a set grows, the newest is
//the largest. cost: 1 row written, every time (an UPDATE writes its row
//even when no value changes), and 1 or 2 rows read.
export const UPSERT_SET_FOR_CARD = `
  INSERT INTO owned_sets
    (collection_id, set_id, set_name, set_total, owned, copies)
  VALUES (?1, ?4, ?5, ?6, 1, ?3)
  ON CONFLICT (collection_id, set_id) DO UPDATE SET
    set_name = excluded.set_name,
    set_total = max(set_total, excluded.set_total),
    owned = owned + (NOT EXISTS (
      SELECT 1 FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
    )),
    copies = copies + ?3 - coalesce((
      SELECT quantity FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
    ), 0)`;

//3) the card itself: an "upsert" (update or insert). INSERT tries to add the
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

//4) the card's Pokémon rows that are NOT in the new list. with an unchanged
//list (the usual case: only the quantity changed) nothing is deleted, so
//nothing is rewritten. the list always has three slots: unused slots are
//0, a dex number no row can have (CHECK dex_number >= 1). never NULL:
//"x NOT IN (25, NULL)" is NULL, not true, for every x but 25, so a NULL in
//the list would silently delete nothing.
export const DELETE_STALE_POKEMON = `
  DELETE FROM owned_card_pokemon
  WHERE collection_id = ?1 AND card_id = ?2 AND dex_number NOT IN (?3, ?4, ?5)`;

//5) one per dex number in the new list: add it unless it is already there.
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
      .prepare(UPSERT_SET_FOR_CARD)
      .bind(
        collectionId,
        cardId,
        card.quantity,
        card.setId,
        card.setName,
        card.setTotal,
      ),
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

//2) the card's set in owned_sets: -1 owned, and its quantity off copies.
//   the set is found through the card's own row (its stored set_id): for a
//   card that is not owned the subquery gives NULL, "set_id = NULL" is never
//   true, and nothing is written, as in 1).
export const DECREMENT_SET_FOR_REMOVAL = `
  UPDATE owned_sets
  SET owned = owned - 1,
      copies = copies - (
        SELECT quantity FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
      )
  WHERE collection_id = ?1
    AND set_id = (
      SELECT set_id FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
    )`;

//3) that set's row, if it has just been emptied (the card was the last of its
//   set the collection owned): a row exists only while it counts something.
//   writes nothing unless owned reached 0.
export const DELETE_EMPTIED_SET = `
  DELETE FROM owned_sets
  WHERE collection_id = ?1
    AND set_id = (
      SELECT set_id FROM owned_cards WHERE collection_id = ?1 AND card_id = ?2
    )
    AND owned = 0`;

//4) the card. its Pokémon rows go with it: owned_card_pokemon's foreign key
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
    db.prepare(DECREMENT_SET_FOR_REMOVAL).bind(collectionId, cardId),
    db.prepare(DELETE_EMPTIED_SET).bind(collectionId, cardId),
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

//GET /v1/collection/summary: the collection's rows of owned_sets, one per
//set it owns cards of, in set id order (decision D-C17).
//
//the plan: one range of the primary key (collection_id, set_id). the rows
//come out already sorted by set_id, so there is no sort step.
//cost: about 1 row read per set the collection owns cards of. there are 177
//sets in the whole TCG data (2026-12), so it can never be much more, whatever
//the number of cards: before this table, the same answer read 2 rows per
//owned card (10,000 for a 5,000-card collection).
//"AS" names the columns as the contract does.
export const SUMMARY_BY_SET = `
  SELECT set_id AS setId,
         set_name AS setName,
         owned,
         set_total AS total,
         copies
  FROM owned_sets
  WHERE collection_id = ?1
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

//the drift check: every (collection, set) where owned_sets disagrees with
//owned_cards, the source of truth. an empty result means the invariant of
//migration 0003 holds. the first half recomputes the summary the slow way
//(the query this table replaced) and compares; the second finds rows of
//owned_sets with no card behind them. "IS NOT" compares NULLs as values
//(NULL IS NOT 3 is true), where "<>" would give NULL and hide a missing row.
//it reads every owned card: for tests and an occasional check, never for a
//request.
export const OWNED_SETS_DRIFT = `
  SELECT 'wrong' AS problem, truth.collection_id, truth.set_id
  FROM (
    SELECT collection_id, set_id, COUNT(*) AS owned, SUM(quantity) AS copies
    FROM owned_cards
    GROUP BY collection_id, set_id
  ) AS truth
  LEFT JOIN owned_sets AS s
    ON s.collection_id = truth.collection_id AND s.set_id = truth.set_id
  WHERE s.owned IS NOT truth.owned OR s.copies IS NOT truth.copies
  UNION ALL
  SELECT 'extra' AS problem, s.collection_id, s.set_id
  FROM owned_sets AS s
  WHERE NOT EXISTS (
    SELECT 1 FROM owned_cards AS c
    WHERE c.collection_id = s.collection_id AND c.set_id = s.set_id
  )`;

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

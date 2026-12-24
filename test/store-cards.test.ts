//tests for the owned-card part of src/store.ts and for migration 0002,
//against the real local D1 (empty and freshly migrated before every test).
//
//besides what the statements store, these tests pin what they cost: the rows
//D1 reports reading and writing, which are daily budgets on the free plan.
//if a change makes "mark owned" or "change the quantity" more expensive, a
//test here goes red and the change has to be a decision, not an accident.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PutCardRequest } from "../src/contract";
import {
  CARD_STATE,
  DELETE_STALE_POKEMON,
  TOUCH_COLLECTION_FOR_CARD,
  getCardState,
  insertCollection,
  putCard,
  putCardStatements,
} from "../src/store";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock
const HASH = "a".repeat(64);

//Pikachu, Base Set: one Pokémon
const PIKACHU: PutCardRequest = {
  quantity: 1,
  setId: "base1",
  setName: "Base",
  setTotal: 102,
  dexNumbers: [25],
};

//runs the statements that store `card`, as one batch, and returns the rows
//read and written in total
async function put(
  collectionId: number,
  cardId: string,
  card: PutCardRequest,
  now = NOW,
) {
  const results = await env.DB.batch(
    putCardStatements(env.DB, collectionId, cardId, card, now),
  );
  return {
    read: results.reduce((sum, r) => sum + r.meta.rows_read, 0),
    written: results.reduce((sum, r) => sum + r.meta.rows_written, 0),
  };
}

async function collectionRow(id: number) {
  return env.DB.prepare(
    "SELECT card_count, created_at, updated_at FROM collections WHERE id = ?",
  )
    .bind(id)
    .first<{ card_count: number; created_at: number; updated_at: number }>();
}

async function ownedCards(collectionId: number) {
  const { results } = await env.DB.prepare(
    `SELECT card_id, quantity, set_id, set_name, set_total, added_at
     FROM owned_cards WHERE collection_id = ? ORDER BY card_id`,
  )
    .bind(collectionId)
    .all();
  return results;
}

async function dexNumbers(collectionId: number, cardId: string) {
  const { results } = await env.DB.prepare(
    `SELECT dex_number FROM owned_card_pokemon
     WHERE collection_id = ? AND card_id = ? ORDER BY dex_number`,
  )
    .bind(collectionId, cardId)
    .all<{ dex_number: number }>();
  return results.map((row) => row.dex_number);
}

async function plan(sql: string, ...params: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((step) => step.detail);
}

describe("migration 0002: collections.card_count", () => {
  it("starts at 0 for a new collection (the column's DEFAULT)", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    expect((await collectionRow(id))?.card_count).toBe(0);
  });

  it("refuses a negative count", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    await expect(
      env.DB.prepare("UPDATE collections SET card_count = -1 WHERE id = ?")
        .bind(id)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("refuses a count that is not an integer (STRICT table)", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    await expect(
      env.DB.prepare("UPDATE collections SET card_count = 'many' WHERE id = ?")
        .bind(id)
        .run(),
    ).rejects.toThrow(/cannot store TEXT value in INTEGER column/);
  });
});

describe("putCard: what it stores", () => {
  it("stores a new card, its Pokémon, and counts it", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    await putCard(env.DB, id, "base1-58", PIKACHU, NOW + 1);

    expect(await ownedCards(id)).toEqual([
      {
        card_id: "base1-58",
        quantity: 1,
        set_id: "base1",
        set_name: "Base",
        set_total: 102,
        added_at: NOW + 1,
      },
    ]);
    expect(await dexNumbers(id, "base1-58")).toEqual([25]);
    expect(await collectionRow(id)).toEqual({
      card_count: 1,
      created_at: NOW,
      updated_at: NOW + 1,
    });
  });

  it("replaces an owned card's quantity, keeps added_at, and does not count it twice", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW + 1);

    await putCard(env.DB, id, "base1-58", { ...PIKACHU, quantity: 3 }, NOW + 2);

    const [card] = await ownedCards(id);
    expect(card?.quantity).toBe(3);
    expect(card?.added_at).toBe(NOW + 1);
    expect(await collectionRow(id)).toMatchObject({
      card_count: 1,
      updated_at: NOW + 2,
    });
  });

  it("replaces the Pokémon list exactly: adds the new ones, removes the old ones", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "sm9-33", { ...PIKACHU, dexNumbers: [25] }, NOW);

    await putCard(
      env.DB,
      id,
      "sm9-33",
      { ...PIKACHU, dexNumbers: [25, 644] },
      NOW,
    );
    expect(await dexNumbers(id, "sm9-33")).toEqual([25, 644]);

    await putCard(env.DB, id, "sm9-33", { ...PIKACHU, dexNumbers: [644] }, NOW);
    expect(await dexNumbers(id, "sm9-33")).toEqual([644]);

    await putCard(env.DB, id, "sm9-33", { ...PIKACHU, dexNumbers: [] }, NOW);
    expect(await dexNumbers(id, "sm9-33")).toEqual([]);
  });

  it("never touches another card or another collection", async () => {
    const mine = await insertCollection(env.DB, HASH, NOW);
    const theirs = await insertCollection(env.DB, "b".repeat(64), NOW);
    await putCard(env.DB, theirs, "base1-58", PIKACHU, NOW);
    await putCard(
      env.DB,
      mine,
      "base1-60",
      { ...PIKACHU, dexNumbers: [25] },
      NOW,
    );

    await putCard(
      env.DB,
      mine,
      "base1-58",
      { ...PIKACHU, dexNumbers: [] },
      NOW,
    );

    expect(await dexNumbers(theirs, "base1-58")).toEqual([25]);
    expect(await dexNumbers(mine, "base1-60")).toEqual([25]);
    expect((await collectionRow(theirs))?.card_count).toBe(1);
    expect((await collectionRow(mine))?.card_count).toBe(2);
  });

  it("never moves updated_at backwards, even with a clock behind the row's", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    //a Worker whose clock is 5 ms behind the one that created the row
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW - 5);

    expect((await collectionRow(id))?.updated_at).toBe(NOW);
  });

  it("keeps card_count equal to the number of owned cards over many writes", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    //40 writes over 15 different cards, most cards written several times
    for (let i = 0; i < 40; i++) {
      const cardId = `base1-${(i * 7) % 15}`;
      await putCard(
        env.DB,
        id,
        cardId,
        { ...PIKACHU, quantity: (i % 99) + 1 },
        NOW,
      );
    }

    const { n } = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM owned_cards WHERE collection_id = ?",
    )
      .bind(id)
      .first<{ n: number }>()) ?? { n: -1 };
    expect(n).toBe(15);
    expect((await collectionRow(id))?.card_count).toBe(15);
  });
});

describe("putCard: atomicity", () => {
  it("changes nothing at all when one statement of the batch fails", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    //dex number 0 passes no validator: sent straight to the store, the
    //database's CHECK refuses the LAST statement of the batch
    const broken = { ...PIKACHU, dexNumbers: [25, 0] };

    await expect(
      putCard(env.DB, id, "base1-58", broken, NOW + 1),
    ).rejects.toThrow(/CHECK constraint failed/);

    //the statements before it ran, then were rolled back with it
    expect(await ownedCards(id)).toEqual([]);
    expect(await dexNumbers(id, "base1-58")).toEqual([]);
    expect(await collectionRow(id)).toEqual({
      card_count: 0,
      created_at: NOW,
      updated_at: NOW,
    });
  });
});

describe("putCard: what it costs", () => {
  //figures measured on the local D1 (the same engine as production, through
  //the binding's meta). a red test here means a cost changed: decide whether
  //that is acceptable, then update the number and docs/DESIGN.md section 5.

  it("marking a new single-Pokémon card owned writes 5 rows", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    //collections 1 (count and time), owned_sets 1 (migration 0003, D-C17),
    //owned_cards 1, owned_card_pokemon 1 plus its dex index 1
    expect(await put(id, "base1-58", PIKACHU)).toEqual({ read: 4, written: 5 });
  });

  it("a card showing three Pokémon writes 9 rows; one showing none, 3", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    expect(
      await put(id, "sm115-44", {
        ...PIKACHU,
        setId: "sm115",
        dexNumbers: [144, 145, 146],
      }),
    ).toEqual({ read: 4, written: 9 });
    expect(await put(id, "base1-91", { ...PIKACHU, dexNumbers: [] })).toEqual({
      read: 4,
      written: 3,
    });
  });

  it("changing only the quantity writes 3 rows: the Pokémon rows are left alone", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await put(id, "base1-58", PIKACHU);

    //collections 1, owned_sets 1, owned_cards 1. deleting and re-inserting
    //the Pokémon row would add 3 more (measured), on the most frequent edit
    expect(await put(id, "base1-58", { ...PIKACHU, quantity: 2 })).toEqual({
      read: 7,
      written: 3,
    });
  });

  it("sending the same PUT again also writes 3 rows", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await put(id, "base1-58", PIKACHU);

    expect(await put(id, "base1-58", PIKACHU)).toEqual({ read: 7, written: 3 });
  });

  it("reading the state before a write reads 1 row, or 2 when the card is owned", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await put(id, "base1-58", PIKACHU);

    const absent = await env.DB.prepare(CARD_STATE).bind(id, "base1-59").run();
    const owned = await env.DB.prepare(CARD_STATE).bind(id, "base1-58").run();

    expect(absent.meta.rows_read).toBe(1);
    expect(owned.meta.rows_read).toBe(2);
  });

  it("the state's cost does not grow with the collection (no COUNT(*))", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    for (let i = 0; i < 300; i++) await put(id, `base1-${i}`, PIKACHU);

    const state = await env.DB.prepare(CARD_STATE).bind(id, "base1-150").run();

    expect(state.meta.rows_read).toBe(2);
    expect(await getCardState(env.DB, id, "base1-150")).toEqual({
      cardCount: 300,
      owned: true,
    });
  });
});

describe("the owned-card statements' query plans", () => {
  it("finds the state through the two primary keys, never by scanning", async () => {
    expect(await plan(CARD_STATE, 1, "base1-58")).toEqual([
      "SEARCH collections USING INTEGER PRIMARY KEY (rowid=?)",
      "SCALAR SUBQUERY 1",
      "SEARCH owned_cards USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });

  it("updates the collection's row through its primary key", async () => {
    expect(await plan(TOUCH_COLLECTION_FOR_CARD, 1, "base1-58", NOW)).toEqual([
      "SEARCH collections USING INTEGER PRIMARY KEY (rowid=?)",
      "SCALAR SUBQUERY 1",
      "SEARCH owned_cards USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });

  it("finds the card's Pokémon rows to delete through the primary key", async () => {
    expect(await plan(DELETE_STALE_POKEMON, 1, "base1-58", 25, 0, 0)).toEqual([
      "SEARCH owned_card_pokemon USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });
});

describe("DELETE_STALE_POKEMON's unused slots", () => {
  it("are 0, because NULL would make NOT IN delete nothing", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await put(id, "base1-58", PIKACHU); //shows 25

    //the trap, shown on purpose: "25 NOT IN (26, NULL, NULL)" is NULL, not
    //true, so the row for 25 survives although 25 is not in the new list
    const withNull = await env.DB.prepare(DELETE_STALE_POKEMON)
      .bind(id, "base1-58", 26, null, null)
      .run();
    expect(withNull.meta.changes).toBe(0);

    //the same list padded with 0 deletes it, as intended
    const withZero = await env.DB.prepare(DELETE_STALE_POKEMON)
      .bind(id, "base1-58", 26, 0, 0)
      .run();
    expect(withZero.meta.changes).toBe(1);
  });
});

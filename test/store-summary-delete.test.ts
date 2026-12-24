//tests for getSummary and deleteCollection (src/store.ts), against the real
//local D1 (empty and freshly migrated before every test): what they return
//or remove, what they cost, and their query plans.
//tests for getSummary and deleteCollection (src/store.ts), against the real
//local D1 (empty and freshly migrated before every test): what they return
//or remove, what they cost, and their query plans. how owned_sets (the table
//the summary reads) is kept true is tested in test/store-sets.test.ts.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PutCardRequest } from "../src/contract";
import {
  DELETE_COLLECTION,
  SUMMARY_BY_SET,
  deleteCard,
  deleteCollection,
  findCollectionIdByTokenHash,
  getSummary,
  insertCollection,
  putCard,
  putCardStatements,
} from "../src/store";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

//a card of the Base Set; tests change one field at a time
const BASE: PutCardRequest = {
  quantity: 1,
  setId: "base1",
  setName: "Base",
  setTotal: 102,
  dexNumbers: [25],
};
const JUNGLE: PutCardRequest = {
  ...BASE,
  setId: "base2",
  setName: "Jungle",
  setTotal: 64,
};

//marks `count` cards in one go, spread over `sets` sets: batches of a few
//hundred statements, so a large collection is built in a fraction of a second
async function fill(collectionId: number, count: number, sets = 10) {
  let statements: D1PreparedStatement[] = [];
  for (let i = 0; i < count; i++) {
    const setId = `set${i % sets}`;
    statements.push(
      ...putCardStatements(
        env.DB,
        collectionId,
        `${setId}-${i}`,
        { ...BASE, setId, setName: `Set ${i % sets}`, quantity: (i % 3) + 1 },
        NOW,
      ),
    );
    if (statements.length >= 400) {
      await env.DB.batch(statements);
      statements = [];
    }
  }
  if (statements.length > 0) await env.DB.batch(statements);
}

async function count(table: string): Promise<number> {
  //`table` is always a constant written in this file, never input
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{
    n: number;
  }>();
  return row?.n ?? -1;
}

async function plan(sql: string, ...params: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((step) => step.detail);
}

describe("getSummary", () => {
  it("is all zeros, with no sets, for a collection without cards", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);

    expect(await getSummary(env.DB, id)).toEqual({
      cards: 0,
      copies: 0,
      sets: [],
    });
  });

  it("counts distinct cards and copies per set, in set id order", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base2-5", JUNGLE, NOW);
    await putCard(env.DB, id, "base1-58", { ...BASE, quantity: 3 }, NOW);
    await putCard(env.DB, id, "base1-4", BASE, NOW);

    expect(await getSummary(env.DB, id)).toEqual({
      cards: 3, //distinct cards
      copies: 5, //3 + 1 + 1
      sets: [
        { setId: "base1", setName: "Base", owned: 2, total: 102 },
        { setId: "base2", setName: "Jungle", owned: 1, total: 64 },
      ],
    });
  });

  it("follows the cards: a quantity change and an unmark show at once", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", BASE, NOW);
    await putCard(env.DB, id, "base2-5", JUNGLE, NOW);

    await putCard(env.DB, id, "base1-58", { ...BASE, quantity: 4 }, NOW);
    //through the store, as the API does: since migration 0003 the summary
    //reads counters that only the store's writes keep true. a DELETE on
    //owned_cards alone would leave owned_sets behind (see the drift check)
    await deleteCard(env.DB, id, "base2-5", NOW);

    expect(await getSummary(env.DB, id)).toEqual({
      cards: 1,
      copies: 4,
      sets: [{ setId: "base1", setName: "Base", owned: 1, total: 102 }],
    });
  });

  it("takes the largest total, and one name, when a set's cards disagree", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    //marked before and after the TCG API's total for the set grew
    await putCard(env.DB, id, "base1-4", { ...BASE, setTotal: 102 }, NOW);
    await putCard(env.DB, id, "base1-58", { ...BASE, setTotal: 110 }, NOW);

    const { sets } = await getSummary(env.DB, id);
    expect(sets).toEqual([
      { setId: "base1", setName: "Base", owned: 2, total: 110 },
    ]);
  });

  it("counts only this collection's cards", async () => {
    const mine = await insertCollection(env.DB, HASH_A, NOW);
    const theirs = await insertCollection(env.DB, HASH_B, NOW);
    await putCard(env.DB, mine, "base1-58", BASE, NOW);
    await putCard(env.DB, theirs, "base1-4", BASE, NOW);
    await putCard(env.DB, theirs, "base2-5", JUNGLE, NOW);

    expect(await getSummary(env.DB, mine)).toEqual({
      cards: 1,
      copies: 1,
      sets: [{ setId: "base1", setName: "Base", owned: 1, total: 102 }],
    });
  });

  it("reads 1 row per set, whatever the number of cards: 10 for 300 cards in 10 sets", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await fill(id, 300);

    const result = await env.DB.prepare(SUMMARY_BY_SET).bind(id).all();

    //before migration 0003 (D-C17), the same answer read 600 rows
    expect(result.results).toHaveLength(10);
    expect(result.meta.rows_read).toBe(10);
  });

  it("reads the same 10 rows for 3,000 cards in the same 10 sets", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await fill(id, 3000);

    const result = await env.DB.prepare(SUMMARY_BY_SET).bind(id).all();

    expect(result.meta.rows_read).toBe(10);
  });

  it("reads one range of owned_sets' primary key, already in set order: no sort step", async () => {
    expect(await plan(SUMMARY_BY_SET, 1)).toEqual([
      "SEARCH owned_sets USING PRIMARY KEY (collection_id=?)",
    ]);
  });
});

describe("deleteCollection", () => {
  it("removes the collection, its cards and their Pokémon, and nothing of another collection", async () => {
    const doomed = await insertCollection(env.DB, HASH_A, NOW);
    const kept = await insertCollection(env.DB, HASH_B, NOW);
    for (const id of [doomed, kept]) {
      await putCard(env.DB, id, "base1-58", BASE, NOW);
      await putCard(
        env.DB,
        id,
        "sm9-33",
        { ...BASE, dexNumbers: [25, 644] },
        NOW,
      );
    }

    await deleteCollection(env.DB, doomed);

    expect(await count("collections")).toBe(1);
    expect(await count("owned_cards")).toBe(2);
    expect(await count("owned_card_pokemon")).toBe(3);
    expect(await getSummary(env.DB, kept)).toMatchObject({ cards: 2 });
  });

  it("removes the token's hash: the token no longer finds a collection", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);

    await deleteCollection(env.DB, id);

    expect(await findCollectionIdByTokenHash(env.DB, HASH_A)).toBeNull();
  });

  it("writes about 2 rows per owned card: 611 for 300 cards in 10 sets", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await fill(id, 300);

    const result = await env.DB.prepare(DELETE_COLLECTION).bind(id).run();

    //the collection 1; each card 1 and its Pokémon row 1; each set row 1
    //(all cascades)
    expect(result.meta.rows_written).toBe(611);
    expect(await count("owned_sets")).toBe(0);
    expect(await count("owned_card_pokemon")).toBe(0);
  });

  it("finds the collection, then its sets and cards to cascade, through primary keys", async () => {
    expect(await plan(DELETE_COLLECTION, 1)).toEqual([
      "SEARCH collections USING INTEGER PRIMARY KEY (rowid=?)",
      "SEARCH owned_sets USING PRIMARY KEY (collection_id=?)",
      "SEARCH owned_cards USING PRIMARY KEY (collection_id=?)",
    ]);
  });
});

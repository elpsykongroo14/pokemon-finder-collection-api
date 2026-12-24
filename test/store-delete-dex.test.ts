//tests for deleteCard and listOwnedByDex (src/store.ts), against the real
//local D1 (empty and freshly migrated before every test): what they change
//or return, that the counter stays exact, what they cost, and their plans.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PutCardRequest } from "../src/contract";
import {
  DELETE_OWNED_CARD,
  OWNED_BY_DEX,
  TOUCH_COLLECTION_FOR_REMOVAL,
  deleteCard,
  deleteCardStatements,
  insertCollection,
  listOwnedByDex,
  putCard,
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

async function collectionRow(id: number) {
  return env.DB.prepare(
    "SELECT card_count, updated_at FROM collections WHERE id = ?",
  )
    .bind(id)
    .first<{ card_count: number; updated_at: number }>();
}

async function count(sql: string, ...params: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>();
  return row?.n ?? -1;
}

//runs the statements that unmark a card, as one batch, and returns the rows
//read and written in total
async function remove(collectionId: number, cardId: string, now = NOW) {
  const results = await env.DB.batch(
    deleteCardStatements(env.DB, collectionId, cardId, now),
  );
  return {
    read: results.reduce((sum, r) => sum + r.meta.rows_read, 0),
    written: results.reduce((sum, r) => sum + r.meta.rows_written, 0),
  };
}

async function plan(sql: string, ...params: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  return results.map((step) => step.detail);
}

describe("deleteCard: what it changes", () => {
  it("removes the card, its Pokémon rows (cascade), and uncounts it", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW);
    await putCard(
      env.DB,
      id,
      "sm9-33",
      { ...PIKACHU, dexNumbers: [25, 644] },
      NOW,
    );

    await deleteCard(env.DB, id, "sm9-33", NOW + 1);

    expect(await listOwnedByDex(env.DB, id, 25)).toEqual([
      { cardId: "base1-58", quantity: 1 },
    ]);
    expect(await count("SELECT COUNT(*) AS n FROM owned_card_pokemon")).toBe(1);
    expect(await collectionRow(id)).toEqual({
      card_count: 1,
      updated_at: NOW + 1,
    });
  });

  it("changes nothing, not even updated_at, for a card that is not owned", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW);

    await deleteCard(env.DB, id, "base1-4", NOW + 1);

    expect(await collectionRow(id)).toEqual({ card_count: 1, updated_at: NOW });
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM owned_cards WHERE collection_id = ?",
        id,
      ),
    ).toBe(1);
  });

  it("never touches another collection's copy of the same card", async () => {
    const mine = await insertCollection(env.DB, HASH, NOW);
    const theirs = await insertCollection(env.DB, "b".repeat(64), NOW);
    await putCard(env.DB, mine, "base1-58", PIKACHU, NOW);
    await putCard(env.DB, theirs, "base1-58", PIKACHU, NOW);

    await deleteCard(env.DB, mine, "base1-58", NOW);

    expect(await listOwnedByDex(env.DB, theirs, 25)).toEqual([
      { cardId: "base1-58", quantity: 1 },
    ]);
    expect((await collectionRow(theirs))?.card_count).toBe(1);
    expect((await collectionRow(mine))?.card_count).toBe(0);
  });

  it("keeps card_count equal to the number of owned cards over marks and unmarks", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    //a model of what the collection should own, kept by the test itself: an
    //independent answer to compare the database with
    const expected = new Set<string>();
    let realUnmarks = 0;

    //60 operations over 5 cards; every third one unmarks
    for (let i = 0; i < 60; i++) {
      const cardId = `base1-${(i * 7) % 5}`;
      if (i % 3 === 2) {
        if (expected.has(cardId)) realUnmarks++;
        expected.delete(cardId);
        await deleteCard(env.DB, id, cardId, NOW);
      } else {
        expected.add(cardId);
        await putCard(env.DB, id, cardId, PIKACHU, NOW);
      }
    }

    //the test checks its own strength: most unmarks must hit a card that is
    //owned at that moment, or a counter that never decrements would pass
    expect(realUnmarks).toBeGreaterThanOrEqual(10);
    expect((await collectionRow(id))?.card_count).toBe(expected.size);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM owned_cards WHERE collection_id = ?",
        id,
      ),
    ).toBe(expected.size);
  });

  it("refuses to decrement a counter that has drifted to 0 (CHECK card_count >= 0)", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW);
    //simulate a bug elsewhere that left the counter wrong
    await env.DB.prepare("UPDATE collections SET card_count = 0").run();

    await expect(deleteCard(env.DB, id, "base1-58", NOW)).rejects.toThrow(
      /CHECK constraint failed/,
    );
    //and, the batch being atomic, the card is still there
    expect(await listOwnedByDex(env.DB, id, 25)).toHaveLength(1);
  });
});

describe("deleteCard: what it costs", () => {
  //writes are exact. reads are bounded, not exact: a range search in a B-tree
  //reads one extra entry to learn that the range has ended, when a
  //neighbouring entry exists, so the same delete reads 6 rows in an almost
  //empty table and 8 next to other cards (measured, the same at 1,000 cards).

  it("unmarking a single-Pokémon card writes 4 rows, 5 if it was its set's last", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW);
    await putCard(env.DB, id, "base1-4", PIKACHU, NOW);

    //collections 1; owned_sets 1 (the decrement); the card 1; its Pokémon
    //row 1 (removed by the cascade)
    const notLast = await remove(id, "base1-58");
    expect(notLast.written).toBe(4);
    expect(notLast.read).toBeLessThanOrEqual(12);

    //the same, plus the emptied owned_sets row, deleted
    const last = await remove(id, "base1-4");
    expect(last.written).toBe(5);
    expect(last.read).toBeLessThanOrEqual(12);
  });

  it("unmarking a three-Pokémon card, its set's last, writes 7 rows", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(
      env.DB,
      id,
      "sm115-44",
      { ...PIKACHU, setId: "sm115", dexNumbers: [144, 145, 146] },
      NOW,
    );

    const cost = await remove(id, "sm115-44");
    expect(cost.written).toBe(7);
    expect(cost.read).toBeLessThanOrEqual(20);
  });

  it("unmarking a card that is not owned writes nothing and reads 1 row", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);

    expect(await remove(id, "base1-58")).toEqual({ read: 1, written: 0 });
  });
});

describe("listOwnedByDex", () => {
  it("returns the owned cards showing a Pokémon, with quantities, in card id order", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(
      env.DB,
      id,
      "sm9-33",
      { ...PIKACHU, dexNumbers: [25, 644] },
      NOW,
    );
    await putCard(env.DB, id, "base1-58", { ...PIKACHU, quantity: 3 }, NOW);
    await putCard(env.DB, id, "base1-4", { ...PIKACHU, dexNumbers: [6] }, NOW);

    expect(await listOwnedByDex(env.DB, id, 25)).toEqual([
      { cardId: "base1-58", quantity: 3 },
      { cardId: "sm9-33", quantity: 1 },
    ]);
    expect(await listOwnedByDex(env.DB, id, 644)).toEqual([
      { cardId: "sm9-33", quantity: 1 },
    ]);
  });

  it("returns an empty list for a Pokémon the collection owns no card of", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    await putCard(env.DB, id, "base1-58", PIKACHU, NOW);

    expect(await listOwnedByDex(env.DB, id, 151)).toEqual([]);
  });

  it("returns only this collection's cards", async () => {
    const mine = await insertCollection(env.DB, HASH, NOW);
    const theirs = await insertCollection(env.DB, "b".repeat(64), NOW);
    await putCard(env.DB, theirs, "base1-58", PIKACHU, NOW);

    expect(await listOwnedByDex(env.DB, mine, 25)).toEqual([]);
  });

  it("reads about 2 rows per matching card, however large the collection", async () => {
    const id = await insertCollection(env.DB, HASH, NOW);
    //300 cards, 6 of which show Pokémon 25 (every 50th)
    for (let i = 0; i < 300; i++) {
      await putCard(
        env.DB,
        id,
        `base1-${100 + i}`,
        { ...PIKACHU, dexNumbers: [(i % 50) + 1] },
        NOW,
      );
    }

    const result = await env.DB.prepare(OWNED_BY_DEX).bind(id, 1).all();

    expect(result.results).toHaveLength(6);
    expect(result.meta.rows_read).toBe(13);
  });
});

describe("the delete statements' query plans", () => {
  it("checks ownership and updates the collection through primary keys", async () => {
    expect(
      await plan(TOUCH_COLLECTION_FOR_REMOVAL, 1, "base1-58", NOW),
    ).toEqual([
      "SEARCH collections USING INTEGER PRIMARY KEY (rowid=?)",
      "SCALAR SUBQUERY 1",
      "SEARCH owned_cards USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });

  it("finds the card, and its cascaded Pokémon rows, through primary keys", async () => {
    expect(await plan(DELETE_OWNED_CARD, 1, "base1-58")).toEqual([
      "SEARCH owned_cards USING PRIMARY KEY (collection_id=? AND card_id=?)",
      "SEARCH owned_card_pokemon USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });
});

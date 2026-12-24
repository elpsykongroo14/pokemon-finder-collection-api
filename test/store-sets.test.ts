//tests for owned_sets (migration 0003, decision D-C17): the per-set counters
//the summary reads, against the real local D1 (empty and freshly migrated
//before every test, except where a test rebuilds it on purpose).
//
//owned_sets is DERIVED data: everything in it can be recomputed from
//owned_cards. so the strongest test is the comparison with that recomputation:
//OWNED_SETS_DRIFT (src/store.ts) lists every disagreement, and must list none.

import { applyD1Migrations, reset, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PutCardRequest } from "../src/contract";
import {
  OWNED_SETS_DRIFT,
  deleteCard,
  deleteCollection,
  getSummary,
  insertCollection,
  putCard,
} from "../src/store";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const { TEST_MIGRATIONS } = env as typeof env & {
  TEST_MIGRATIONS: D1Migration[];
};

//a card of set `setId`; tests override one field at a time
function card(setId: string, extra: Partial<PutCardRequest> = {}) {
  return {
    quantity: 1,
    setId,
    setName: `Set ${setId}`,
    setTotal: 100,
    dexNumbers: [25],
    ...extra,
  } satisfies PutCardRequest;
}

interface SetRow {
  set_id: string;
  set_name: string;
  set_total: number;
  owned: number;
  copies: number;
}

async function setRows(collectionId: number): Promise<SetRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT set_id, set_name, set_total, owned, copies
     FROM owned_sets WHERE collection_id = ? ORDER BY set_id`,
  )
    .bind(collectionId)
    .all<SetRow>();
  return results;
}

async function drift() {
  const { results } = await env.DB.prepare(OWNED_SETS_DRIFT).all();
  return results;
}

describe("migration 0003: the backfill", () => {
  it("builds owned_sets from the cards a database already holds", async () => {
    //a database as it was before 0003: only 0001 and 0002 applied
    await reset();
    const before = TEST_MIGRATIONS.filter((m) => !m.name.startsWith("0003"));
    expect(before).toHaveLength(TEST_MIGRATIONS.length - 1);
    await applyD1Migrations(env.DB, before);

    //cards written the way the code before 0003 wrote them: no owned_sets
    const insertCard = env.DB.prepare(
      `INSERT INTO owned_cards
         (collection_id, card_id, quantity, set_id, set_name, set_total, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const a = await insertCollection(env.DB, HASH_A, NOW);
    const b = await insertCollection(env.DB, HASH_B, NOW);
    await env.DB.batch([
      insertCard.bind(a, "base1-4", 2, "base1", "Base", 102, NOW),
      insertCard.bind(a, "base1-58", 3, "base1", "Base", 102, NOW),
      insertCard.bind(a, "base2-5", 1, "base2", "Jungle", 64, NOW),
      insertCard.bind(b, "base1-4", 1, "base1", "Base", 102, NOW),
    ]);

    //then 0003, as Wrangler would apply it to that database
    await applyD1Migrations(env.DB, TEST_MIGRATIONS);

    expect(await setRows(a)).toEqual([
      {
        set_id: "base1",
        set_name: "Base",
        set_total: 102,
        owned: 2,
        copies: 5,
      },
      {
        set_id: "base2",
        set_name: "Jungle",
        set_total: 64,
        owned: 1,
        copies: 1,
      },
    ]);
    expect(await setRows(b)).toEqual([
      {
        set_id: "base1",
        set_name: "Base",
        set_total: 102,
        owned: 1,
        copies: 1,
      },
    ]);
    expect(await drift()).toEqual([]);
  });
});

describe("migration 0003: what the database refuses", () => {
  //each test inserts one row that is impossible: a counter bug elsewhere
  //would be stopped by the database instead of being stored
  const insertSet = () =>
    env.DB.prepare(
      `INSERT INTO owned_sets
         (collection_id, set_id, set_name, set_total, owned, copies)
       VALUES (?, 'base1', 'Base', 102, ?, ?)`,
    );

  it.each([
    ["owned below 0", -1, 0],
    ["fewer copies than cards", 3, 2],
    ["more than 99 copies per card", 2, 199],
  ])("refuses %s", async (_label, owned, copies) => {
    const id = await insertCollection(env.DB, HASH_A, NOW);

    await expect(insertSet().bind(id, owned, copies).run()).rejects.toThrow(
      /CHECK constraint failed/,
    );
  });

  it("refuses a count that is not an integer (STRICT table)", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);

    await expect(insertSet().bind(id, 1, "one").run()).rejects.toThrow(
      /cannot store TEXT value in INTEGER column/,
    );
  });

  it("refuses a row for a collection that does not exist (foreign key)", async () => {
    await expect(insertSet().bind(999, 1, 1).run()).rejects.toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });
});

describe("putCard and deleteCard keep owned_sets true", () => {
  it("adds a set's row with its first card", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);

    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 3 }), NOW);

    expect(await setRows(id)).toEqual([
      {
        set_id: "base1",
        set_name: "Set base1",
        set_total: 100,
        owned: 1,
        copies: 3,
      },
    ]);
  });

  it("counts a second card of the same set in the same row", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 3 }), NOW);

    await putCard(env.DB, id, "base1-4", card("base1", { quantity: 2 }), NOW);

    expect(await setRows(id)).toMatchObject([{ owned: 2, copies: 5 }]);
  });

  it("follows a quantity change, up and down, without counting the card twice", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 3 }), NOW);

    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 7 }), NOW);
    expect(await setRows(id)).toMatchObject([{ owned: 1, copies: 7 }]);

    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 1 }), NOW);
    expect(await setRows(id)).toMatchObject([{ owned: 1, copies: 1 }]);
  });

  it("changes nothing when the same PUT is sent again (idempotent)", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 2 }), NOW);
    const once = await setRows(id);

    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 2 }), NOW);

    expect(await setRows(id)).toEqual(once);
  });

  it("keeps the largest total, and the latest name", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    const base = (setName: string, setTotal: number) =>
      card("base1", { setName, setTotal });

    await putCard(env.DB, id, "base1-4", base("Base", 102), NOW);
    await putCard(env.DB, id, "base1-58", base("Base Set", 110), NOW);
    await putCard(env.DB, id, "base1-7", base("Base Set", 102), NOW);

    expect(await setRows(id)).toMatchObject([
      { set_name: "Base Set", set_total: 110 },
    ]);
  });

  it("decrements on an unmark, and deletes the row with the set's last card", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 3 }), NOW);
    await putCard(env.DB, id, "base1-4", card("base1", { quantity: 2 }), NOW);

    await deleteCard(env.DB, id, "base1-58", NOW);
    expect(await setRows(id)).toMatchObject([{ owned: 1, copies: 2 }]);

    await deleteCard(env.DB, id, "base1-4", NOW);
    expect(await setRows(id)).toEqual([]);
  });

  it("writes nothing to owned_sets when unmarking a card that is not owned", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1"), NOW);
    const before = await setRows(id);

    await deleteCard(env.DB, id, "base1-4", NOW); //same set, never owned
    await deleteCard(env.DB, id, "base2-5", NOW); //another set entirely

    expect(await setRows(id)).toEqual(before);
  });

  it("never touches another collection's row for the same set", async () => {
    const mine = await insertCollection(env.DB, HASH_A, NOW);
    const theirs = await insertCollection(env.DB, HASH_B, NOW);
    await putCard(env.DB, mine, "base1-58", card("base1"), NOW);
    await putCard(env.DB, theirs, "base1-58", card("base1"), NOW);

    await deleteCard(env.DB, mine, "base1-58", NOW);

    expect(await setRows(mine)).toEqual([]);
    expect(await setRows(theirs)).toMatchObject([{ owned: 1, copies: 1 }]);
  });

  it("goes with its collection (ON DELETE CASCADE)", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1"), NOW);
    await putCard(env.DB, id, "base2-5", card("base2"), NOW);

    await deleteCollection(env.DB, id);

    expect(await setRows(id)).toEqual([]);
  });

  it("refuses an unmark that would break a CHECK, and the whole batch with it", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 2 }), NOW);
    await putCard(env.DB, id, "base1-4", card("base1", { quantity: 1 }), NOW);
    //simulate a bug elsewhere: copies lower than it should be (3)
    await env.DB.prepare("UPDATE owned_sets SET copies = 2").run();

    //removing base1-58 (2 copies) would leave owned 1, copies 0: refused
    await expect(deleteCard(env.DB, id, "base1-58", NOW)).rejects.toThrow(
      /CHECK constraint failed/,
    );
    //atomic: the card and the collection's counter are untouched too
    const summary = await getSummary(env.DB, id);
    expect(summary.cards).toBe(2);
    expect(
      await env.DB.prepare("SELECT card_count FROM collections").first(
        "card_count",
      ),
    ).toBe(2);
  });
});

describe("the invariant, over many operations (model-based test)", () => {
  it("owned_sets always equals the recomputation from owned_cards", async () => {
    const a = await insertCollection(env.DB, HASH_A, NOW);
    const b = await insertCollection(env.DB, HASH_B, NOW);
    //the test's own model: per collection, card id -> quantity
    const model = new Map<number, Map<string, number>>([
      [a, new Map()],
      [b, new Map()],
    ]);
    //what the run did, to check the test's own strength at the end
    const seen = { newCards: 0, quantityChanges: 0, unmarks: 0, emptied: 0 };

    //a small pseudo-random generator with a fixed seed: the same "random"
    //sequence on every run, so a failure can always be reproduced. it is
    //Park and Miller's "minimal standard" (seed * 48271 mod 2^31 - 1); the
    //product stays below 2^53, so JavaScript numbers compute it exactly
    let seed = 42;
    const next = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };

    for (let step = 0; step < 300; step++) {
      const id = next(2) === 0 ? a : b;
      const owned = model.get(id) ?? new Map<string, number>();
      //3 sets of 2 cards: small, so cards are often re-marked and changed,
      //and sets often emptied (measured: 22 times in this run)
      const setId = `s${next(3)}`;
      const cardId = `${setId}-${next(2)}`;

      if (next(3) === 0) {
        if (owned.has(cardId)) {
          seen.unmarks++;
          owned.delete(cardId);
          const left = [...owned.keys()].some((c) => c.startsWith(`${setId}-`));
          if (!left) seen.emptied++;
        }
        await deleteCard(env.DB, id, cardId, NOW);
      } else {
        const quantity = next(5) + 1;
        if (!owned.has(cardId)) seen.newCards++;
        else if (owned.get(cardId) !== quantity) seen.quantityChanges++;
        owned.set(cardId, quantity);
        await putCard(env.DB, id, cardId, card(setId, { quantity }), NOW);
      }

      //after EVERY operation: no disagreement anywhere in the database
      expect(await drift(), `after step ${step}`).toEqual([]);
    }

    //and the summary the API returns agrees with the model
    for (const [id, owned] of model) {
      const summary = await getSummary(env.DB, id);
      expect(summary.cards).toBe(owned.size);
      expect(summary.copies).toBe(
        [...owned.values()].reduce((x, y) => x + y, 0),
      );
    }

    //the test checks its own strength: a run that never emptied a set or
    //changed a quantity would let a broken DELETE_EMPTIED_SET or copies
    //formula pass
    expect(seen.newCards).toBeGreaterThanOrEqual(20);
    expect(seen.quantityChanges).toBeGreaterThanOrEqual(20);
    expect(seen.unmarks).toBeGreaterThanOrEqual(20);
    expect(seen.emptied).toBeGreaterThanOrEqual(10);
  });
});

describe("OWNED_SETS_DRIFT: the check itself", () => {
  //a check that never fires protects nothing: each test breaks the data in
  //one way and expects the check to report it

  it("reports a row whose counters disagree with the cards", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1", { quantity: 2 }), NOW);
    await env.DB.prepare("UPDATE owned_sets SET copies = 3").run();

    expect(await drift()).toEqual([
      { problem: "wrong", collection_id: id, set_id: "base1" },
    ]);
  });

  it("reports a missing row: cards deleted or added around the store", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1"), NOW);
    await env.DB.prepare("DELETE FROM owned_sets").run();

    expect(await drift()).toEqual([
      { problem: "wrong", collection_id: id, set_id: "base1" },
    ]);
  });

  it("reports a row with no card behind it", async () => {
    const id = await insertCollection(env.DB, HASH_A, NOW);
    await putCard(env.DB, id, "base1-58", card("base1"), NOW);
    await env.DB.prepare("DELETE FROM owned_cards").run();

    expect(await drift()).toEqual([
      { problem: "extra", collection_id: id, set_id: "base1" },
    ]);
  });
});

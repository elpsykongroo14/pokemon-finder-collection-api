//tests for the schema itself (migrations/), against the real local D1.
//
//they check the rules the database enforces on its own, whatever code sends
//the write: keys, constraints, cascades, and the index that keeps the most
//frequent read cheap. if a later migration weakens one of them, a test here
//goes red. every test starts from an empty database (test/apply-migrations.ts).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

//the query GET /v1/collection/cards?dex=N will run
const OWNED_BY_DEX = `
  SELECT c.card_id, c.quantity
  FROM owned_card_pokemon AS p
  JOIN owned_cards AS c
    ON c.collection_id = p.collection_id AND c.card_id = p.card_id
  WHERE p.collection_id = ? AND p.dex_number = ?
  ORDER BY p.card_id`;

async function createCollection(tokenHash: string = HASH_A): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, ?, ?) RETURNING id",
  )
    .bind(tokenHash, NOW, NOW)
    .first<{ id: number }>();
  if (row === null) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

//'quantity: unknown': the tests must be able to send what the API never
//would (null, text, decimals) to see the database refuse it by itself
function addCard(collectionId: number, cardId: string, quantity: unknown = 1) {
  return env.DB.prepare(
    `INSERT INTO owned_cards
       (collection_id, card_id, quantity, set_id, set_name, set_total, added_at)
     VALUES (?, ?, ?, 'base1', 'Base', 102, ?)`,
  )
    .bind(collectionId, cardId, quantity, NOW)
    .run();
}

function addPokemon(collectionId: number, cardId: string, dexNumber: number) {
  return env.DB.prepare(
    "INSERT INTO owned_card_pokemon (collection_id, card_id, dex_number) VALUES (?, ?, ?)",
  )
    .bind(collectionId, cardId, dexNumber)
    .run();
}

async function count(table: string): Promise<number> {
  //`table` is always a constant written in this file, never input: table
  //names cannot be bound as parameters, only values can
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

describe("the schema built by the migrations", () => {
  it("has three STRICT tables, the two with composite keys WITHOUT ROWID", async () => {
    const { results } = await env.DB.prepare("PRAGMA table_list").all<{
      name: string;
      strict: number;
      wr: number;
    }>();
    const ours = results
      .filter((t) =>
        ["collections", "owned_cards", "owned_card_pokemon"].includes(t.name),
      )
      .map(({ name, strict, wr }) => ({ name, strict, wr }))
      .sort((a, b) => a.name.localeCompare(b.name));

    expect(ours).toEqual([
      { name: "collections", strict: 1, wr: 0 },
      { name: "owned_card_pokemon", strict: 1, wr: 1 },
      { name: "owned_cards", strict: 1, wr: 1 },
    ]);
  });
});

describe("collections", () => {
  it("assigns ids itself and returns them through RETURNING", async () => {
    expect(await createCollection(HASH_A)).toBe(1);
    expect(await createCollection(HASH_B)).toBe(2);
  });

  it("refuses two collections with the same token hash", async () => {
    await createCollection(HASH_A);
    await expect(createCollection(HASH_A)).rejects.toThrow(
      "UNIQUE constraint failed: collections.token_hash",
    );
  });

  it.each([
    ["uppercase hex", "A".repeat(64)],
    ["63 characters", "a".repeat(63)],
    ["65 characters", "a".repeat(65)],
    ["a non-hex character", "g".repeat(64)],
  ])("refuses a token hash with %s", async (_label, tokenHash) => {
    await expect(createCollection(tokenHash)).rejects.toThrow(
      "CHECK constraint failed: length(token_hash) = 64",
    );
  });
});

describe("owned_cards", () => {
  it("refuses the same card twice in one collection", async () => {
    const id = await createCollection();
    await addCard(id, "base1-58");
    await expect(addCard(id, "base1-58")).rejects.toThrow(
      "UNIQUE constraint failed: owned_cards.collection_id, owned_cards.card_id",
    );
  });

  it("lets two collections own the same card", async () => {
    await addCard(await createCollection(HASH_A), "base1-58");
    await addCard(await createCollection(HASH_B), "base1-58");
    expect(await count("owned_cards")).toBe(2);
  });

  it.each([0, 100, -1])("refuses quantity %d", async (quantity) => {
    const id = await createCollection();
    await expect(addCard(id, "base1-58", quantity)).rejects.toThrow(
      "CHECK constraint failed: quantity BETWEEN 1 AND 99",
    );
  });

  it("accepts the bounds 1 and 99", async () => {
    const id = await createCollection();
    await addCard(id, "base1-58", 1);
    await addCard(id, "base1-4", 99);
    expect(await count("owned_cards")).toBe(2);
  });

  it("refuses a missing quantity (a CHECK alone would let NULL through)", async () => {
    const id = await createCollection();
    await expect(addCard(id, "base1-58", null)).rejects.toThrow(
      "NOT NULL constraint failed: owned_cards.quantity",
    );
  });

  it.each([
    ["text", "lots", "TEXT"],
    ["a decimal", 2.5, "REAL"],
  ])("refuses %s as a quantity (STRICT)", async (_label, quantity, type) => {
    const id = await createCollection();
    await expect(addCard(id, "base1-58", quantity)).rejects.toThrow(
      `cannot store ${type} value in INTEGER column owned_cards.quantity`,
    );
  });

  it("refuses a card for a collection that does not exist", async () => {
    await expect(addCard(999, "base1-58")).rejects.toThrow(
      "FOREIGN KEY constraint failed",
    );
  });
});

describe("owned_card_pokemon", () => {
  it("refuses a Pokémon for a card the collection does not own", async () => {
    const id = await createCollection();
    await expect(addPokemon(id, "base1-58", 25)).rejects.toThrow(
      "FOREIGN KEY constraint failed",
    );
  });

  it("refuses dex number 0", async () => {
    const id = await createCollection();
    await addCard(id, "base1-58");
    await expect(addPokemon(id, "base1-58", 0)).rejects.toThrow(
      "CHECK constraint failed: dex_number BETWEEN 1 AND 9999",
    );
  });

  it("finds a card that shows two Pokémon from either of them", async () => {
    const id = await createCollection();
    await addCard(id, "base1-58", 2);
    await addCard(id, "sm9-33");
    await addPokemon(id, "base1-58", 25);
    await addPokemon(id, "sm9-33", 25);
    await addPokemon(id, "sm9-33", 644);

    const pikachu = await env.DB.prepare(OWNED_BY_DEX).bind(id, 25).all();
    const zekrom = await env.DB.prepare(OWNED_BY_DEX).bind(id, 644).all();

    expect(pikachu.results).toEqual([
      { card_id: "base1-58", quantity: 2 },
      { card_id: "sm9-33", quantity: 1 },
    ]);
    expect(zekrom.results).toEqual([{ card_id: "sm9-33", quantity: 1 }]);
  });
});

describe("deleting", () => {
  it("unmarking a card removes the Pokémon rows it had, and nothing else", async () => {
    const id = await createCollection();
    await addCard(id, "base1-58");
    await addCard(id, "sm9-33");
    await addPokemon(id, "base1-58", 25);
    await addPokemon(id, "sm9-33", 25);
    await addPokemon(id, "sm9-33", 644);

    await env.DB.prepare(
      "DELETE FROM owned_cards WHERE collection_id = ? AND card_id = ?",
    )
      .bind(id, "sm9-33")
      .run();

    expect(await count("owned_cards")).toBe(1);
    expect(await count("owned_card_pokemon")).toBe(1);
  });

  it("deleting a collection removes its cards and their Pokémon, and no other collection's", async () => {
    const doomed = await createCollection(HASH_A);
    const kept = await createCollection(HASH_B);
    for (const id of [doomed, kept]) {
      await addCard(id, "base1-58");
      await addPokemon(id, "base1-58", 25);
    }

    await env.DB.prepare("DELETE FROM collections WHERE id = ?")
      .bind(doomed)
      .run();

    expect(await count("collections")).toBe(1);
    expect(await count("owned_cards")).toBe(1);
    expect(await count("owned_card_pokemon")).toBe(1);
    const left = await env.DB.prepare(
      "SELECT collection_id FROM owned_cards",
    ).first<{ collection_id: number }>();
    expect(left?.collection_id).toBe(kept);
  });
});

//guard tests: the indexes exist for these queries. if a migration drops or
//changes one, the query still works but silently reads every row instead.
describe("query plans", () => {
  it("finds a collection by token hash through its UNIQUE index", async () => {
    expect(
      await plan("SELECT id FROM collections WHERE token_hash = ?", HASH_A),
    ).toEqual([
      "SEARCH collections USING COVERING INDEX sqlite_autoindex_collections_1 (token_hash=?)",
    ]);
  });

  it("finds owned cards by Pokémon through the dex index, then the cards by primary key", async () => {
    expect(await plan(OWNED_BY_DEX, 1, 25)).toEqual([
      "SEARCH p USING COVERING INDEX owned_card_pokemon_by_dex (collection_id=? AND dex_number=?)",
      "SEARCH c USING PRIMARY KEY (collection_id=? AND card_id=?)",
    ]);
  });
});

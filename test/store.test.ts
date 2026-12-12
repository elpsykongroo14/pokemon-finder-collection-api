//tests for src/store.ts, the data access layer, against the real local D1
//(empty and freshly migrated before every test: test/apply-migrations.ts).
//
//besides what each function returns, these tests check what each query
//costs: its query plan and the rows D1 reports reading. on the free plan
//rows read are a daily budget, and the token lookup runs on every request.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  FIND_COLLECTION_BY_TOKEN_HASH,
  INSERT_COLLECTION,
  findCollectionIdByTokenHash,
  insertCollection,
} from "../src/store";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("findCollectionIdByTokenHash", () => {
  it("returns the id of the collection with that hash", async () => {
    await insertCollection(env.DB, HASH_A, 1);
    const id = await insertCollection(env.DB, HASH_B, 1);

    expect(await findCollectionIdByTokenHash(env.DB, HASH_B)).toBe(id);
  });

  it("returns null when no collection has that hash", async () => {
    await insertCollection(env.DB, HASH_A, 1);

    expect(await findCollectionIdByTokenHash(env.DB, HASH_B)).toBeNull();
  });

  it("treats the hash as a value, never as SQL", async () => {
    //if the hash were pasted into the SQL text, this would match every row
    await insertCollection(env.DB, HASH_A, 1);

    expect(await findCollectionIdByTokenHash(env.DB, "' OR '1'='1")).toBeNull();
  });

  it("uses the UNIQUE index on token_hash, never the table", async () => {
    const { results } = await env.DB.prepare(
      `EXPLAIN QUERY PLAN ${FIND_COLLECTION_BY_TOKEN_HASH}`,
    )
      .bind(HASH_A)
      .all<{ detail: string }>();

    expect(results.map((step) => step.detail)).toEqual([
      "SEARCH collections USING COVERING INDEX sqlite_autoindex_collections_1 (token_hash=?)",
    ]);
  });

  it("reads one row, however many collections exist", async () => {
    for (let i = 0; i < 200; i++) {
      await insertCollection(env.DB, i.toString(16).padStart(64, "0"), 1);
    }

    const { meta } = await env.DB.prepare(FIND_COLLECTION_BY_TOKEN_HASH)
      .bind((150).toString(16).padStart(64, "0"))
      .run();

    expect(meta.rows_read).toBe(1);
  });
});

describe("insertCollection", () => {
  it("stores the hash and the time, and returns the new row's id", async () => {
    const id = await insertCollection(env.DB, HASH_A, 1_765_000_000_000);

    const row = await env.DB.prepare(
      "SELECT token_hash, created_at, updated_at FROM collections WHERE id = ?",
    )
      .bind(id)
      .first();
    expect(row).toEqual({
      token_hash: HASH_A,
      created_at: 1_765_000_000_000,
      updated_at: 1_765_000_000_000,
    });
  });

  it("returns a different id for each collection", async () => {
    const first = await insertCollection(env.DB, HASH_A, 1);
    const second = await insertCollection(env.DB, HASH_B, 1);

    expect(second).not.toBe(first);
  });

  it("refuses a hash that is already stored (UNIQUE), so two collections can never share a token", async () => {
    await insertCollection(env.DB, HASH_A, 1);

    await expect(insertCollection(env.DB, HASH_A, 1)).rejects.toThrow(
      /UNIQUE constraint failed: collections\.token_hash/,
    );
  });

  it("costs 2 rows written (row + UNIQUE index entry) and 1 row read", async () => {
    const { meta } = await env.DB.prepare(INSERT_COLLECTION)
      .bind(HASH_A, 1, 1)
      .run();

    expect(meta.rows_written).toBe(2);
    expect(meta.rows_read).toBe(1);
  });
});

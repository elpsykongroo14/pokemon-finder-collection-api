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
  findCollectionIdByTokenHash,
} from "../src/store";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

async function insertCollection(tokenHash: string): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, 1, 1) RETURNING id",
  )
    .bind(tokenHash)
    .first<{ id: number }>();
  if (row === null) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

describe("findCollectionIdByTokenHash", () => {
  it("returns the id of the collection with that hash", async () => {
    await insertCollection(HASH_A);
    const id = await insertCollection(HASH_B);

    expect(await findCollectionIdByTokenHash(env.DB, HASH_B)).toBe(id);
  });

  it("returns null when no collection has that hash", async () => {
    await insertCollection(HASH_A);

    expect(await findCollectionIdByTokenHash(env.DB, HASH_B)).toBeNull();
  });

  it("treats the hash as a value, never as SQL", async () => {
    //if the hash were pasted into the SQL text, this would match every row
    await insertCollection(HASH_A);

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
      await insertCollection(i.toString(16).padStart(64, "0"));
    }

    const { meta } = await env.DB.prepare(FIND_COLLECTION_BY_TOKEN_HASH)
      .bind((150).toString(16).padStart(64, "0"))
      .run();

    expect(meta.rows_read).toBe(1);
  });
});

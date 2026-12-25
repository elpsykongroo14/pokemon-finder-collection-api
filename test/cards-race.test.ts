//a race: a PUT whose collection is deleted it runs, between the state
//read and the write (DELETE /v1/collection sent from another device).
//
//a real rce depends on timing, so a test cannot wait for one. instead the
//test controls the timing: the worker gets a database that deletes every
//collection just before running a batch, the exact moment the race needs.
//every other call goes to the real local D1 unchanged.

import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  PIKACHU,
  REQUEST_ID,
  createCollection,
  makeEnv,
  putCardRequest,
} from "./helpers";

afterEach(() => {
  vi.resetAllMocks();
});

//the real database, except that batch() first deletes every collection
//(their cards and sets go by cascade). only prepare() and batch() are needed
//by the code under the test, so only they are provided; the cast says so.
function deletingBeforeBatch(db: D1Database): D1Database {
  const partial: Pick<D1Database, "prepare" | "batch"> = {
    prepare: (query) => db.prepare(query),
    batch: async (statements) => {
      await db.prepare("DELETE FROM collections").run();
      return db.batch(statements);
    },
  };
  return partial as D1Database;
}

async function count(table: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`,
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

describe("PUT /v1/collection/cards/{cardId} when its collection is deleted meanwhile", () => {
  it("answers 401 invalid_token, as any later request with that token would", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    const racing = { ...env, DB: deletingBeforeBatch(env.DB) };

    const res = await worker.fetch(
      putCardRequest(token, "base1-58", PIKACHU),
      racing,
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="collection-api", error="invalid_token"',
    );
    expect(await res.json()).toEqual({
      error: {
        code: "unauthorized",
        message: "The collection token is not valid.",
        requestId: expect.stringMatching(REQUEST_ID),
      },
    });
  });

  it("leaves nothing behind: the failed batch rolled back entirely", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    const racing = { ...env, DB: deletingBeforeBatch(env.DB) };

    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), racing);

    expect(await count("collections")).toBe(0);
    expect(await count("owned_cards")).toBe(0);
    expect(await count("owned_sets")).toBe(0);
    expect(await count("owned_card_pokemon")).toBe(0);
  });

  it("is not logged as an internal error: it is an expected outcome", async () => {
    const internal = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv();
    const token = await createCollection(env);
    const racing = { ...env, DB: deletingBeforeBatch(env.DB) };

    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), racing);

    expect(internal).not.toHaveBeenCalled();
  });
});

describe("PUT when the write fails for another reason", () => {
  it("still answers 500: only a deleted collection becomes a 401", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv();
    const token = await createCollection(env);
    //a database whose batches always fail, while the collection still exists
    const failing: Pick<D1Database, "prepare" | "batch"> = {
      prepare: (query) => env.DB.prepare(query),
      batch: () => Promise.reject(new Error("D1 is down: secret-detail")),
    };

    const res = await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), {
      ...env,
      DB: failing as D1Database,
    });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("secret-detail");
  });
});

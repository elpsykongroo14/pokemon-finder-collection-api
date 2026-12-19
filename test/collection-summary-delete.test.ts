//GET /v1/collection/summary and DELETE /v1/collection, through the whole
//worker (worker.fetch), against the real local D1 (empty and freshly
//migrated before every test).
//
//what a client can observe: status codes, bodies and headers, and what is
//left in the database. costs and SQL are tested in store-summary-delete.test.ts.

import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { SummaryResponse } from "../src/contract";
import worker from "../src/index";
import {
  ALLOWED,
  PIKACHU,
  authedRequest,
  createCollection,
  makeEnv,
  putCardRequest,
} from "./helpers";

const JUNGLE_CARD = {
  ...PIKACHU,
  setId: "base2",
  setName: "Jungle",
  setTotal: 64,
  dexNumbers: [],
};

async function count(table: string): Promise<number> {
  //`table` is always a constant written in this file, never input
  const row = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`,
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

describe("GET /v1/collection/summary", () => {
  it("answers 200 with zeros and no sets for a new collection", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/summary"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cards: 0, copies: 0, sets: [] });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("answers the totals and the progress per set", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(
      putCardRequest(token, "base1-58", { ...PIKACHU, quantity: 3 }),
      env,
    );
    await worker.fetch(putCardRequest(token, "base1-4", PIKACHU), env);
    await worker.fetch(putCardRequest(token, "base2-5", JUNGLE_CARD), env);

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/summary"),
      env,
    );

    expect(await res.json()).toEqual({
      cards: 3,
      copies: 5,
      sets: [
        { setId: "base1", setName: "Base", owned: 2, total: 102 },
        { setId: "base2", setName: "Jungle", owned: 1, total: 64 },
      ],
    } satisfies SummaryResponse);
  });

  it("reflects an unmark at once", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);
    await worker.fetch(putCardRequest(token, "base2-5", JUNGLE_CARD), env);
    await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/base2-5"),
      env,
    );

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/summary"),
      env,
    );

    expect(await res.json()).toEqual({
      cards: 1,
      copies: 1,
      sets: [{ setId: "base1", setName: "Base", owned: 1, total: 102 }],
    });
  });

  it("never counts another collection's cards", async () => {
    const { env } = makeEnv();
    const mine = await createCollection(env);
    const theirs = await createCollection(env);
    await worker.fetch(putCardRequest(theirs, "base1-58", PIKACHU), env);

    const res = await worker.fetch(
      authedRequest(mine, "GET", "/v1/collection/summary"),
      env,
    );

    expect(await res.json()).toEqual({ cards: 0, copies: 0, sets: [] });
  });
});

describe("DELETE /v1/collection", () => {
  it("answers 204 with no body, and leaves nothing of the collection", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);
    await worker.fetch(putCardRequest(token, "base2-5", JUNGLE_CARD), env);

    const res = await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection"),
      env,
    );

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(await count("collections")).toBe(0);
    expect(await count("owned_cards")).toBe(0);
    expect(await count("owned_card_pokemon")).toBe(0);
  });

  it("makes the token stop working at once, for every route", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(authedRequest(token, "DELETE", "/v1/collection"), env);

    for (const [method, path] of [
      ["GET", "/v1/collection"],
      ["GET", "/v1/collection/summary"],
      ["GET", "/v1/collection/cards?dex=25"],
      ["DELETE", "/v1/collection"],
    ] as const) {
      const res = await worker.fetch(authedRequest(token, method, path), env);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        'Bearer realm="collection-api", error="invalid_token"',
      );
    }
    //and the token cannot write into a collection that no longer exists
    const put = await worker.fetch(
      putCardRequest(token, "base1-58", PIKACHU),
      env,
    );
    expect(put.status).toBe(401);
    expect(await count("owned_cards")).toBe(0);
  });

  it("deletes only the collection the token opens", async () => {
    const { env } = makeEnv();
    const doomed = await createCollection(env);
    const kept = await createCollection(env);
    await worker.fetch(putCardRequest(kept, "base1-58", PIKACHU), env);

    await worker.fetch(authedRequest(doomed, "DELETE", "/v1/collection"), env);

    const res = await worker.fetch(
      authedRequest(kept, "GET", "/v1/collection/summary"),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ cards: 1 });
  });

  it("lets the same browser start again with a new collection", async () => {
    const { env } = makeEnv();
    const old = await createCollection(env);
    await worker.fetch(putCardRequest(old, "base1-58", PIKACHU), env);
    await worker.fetch(authedRequest(old, "DELETE", "/v1/collection"), env);

    const fresh = await createCollection(env);
    const res = await worker.fetch(
      putCardRequest(fresh, "base1-58", PIKACHU),
      env,
    );

    //201: the new collection has never owned this card
    expect(res.status).toBe(201);
    expect(fresh).not.toBe(old);
  });

  it("answers 405 with Allow: GET, DELETE for another method on /v1/collection", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      authedRequest(token, "PUT", "/v1/collection"),
      env,
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, DELETE");
  });
});

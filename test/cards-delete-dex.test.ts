//DELETE /v1/collection/cards/{cardId} and GET /v1/collection/cards?dex=N,
//through the whole worker (worker.fetch), against the real local D1 (empty
//and freshly migrated before every test).
//
//what a client can observe: status codes, bodies and headers, and what ends
//up stored. costs and SQL are tested in store-delete-dex.test.ts.

import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { CardsByDexResponse } from "../src/contract";
import worker from "../src/index";
import {
  ALLOWED,
  PIKACHU,
  authedRequest,
  createCollection,
  makeEnv,
  putCardRequest,
} from "./helpers";

async function cardCount(): Promise<number> {
  const row = await testEnv.DB.prepare(
    "SELECT card_count FROM collections",
  ).first<{ card_count: number }>();
  return row?.card_count ?? -1;
}

async function storedCardIds(): Promise<string[]> {
  const { results } = await testEnv.DB.prepare(
    "SELECT card_id FROM owned_cards ORDER BY card_id",
  ).all<{ card_id: string }>();
  return results.map((row) => row.card_id);
}

describe("DELETE /v1/collection/cards/{cardId}", () => {
  it("answers 204 with no body, and unmarks the card", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);

    const res = await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/base1-58"),
      env,
    );

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(await storedCardIds()).toEqual([]);
    expect(await cardCount()).toBe(0);
  });

  it("is idempotent: unmarking twice, or a card never owned, also answers 204", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);

    for (const cardId of ["base1-58", "base1-58", "base1-4"]) {
      const res = await worker.fetch(
        authedRequest(token, "DELETE", `/v1/collection/cards/${cardId}`),
        env,
      );
      expect(res.status).toBe(204);
    }
    expect(await cardCount()).toBe(0);
  });

  it("unmarks only that card", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);
    await worker.fetch(putCardRequest(token, "base1-60", PIKACHU), env);

    await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/base1-58"),
      env,
    );

    expect(await storedCardIds()).toEqual(["base1-60"]);
    expect(await cardCount()).toBe(1);
  });

  it("accepts a percent-encoded card id", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(
      putCardRequest(token, "ex10-%3F", {
        ...PIKACHU,
        setId: "ex10",
        dexNumbers: [201],
      }),
      env,
    );

    const res = await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/ex10-%3F"),
      env,
    );

    expect(res.status).toBe(204);
    expect(await storedCardIds()).toEqual([]);
  });

  it("refuses a malformed card id with 400 invalid_card_id", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/not%20a%20card"),
      env,
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_card_id",
    );
  });

  it("frees a place under the quota: the card can be marked again", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);
    await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/base1-58"),
      env,
    );

    const res = await worker.fetch(
      putCardRequest(token, "base1-58", PIKACHU),
      env,
    );

    //201: for the API, this is a new card again
    expect(res.status).toBe(201);
    expect(await cardCount()).toBe(1);
  });
});

describe("GET /v1/collection/cards?dex=N", () => {
  it("answers 200 with the owned cards showing that Pokémon, in card id order", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(
      putCardRequest(token, "sm9-33", {
        ...PIKACHU,
        setId: "sm9",
        dexNumbers: [25, 644],
      }),
      env,
    );
    await worker.fetch(
      putCardRequest(token, "base1-58", { ...PIKACHU, quantity: 3 }),
      env,
    );
    await worker.fetch(
      putCardRequest(token, "base1-4", { ...PIKACHU, dexNumbers: [6] }),
      env,
    );

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/cards?dex=25"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      cards: [
        { cardId: "base1-58", quantity: 3 },
        { cardId: "sm9-33", quantity: 1 },
      ],
    } satisfies CardsByDexResponse);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("answers an empty list when nothing showing that Pokémon is owned", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/cards?dex=151"),
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cards: [] });
  });

  it("never shows another collection's cards", async () => {
    const { env } = makeEnv();
    const mine = await createCollection(env);
    const theirs = await createCollection(env);
    await worker.fetch(putCardRequest(theirs, "base1-58", PIKACHU), env);

    const res = await worker.fetch(
      authedRequest(mine, "GET", "/v1/collection/cards?dex=25"),
      env,
    );

    expect(await res.json()).toEqual({ cards: [] });
  });

  it("reflects an unmark at once", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);
    await worker.fetch(
      authedRequest(token, "DELETE", "/v1/collection/cards/base1-58"),
      env,
    );

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection/cards?dex=25"),
      env,
    );

    expect(await res.json()).toEqual({ cards: [] });
  });

  it.each([
    ["no dex parameter", "/v1/collection/cards"],
    ["a dex of 0", "/v1/collection/cards?dex=0"],
    ["two dex parameters", "/v1/collection/cards?dex=25&dex=26"],
    ["a name instead of a number", "/v1/collection/cards?dex=pikachu"],
  ])("refuses %s with 400 invalid_dex", async (_label, path) => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(authedRequest(token, "GET", path), env);

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_dex",
    );
  });

  it("answers 405 with Allow: GET for another method on the cards URL", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      authedRequest(token, "POST", "/v1/collection/cards"),
      env,
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });
});

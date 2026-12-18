//PUT /v1/collection/cards/{cardId}, through the whole worker (worker.fetch),
//against the real local D1 (empty and freshly migrated before every test).
//
//what a client can observe: status codes, bodies and headers, and what ends
//up stored. the costs and the SQL itself are tested in store-cards.test.ts.

import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_QUOTA, putOwnedCard } from "../src/cards";
import type { PutCardRequest, PutCardResponse } from "../src/contract";
import worker from "../src/index";
import { ALLOWED, makeEnv, makeRequest } from "./helpers";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock

//a request as it arrives from the internet (see test/helpers.ts): copying a
//request with `new Request(request, ...)` loses that type, this keeps it
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

//Pikachu, Base Set
const PIKACHU: PutCardRequest = {
  quantity: 1,
  setId: "base1",
  setName: "Base",
  setTotal: 102,
  dexNumbers: [25],
};

//creates a collection through the API and returns its token
async function createCollection(env: Env): Promise<string> {
  const res = await worker.fetch(
    makeRequest({ method: "POST", path: "/v1/collections" }),
    env,
  );
  return ((await res.json()) as { token: string }).token;
}

//a PUT as the React app will send it. `body` is a value to send as JSON, or
//a string to send as it is (to test broken JSON)
function putRequest(
  token: string,
  cardPath: string,
  body: unknown,
  headers: Record<string, string> = { "Content-Type": "application/json" },
) {
  const request = makeRequest({
    method: "PUT",
    path: `/v1/collection/cards/${cardPath}`,
    headers: { Authorization: `Bearer ${token}`, ...headers },
  });
  return new IncomingRequest(request, {
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

//the one collection row these tests create, read from the database directly
async function onlyCollection() {
  return testEnv.DB.prepare(
    "SELECT id, card_count, updated_at FROM collections",
  ).first<{ id: number; card_count: number; updated_at: number }>();
}

async function storedCards() {
  const { results } = await testEnv.DB.prepare(
    "SELECT card_id, quantity, added_at FROM owned_cards ORDER BY card_id",
  ).all();
  return results;
}

async function storedDex(cardId: string) {
  const { results } = await testEnv.DB.prepare(
    "SELECT dex_number FROM owned_card_pokemon WHERE card_id = ? ORDER BY dex_number",
  )
    .bind(cardId)
    .all<{ dex_number: number }>();
  return results.map((row) => row.dex_number);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("PUT /v1/collection/cards/{cardId}: success", () => {
  it("answers 201 with the stored card the first time, as uncacheable JSON with CORS", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      card: { cardId: "base1-58", ...PIKACHU },
    } satisfies PutCardResponse);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("stores the card, its Pokémon and the count", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    vi.setSystemTime(NOW + 1000);

    await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    expect(await storedCards()).toEqual([
      { card_id: "base1-58", quantity: 1, added_at: NOW + 1000 },
    ]);
    expect(await storedDex("base1-58")).toEqual([25]);
    expect(await onlyCollection()).toMatchObject({
      card_count: 1,
      updated_at: NOW + 1000,
    });
  });

  it("is idempotent: the same PUT again answers 200 and changes nothing", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    const res = await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      card: { cardId: "base1-58", ...PIKACHU },
    });
    expect(await storedCards()).toHaveLength(1);
    expect((await onlyCollection())?.card_count).toBe(1);
  });

  it("replaces the quantity of an owned card and keeps the date it was added", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);
    vi.setSystemTime(NOW + 60_000);

    const res = await worker.fetch(
      putRequest(token, "base1-58", { ...PIKACHU, quantity: 4 }),
      env,
    );

    expect(res.status).toBe(200);
    expect(await storedCards()).toEqual([
      { card_id: "base1-58", quantity: 4, added_at: NOW },
    ]);
    expect((await onlyCollection())?.updated_at).toBe(NOW + 60_000);
  });

  it("returns and stores the dex numbers in ascending order", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      putRequest(token, "sm115-44", {
        ...PIKACHU,
        setId: "sm115",
        dexNumbers: [146, 144, 145],
      }),
      env,
    );

    const { card } = (await res.json()) as PutCardResponse;
    expect(card.dexNumbers).toEqual([144, 145, 146]);
    expect(await storedDex("sm115-44")).toEqual([144, 145, 146]);
  });

  it("accepts a percent-encoded card id: 'ex10-?' is sent as ex10-%3F", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      putRequest(token, "ex10-%3F", {
        ...PIKACHU,
        setId: "ex10",
        dexNumbers: [201],
      }),
      env,
    );

    expect(res.status).toBe(201);
    expect(((await res.json()) as PutCardResponse).card.cardId).toBe("ex10-?");
    expect(await storedCards()).toMatchObject([{ card_id: "ex10-?" }]);
  });

  it("keeps each collection's cards apart", async () => {
    const { env } = makeEnv();
    const first = await createCollection(env);
    const second = await createCollection(env);

    await worker.fetch(putRequest(first, "base1-58", PIKACHU), env);
    const res = await worker.fetch(
      putRequest(second, "base1-58", PIKACHU),
      env,
    );

    //new for the second collection, although the first owns the same card
    expect(res.status).toBe(201);
    const { results } = await testEnv.DB.prepare(
      "SELECT card_count FROM collections ORDER BY id",
    ).all<{ card_count: number }>();
    expect(results.map((row) => row.card_count)).toEqual([1, 1]);
  });

  it("counts a card once when two first PUTs for it arrive together", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const responses = await Promise.all([
      worker.fetch(putRequest(token, "base1-58", PIKACHU), env),
      worker.fetch(
        putRequest(token, "base1-58", { ...PIKACHU, quantity: 2 }),
        env,
      ),
    ]);

    for (const res of responses) expect([200, 201]).toContain(res.status);
    expect(await storedCards()).toHaveLength(1);
    expect((await onlyCollection())?.card_count).toBe(1);
  });
});

describe("PUT /v1/collection/cards/{cardId}: refusals", () => {
  it.each([
    [
      "a card id that is not a TCG id",
      "not%20a%20card",
      PIKACHU,
      400,
      "invalid_card_id",
    ],
    [
      "a quantity of 0",
      "base1-58",
      { ...PIKACHU, quantity: 0 },
      400,
      "invalid_quantity",
    ],
    [
      "a set that is not the card's",
      "base1-58",
      { ...PIKACHU, setId: "base2" },
      400,
      "invalid_set",
    ],
    [
      "a duplicate dex number",
      "base1-58",
      { ...PIKACHU, dexNumbers: [25, 25] },
      400,
      "invalid_dex_numbers",
    ],
    [
      "a body that is not an object",
      "base1-58",
      [PIKACHU],
      400,
      "invalid_body",
    ],
    ["broken JSON", "base1-58", '{"quantity":', 400, "invalid_json"],
    [
      "a body over 2 KB",
      "base1-58",
      { ...PIKACHU, padding: "x".repeat(3000) },
      413,
      "payload_too_large",
    ],
  ])(
    "refuses %s, and stores nothing",
    async (_label, cardPath, body, status, code) => {
      const { env } = makeEnv();
      const token = await createCollection(env);

      const res = await worker.fetch(putRequest(token, cardPath, body), env);

      expect(res.status).toBe(status);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe(code);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
      expect(await storedCards()).toEqual([]);
      expect((await onlyCollection())?.card_count).toBe(0);
    },
  );

  it("refuses a body not sent as application/json with 415", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      putRequest(token, "base1-58", PIKACHU, { "Content-Type": "text/plain" }),
      env,
    );

    expect(res.status).toBe(415);
    expect(await storedCards()).toEqual([]);
  });

  it("asks for a token before looking at the body", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      new IncomingRequest(
        makeRequest({ method: "PUT", path: "/v1/collection/cards/nope" }),
        { body: "not json" },
      ),
      env,
    );

    //401, not 400: without a token, a client learns nothing about the body
    expect(res.status).toBe(401);
  });

  it("answers 405 with Allow: PUT for a method the card URL does not support", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      makeRequest({
        method: "POST",
        path: "/v1/collection/cards/base1-58",
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("PUT");
  });
});

describe("PUT /v1/collection/cards/{cardId}: the quota", () => {
  //filling a collection through 5,000 requests would make the test slow; the
  //counter is set directly instead, which is what the quota check reads
  async function setCount(count: number) {
    await testEnv.DB.prepare("UPDATE collections SET card_count = ?")
      .bind(count)
      .run();
  }

  it("accepts a new card while the collection is below the quota", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await setCount(CARD_QUOTA - 1);

    const res = await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    expect(res.status).toBe(201);
    expect((await onlyCollection())?.card_count).toBe(CARD_QUOTA);
  });

  it("refuses a new card at the quota with 409, and stores nothing", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await setCount(CARD_QUOTA);

    const res = await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "quota_exceeded",
        message: `A collection can own at most ${CARD_QUOTA} different cards.`,
      },
    });
    expect(await storedCards()).toEqual([]);
    expect((await onlyCollection())?.card_count).toBe(CARD_QUOTA);
  });

  it("still lets the quantity of an owned card change at the quota", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await worker.fetch(putRequest(token, "base1-58", PIKACHU), env);
    await setCount(CARD_QUOTA);

    const res = await worker.fetch(
      putRequest(token, "base1-58", { ...PIKACHU, quantity: 2 }),
      env,
    );

    expect(res.status).toBe(200);
    expect(await storedCards()).toMatchObject([{ quantity: 2 }]);
  });
});

describe("PUT when the collection disappears after authentication", () => {
  it("answers 401 invalid_token, not 500", async () => {
    //a DELETE from another device can land between this request's
    //authentication and its state read. the handler is called directly with
    //the id of a collection that no longer exists, which is exactly what it
    //would see in that case
    const { env } = makeEnv();
    const token = await createCollection(env);
    const collection = await onlyCollection();
    await testEnv.DB.prepare("DELETE FROM collections").run();

    const res = await putOwnedCard({
      request: putRequest(token, "base1-58", PIKACHU),
      env,
      params: { cardId: "base1-58" },
      clientIp: "203.0.113.7",
      collectionId: collection?.id ?? -1,
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="collection-api", error="invalid_token"',
    );
    expect(await storedCards()).toEqual([]);
  });
});

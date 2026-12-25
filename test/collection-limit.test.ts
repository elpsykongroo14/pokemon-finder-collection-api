//the per-collection rate limit (decision D-C16), through the whole worker
//(worker.fetch), against the real local D1 (empty and freshly migrated before
//every test). the limiters are fakes (test/helpers.ts): each test decides
//what the per-collection limiter answers and sees how it was called.
//
//like test/protected.test.ts, the first block walks the route table itself:
//every protected route must consult the limiter, so a new route gets the
//check automatically, and a refactor that bypasses it fails CI.

import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateToken } from "../src/auth";
import worker from "../src/index";
import { routeDefinitions } from "../src/routes";
import {
  ALLOWED,
  PIKACHU,
  authedRequest,
  createCollection,
  makeEnv,
  makeRequest,
  putCardRequest,
  REQUEST_ID,
} from "./helpers";

afterEach(() => {
  vi.resetAllMocks();
});

//the id SQLite gave the only collection in the database
async function onlyCollectionId(): Promise<number> {
  const row = await testEnv.DB.prepare("SELECT id FROM collections").first<{
    id: number;
  }>();
  if (row === null) throw new Error("no collection in the database");
  return row.id;
}

async function ownedCardCount(): Promise<number> {
  const row = await testEnv.DB.prepare(
    "SELECT COUNT(*) AS n FROM owned_cards",
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

//every protected route, with a concrete URL ("x" for each ":param")
const protectedRoutes = routeDefinitions
  .filter((route) => route.access === "collection")
  .map((route) => [
    `${route.method} ${route.path}`,
    route.method,
    route.path.replace(/:[^/]+/g, "x"),
  ]);

describe.each(protectedRoutes)("%s", (_label, method, path) => {
  it("consults the per-collection limiter once, keyed by the collection id", async () => {
    const { env, collectionLimit } = makeEnv();
    const token = await createCollection(env);
    const id = await onlyCollectionId();

    await worker.fetch(authedRequest(token, method, path), env);

    expect(collectionLimit.mock.calls).toEqual([[{ key: String(id) }]]);
  });

  it("answers 429 rate_limited with Retry-After, CORS and no-store when the limit is reached", async () => {
    const { env } = makeEnv({ collectionAllowed: false });
    const token = await createCollection(env);

    const res = await worker.fetch(authedRequest(token, method, path), env);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: {
        code: "rate_limited",
        message:
          "Too many requests for this collection. Try again in a minute.",
        requestId: expect.stringMatching(REQUEST_ID),
      },
    });
  });
});

describe("the per-collection limit", () => {
  it("has at least one protected route to check", () => {
    expect(protectedRoutes.length).toBeGreaterThan(0);
  });

  it("is not consulted without a valid token: authentication answers first", async () => {
    const { env, collectionLimit } = makeEnv({ collectionAllowed: false });
    await createCollection(env);

    const missing = await worker.fetch(
      makeRequest({ path: "/v1/collection" }),
      env,
    );
    const unknown = await worker.fetch(
      authedRequest(generateToken(), "GET", "/v1/collection"),
      env,
    );

    expect([missing.status, unknown.status]).toEqual([401, 401]);
    expect(collectionLimit).not.toHaveBeenCalled();
  });

  it("is not consulted by public routes", async () => {
    const { env, collectionLimit } = makeEnv();
    await worker.fetch(makeRequest({ path: "/v1/health" }), env);
    await createCollection(env);

    expect(collectionLimit).not.toHaveBeenCalled();
  });

  it("refuses before the handler runs: a refused PUT stores nothing", async () => {
    const { env } = makeEnv({ collectionAllowed: false });
    const token = await createCollection(env);

    const res = await worker.fetch(
      putCardRequest(token, "base1-58", PIKACHU),
      env,
    );

    expect(res.status).toBe(429);
    expect(await ownedCardCount()).toBe(0);
  });

  it("counts each collection under its own key, whatever the IP", async () => {
    const { env, collectionLimit } = makeEnv();
    const first = await createCollection(env);
    const second = await createCollection(env);

    await worker.fetch(authedRequest(first, "GET", "/v1/collection"), env);
    await worker.fetch(authedRequest(second, "GET", "/v1/collection"), env);
    //the first token again, from another network: same collection, same key
    await worker.fetch(
      makeRequest({
        path: "/v1/collection",
        ip: "198.51.100.20",
        headers: { Authorization: `Bearer ${first}` },
      }),
      env,
    );

    const keys = collectionLimit.mock.calls.map(([options]) => options.key);
    expect(keys[0]).toBe(keys[2]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("runs after the global per-IP limit: a request refused there never reaches it", async () => {
    const { env, collectionLimit } = makeEnv({ allowed: false });
    const token = generateToken(); //never checked: the global limit answers first

    const res = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection"),
      env,
    );

    expect(res.status).toBe(429);
    expect(collectionLimit).not.toHaveBeenCalled();
  });
});

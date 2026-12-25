//POST /v1/collections, through the whole worker (worker.fetch), against the
//real local D1 (empty and freshly migrated before every test).

import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_PATTERN, authenticate, hashToken } from "../src/auth";
import worker from "../src/index";
import { ALLOWED, IP, makeEnv, makeRequest } from "./helpers";

const NOW = 1_765_000_000_000; //a fixed time (ms, UTC): never the real clock

function createRequest() {
  return makeRequest({ method: "POST", path: "/v1/collections" });
}

//every column of every collection row, as stored
async function storedCollections() {
  const { results } = await testEnv.DB.prepare(
    "SELECT id, token_hash, created_at, updated_at FROM collections ORDER BY id",
  ).all<{
    id: number;
    token_hash: string;
    created_at: number;
    updated_at: number;
  }>();
  return results;
}

beforeEach(() => {
  //only Date is faked: timers (setTimeout...) keep working normally
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("POST /v1/collections", () => {
  it("answers 201 with a token, as JSON that must not be cached, with CORS", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(createRequest(), env);

    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string };
    expect(Object.keys(body)).toEqual(["token"]);
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("stores one collection holding the token's hash, never the token", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(createRequest(), env);
    const { token } = (await res.json()) as { token: string };

    const rows = await storedCollections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(await hashToken(token));
    //nothing in the row contains the token, or even its secret part
    expect(JSON.stringify(rows)).not.toContain(token.slice(4));
  });

  it("stamps the new collection with the current time", async () => {
    const { env } = makeEnv();
    await worker.fetch(createRequest(), env);

    const rows = await storedCollections();
    expect(rows[0]?.created_at).toBe(NOW);
    expect(rows[0]?.updated_at).toBe(NOW);
  });

  it("returns a token that authenticates as the new collection", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(createRequest(), env);
    const { token } = (await res.json()) as { token: string };

    const rows = await storedCollections();
    expect(await authenticate(`Bearer ${token}`, testEnv.DB)).toEqual({
      kind: "authenticated",
      collectionId: rows[0]?.id,
    });
  });

  it("creates a new, different collection on every call (POST is not idempotent)", async () => {
    const { env } = makeEnv();
    const first = (await (await worker.fetch(createRequest(), env)).json()) as {
      token: string;
    };
    const second = (await (
      await worker.fetch(createRequest(), env)
    ).json()) as {
      token: string;
    };

    expect(second.token).not.toBe(first.token);
    expect(await storedCollections()).toHaveLength(2);
  });

  it("counts creations per client IP with the creation limiter", async () => {
    const { env, createLimit } = makeEnv();
    await worker.fetch(createRequest(), env);

    expect(createLimit).toHaveBeenCalledWith({ key: IP });
  });

  it("counts creations from one IPv6 /64 as one client", async () => {
    const { env, createLimit } = makeEnv();
    await worker.fetch(
      makeRequest({
        method: "POST",
        path: "/v1/collections",
        ip: "2001:db8:1:2::7",
      }),
      env,
    );

    expect(createLimit).toHaveBeenCalledWith({ key: "2001:db8:1:2::/64" });
  });

  it("answers 429 with Retry-After when the creation limit is reached, and stores nothing", async () => {
    const { env } = makeEnv({ createAllowed: false });
    const res = await worker.fetch(createRequest(), env);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("rate_limited");
    expect(await storedCollections()).toHaveLength(0);
  });

  it("is refused by the global limiter first, without spending the creation limit", async () => {
    const { env, createLimit } = makeEnv({ allowed: false });
    const res = await worker.fetch(createRequest(), env);

    expect(res.status).toBe(429);
    expect(createLimit).not.toHaveBeenCalled();
  });

  it("answers 405 with Allow: POST for other methods, without creating anything", async () => {
    const { env, createLimit } = makeEnv();
    const res = await worker.fetch(
      makeRequest({ method: "GET", path: "/v1/collections" }),
      env,
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect(createLimit).not.toHaveBeenCalled();
    expect(await storedCollections()).toHaveLength(0);
  });

  it("answers a fixed 500 and leaks no token when the database fails", async () => {
    //src/log.ts writes the request line with console.log and the internal
    //error line with console.error
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv();
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1_ERROR: database is down: secret-detail");
        },
      } as unknown as D1Database,
    } satisfies Env;

    const res = await worker.fetch(createRequest(), broken);

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("pfc_");
    expect(text).not.toContain("secret-detail");
    //one internal error line and one request line: neither carries a token
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatchObject({
      message: "internal error",
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toMatchObject({ message: "request" });
    expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain(
      "pfc_",
    );
  });
});

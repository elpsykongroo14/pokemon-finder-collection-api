//tests for the whole worker through its HTTP contract: a request in, a
//response out, exactly what the runtime does in production. this file covers
//what every route shares (CORS, routing, the global rate limit, crashes);
//each route's own behaviour has its own file (collections.test.ts...).
//
//these tests run inside workerd, the Workers runtime (vitest.config.ts). the
//fake env and requests come from test/helpers.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { ALLOWED, IP, makeEnv, makeRequest, REQUEST_ID } from "./helpers";

afterEach(() => {
  vi.resetAllMocks();
});

describe("GET /v1/health", () => {
  it("answers 200 {ok:true} as JSON that must not be cached", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest(), env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("Content-Type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("CORS", () => {
  it.each([
    ["production", ALLOWED],
    [
      "a per-deploy preview",
      "https://1f089d80.pokemon-finder-react-b8o.pages.dev",
    ],
    ["the vite dev server", "http://localhost:5173"],
    ["vite preview (Playwright)", "http://localhost:4173"],
  ])("allows %s", async (_label, origin) => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest({ origin }), env);

    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it.each([
    "https://evil.example",
    "https://pokemon-finder-react-b8o.pages.dev.evil.com",
    "http://pokemon-finder-react-b8o.pages.dev",
    "https://a.b.pokemon-finder-react-b8o.pages.dev",
    "http://localhost:3000",
  ])("gives no permission to %s, but still says Vary", async (origin) => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest({ origin }), env);

    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("answers a preflight with 204 and the allowed methods and headers, without using the rate limiter", async () => {
    const { env, limit } = makeEnv();
    const res = await worker.fetch(
      makeRequest({
        method: "OPTIONS",
        path: "/v1/collection/cards/base1-58",
        headers: {
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "authorization, content-type",
        },
      }),
      env,
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET, POST, PUT, DELETE",
    );
    expect(res.headers.get("Access-Control-Max-Age")).toBe("7200");
    expect(limit).not.toHaveBeenCalled();
  });

  it("gives a refused origin's preflight no permission at all", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      makeRequest({ method: "OPTIONS", origin: "https://evil.example" }),
      env,
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Methods")).toBeNull();
  });
});

describe("routing", () => {
  it("answers 404 not_found for an unknown path, with CORS", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest({ path: "/v1/nope" }), env);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: {
        code: "not_found",
        message: "No such route.",
        requestId: expect.stringMatching(REQUEST_ID),
      },
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("treats a trailing slash as a different, unknow path", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest({ path: "/v1/health/" }), env);

    expect(res.status).toBe(404);
  });

  it("answers 405 with an Allow header for a known path and the wrong method", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(makeRequest({ method: "POST" }), env);

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("method_not_allowed");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });
});

describe("rate limiting", () => {
  it("counts each client IP seperately", async () => {
    const { env, limit } = makeEnv();
    await worker.fetch(makeRequest(), env);

    expect(limit).toHaveBeenCalledWith({ key: IP });
  });

  it("puts requests without CF-Connecting-IP (wrangler dev) in one 'local' bucket", async () => {
    const { env, limit } = makeEnv();
    await worker.fetch(makeRequest({ ip: null }), env);

    expect(limit).toHaveBeenCalledWith({ key: "local" });
  });

  it("counts every address of one IPv6 /64 as one client", async () => {
    const { env, limit } = makeEnv();
    await worker.fetch(makeRequest({ ip: "2001:db8:1:2::1" }), env);
    await worker.fetch(makeRequest({ ip: "2001:db8:1:2:aaaa::9" }), env);

    expect(limit.mock.calls).toEqual([
      [{ key: "2001:db8:1:2::/64" }],
      [{ key: "2001:db8:1:2::/64" }],
    ]);
  });

  it("answers 429 with Retry-After and CORS, before routing", async () => {
    const { env } = makeEnv({ allowed: false });
    //an unknown path: if routing ran first, this would be a 404
    const res = await worker.fetch(makeRequest({ path: "/v1/nope" }), env);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("rate_limited");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });
});

describe("unexpected errors", () => {
  it("turns into a 500 that carries CORS and reveals nothing internal, and are logged", async () => {
    //silence the expected log lines and keep record of them (src/log.ts
    //writes the request line with console.log, the error with console.error)
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv({ limiterThrows: true });

    const res = await worker.fetch(makeRequest(), env);

    expect(res.status).toBe(500);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    const text = await res.text();
    const body = JSON.parse(text) as { error: { requestId: string } };
    expect(body).toEqual({
      error: {
        code: "internal_error",
        message: "Something went wrong.",
        requestId: expect.stringMatching(REQUEST_ID),
      },
    });
    expect(text).not.toContain("secret-detail");
    expect(res.headers.get("X-Request-Id")).toBe(body.error.requestId);

    //one internal error line, with the details the client never sees, under
    //the same id as the response, then the request's own line
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatchObject({
      message: "internal error",
      requestId: body.error.requestId,
      error: { message: expect.stringContaining("secret-detail") },
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(error.mock.invocationCallOrder[0]).toBeLessThan(
      log.mock.invocationCallOrder[0] ?? 0,
    );
    expect(log.mock.calls[0]?.[0]).toMatchObject({
      message: "request",
      requestId: body.error.requestId,
      status: 500,
      code: "internal_error",
    });
  });
});

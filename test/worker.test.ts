//tests for the whole worker through its HTTP contract: a request in
//a request out, exactly what the runtime does in production.
//
//the worker never creates its own rate limiter: the runtime hands it in
//through 'env'. so the tests hand in a fake one, which answers what the
//test wants and records how it was called.

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const ALLOWED = "https://pokemon-finder-react-b8o.pages.dev";
const IP = "203.0.113.7"; //an address for documentation: never a real client

//the worker's fetch expects an incoming request:  one that arrived from the
//internet, on which cloudflare has set `request.cf` (data center, country...)
//a plain `new request()` has the type of an outgoing request. this is the
//same constructor at runtime, typed as an incoming request
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

//TEMPORARY (C2 part 1 -> part 4): no route uses the database yet, so these
//tests get a stand-in that throws the moment anything touches it. part 4
//replaces it with a real local D1 and deletes this function.
//`as D1Database`: a cast, i.e. "trust me" to TypeScript. acceptable here only
//because the Proxy guarantees any use fails loudly instead of silently.
function unusedDatabase(): D1Database {
  return new Proxy({} as D1Database, {
    get(_target, property) {
      throw new Error(
        `env.DB.${String(property)} used, but no test database exists yet`,
      );
    },
  });
}

interface FakeEnvOptions {
  allowed?: boolean; //what the fake limiter answers
  limiterThrows?: boolean; //simulate an outage of the binding
}

function makeEnv({
  allowed = true,
  limiterThrows = false,
}: FakeEnvOptions = {}) {
  const limit = vi.fn(async () => {
    if (limiterThrows) throw new Error("rate limiter is down: secret-detail");
    return { success: allowed };
  });
  //`satisfies Env`: if the real Env gains a binding (a database),
  //this line stops compling until the fake one too
  const env = {
    API_RATE_LIMITER: { limit },
    DB: unusedDatabase(),
  } satisfies Env;
  return { env, limit };
}

interface RequestOptions {
  method?: string;
  path?: string;
  origin?: string | null;
  ip?: string | null;
  headers?: Record<string, string>;
}

function makeRequest({
  method = "GET",
  path = "/v1/health",
  origin = ALLOWED,
  ip = IP,
  headers = {},
}: RequestOptions = {}): Request<unknown, IncomingRequestCfProperties> {
  const all: Record<string, string> = { ...headers };
  if (origin !== null) all.Origin = origin;
  if (ip !== null) all["CF-Connecting-IP"] = ip;
  return new IncomingRequest(`https://collection-api.test${path}`, {
    method,
    headers: all,
  });
}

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
      error: { code: "not_found", message: "No such route." },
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
    //silence the expected log line, and keep record of it
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv({ limiterThrows: true });

    const res = await worker.fetch(makeRequest(), env);

    expect(res.status).toBe(500);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: { code: "internal_error", message: "Something went wrong." },
    });
    expect(text).not.toContain("secret-detail");
    expect(log).toHaveBeenCalledTimes(1);
  });
});

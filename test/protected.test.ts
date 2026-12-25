//authentication on protected routes, through the whole worker (worker.fetch),
//against the real local D1 (empty and freshly migrated before every test).
//
//the first block walks the route table itself: every route must refuse a request without a
//valide token. so a new route that forgets authentication fails a CI, without
//anyone having to remember to write a test for it

import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateToken } from "../src/auth";
import worker from "../src/index";
import { routeDefinitions } from "../src/routes";
import { ALLOWED, makeEnv, makeRequest, REQUEST_ID } from "./helpers";

//the only routes anyone may call without a token. adding a route here is a
//security decision: it must be made on purpose, in review, never by default.
const PUBLIC_ROUTES = ["GET /v1/health", "POST /v1/collections"];

const label = (route: { method: string; path: string }) =>
  `${route.method} ${route.path}`;

//a concrete URL for a route's path: every ":param" becomes "x"
const concretePath = (path: string) => path.replace(/:[^/]+/g, "x");

//every route except the public ones, with a concrete URL to call
const protectedRoutes = routeDefinitions
  .filter((route) => !PUBLIC_ROUTES.includes(label(route)))
  .map((route) => [label(route), route.method, concretePath(route.path)]);

//creates a collection through the API itself and returns its token
async function createCollection(env: Env): Promise<string> {
  const res = await worker.fetch(
    makeRequest({ method: "POST", path: "/v1/collections" }),
    env,
  );
  const { token } = (await res.json()) as { token: string };
  return token;
}

function withToken(method: string, path: string, authorization: string | null) {
  return makeRequest({
    method,
    path,
    headers: authorization === null ? {} : { Authorization: authorization },
  });
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("the route table", () => {
  it("has exactly the expected public routes, each marked public", () => {
    const marked = routeDefinitions
      .filter((route) => route.access === "public")
      .map(label);

    expect(marked).toEqual(PUBLIC_ROUTES);
  });

  it("has at least one protected route to check", () => {
    expect(protectedRoutes.length).toBeGreaterThan(0);
  });
});

describe.each(protectedRoutes)(
  "%s without a valid token",
  (_label, method, path) => {
    it("answers 401 with a Bearer challenge and no error code when no token is sent", async () => {
      const { env } = makeEnv();
      const res = await worker.fetch(withToken(method, path, null), env);

      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        'Bearer realm="collection-api"',
      );
      expect(await res.json()).toEqual({
        error: {
          code: "unauthorized",
          message:
            "Send the collection token in an Authorization: Bearer header.",
          requestId: expect.stringMatching(REQUEST_ID),
        },
      });
    });

    it.each([
      ["a malformed token", "Bearer nope"],
      ["another scheme", "Basic dXNlcjpwYXNz"],
      ["a well-formed token that opens no collection", null],
    ])("answers 401 invalid_token for %s", async (_kind, authorization) => {
      const { env } = makeEnv();
      await createCollection(env); //so the database is not empty
      const header = authorization ?? `Bearer ${generateToken()}`;

      const res = await worker.fetch(withToken(method, path, header), env);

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

    it("still carries CORS and no-store on the 401", async () => {
      const { env } = makeEnv();
      const res = await worker.fetch(withToken(method, path, null), env);

      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    });
  },
);

describe("GET /v1/collection", () => {
  it("answers 204 with no body and no-store for a valid token", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);

    const res = await worker.fetch(
      withToken("GET", "/v1/collection", `Bearer ${token}`),
      env,
    );

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
  });

  it("accepts each collection's own token", async () => {
    const { env } = makeEnv();
    const first = await createCollection(env);
    const second = await createCollection(env);

    for (const token of [first, second]) {
      const res = await worker.fetch(
        withToken("GET", "/v1/collection", `Bearer ${token}`),
        env,
      );
      expect(res.status).toBe(204);
    }
  });

  it("refuses a token at once when its collection no longer exists (nothing is cached)", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    await testEnv.DB.prepare("DELETE FROM collections").run();

    const res = await worker.fetch(
      withToken("GET", "/v1/collection", `Bearer ${token}`),
      env,
    );

    expect(res.status).toBe(401);
  });
});

describe("the order of checks", () => {
  it("answers 404 for an unknown path before asking for a token", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(withToken("GET", "/v1/nope", null), env);

    expect(res.status).toBe(404);
  });

  it("answers 405 for a known path and the wrong method before asking for a token", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      withToken("PATCH", "/v1/collection", null),
      env,
    );

    expect(res.status).toBe(405);
  });
});

describe("the token after creation", () => {
  it("never appears in any other response, headers or body", async () => {
    const { env } = makeEnv();
    const token = await createCollection(env);
    const requests = [
      withToken("GET", "/v1/collection", `Bearer ${token}`),
      withToken("GET", "/v1/collection", `Bearer ${token}x`), //invalid
      withToken("GET", "/v1/nope", `Bearer ${token}`), //404
      withToken("PATCH", "/v1/collection", `Bearer ${token}`), //405
      withToken("GET", "/v1/health", `Bearer ${token}`),
    ];

    for (const request of requests) {
      const res = await worker.fetch(request, env);
      const headers = JSON.stringify([...res.headers]);
      expect(headers).not.toContain(token.slice(4));
      expect(await res.text()).not.toContain(token.slice(4));
    }
  });
});

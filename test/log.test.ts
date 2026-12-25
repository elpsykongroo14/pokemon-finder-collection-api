//the request id and the logs (src/log.ts, src/index.ts, withRequestId in
//src/https.ts), through the whole worker. the console is spied on, so each
//test sees exactly what would reach Workers Logs.
//
//the logs are part of the security review: what must NEVER appear in
//them is tested as carefully as what must.

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { logInternalError } from "../src/log";
import {
  ALLOWED,
  IP,
  PIKACHU,
  REQUEST_ID,
  authedRequest,
  createCollection,
  makeEnv,
  makeRequest,
  putCardRequest,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

//records console.log and console.error without printing anything
function spyConsole() {
  return {
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
}

//the request lines logged so far, as the objects passed to console.log
function requestLines(log: ReturnType<typeof spyConsole>["log"]) {
  return log.mock.calls
    .map(([first]) => first as Record<string, unknown>)
    .filter((line) => line.message === "request");
}

describe("the request id", () => {
  it("is on every response, as X-Request-Id, and new for each request", async () => {
    spyConsole();
    const { env } = makeEnv();

    const first = await worker.fetch(makeRequest(), env);
    const second = await worker.fetch(makeRequest(), env);

    const a = first.headers.get("X-Request-Id");
    const b = second.headers.get("X-Request-Id");
    expect(a).toMatch(REQUEST_ID);
    expect(b).toMatch(REQUEST_ID);
    expect(a).not.toBe(b);
  });

  it("is in an error's body too, the same as the header", async () => {
    spyConsole();
    const { env } = makeEnv();

    const res = await worker.fetch(makeRequest({ path: "/v1/nope" }), env);
    const body = (await res.json()) as { error: { requestId: string } };

    expect(body.error.requestId).toBe(res.headers.get("X-Request-Id"));
  });

  it("is never taken from the request", async () => {
    spyConsole();
    const { env } = makeEnv();

    const res = await worker.fetch(
      makeRequest({ headers: { "X-Request-Id": "chosen-by-the-client" } }),
      env,
    );

    expect(res.headers.get("X-Request-Id")).toMatch(REQUEST_ID);
  });

  it("does not change a success body", async () => {
    spyConsole();
    const { env } = makeEnv();

    const res = await worker.fetch(makeRequest(), env);

    expect(await res.json()).toEqual({ ok: true });
  });

  it("is on a preflight and on a 204 too, and CORS still applies", async () => {
    spyConsole();
    const { env } = makeEnv();
    const token = await createCollection(env);

    const preflight = await worker.fetch(
      makeRequest({ method: "OPTIONS", path: "/v1/collection" }),
      env,
    );
    const check = await worker.fetch(
      authedRequest(token, "GET", "/v1/collection"),
      env,
    );

    for (const res of [preflight, check]) {
      expect(res.status).toBe(204);
      expect(res.headers.get("X-Request-Id")).toMatch(REQUEST_ID);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED);
    }
  });
});

describe("the request line", () => {
  it("is written once per request, with exactly the fields of RequestLog", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv();

    const res = await worker.fetch(makeRequest(), env);

    expect(requestLines(log)).toEqual([
      {
        message: "request",
        requestId: res.headers.get("X-Request-Id"),
        method: "GET",
        route: "GET /v1/health",
        status: 200,
        code: null,
        durationMs: expect.any(Number),
        colo: null, //no request.cf in tests; Cloudflare sets it in production
        cfRay: null,
      },
    ]);
  });

  it("names the route's pattern, never the raw path", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv();
    const token = await createCollection(env);

    await worker.fetch(putCardRequest(token, "base1-58", PIKACHU), env);

    const put = requestLines(log).at(-1);
    expect(put).toMatchObject({
      method: "PUT",
      route: "PUT /v1/collection/cards/:cardId",
      status: 201,
      code: null,
    });
    expect(JSON.stringify(put)).not.toContain("base1-58");
  });

  it("logs an unknown path as 'unmatched', with its error code", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv();

    await worker.fetch(
      makeRequest({ path: "/v1/<script>alert(1)</script>" }),
      env,
    );

    const line = requestLines(log)[0];
    expect(line).toMatchObject({
      route: "unmatched",
      status: 404,
      code: "not_found",
    });
    expect(JSON.stringify(line)).not.toContain("script");
  });

  it("logs a preflight, so their share of requests can be measured", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv();

    await worker.fetch(
      makeRequest({ method: "OPTIONS", path: "/v1/collection" }),
      env,
    );

    expect(requestLines(log)[0]).toMatchObject({
      method: "OPTIONS",
      route: "OPTIONS (preflight)",
      status: 204,
    });
  });

  it("logs a refusal with its code", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv({ allowed: false });

    await worker.fetch(makeRequest(), env);

    expect(requestLines(log)[0]).toMatchObject({
      status: 429,
      code: "rate_limited",
    });
  });

  it("carries Cloudflare's CF-Ray id when the request has one", async () => {
    const { log } = spyConsole();
    const { env } = makeEnv();

    await worker.fetch(
      makeRequest({ headers: { "CF-Ray": "8f0c1a2b3c4d5e6f-CDG" } }),
      env,
    );

    expect(requestLines(log)[0]?.cfRay).toBe("8f0c1a2b3c4d5e6f-CDG");
  });

  it("never contains the token, the Authorization header, the IP or the body", async () => {
    const { log, error } = spyConsole();
    const { env } = makeEnv();
    const token = await createCollection(env);
    const body = { ...PIKACHU, setName: "UNIQUE-SET-NAME-IN-BODY" };

    //one of each kind of request that carries something sensitive
    await worker.fetch(putCardRequest(token, "base1-58", body), env);
    await worker.fetch(authedRequest(token, "GET", "/v1/collection"), env);
    await worker.fetch(
      authedRequest("pfc_wrong", "GET", "/v1/collection"),
      env,
    );

    const everything = JSON.stringify([log.mock.calls, error.mock.calls]);
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(token.slice(4, 20)); //nor a piece of it
    expect(everything).not.toContain("pfc_wrong");
    expect(everything).not.toMatch(/authorization|bearer/i);
    expect(everything).not.toContain(IP);
    expect(everything).not.toContain("UNIQUE-SET-NAME-IN-BODY");
  });
});

describe("an internal error", () => {
  it("is logged once with the request's id, and the client gets only the id", async () => {
    const { log, error } = spyConsole();
    const { env } = makeEnv({ limiterThrows: true });

    const res = await worker.fetch(makeRequest(), env);
    const id = res.headers.get("X-Request-Id");

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toEqual({
      message: "internal error",
      requestId: id,
      error: {
        name: "Error",
        message: "rate limiter is down: secret-detail",
        stack: expect.any(String),
      },
    });
    //the request line has the same id, so the two can be read together
    expect(requestLines(log)[0]).toMatchObject({
      requestId: id,
      status: 500,
      code: "internal_error",
    });
    expect(await res.text()).not.toContain("secret-detail");
  });

  it("keeps at most 500 characters of an error's message", () => {
    const { error } = spyConsole();

    logInternalError("id", new Error("x".repeat(5000)));

    const line = error.mock.calls[0]?.[0] as { error: { message: string } };
    expect(line.error.message).toHaveLength(500);
  });

  it("logs a thrown value that is not an Error", () => {
    const { error } = spyConsole();

    logInternalError("id", "just a string");

    expect(error.mock.calls[0]?.[0]).toEqual({
      message: "internal error",
      requestId: "id",
      error: { name: "non-Error value", message: "just a string" },
    });
  });
});

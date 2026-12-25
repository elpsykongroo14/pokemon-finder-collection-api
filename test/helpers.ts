//helpers shared by the tests that go through the whole worker (worker.fetch)
//a fake env and a request as it would arrive from the internet.
//
//the database is real: the local D1 that test/apply-migration.ts empties
//and rebuilds before every tests. the rate limiters are fakes, so each test
//decides what they answer and can see how they were called

import { env as testEnv } from "cloudflare:workers";
import { vi } from "vitest";
import type { PutCardRequest } from "../src/contract";
import worker from "../src/index";

export const ALLOWED = "https://pokemon-finder-react-b8o.pages.dev";
export const IP = "203.0.113.7"; //an address for documentation: never a real client

//a version 4 UUID (crypto.randomUUID): the shape of every request id. the
//"4" is the version; the next group starts with 8, 9, a or b (the variant)
export const REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

//the worker's fetch exects an incoming request: one that arrived from the
//internet, on which cloudflare has 'request.cf' (data center, country...)
//a plain 'new Request()' has the type of an outgoing request. this is the
//same constructor at runtime, typed as an incoming request
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

export interface FakeEnvOptions {
  allowed?: boolean; //what the global limiter answers
  createAllowed?: boolean; //what the creation limiter answers
  collectionAllowed?: boolean; //what the per-collection limiter answers
  limiterThrows?: boolean; //simulate an outage of the global limiter binding
}

//a fake rate limiter: answers 'allowed', and records every call.
//vi.fn is given the real method's type, RateLimit["limit"], so the recorded
//calls are typed: without it, 'limit.mock.calls' would be typed as calls with
//no arguments, and a test reading 'calls[0][0].key' would not compile
function fakeLimiter(allowed: boolean, throws = false) {
  return {
    limit: vi.fn<RateLimit["limit"]>(async () => {
      if (throws) throw new Error("rate limiter is down: secret-detail");
      return { success: allowed };
    }),
  };
}

export function makeEnv({
  allowed = true,
  createAllowed = true,
  collectionAllowed = true,
  limiterThrows = false,
}: FakeEnvOptions = {}) {
  const apiLimiter = fakeLimiter(allowed, limiterThrows);
  const createLimiter = fakeLimiter(createAllowed);
  const collectionLimiter = fakeLimiter(collectionAllowed);
  //'satisfies Env': if the real Env gains a binding, this line stops
  //compiling until the fake one has it too
  const env = {
    API_RATE_LIMITER: apiLimiter,
    CREATE_RATE_LIMITER: createLimiter,
    COLLECTION_RATE_LIMITER: collectionLimiter,
    DB: testEnv.DB,
  } satisfies Env;
  return {
    env,
    limit: apiLimiter.limit,
    createLimit: createLimiter.limit,
    collectionLimit: collectionLimiter.limit,
  };
}

export interface RequestOptions {
  method?: string;
  path?: string;
  origin?: string | null;
  ip?: string | null;
  headers?: Record<string, string>;
  body?: string | null; //sent as it is; null for no body
}

export function makeRequest({
  method = "GET",
  path = "/v1/health",
  origin = ALLOWED,
  ip = IP,
  headers = {},
  body = null,
}: RequestOptions = {}): Request<unknown, IncomingRequestCfProperties> {
  const all: Record<string, string> = { ...headers };
  if (origin !== null) all.Origin = origin;
  if (ip !== null) all["CF-Connecting-IP"] = ip;
  return new IncomingRequest(`https://collection-api.test${path}`, {
    method,
    headers: all,
    body,
  });
}

//collections and cards, through the API

//pikachu base set: a valid PUT body for the card "base1-58"
export const PIKACHU: PutCardRequest = {
  quantity: 1,
  setId: "base1",
  setName: "Base",
  setTotal: 102,
  dexNumbers: [25],
};

//creates a collection through the API and returns its token
export async function createCollection(env: Env): Promise<string> {
  const res = await worker.fetch(
    makeRequest({ method: "POST", path: "/v1/collections" }),
    env,
  );
  return ((await res.json()) as { token: string }).token;
}

//a request with the collection token, as the react app will send it
export function authedRequest(
  token: string,
  method: string,
  path: string,
): Request<unknown, IncomingRequestCfProperties> {
  return makeRequest({
    method,
    path,
    headers: { Authorization: `Bearer ${token}` },
  });
}

//PUT /v1/collection/cards/{cardPath}. 'body' is a value to send as JSON, or
//a string to send as it is (to test broken JSON). 'cardPath' goes into the
//URL as given, so a test can send it percent-encoded ("ex10-%3F")
export function putCardRequest(
  token: string,
  cardPath: string,
  body: unknown,
  headers: Record<string, string> = { "Content-Type": "application/json" },
): Request<unknown, IncomingRequestCfProperties> {
  return makeRequest({
    method: "PUT",
    path: `/v1/collection/cards/${cardPath}`,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

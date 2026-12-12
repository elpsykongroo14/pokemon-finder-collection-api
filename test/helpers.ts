//helpers shared by the tests that go through the whole worker (worker.fetch)
//a fake env and a request as it would arrive from the internet.
//
//the database is real: the local D1 that test/apply-migration.ts empties
//and rebuilds before every tests. the rate limiters are fakes, so each test
//decides what they answer and can see how they were called

import { env as testEnv } from "cloudflare:workers";
import { vi } from "vitest";

export const ALLOWED = "https://pokemon-finder-react-b8o.pages.dev";
export const IP = "203.0.113.7"; //an address for documentation: never a real client

//the worker's fetch exects an incoming request: one that arrived from the
//internet, on which cloudflare has 'request.cf' (data center, country...)
//a plain 'new Request()' has the type of an outgoing request. this is the
//same constructor at runtime, typed as an incoming request
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

export interface FakeEnvOptions {
  allowed?: boolean; //what the global limiter answers
  createAllowed?: boolean; //what the creation limiter answers
  limiterThrows?: boolean; //simulate an outage of the global limiter binding
}

//a fake rate limiter: answers 'allowed', and records every call
function fakeLimiter(allowed: boolean, throws = false) {
  return {
    limit: vi.fn(async () => {
      if (throws) throw new Error("rate limiter is down: secret-detail");
      return { success: allowed };
    }),
  };
}

export function makeEnv({
  allowed = true,
  createAllowed = true,
  limiterThrows = false,
}: FakeEnvOptions = {}) {
  const apiLimiter = fakeLimiter(allowed, limiterThrows);
  const createLimiter = fakeLimiter(createAllowed);
  //'satisfies Env': if the real Env gains a binding, this line stops
  //compiling until the fake one has it too
  const env = {
    API_RATE_LIMITER: apiLimiter,
    CREATE_RATE_LIMITER: createLimiter,
    DB: testEnv.DB,
  } satisfies Env;
  return { env, limit: apiLimiter.limit, createLimit: createLimiter.limit };
}

export interface RequestOptions {
  method?: string;
  path?: string;
  origin?: string | null;
  ip?: string | null;
  headers?: Record<string, string>;
}

export function makeRequest({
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

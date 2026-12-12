//the route table: every URL this API answers, in one place.

import { generateToken, hashToken } from "./auth";
import { error, json } from "./https";
import type { Route } from "./router";
import { insertCollection } from "./store";

//what every handler receives 'params' holds the path parameters
//(":carId" -> params.cardId). handlers take only what they need.
export interface HandlerContext {
  request: Request;
  env: Env;
  params: Record<string, string>;
  clientIp: string;
}

export type Handler = (context: HandlerContext) => Promise<Response>;

//liveness: "the worker is running and answering". it deliberately touches
//nothing else (no rate limit state, no database), so a failure here can
//only mean the worker itself is broken. used by the CI smoke test
async function health(): Promise<Response> {
  return json(200, { ok: true });
}

//POST /v1/collections: create a collection and hand its token over, once
//
//POST, no PUT: each call creates a new collections, so calling it twice is
//not the same as calling it once (not idempotent), no request body: there is
//nothing to choose; the server makes the token
async function createCollection({
  env,
  clientIp,
}: HandlerContext): Promise<Response> {
  //the only write anyone can make without a token, so itt has its own
  //tighter limit on top of the global one
  const { success } = await env.CREATE_RATE_LIMITER.limit({ key: clientIp });
  if (!success) {
    return error(
      429,
      "rate_limited",
      "Too many collections created. Try again in a minute.",
      { "Retry-After": "60" },
    );
  }

  const token = generateToken();
  //only the hash is stored; the token itself exists in this function's
  //memory and in the respone body, and nowhere else, ever
  await insertCollection(env.DB, await hashToken(token), Date.now());

  //201 created: a new resources exists, the body is the only copy of the
  //token the client will ever get (no-store keeps cache from keeping one)
  return json(201, { token });
}

export const routes: readonly Route<Handler>[] = [
  { method: "GET", path: "/v1/health", handler: health },
  { method: "POST", path: "/v1/collections", handler: createCollection },
];

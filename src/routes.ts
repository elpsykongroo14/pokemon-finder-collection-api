//the route table: every URL this API answers, in one place.

import { json } from "./https";
import type { Route } from "./router";

//what every handler receives 'params' holds the path parameters
//(":carId" -> params.cardId). handlers take only what they need.
export interface HandlerContext {
  request: Request;
  env: Env;
  params: Record<string, string>;
}

export type Handler = (context: HandlerContext) => Promise<Response>;

//liveness: "the worker is running and answering". it deliberately touches
//nothing else (no rate limit state, no database), so a failure here can
//only mean the worker itself is broken. used by the CI smoke test
async function health(): Promise<Response> {
  return json(200, { ok: true });
}

export const routes: readonly Route<Handler>[] = [
  { method: "GET", path: "/v1/health", handler: health },
];

//the route table: every URL this API answers, in one place.

import { authenticate, generateToken, hashToken } from "./auth";
import { deleteOwnedCard, listCardsByDex, putOwnedCard } from "./cards";
import { deleteWholeCollection, getCollectionSummary } from "./collection";
import { error, json, noContent, unauthorized } from "./https";
import type { Route } from "./router";
import { insertCollection } from "./store";

//what every handler receives 'params' holds the path parameters
//(":carId" -> params.cardId). handlers take only what they need.
export interface HandlerContext {
  request: Request;
  env: Env;
  params: Record<string, string>;
  clientKey: string;
}

export type Handler = (context: HandlerContext) => Promise<Response>;

//what a protected handler receives: everything above, plus the id of the
//collection the request's token opens. a protected handler cannot run
//without one, so it never has to check: the type says it is there
export interface CollectionContext extends HandlerContext {
  collectionId: number;
}

export type CollectionHandler = (
  context: CollectionContext,
) => Promise<Response>;

//every route states who may call it. there is no default: an entry without
//'access' does not compile, so forgetting to decide is impossible
//"public": anyone; the handler gets no collection.
//"collection": a valid collection token is required; the handler gets its id
export type RouteDefinitions =
  | { method: string; path: string; access: "public"; handler: Handler }
  | {
      method: string;
      path: string;
      access: "collection";
      handler: CollectionHandler;
    };

//authentication as a wrapper around a handler (what frameworks call
//"middleware"): the returned handler checks the token first, and calls the
//real one only with a collection  id in hand. so the check is written once,
//and a protected handler cannot be reached around it
//
//then the per collection rate limit (decision D-C16), here for the same
//reason: every protected route gets it, none can forget it. it needs the
//collection id, so it can only run after authentication.
//the per IP limit (src/index.ts) stops one network; this one stops one
//collection, whatever the number of networks: the same token used from many
//IPs, or a runaway client on several devices at once.
function requireCollection(handler: CollectionHandler): Handler {
  return async (context) => {
    const auth = await authenticate(
      context.request.headers.get("Authorization"),
      context.env.DB,
    );
    if (auth.kind !== "authenticated") return unauthorized(auth.kind);

    //the key is the collection's id: stable, one per collection, an never
    //shown to anyone (it leaves no trace a client could see)
    const { success } = await context.env.COLLECTION_RATE_LIMITER.limit({
      key: String(auth.collectionId),
    });
    if (!success) {
      return error(
        429,
        "rate_limited",
        "Too many requests for this collection. Try again in a minute.",
        { "Retry-After": "60" },
      );
    }

    return handler({ ...context, collectionId: auth.collectionId });
  };
}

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
  clientKey,
}: HandlerContext): Promise<Response> {
  //the only write anyone can make without a token, so itt has its own
  //tighter limit on top of the global one
  const { success } = await env.CREATE_RATE_LIMITER.limit({ key: clientKey });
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

//GET /v1/collection: "does this token open a collection?" 204 if it does,
//401 if not. requireCollection already did all the work, so there is
//nothing left to do here. the app uses it to check a collection code pasted
//from another device before switching to it, at the cost of one row read.
async function checkCollection(): Promise<Response> {
  return noContent();
}

export const routeDefinitions: readonly RouteDefinitions[] = [
  { method: "GET", path: "/v1/health", access: "public", handler: health },
  {
    method: "POST",
    path: "/v1/collections",
    access: "public",
    handler: createCollection,
  },
  {
    method: "GET",
    path: "/v1/collection",
    access: "collection",
    handler: checkCollection,
  },
  {
    method: "DELETE",
    path: "/v1/collection",
    access: "collection",
    handler: deleteWholeCollection,
  },
  {
    method: "GET",
    path: "/v1/collection/summary",
    access: "collection",
    handler: getCollectionSummary,
  },
  {
    method: "PUT",
    path: "/v1/collection/cards/:cardId",
    access: "collection",
    handler: putOwnedCard,
  },
  {
    method: "DELETE",
    path: "/v1/collection/cards/:cardId",
    access: "collection",
    handler: deleteOwnedCard,
  },
  {
    method: "GET",
    path: "/v1/collection/cards",
    access: "collection",
    handler: listCardsByDex,
  },
];

export const routes: readonly Route<Handler>[] = routeDefinitions.map(
  (definition): Route<Handler> => ({
    method: definition.method,
    path: definition.path,
    handler:
      definition.access === "public"
        ? definition.handler
        : requireCollection(definition.handler),
  }),
);

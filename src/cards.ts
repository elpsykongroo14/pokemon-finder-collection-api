//the handlers for one collection's cards: /v1/collection/cards...
//
//each handler follows the same steps, in the same order:
//1) validate the input (path, query, body): 400, 413, or 415 on failure;
//2) check the collection's state when a rule depends on it: 409;
//3) run the queries through src/store.ts;
//4) shape the answer with the contract's types.
//aunthetication has already happened: requireCollection (src/routes.ts) only
//calls these with the id of the collection the token opens.

import { readJsonBody } from "./body";
import type { OwnedCard, PutCardResponse } from "./contract";
import { error, json, unauthorized } from "./https";
import type { CollectionContext } from "./routes";
import { getCardState, putCard } from "./store";
import { validateCardId, validatePutCard } from "./validate";

//the most distinct cards one collection may own. a value in
//the code not a database CHECK: raising it is a deploy, not a migration
export const CARD_QUOTA = 5000;

//PUT /v1/collection/cards/{cardId}: mark a card owned or replace what is
//stored about it (quantity, set, pokemon). idempotent: the body is the full
//desired state, so sending it again changes nothing.
export async function putOwnedCard({
  request,
  env,
  params,
  collectionId,
}: CollectionContext): Promise<Response> {
  //1) validation: the path first (cheap), then the body (read with a limit)
  const cardId = validateCardId(params.cardId ?? "");
  if (!cardId.ok) return error(400, cardId.code, cardId.message);

  const body = await readJsonBody(request);
  if (!body.ok) return error(body.status, body.code, body.message);

  const card = validatePutCard(body.value, cardId.value);
  if (!card.ok) return error(400, card.code, card.message);

  //2) the collection's state: 1 row of collections, 1 primary key lookup
  const state = await getCardState(env.DB, collectionId, cardId.value);
  //the collection was deleted between authentication and now: the token no
  //longer opens anything, which is exactly what 401 invalid_token says
  if (state === null) return unauthorized("invalid");

  //the quota only loops stops new cards: changing the quality of a card
  //already owned is always allowed even at the limit.
  //this check is a policy, read before the write: two new cards sent at the
  //same instant when the collection is one below the quota can both pass,
  //so the quota can be exceeed by a few (as many as there are concurrent
  //requests). the COUNT itself stays exact: it is computed inside the write
  //transaction (src/store.ts)
  if (!state.owned && state.cardCount >= CARD_QUOTA) {
    return error(
      409,
      "quota_exceeded",
      `A collection can own at most ${CARD_QUOTA} different cards.`,
    );
  }

  //3) the write: one atomic batch
  await putCard(env.DB, collectionId, cardId.value, card.value, Date.now());

  //4) the answer: what was stored, built from the checked values that were
  //written (no second query). 201 when this request created the card,
  //200 when it replaced an existing once (RFC 9110 requires 201 when a PUT
  //creates its resource). under the race above, both of two simultaneous
  //firsts PUTs may answer 201: the stored state is the same either way.
  const stored: OwnedCard = {
    cardId: cardId.value,
    quantity: card.value.quantity,
    setId: card.value.setId,
    setName: card.value.setName,
    setTotal: card.value.setTotal,
    dexNumbers: card.value.dexNumbers,
  };
  return json(state.owned ? 200 : 201, {
    card: stored,
  } satisfies PutCardResponse);
}

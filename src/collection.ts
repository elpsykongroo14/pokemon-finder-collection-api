//the handlers for the collection as a whole: /v1/collection...
//
//like every protected handler, these run only after requireCollection
//(src/routes.ts) has turned the token into a collection id.

import type { SummaryResponse } from "./contract";
import { json, noContent } from "./https";
import type { CollectionContext } from "./routes";
import { deleteCollection, getSummary } from "./store";

//GET /v1/collection/summary: how many cards and copies the collection owns,
//and its progress in each set ("Base: 3 of 102"). nothing to validate: the
//route takes no input but the token.
export async function getCollectionSummary({
  env,
  collectionId,
}: CollectionContext): Promise<Response> {
  const summary = await getSummary(env.DB, collectionId);
  return json(200, summary satisfies SummaryResponse);
}

//DELETE /v1/collection: delete the collection, all its cards, and its token
//("delete my data"). 204, and from that moment the token opens nothing:
///every later request with it, this one repeated included, answers 401.
//
//idempotent in what it does to the server (deleted stays deleted), though
//not in what it answers: the repeat gets 401, not 204, because the token no
//longer proves anything. HTTP's idempotency is about the effect on the
//server, not the response.
export async function deleteWholeCollection({
  env,
  collectionId,
}: CollectionContext): Promise<Response> {
  await deleteCollection(env.DB, collectionId);
  return noContent();
}

//the contract between collection-api and its clients: every request and
//response body, and every error code, of API version 1.
//
//contract version: 1
//
//types only, no runtime code: the React app keeps a copy of this file
//(decision D-C7), with a note saying which commit it was copied from, so the
//copy must never be able to carry behaviour (or a bug) into the app.
//
//the rule within /v1: changes are additive only. a new route, a new optional
//request field, a new response field or a new error code is allowed; renaming,
//removing or changing the meaning of anything here is a breaking change and
//would need /v2 routes next to these ones.
//
//numbers are JSON numbers; timestamps never leave the server. limits (quantity
//1-99, at most 3 dex numbers...) are enforced by src/validate.ts and written
//in docs/API.md; they are values, not types, so they do not live here.

//every error code this API can send, in the one error format below. a union
//of string literals: a typo is a type error, and the client can switch on the
//full list.
export type ErrorCode =
  //routing and the platform
  | "not_found" //404: no such route
  | "method_not_allowed" //405: the route exists, not with this method
  | "rate_limited" //429: too many requests; see Retry-After
  | "internal_error" //500: a bug or an outage on our side
  //identity
  | "unauthorized" //401: no valid collection token
  //reading the request body
  | "unsupported_media_type" //415: the body is not sent as application/json
  | "payload_too_large" //413: the body is larger than the API accepts
  | "invalid_json" //400: the body is not valid UTF-8 JSON
  //validating what was sent
  | "invalid_body" //400: the body is not a JSON object
  | "invalid_card_id" //400: the card id in the URL is not a TCG card id
  | "invalid_quantity" //400: quantity is not an integer from 1 to 99
  | "invalid_set" //400: setId, setName or setTotal is missing or wrong
  | "invalid_dex_numbers" //400: dexNumbers is not a list of 0-3 dex numbers
  | "invalid_dex" //400: the ?dex= query parameter is missing or wrong
  //the collection's state
  | "quota_exceeded"; //409: the collection owns the most cards allowed

//the body of every error response, whatever the status
export interface ErrorResponse {
  error: {
    code: ErrorCode;
    message: string; //for humans and logs; clients decide on `code`
    //the id of this request in the API's logs (also in the X-Request-Id
    //header of every response). a client shows it with an error, so a
    //report can be matched to its log line. an additive change,
    //contract version 1 still holds
    requestId: string;
  };
}

//GET /v1/health -> 200
export interface HealthResponse {
  ok: true;
}

//POST /v1/collections (no body) -> 201
//the only response that ever contains the token
export interface CreateCollectionResponse {
  token: string; //"pfc_" + 43 base64url characters
}

//GET /v1/collection -> 204, no body (the token is valid), or 401

//PUT /v1/collection/cards/{cardId}: mark a card owned, or replace what is
//stored about it. the body is the card's full desired state, never a change
//("quantity is 2", not "add one"), so sending it twice is harmless.
export interface PutCardRequest {
  quantity: number; //integer, 1-99
  setId: string; //the TCG set id; must be the card id's part before the "-"
  setName: string; //the set's name, as the TCG API gives it
  setTotal: number; //the set's `total` (secret rares included), not printedTotal
  dexNumbers: number[]; //National Dex numbers shown on the card: 0 to 3, distinct
}

//what the API stores about one owned card
export interface OwnedCard {
  cardId: string;
  quantity: number;
  setId: string;
  setName: string;
  setTotal: number;
  dexNumbers: number[]; //ascending
}

//PUT /v1/collection/cards/{cardId} -> 201 when the card was not owned before
//(this request created it), 200 when it was (this request replaced it).
//409 quota_exceeded when a NEW card would pass the collection's quota.
//wrapped in an object so fields can be added next to `card` later
export interface PutCardResponse {
  card: OwnedCard;
}

//DELETE /v1/collection/cards/{cardId} -> 204, no body
//(also when the card was not owned: the requested state is true)

//GET /v1/collection/cards?dex=N -> 200
export interface OwnedCardQuantity {
  cardId: string;
  quantity: number;
}

export interface CardsByDexResponse {
  cards: OwnedCardQuantity[]; //ordered by cardId
}

//GET /v1/collection/summary -> 200
export interface SetProgress {
  setId: string;
  setName: string;
  owned: number; //distinct cards of this set the collection owns
  total: number; //the set's total, as sent when its cards were marked
}

export interface SummaryResponse {
  cards: number; //distinct cards owned
  copies: number; //sum of quantities
  sets: SetProgress[]; //ordered by setId
}

//DELETE /v1/collection -> 204, no body: the collection, its cards and its
//token are deleted. the token stops working at once: any later request with
//it (this one repeated included) answers 401.

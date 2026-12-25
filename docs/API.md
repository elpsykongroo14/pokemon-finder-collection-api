# Collection API reference (v1)

The contract between the collection API and its clients. The types are in
[`src/contract.ts`](../src/contract.ts), which the React app copies. This document describes the same contract for people: every route, with
real requests and responses.

`test/api-doc.test.ts` checks this file against the code: every route in
`src/routes.ts` must have a section here (and every section a route), and every
error code in `src/contract.ts` must appear in the error code table. A route or
an error code added without its documentation fails CI.

The examples were captured from `wrangler dev`. Tokens are shortened to
`pfc_…`. Response headers are trimmed to the ones that matter.

## Basics

- **Base URL:** `https://collection-api.tcg-proxy.workers.dev` (locally,
  `http://localhost:8787` with `npm run dev`).
- **Versioning:** every route is under `/v1`. Within v1, changes are
  **additive only** (a new route, field or error code). A rename, a removal or a
  change of meaning would be a new version, `/v2`, next to `/v1`.
- **Bodies** are JSON (`Content-Type: application/json`), UTF-8, at most
  2,048 bytes.
- **Responses** carry `Cache-Control: no-store` (they are about one user's
  data) and `X-Content-Type-Options: nosniff`.
- **Every response** carries `X-Request-Id`: a random id (a version 4 UUID)
  that names this request in the API's logs. It is never taken from the
  request. Errors repeat it in their body (below).
- **Timestamps** never leave the server.

### Authentication

There are no accounts. `POST /v1/collections` returns a **collection token**
(`pfc_` + 43 base64url characters), exactly once. Every route marked
**token: required** needs it:

```http
Authorization: Bearer pfc_…
```

Without a valid token the answer is `401 unauthorized`, with a challenge
header (RFC 6750):

```http
WWW-Authenticate: Bearer realm="collection-api"
WWW-Authenticate: Bearer realm="collection-api", error="invalid_token"
```

The first form answers a request with no token; the second, a token that is
malformed, unknown or belongs to a deleted collection. The answer never says
which, nor whether a collection exists. A client that gets `401` on a stored
token should forget it: its collection is gone.

### Browsers (CORS)

Allowed origins: the React app's Pages hosts and `localhost:5173` / `4173`.
Every request with a token is preceded by a preflight (`OPTIONS`), which the
browser caches for 2 hours **per URL**. `POST /v1/collections` is a "simple
request" (no body, no token) and has no preflight. CORS decides which pages may
read the answers; it is not what protects the data: the token is.

### Order of checks

1. Preflight (`OPTIONS`) → `204`.
2. Rate limit: 60 requests per 60 s per IP → `429` (`Retry-After: 60`).
   `POST /v1/collections` also has its own: 3 per 60 s per IP. An IPv6
   client is counted by its /64 prefix (its first 64 bits), not by its full
   address.
3. Routing → `404` (no such path) or `405` (wrong method, with `Allow`).
4. Authentication → `401`.
5. Rate limit per collection: 60 requests per 60 s per collection, whatever
   the IP → `429` (`Retry-After: 60`).
6. Validation of the path, query and body → `400`, `413`, `415`.
7. The collection's state → `409`.
8. The operation.

A client that has not authenticated never learns what a valid body looks like.

### Limits

| What                           | Limit                                                     |
| ------------------------------ | --------------------------------------------------------- |
| Distinct cards per collection  | 5,000 (the quantity of an owned card can always change)   |
| Quantity of a card             | 1 to 99                                                   |
| Pokémon (dex numbers) per card | 0 to 3, distinct, each 1 to 1025                          |
| Set name                       | 1 to 100 characters, no control characters or edge spaces |
| Set total                      | 1 to 999                                                  |
| Request body                   | 2,048 bytes                                               |
| Requests                       | 60 per 60 s per IP (IPv6: per /64); creation 3 per 60 s   |
| Requests with a token          | Also 60 per 60 s per collection                           |

### Errors

Every error has the same shape. Clients decide on `code`; `message` is for
people and logs; `requestId` (the same as the `X-Request-Id` header) is what a
client shows with an error, so a report can be matched to its log line.

```json
{
  "error": {
    "code": "invalid_quantity",
    "message": "quantity must be an integer from 1 to 99",
    "requestId": "3f1c2a9e-7b4d-4e0a-9c55-0d2f8b6a1e47"
  }
}
```

`requestId` was added in C5 (2026-12). It is additive, so the contract is
still version 1.

| Status | Code                     | Meaning                                                          |
| ------ | ------------------------ | ---------------------------------------------------------------- |
| 400    | `invalid_json`           | The body is not valid UTF-8 JSON (or is empty)                   |
| 400    | `invalid_body`           | The body is JSON but not an object                               |
| 400    | `invalid_card_id`        | The card id in the URL is not a TCG card id                      |
| 400    | `invalid_quantity`       | `quantity` is not an integer from 1 to 99                        |
| 400    | `invalid_set`            | `setId`, `setName` or `setTotal` is missing or wrong             |
| 400    | `invalid_dex_numbers`    | `dexNumbers` is not a list of 0 to 3 distinct dex numbers        |
| 400    | `invalid_dex`            | The `dex` query parameter is missing, repeated or out of range   |
| 401    | `unauthorized`           | No valid collection token                                        |
| 404    | `not_found`              | No such route                                                    |
| 405    | `method_not_allowed`     | The route exists, not with this method (see `Allow`)             |
| 409    | `quota_exceeded`         | A new card would pass the collection's 5,000-card quota          |
| 413    | `payload_too_large`      | The body is larger than 2,048 bytes                              |
| 415    | `unsupported_media_type` | The body is not sent as `application/json`                       |
| 429    | `rate_limited`           | Too many requests; wait `Retry-After` seconds                    |
| 500    | `internal_error`         | A bug or an outage on our side; the details are only in our logs |

## Routes

### GET /v1/health

Liveness: the Worker is running. Token: no. Touches nothing else (no database),
so the smoke tests can tell "the Worker is down" from anything else.

```http
GET /v1/health
```

```http
HTTP/1.1 200 OK

{"ok":true}
```

### POST /v1/collections

Create a collection, and receive its token. Token: no. No body. Not idempotent:
each call creates a new collection. Its own rate limit: 3 per 60 s per IP.

```http
POST /v1/collections
```

```http
HTTP/1.1 201 Created

{"token":"pfc_…"}
```

This is the **only** response that ever contains the token. The API keeps only
its SHA-256 hash: a lost token cannot be recovered.

Errors: `429 rate_limited`.

### GET /v1/collection

Check a token: does it open a collection? Token: required. Used by the app
before switching to a collection code pasted from another device. Cost: one row
read.

```http
GET /v1/collection
Authorization: Bearer pfc_…
```

```http
HTTP/1.1 204 No Content
```

Errors: `401 unauthorized`.

### DELETE /v1/collection

Delete the collection, all its cards, and its token ("delete my data").
Token: required.

```http
DELETE /v1/collection
Authorization: Bearer pfc_…
```

```http
HTTP/1.1 204 No Content
```

From this moment the token opens nothing: every request with it, this one
repeated included, answers `401`. The deletion itself is idempotent (deleted
stays deleted); the answer to a repeat is not.

Errors: `401 unauthorized`.

### GET /v1/collection/summary

How many cards and copies the collection owns, and its progress in each set.
Token: required. Sets are ordered by `setId`; `total` is the set's total as sent
when its cards were marked (the largest, if they differ), and `setName` the name
sent with the latest write to one of its cards.

```http
GET /v1/collection/summary
Authorization: Bearer pfc_…
```

```http
HTTP/1.1 200 OK

{
  "cards": 3,
  "copies": 5,
  "sets": [
    { "setId": "base1", "setName": "Base", "owned": 1, "total": 102 },
    { "setId": "ex10", "setName": "Unseen Forces", "owned": 1, "total": 145 },
    { "setId": "sm9", "setName": "Team Up", "owned": 1, "total": 198 }
  ]
}
```

`cards` counts distinct cards; `copies` sums their quantities. Cost: about 1
row read per set the collection owns cards of, whatever the number of cards.

Errors: `401 unauthorized`.

### PUT /v1/collection/cards/{cardId}

Mark a card owned, or replace what is stored about it. Token: required.
**Idempotent:** the body is the card's full desired state ("quantity is 3",
never "add one"), so a retry after a lost response is harmless.

`{cardId}` is the TCG card id, **percent-encoded** (`encodeURIComponent`): the
id `ex10-?` is sent as `ex10-%3F`, or its `?` would start a query string.

```http
PUT /v1/collection/cards/sm9-33
Authorization: Bearer pfc_…
Content-Type: application/json

{"quantity":1,"setId":"sm9","setName":"Team Up","setTotal":198,"dexNumbers":[644,25]}
```

| Field        | Type      | Rule                                                          |
| ------------ | --------- | ------------------------------------------------------------- |
| `quantity`   | integer   | 1 to 99                                                       |
| `setId`      | string    | The card id's part before the `-` (`sm9` for `sm9-33`)        |
| `setName`    | string    | The set's name from the TCG API                               |
| `setTotal`   | integer   | The set's `total` (secret rares included), not `printedTotal` |
| `dexNumbers` | integer[] | National Dex numbers shown on the card: 0 to 3, distinct      |

Fields not in this table are ignored.

```http
HTTP/1.1 201 Created

{"card":{"cardId":"sm9-33","quantity":1,"setId":"sm9","setName":"Team Up","setTotal":198,"dexNumbers":[25,644]}}
```

`201` when this request created the card, `200` when it replaced one already
owned; the body is the same. `dexNumbers` comes back sorted.

Errors: `400` (`invalid_card_id`, `invalid_json`, `invalid_body`,
`invalid_quantity`, `invalid_set`, `invalid_dex_numbers`), `401 unauthorized`,
`409 quota_exceeded` (only for a card not yet owned), `413 payload_too_large`,
`415 unsupported_media_type`.

### DELETE /v1/collection/cards/{cardId}

Unmark a card. Token: required. **Idempotent:** `204` whether or not the card
was owned; a repeat changes nothing.

```http
DELETE /v1/collection/cards/base1-58
Authorization: Bearer pfc_…
```

```http
HTTP/1.1 204 No Content
```

Errors: `400 invalid_card_id`, `401 unauthorized`.

### GET /v1/collection/cards

The owned cards showing one Pokémon, with their quantities, ordered by
`cardId`. Token: required. Query: `dex`, exactly once, 1 to 1025. The app
already knows every card of that Pokémon (from the TCG proxy); this answers
which of them are owned.

```http
GET /v1/collection/cards?dex=25
Authorization: Bearer pfc_…
```

```http
HTTP/1.1 200 OK

{"cards":[{"cardId":"base1-58","quantity":3},{"cardId":"sm9-33","quantity":1}]}
```

An empty list when nothing showing that Pokémon is owned. Cards showing no
Pokémon (trainers, energies) never appear here; they count in the summary.

Errors: `400 invalid_dex`, `401 unauthorized`.

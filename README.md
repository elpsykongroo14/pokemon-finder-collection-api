# collection-api

A Cloudflare Worker (TypeScript) that stores
[Pokémon Finder](https://github.com/elpsykongroo14/pokemon-finder-react) card
collections in a D1 database. There are no accounts: a collection is identified
by a capability token. The design is in [`docs/DESIGN.md`](docs/DESIGN.md).

Live at `https://collection-api.tcg-proxy.workers.dev`.

**Status:** roadmap phase C4 done: every route below works, is validated, and
is tested through HTTP against a real local D1. The React app does not use it
yet.

## Routes

The full reference, with requests, responses, limits and every error code, is
[`docs/API.md`](docs/API.md). The types are in [`src/contract.ts`](src/contract.ts).

| Method and path                        | Token    | Answer                                                        |
| -------------------------------------- | -------- | ------------------------------------------------------------- |
| `GET /v1/health`                       | no       | `200 {"ok":true}`                                             |
| `POST /v1/collections`                 | no       | `201 {"token":"pfc_…"}`: the only time the token is ever sent |
| `GET /v1/collection`                   | required | `204` if the token opens a collection                         |
| `DELETE /v1/collection`                | required | `204`; the collection, its cards and its token are deleted    |
| `GET /v1/collection/summary`           | required | `200`: totals and progress per set                            |
| `PUT /v1/collection/cards/{cardId}`    | required | `201` (new) or `200` (replaced) with the stored card          |
| `DELETE /v1/collection/cards/{cardId}` | required | `204`, whether or not the card was owned                      |
| `GET /v1/collection/cards?dex=N`       | required | `200`: the owned cards showing Pokémon N                      |
| anything else                          |          | `404` or `405` (below)                                        |

## The collection token

There are no accounts. `POST /v1/collections` creates a collection and returns
its **token** (`pfc_` + 43 base64url characters, 256 random bits). Whoever holds
the token can use the collection, so it is a secret:

- send it on every protected route as `Authorization: Bearer pfc_…`;
- the API stores only its SHA-256 hash, so a copy of the database grants
  nothing, and a lost token cannot be recovered;
- a protected route without a valid token answers `401 unauthorized` with a
  `WWW-Authenticate: Bearer realm="collection-api"` challenge (plus
  `error="invalid_token"` when a token was sent but is not valid). The answer
  never says whether a collection exists.

Every error has the same shape:

```json
{ "error": { "code": "not_found", "message": "No such route." } }
```

## What happens to a request, in order

1. **Preflight:** `OPTIONS` is answered with `204` and the CORS preflight
   headers (`Max-Age` 7200 s). Nothing else runs.
2. **Rate limit:** 60 requests per 60 s per client IP (`429` with
   `Retry-After: 60` above that). Preflights are not counted.
   `POST /v1/collections` has a second limit of its own: 3 per 60 s per IP. An IPv6 client is counted by its /64 prefix (`src/ip.ts`): one connection
   usually owns a whole /64, so a full address would be a free new key.
3. **Routing:** `404 not_found` for an unknown path (a trailing slash counts as
   a different path), `405 method_not_allowed` with an `Allow` header for a known
   path and the wrong method.
4. **Authentication**, for protected routes only: `401` without a valid token.
   Then a second rate limit, **per collection**: 60 requests per 60 s for one
   collection, whatever the IP (`429`). It stops one token used from many
   networks, or a client stuck in a loop on several devices.
5. **Validation** of the path, query and body (`src/validate.ts`, `src/body.ts`):
   `400` with a precise code, `413` for a body over 2 KB, `415` for a body not
   sent as JSON.
6. **The collection's state:** `409 quota_exceeded` for a new card beyond
   5,000 distinct cards.
7. **Handler:** the queries in `src/store.ts`. A write that touches several
   tables is one `db.batch`, which D1 runs as one transaction.

Every response, errors included, gets `Vary: Origin`, plus
`Access-Control-Allow-Origin` for allowed origins, and an `X-Request-Id`
(repeated in error bodies). An unexpected error becomes `500 internal_error`
with a fixed message; the details go to the log only.

## Logs

`src/log.ts` writes **one structured line per request** (an object, so Workers
Logs indexes its fields) and one per internal error, both with the request's
id:

```js
{
  message: ("request",
    requestId,
    method,
    route,
    status,
    code,
    durationMs,
    colo,
    cfRay);
}
```

- `route` is the route's pattern (`PUT /v1/collection/cards/:cardId`), never
  the raw path; `unmatched` for a `404` or `405`.
- **Never logged:** the token, any request header, the client IP, the query
  string, bodies, the collection id. The type `RequestLog` is the allowlist: a
  field that is not in it does not compile.
- Cloudflare's automatic per-request log (the "invocation log") is **off**
  (`observability.logs.invocation_logs` in `wrangler.jsonc`, decision D-C19):
  it records request headers and the client IP.
- Live: `npx wrangler tail`. Stored (up to 7 days on the Free plan): the
  Worker's **Logs** tab in the Cloudflare dashboard. A user's error shows a
  request id: search for it there.

## Who may call it from a browser (CORS)

The same allowlist as
[tcg-proxy](https://github.com/elpsykongroo14/pokemon-finder-tcg-proxy):
`http://localhost:5173`, `http://localhost:4173`, and the React app's Pages
production and preview hosts (`https://*.pokemon-finder-react-b8o.pages.dev`,
one subdomain label at most). **If the app's host changes, change both repos.**

## Configuration

| Name                      | Kind                                       | Where it lives   |
| ------------------------- | ------------------------------------------ | ---------------- |
| `API_RATE_LIMITER`        | rate limiting binding (every request)      | `wrangler.jsonc` |
| `CREATE_RATE_LIMITER`     | rate limiting binding (creation)           | `wrangler.jsonc` |
| `DB`                      | D1 database `collection-api` (region WEUR) | `wrangler.jsonc` |
| `COLLECTION_RATE_LIMITER` | rate limiting binding (per collection)     | `wrangler.jsonc` |

There are no secrets. The `Env` type is generated from `wrangler.jsonc` by
`npm run types` into `worker-configuration.d.ts`, which is **not committed**:
`npm run typecheck` regenerates it every time.

## Run it locally

Node 22, like CI.

```bash
npm ci
npm run types   # once after cloning, so your editor knows the Env type
npm run dev     # applies pending local migrations, then http://localhost:8787
bash scripts/walkthrough.sh http://localhost:8787   # every route, end to end
```

`npm run dev` first applies any pending migration to the **local** D1 database
(a SQLite file under `.wrangler/state/`, not committed), then starts
`wrangler dev`, so the local schema can never fall behind the code. `wrangler
dev` also simulates the rate limiters.

`scripts/walkthrough.sh` creates a collection, uses every route, checks each
status and body, and deletes the collection again, even when a check fails. It
needs `bash` and `curl` (Git Bash on Windows).

## Database

The schema is built only by the numbered SQL files in `migrations/`, applied in
order. Each database records which ones it has applied (table `d1_migrations`).

```bash
npm run migrations:status   # what is pending, locally and on the remote database
npx wrangler d1 migrations apply collection-api --local   # (npm run dev does it)
npx wrangler d1 execute collection-api --local --command "SELECT ..."
rm -rf .wrangler/state      # throw the local database away; npm run dev rebuilds
```

- **Always write `--local` or `--remote`.** `--remote` is the real database.
- **Never edit a migration that has been applied to a shared database**
  (remote, staging): write a new one. Wrangler does not notice an edited file.
- Every table is `STRICT`; tables with a composite key are `WITHOUT ROWID`. leaves them wrong. `npm run db:drift -- --local` (or `--remote`) lists any
  disagreement, and exits with 1 if it finds one.
  The reasons are in `docs/DESIGN.md`.
- **`owned_sets` and `collections.card_count` are derived data:** running
  totals of `owned_cards`, changed in the same batch as each card. Every write
  goes through `src/store.ts`; a statement that changes `owned_cards` by hand
  leaves them wrong. `scripts/owned-sets-drift.sql` lists any disagreement
  (no rows means none); its header has the commands.
- **Migrate, then deploy.** Until CI migrates, a pull request that
  adds a migration is applied to the remote database by hand **after** CI is
  green and **before** merging, because merging deploys. A migration must be
  additive (old code keeps working with the new schema).

## Checks

| Command                  | What it checks                                                                  |
| ------------------------ | ------------------------------------------------------------------------------- |
| `npm run format:check`   | Prettier formatting (`npm run format` fixes it)                                 |
| `npm run lint`           | ESLint with typescript-eslint                                                   |
| `npm run typecheck`      | `wrangler types`, then `tsc --noEmit` (src and tests)                           |
| `npm test`               | Vitest inside workerd: unit, HTTP, store and schema tests                       |
| (CI) migrations          | `migrations apply --local` on a fresh database: the path Wrangler uses remotely |
| `npm run deploy:dry-run` | bundles and lists bindings, uploads nothing                                     |

The tests run inside workerd, the Workers runtime, through
`@cloudflare/vitest-plugin`. Before **each test**, `test/apply-migrations.ts`
deletes all local test data and rebuilds the schema from `migrations/`, so every
test starts from an empty database built exactly as production's is. The rate
limiters stay fakes, passed in through `env` (`test/helpers.ts`).

`test/protected.test.ts` walks the route table: every route that is not on its
short list of public routes must answer `401` without a valid token, so a new
route that forgets authentication fails CI. `test/api-doc.test.ts` does the
same for documentation: every route and every error code must be in
`docs/API.md`.

All SQL lives in `src/store.ts`, and the store tests check each real query's
plan and the rows it reads and writes. A change that makes
a common operation more expensive fails a test, so it has to be a decision.

## Deploy

Only CI deploys (`.github/workflows/pipeline.yml`). Pull requests run every check
above. A push to `main` runs them again, deploys, then runs
`scripts/smoke.sh` against production.

- The Cloudflare API token lives in the GitHub environment `production`
  (deployments from `main` only). It is used by this repo only, and has the
  Workers **Editor** role on this one Worker: it can deploy `collection-api` and
  nothing else.
- Creating a Worker needs a broader role than deploying one, so the Worker was
  created once by hand in the Cloudflare dashboard, then CI took over.
- `API_URL` (the base URL for the smoke test) is a variable of the
  `production` environment.

## Version notes

- **Vitest is on 4.x.** `@cloudflare/vitest-plugin` (the new name of
  `@cloudflare/vitest-pool-workers`) supports Vitest 4.1 and 5; upgrading to 5 is
  a separate `chore:` change.
- **TypeScript stays on 6.0** until `typescript-eslint` supports TypeScript 7.
- **Prettier is pinned exactly:** a formatting change only ever comes from a
  commit that upgrades Prettier.
- **`compatibility_date`** changes in its own commit, after reading the
  compatibility-flags changelog.

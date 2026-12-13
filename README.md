# collection-api

A Cloudflare Worker (TypeScript) that will store
[Pokémon Finder](https://github.com/elpsykongroo14/pokemon-finder-react) card
collections in a D1 database. There are no accounts: a collection is identified
by a capability token. The design is in [`docs/DESIGN.md`](docs/DESIGN.md).

Live at `https://collection-api.tcg-proxy.workers.dev`.

**Status:** roadmap phase C3 done. A collection can be created, and its token
checked; the routes that read and change a collection's cards arrive in C4.

## Routes

| Method and path        | Token    | Answer                                                        |
| ---------------------- | -------- | ------------------------------------------------------------- |
| `GET /v1/health`       | no       | `200 {"ok":true}`                                             |
| `POST /v1/collections` | no       | `201 {"token":"pfc_…"}`: the only time the token is ever sent |
| `GET /v1/collection`   | required | `204` if the token opens a collection                         |
| anything else          |          | `404` or `405` (below)                                        |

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
   `POST /v1/collections` has a second limit of its own: 3 per 60 s per IP.
3. **Routing:** `404 not_found` for an unknown path (a trailing slash counts as
   a different path), `405 method_not_allowed` with an `Allow` header for a known
   path and the wrong method.
4. **Authentication**, for protected routes only: `401` without a valid token.
5. **Handler.**

Every response, errors included, gets `Vary: Origin`, plus
`Access-Control-Allow-Origin` for allowed origins. An unexpected error becomes
`500 internal_error` with a fixed message; the details go to the log only.

## Who may call it from a browser (CORS)

The same allowlist as
[tcg-proxy](https://github.com/elpsykongroo14/pokemon-finder-tcg-proxy):
`http://localhost:5173`, `http://localhost:4173`, and the React app's Pages
production and preview hosts (`https://*.pokemon-finder-react-b8o.pages.dev`,
one subdomain label at most). **If the app's host changes, change both repos.**

## Configuration

| Name                  | Kind                                       | Where it lives   |
| --------------------- | ------------------------------------------ | ---------------- |
| `API_RATE_LIMITER`    | rate limiting binding (every request)      | `wrangler.jsonc` |
| `CREATE_RATE_LIMITER` | rate limiting binding (creation)           | `wrangler.jsonc` |
| `DB`                  | D1 database `collection-api` (region WEUR) | `wrangler.jsonc` |

There are no secrets. The `Env` type is generated from `wrangler.jsonc` by
`npm run types` into `worker-configuration.d.ts`, which is **not committed**:
`npm run typecheck` regenerates it every time.

## Run it locally

Node 22, like CI.

```bash
npm ci
npm run types   # once after cloning, so your editor knows the Env type
npm run dev     # http://localhost:8787
curl -i http://localhost:8787/v1/health
curl -i -X POST http://localhost:8787/v1/collections          # prints a token
curl -i http://localhost:8787/v1/collection -H "Authorization: Bearer pfc_…"
```

`wrangler dev` simulates the rate limiter locally, and uses a **local** D1
database (a SQLite file under `.wrangler/state/`, not committed).

## Database

The schema is built only by the numbered SQL files in `migrations/`, applied in
order. Each database records which ones it has applied (table `d1_migrations`).

```bash
npx wrangler d1 migrations list  collection-api --local   # what is pending
npx wrangler d1 migrations apply collection-api --local   # apply it
npx wrangler d1 execute collection-api --local --command "SELECT ..."
rm -rf .wrangler/state   # throw the local database away; apply again to rebuild
```

- **Always write `--local` or `--remote`.** `--remote` is the real database.
- **Never edit a migration that has been applied to a shared database**
  (remote, staging): write a new one. Wrangler does not notice an edited file.
- Every table is `STRICT`; tables with a composite key are `WITHOUT ROWID`.
  The reasons are in `docs/DESIGN.md` and the roadmap's decisions D-C8 and D-C14.

## Checks

| Command                  | What it checks                                            |
| ------------------------ | --------------------------------------------------------- |
| `npm run format:check`   | Prettier formatting (`npm run format` fixes it)           |
| `npm run lint`           | ESLint with typescript-eslint                             |
| `npm run typecheck`      | `wrangler types`, then `tsc --noEmit` (src and tests)     |
| `npm test`               | Vitest inside workerd: unit, HTTP, store and schema tests |
| `npm run deploy:dry-run` | bundles and lists bindings, uploads nothing               |

The tests run inside workerd, the Workers runtime, through
`@cloudflare/vitest-plugin`. Before **each test**, `test/apply-migrations.ts`
deletes all local test data and rebuilds the schema from `migrations/`, so every
test starts from an empty database built exactly as production's is. The rate
limiters stay fakes, passed in through `env` (`test/helpers.ts`).

`test/protected.test.ts` walks the route table: every route that is not on its
short list of public routes must answer `401` without a valid token, so a new
route that forgets authentication fails CI. All SQL lives in `src/store.ts`,
and the tests check the real queries' plans and row costs.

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

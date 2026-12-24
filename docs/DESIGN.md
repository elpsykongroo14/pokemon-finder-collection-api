# Collection API: design

**Status:** Approved for implementation, 2026-11-29 (roadmap phase C0).
Updated 2026-12-09 after C2 (the schema as built and measured), 2026-12-12
after C3 (identity as built) and 2026-12-19 after C4 (the API as built);
history in section 10.
**Owner:** Ali (`elpsykongroo14`)
**Roadmap item:** R12 "Collection tracker"
**Repository:** `pokemon-finder-collection-api` (this repo)

## 1. Context

Pokémon Finder is a React app on Cloudflare Pages. It reads Pokémon TCG cards
through a stateless proxy Worker (`pokemon-finder-tcg-proxy`). Favorites and the
team are stored in the browser (`localStorage`), which suits them: they are
small, per-device, and nothing important is lost if they disappear.

A card collection is different. It grows to thousands of entries over months,
people want it on more than one device, and it needs queries ("how many cards
from this set do I own?"). That needs a server that owns the data: this service.

The proxy holds a disposable cache. This service holds the **source of truth**:
if it loses a row, the row is gone. Durability, backups, migrations and access
control all follow from that.

## 2. Goals

### Functional requirements

| ID  | Requirement                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------- |
| FR1 | On the Library, the user can mark any card as owned, and unmark it.                                                         |
| FR2 | The user can set an owned card's quantity, from 1 to 99.                                                                    |
| FR3 | For the Pokémon shown, the app displays "You own X of Y [Pokémon] cards".                                                   |
| FR4 | The app displays progress per set: "Base Set: X of Y", where Y is the set's `total` (secret rares included).                |
| FR5 | The collection is stored on the server and survives clearing site data, as long as the user kept their collection code.     |
| FR6 | The user can see and copy their collection code in Settings, and enter a code on another device to use the same collection. |
| FR7 | The user can delete the whole collection from Settings, after a confirmation.                                               |
| FR8 | Visitors who never mark a card create nothing on the server (lazy provisioning).                                            |

### Non-functional requirements

| ID   | Quality         | Requirement                                                                                                                                  |
| ---- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR1 | Latency         | Marking a card looks instant (optimistic update); the server confirms in the background, and a failure rolls the change back with a message. |
| NFR2 | Cost            | Runs on the Workers Free plan with headroom (section 5).                                                                                     |
| NFR3 | Availability    | No single client can exhaust the shared daily budget. Rate limits and quotas are availability features.                                      |
| NFR4 | Durability      | A deploy or migration cannot silently lose data. Restore from backup has been practised.                                                     |
| NFR5 | Privacy         | No personal data: no names, emails or passwords. Stored: card ids, quantities, set facts, timestamps, a hash of the token.                   |
| NFR6 | Security        | Only the holder of a collection's token can read or change it. The token is never stored in plain form and never logged.                     |
| NFR7 | Consistency     | A confirmed write is visible to the next read from any device. Two devices changing different cards never overwrite each other.              |
| NFR8 | Maintainability | Same conventions as the other repos: CI on every PR, tests through HTTP, Conventional Commits, a runbook.                                    |

## 3. Non-goals

- No user accounts, passwords, emails or OAuth login.
- No card prices or market values.
- No trading, sharing or public collection pages.
- No offline queue or background sync. Writes need a connection.
- No tracking of variants or condition (reverse holo, first edition, "near mint").
  "Owned" means "at least one copy of this card id".
- No change to how the Library fetches cards from the proxy.
- No migration of favorites or the team to the server.

## 4. Design

### 4.1 Architecture

```
Browser (React app on Cloudflare Pages)
   │ GET cards                    │ GET/PUT/DELETE collection (+ preflights)
   ▼                              ▼
tcg-proxy Worker (unchanged)   collection-api Worker (TypeScript)
   │                              │  rate limiters
   ▼                              ▼
Pokémon TCG API                D1 database (SQLite)
```

- A separate Worker, in its own repository, with its own pipeline and its own
  Cloudflare token (decision D-C1). Code that is deployed on its own is
  versioned on its own.
- URL: `https://collection-api.tcg-proxy.workers.dev` (confirmed on the first
  deploy, C1).
- Routing is a small hand-written router (D-C3).

### 4.2 Identity: capability token

- There are no accounts. On the user's first "mark owned", the app calls
  `POST /v1/collections`. The API generates a long random token (256 bits from
  Web Crypto, prefixed `pfc_`), stores only its SHA-256 hash, and returns the
  token once.
- The app stores the token in `localStorage` and sends it on every request as
  `Authorization: Bearer <token>`. Whoever holds the token can read and change
  the collection: the token is both identity and permission.
- An unknown or missing token gets `401`, without revealing whether a
  collection ever existed.
- _(As built in C3.)_ Token: `pfc_` + 43 base64url characters (32 bytes from
  `crypto.getRandomValues`). Stored: SHA-256 of the whole token, 64 lowercase
  hex characters; no salt, because the lookup needs the same hash every time
  (one read in the `UNIQUE` index); a fast hash is enough for a 256-bit random
  secret, unlike a password. Every route states its access (`public` or
  `collection`); protected handlers are wrapped so they only run with a
  collection id. `GET /v1/collection` answers `204` for a valid token, so the
  app can check a pasted code before using it. Creation has its own rate limit,
  3 per 60 s per IP (D-C15).
- The token is shown in Settings as the "collection code", to copy to another
  device.
- Accepted limits: a lost code means a lost collection (no recovery); anyone
  who obtains the code has full access. Settings must say so plainly.

### 4.3 Data (as built in C2: `migrations/0001_initial.sql`)

Three tables, all `STRICT` (a value of the wrong type is an error, not silently
stored). The two tables with a composite primary key are also `WITHOUT ROWID`:
stored as one B-tree keyed by that primary key, so an insert writes one row
instead of two (decision D-C14).

- **`collections`:** one per token. `id INTEGER PRIMARY KEY` (assigned by
  SQLite, never shown to users, decision D-C8), `token_hash` (unique, exactly 64
  lowercase hex characters), `created_at`, `updated_at`.
- **`owned_cards`:** one row per (collection, card id): the composite primary key
  `(collection_id, card_id)` makes the database enforce that a collection owns a
  card at most once. `collection_id` comes first because every query is "within
  one collection", so a collection's cards are stored together. Quantity is
  constrained to 1–99 by the database itself. Unmarking a card deletes its row
  (there is no quantity 0).
- **Set facts copied onto each owned card** (set id, set name, set total):
  deliberate denormalisation. They are printed facts that never change, copying
  them makes per-set progress one query with no call to the TCG API, and, most
  importantly, the data comes from the client: a shared `sets` table would let
  one client change every user's totals. A copy per collection can only be wrong
  for that collection. The summary takes `MAX(set_total)` per set.
- **`owned_card_pokemon`:** many-to-many, one row per (owned card, National Dex
  number). Its foreign key points at the owned card, so unmarking a card removes
  its Pokémon rows. The database bounds dex numbers to 1–9999 (a constraint
  forbids the impossible, not the unlikely: new Pokémon will be released); the
  API checks the real range and "at most three per card".
- **Deleting a collection deletes everything that belongs to it** (chained
  `ON DELETE CASCADE`: collection, then owned cards, then their Pokémon rows).
  D1 enforces foreign keys and they cannot be switched off.
- **One secondary index:** `owned_card_pokemon_by_dex`, on
  `(collection_id, dex_number)`, for "owned cards showing Pokémon N", which runs
  on every Library view (5 rows read instead of 2,001 on a 2,000-card
  collection). The query sorts by `p.card_id`: sorting by `c.card_id` makes the
  planner walk the whole collection instead (2,004 rows read). A test checks
  both query plans.
- **No index by set.** It would halve the summary's reads but add a written row
  to every new card, the most frequent and scarcest operation. Added later, if
  the summary turns out to be read often (D-C12): an index is a safe,
  additive migration.
- _(Added in C4, migration `0002`.)_ **`collections.card_count`:** the number
  of distinct cards the collection owns, so the quota check reads one row
  instead of counting every card (D-C9). A deliberate denormalisation with an
  invariant, `card_count = COUNT(*)` of the collection's cards, kept exact by
  changing it in the **same transaction** as the card, with the decision ("is
  this card new?") taken inside that transaction. `CHECK (card_count >= 0)`
  turns any drift below zero into an error. Tested over long sequences of marks
  and unmarks against a model kept by the test.
- _(Added in C5, migration `0003`, decision D-C17.)_ **`owned_sets`:** one row
  per (collection, set) the collection owns cards of, holding the set's name and
  total and two running counters, `owned` (distinct cards) and `copies` (sum of
  quantities). The summary reads these rows, about one per set (177 sets exist),
  instead of every owned card: its cost no longer grows with the collection.
  Derived data with an invariant: a row exists if and only if the collection
  owns a card of that set, and its counters equal `COUNT(*)` and
  `SUM(quantity)` of those cards. Kept exact like `card_count`: changed in the
  same batch as the card, before it, with the decisions taken by subqueries
  inside the batch; an emptied row is deleted in the same batch. `CHECK (copies
BETWEEN owned AND 99 * owned)` refuses many drifts outright. `set_total`
  keeps the largest value seen, `set_name` the latest. **Every write must go
  through `src/store.ts`**: a statement that changes `owned_cards` alone leaves
  `owned_sets` wrong. `OWNED_SETS_DRIFT` (in `src/store.ts`) lists every
  disagreement with a recomputation from `owned_cards`; tests require it to be
  empty after each of 300 random operations. The earlier "no index by set" note
  is superseded: neither an index nor `GROUP BY` is needed any more.
- **Timestamps:** integer milliseconds since 1970, UTC, from `Date.now()` in the
  Worker, passed as parameters. `updated_at` is written as
  `max(updated_at, now)`, so a Worker whose clock is slightly behind can never
  break `CHECK (updated_at >= created_at)`.
- **The total number of cards for a Pokémon** (the "Y" in FR3) is not stored.
  The app already has it from the proxy. Each piece of data lives where it
  already exists.
- **Migrations** are numbered SQL files in `migrations/`, applied in order and
  recorded in each database's `d1_migrations` table. An applied migration is
  never edited; a change is a new migration.

### 4.4 API (as built in C4; full reference in `docs/API.md`, types in `src/contract.ts`)

All routes under `/v1`, JSON bodies, one error format:
`{ "error": { "code": "...", "message": "..." } }`.

| Route                                  | Purpose                                     |
| -------------------------------------- | ------------------------------------------- |
| `GET /v1/health`                       | Liveness check for smoke tests              |
| `POST /v1/collections`                 | Create a collection; return the token once  |
| `GET /v1/collection`                   | Check a token: `204` or `401` (added in C3) |
| `GET /v1/collection/cards?dex=N`       | Owned cards showing Pokémon N               |
| `GET /v1/collection/summary`           | Totals and per-set progress                 |
| `PUT /v1/collection/cards/{cardId}`    | Mark owned or change quantity (idempotent)  |
| `DELETE /v1/collection/cards/{cardId}` | Unmark (idempotent)                         |
| `DELETE /v1/collection`                | Delete the whole collection and its token   |

Writes are per card, so two devices only conflict when they change the same
card at the same moment (the last write wins).

_(As built in C4.)_

- **One URL per card** (Q4): the preflight per new card id is accepted. D1
  writes run out before requests do (25,000 marks a day by writes, 50,000 by
  requests); measured again in C9. A bulk route could be added within v1.
- **`PUT` is the card's full desired state** (never "add one"), so it is
  idempotent and a client can retry after a lost response. It answers `201`
  when it created the card and `200` when it replaced it (RFC 9110). `DELETE`
  answers `204` whether or not the card was owned.
- **Validation in two layers** (D-C6: hand-written, pure, in `src/validate.ts`):
  the validator checks the real range (dex 1–1025, 0–3 distinct dex numbers,
  set total 1–999, the set id equal to the card id's prefix); the database
  checks the impossible. Anything the database would refuse is refused first by
  the validator, so a client mistake is a `400`, never a `500`. The card id
  pattern was derived from all 20,776 ids in the TCG data. Unknown body fields
  are ignored, never copied (no mass assignment).
- **Bodies are read as a stream with a 2 KB limit** (`src/body.ts`): `413`
  beyond it, `415` if not sent as `application/json`. The platform would
  accept 100 MB.
- **All SQL is in `src/store.ts`, with bound parameters only.** A write that
  touches several tables is one `db.batch`, one transaction: a card is never
  stored without its Pokémon rows or its count.
- **The quota (D-C9):** 5,000 distinct cards, a constant in the code. It is a
  policy, checked before the write, so concurrent requests can pass it by a
  few; the counter itself stays exact. Changing an owned card's quantity is
  always allowed.
- **Quantity edits only rewrite what changed:** the card's Pokémon rows are
  deleted and inserted only when the list differs (2 rows written instead of 5).
- **The contract is shared by copy** (D-C7): the React app copies
  `src/contract.ts`, types only, with a version note. `test/api-doc.test.ts`
  fails if a route or an error code is missing from `docs/API.md`.

### 4.5 CORS

Same allowlist as the proxy (the app's Pages hosts by pattern, `localhost:5173`,
`localhost:4173`), extended to `PUT`, `DELETE` and the `Authorization` header.
Every call with a token is preceded by a preflight, so
`Access-Control-Max-Age` is set to cache preflights. The bare
`POST /v1/collections` (no body, no token) is a "simple request" and is sent
without one. No cookies, so `Access-Control-Allow-Credentials` stays off.
CORS is not security; the token is.

## 5. Budget (Workers Free plan, figures checked 2026-11-28)

| Resource               | Free limit                            | Note                                                        |
| ---------------------- | ------------------------------------- | ----------------------------------------------------------- |
| Worker requests        | 100,000 / day                         | Shared by every Worker on the account (proxy, API, staging) |
| CPU per request        | 10 ms                                 | Hashing a token is far below this                           |
| D1 rows written        | 100,000 / day                         | Index updates count as written rows                         |
| D1 rows read           | 5,000,000 / day                       | Rows scanned, not rows returned                             |
| D1 storage             | 500 MB per database, 5 GB per account | Not the constraint                                          |
| D1 queries per request | 50                                    |                                                             |
| D1 databases           | 10 per account                        | Production and staging use 2                                |
| Time Travel            | 7 days                                | A bad migration must be noticed within a week               |

When a daily D1 limit is reached, all queries fail until 00:00 UTC.

**Measured in C2** (D1's `rows_written` and `rows_read`): marking a
single-Pokémon card owned writes **4 rows**: the owned card 1, its Pokémon row 1,
the dex index 1, the collection's `updated_at` 1. (The C0 planning value was 8.)

- Writes: 100,000 ÷ 4 = about **25,000 cards marked per day** for the whole app.
  Marking a 300-card binder costs about 1,200 rows (1.2 % of the day).
- Owned cards for one Pokémon: about 5 rows read, whatever the collection's size.
- Per-set summary: about 2 rows read per owned card (the rows, then the
  grouping); 4,000 for a 2,000-card collection.
- Quota check by `COUNT(*)`: 1 row read per owned card, on every new card. Open
  question for C4 (D-C9): a counter column would make it 1 row. _(Answered in C4: a
  counter column, `card_count`; see below.)_
- Deleting a collection: about 2 rows written per owned card (cascades
  included); 4,000 for a 2,000-card collection.
- _(Measured in C3.)_ Creating a collection: 2 rows written (the row and its
  `UNIQUE` index entry), 1 read. Authenticating any request: 1 row read. With
  the creation limit of 3 per 60 s, one IP can spend at most 8,640 written rows
  a day on creation (about 9 % of the budget).
- Requests: each API call can cost two Worker requests (preflight plus the call)
  unless preflights are cached. The proxy's current usage is still to be measured.

**Measured in C4** (local D1, the same engine; pinned by the store tests):

| Operation                                        | Rows written | Rows read                 |
| ------------------------------------------------ | ------------ | ------------------------- |
| Mark a new card: 0 / 1 / 3 Pokémon               | 2 / 4 / 8    | 4 (state 1, batch 3)      |
| Change only the quantity, or repeat the same PUT | 2            | 7                         |
| Quota check (the state read before a write)      | 0            | 1 or 2, whatever the size |
| Unmark a card: 1 / 3 Pokémon                     | 3 / 5        | at most 8 / 12            |
| Unmark a card not owned (a retry)                | 0            | 1                         |
| Owned cards for one Pokémon                      | 0            | about 2 per matching card |
| Summary                                          | 0            | 2 per owned card          |
| Delete the collection                            | 2 per card+1 | about 9 per card          |

- Writes: about **25,000 new cards** or **50,000 quantity changes** a day for
  the whole app.
- The quota check is a counter (D-C9). Counting with `COUNT(*)` instead would
  have cost one read per owned card on every new card: about 12.5 million reads
  to fill one 5,000-card collection, 2.5 times the whole daily read budget.
- A full 5,000-card collection: its summary reads 10,000 rows (500 such reads
  a day would use the whole read budget), and deleting it writes 10,001 rows
  (10 % of the day). Both are inputs to the rate limits in C5 and to how often
  the app fetches the summary (C8).

**Measured in C5** (local D1, pinned by the store tests), after migration
`0003` (`owned_sets`, D-C17). Every card write now also writes the set's row:

| Operation                                        | Rows written               | Rows read                   |
| ------------------------------------------------ | -------------------------- | --------------------------- |
| Mark a new card: 0 / 1 / 3 Pokémon               | 3 / 5 / 9                  | 5 (state 1, batch 4)        |
| Change only the quantity, or repeat the same PUT | 3                          | 9 (state 2, batch 7)        |
| Swap a card's 3 Pokémon for 3 others             | 12                         | about 14                    |
| Unmark a card: 1 / 3 Pokémon                     | 4 / 6                      | at most 12 / 20             |
| ... when it is its set's last card               | +1                         |                             |
| Unmark a card not owned (a retry)                | 0                          | 1                           |
| Summary                                          | 0                          | **1 per set**, not per card |
| Delete the collection                            | 2 per card + 1 per set + 1 | about 9 per card            |

- Writes: about **20,000 new cards** or **33,000 quantity changes** a day for
  the whole app (25,000 and 50,000 before): the price of D-C17.
- A full 5,000-card collection's summary reads at most about 177 rows instead of
  10,000. One client calling it 60 times a minute (the rate limit) would need
  more than 7 hours to use up the daily reads, instead of about 8 minutes.

**At a larger scale** we would, in order: move to Workers Paid; cache the summary;
reconsider one Durable Object per collection.

## 6. Alternatives considered

- **`localStorage` only:** not shared between devices, lost with site data, no queries.
- **Workers KV:** 1,000 writes per day on Free, eventual consistency (other
  locations can take 60 s or more to see a change, which breaks NFR7), no queries.
- **Routes added to the TCG proxy:** couples a stateless and a stateful service
  in one deploy, one rate limit and a wider contract.
- **Durable Objects (SQLite), one per collection:** viable on Free with the
  same row limits, but adds a second new model, makes cross-collection jobs
  (retention, usage stats) awkward, and has less migration and backup tooling.
- **An external Postgres:** another vendor, connections and secrets to manage;
  too much for this size.
- **OAuth, magic links or passkeys for identity:** they bring accounts, personal
  data (emails under the GDPR) and recovery flows. A possible later phase.
- **Hono instead of a hand-written router:** less code, but hides the routing
  that this project is meant to teach. Revisit past about 15 routes.

## 7. Risks and mitigations

| Risk                                                   | Mitigation                                                                                                                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A user loses their code and their collection           | Clear warning in Settings; easy copy button; no promise of recovery                                                                                                     |
| A token is stolen (copied, or read by injected script) | XSS discipline (React escaping, no `dangerouslySetInnerHTML`); Content Security Policy for the React app planned in C7 (decided in C3); user can delete the collection  |
| A script exhausts the daily budget                     | Rate limit on creation (per IP) and on writes (per collection), a quota per collection, body size limit (C5)                                                            |
| A bad migration destroys data                          | Never edit an applied migration; expand and contract; staging first; Time Travel restore practised (C6)                                                                 |
| A schema mistake found after launch                    | This review; constraint tests in C2; forward migrations only                                                                                                            |
| Shared request budget with the proxy                   | Preflight caching; measure the proxy's usage; scheduled usage check (C9)                                                                                                |
| Scope creep                                            | Non-goals in section 3                                                                                                                                                  |
| A `PUT` races a deletion of its collection             | The batch rolls back (no damage) but answers `500` instead of `401`. Needs two devices within milliseconds. Fix in C5: on a failed write, re-read the state, then `401` |
| Generation 10 Pokémon (2027)                           | The validator refuses dex numbers above 1025: raise `MAX_DEX` in `src/validate.ts` when their cards reach the TCG data (one-line deploy)                                |
| One request spends a large share of the budget         | Deleting a 5,000-card collection writes 10 % of a day; its summary reads 0.2 %. Rate limits per collection (C5); fetch the summary on demand (C8)                       |
| A database falls behind the migrations                 | Tests and CI rebuild theirs from `migrations/`; `npm run dev` applies pending local migrations; `npm run migrations:status` shows local and remote                      |

## 8. Open questions

- Retention of abandoned collections (D-C10, C5).
- Staging environment (D-C11, C6).
- Where per-set progress appears in the UI (D-C12, C8).
- The proxy's real daily request count.

## 9. Decisions

| ID    | Decision               | Answer                                                               |
| ----- | ---------------------- | -------------------------------------------------------------------- |
| D-C1  | Where the API lives    | New Worker, new repository                                           |
| D-C2  | Language               | TypeScript                                                           |
| D-C3  | Routing                | Hand-written router; revisit past ~15 routes                         |
| D-C4  | Identity               | Capability token, hash stored at rest                                |
| D-C5  | Plan                   | Workers Free                                                         |
| Q1    | Quantity               | Kept: 1–99, in the API and the UI                                    |
| Q2    | Variants and condition | Non-goal                                                             |
| Q3    | Per-set total          | The set's `total` (secret rares included)                            |
| D-C8  | Ids and timestamps     | `INTEGER PRIMARY KEY` (no `AUTOINCREMENT`); integer ms UTC           |
| D-C13 | CI deploy token        | Worker created by hand; token has Workers Editor on this Worker only |
| D-C14 | Types and table layout | `STRICT` tables; `WITHOUT ROWID` for composite keys                  |
| D-C15 | Creation rate limit    | 3 per 60 s per IP, on top of the global 60 per 60 s                  |
| D-C6  | Input validation       | Hand-written pure validators; revisit past about 5 body shapes       |
| D-C7  | Sharing the contract   | The app copies `src/contract.ts` (types only) with a version note    |
| D-C9  | Quota                  | 5,000 distinct cards, checked with a `card_count` counter column     |
| Q4    | Preflights per URL     | One URL per card; measure in C9; a bulk route is possible within v1  |

## 10. History

| Date       | Change                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-29 | Approved (C0).                                                                                                                                                                                                                                                                                                                                                            |
| 2026-12-09 | C2: section 4.3 rewritten for the schema as built (integer ids instead of UUIDs, `STRICT` and `WITHOUT ROWID`, dex bound 1–9999 instead of 1–1025, no index by set). Section 5 estimate replaced by measurements (4 rows per mark instead of 8). D1 counts writes to hidden primary-key indexes: answered, removed from section 8. Decisions D-C8, D-C13 and D-C14 added. |
| 2026-12-12 | C3: identity as built (section 4.2); `GET /v1/collection` added to section 4.4 as the token check the app needs to import a code; creation and authentication costs measured (section 5); D-C15 added.                                                                                                                                                                    |
| 2026-12-19 | C4: the API as built (section 4.4); `card_count` and `max(updated_at, now)` added to section 4.3 (migration `0002`); C4 costs measured (section 5); four risks added (section 7); D-C9 and Q4 answered and removed from section 8; D-C6, D-C7, D-C9 and Q4 added to section 9.                                                                                            |

# Collection API: design

**Status:** Approved for implementation, 2026-11-29 (roadmap phase C0)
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
- Expected URL: `https://collection-api.tcg-proxy.workers.dev` (to confirm on
  the first deploy).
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
- The token is shown in Settings as the "collection code", to copy to another
  device.
- Accepted limits: a lost code means a lost collection (no recovery); anyone
  who obtains the code has full access. Settings must say so plainly.

### 4.3 Data (rules here; the exact schema is derived in C2)

- **Collections:** one per token. An internal random id (UUID v4, never shown
  to users), the token hash (unique), creation and update times.
- **Owned cards:** one row per (collection, card id). The database enforces
  that a collection owns a card at most once (composite primary key). Quantity
  is constrained to 1–99 by the database itself.
- **Set facts copied onto each owned card** (set id, set name, set total):
  deliberate denormalisation. They are printed facts that never change, and
  copying them lets per-set progress be one query, with no call to the TCG API.
- **Pokémon on a card:** a separate many-to-many table, because one card can
  show several Pokémon and one Pokémon appears on many cards. National Dex
  numbers 1–1025, at most three per card.
- **Deleting a collection deletes everything that belongs to it** (cascading
  deletes).
- **Indexes match the two real queries:** owned cards by set, owned cards by
  Pokémon. No others, because every index adds written rows.
- **Timestamps:** integer milliseconds since 1970, UTC.
- **The total number of cards for a Pokémon** (the "Y" in FR3) is not stored.
  The app already has it from the proxy. Each piece of data lives where it
  already exists.

### 4.4 API (summary; full contract in `docs/API.md` and `src/contract.ts`, C4)

All routes under `/v1`, JSON bodies, one error format:
`{ "error": { "code": "...", "message": "..." } }`.

| Route                                  | Purpose                                    |
| -------------------------------------- | ------------------------------------------ |
| `GET /v1/health`                       | Liveness check for smoke tests             |
| `POST /v1/collections`                 | Create a collection; return the token once |
| `GET /v1/collection/cards?dex=N`       | Owned cards showing Pokémon N              |
| `GET /v1/collection/summary`           | Totals and per-set progress                |
| `PUT /v1/collection/cards/{cardId}`    | Mark owned or change quantity (idempotent) |
| `DELETE /v1/collection/cards/{cardId}` | Unmark (idempotent)                        |
| `DELETE /v1/collection`                | Delete the whole collection and its token  |

Writes are per card, so two devices only conflict when they change the same
card at the same moment (the last write wins).

### 4.5 CORS

Same allowlist as the proxy (the app's Pages hosts by pattern, `localhost:5173`,
`localhost:4173`), extended to `PUT`, `DELETE` and the `Authorization` header.
Every call is preceded by a preflight, so `Access-Control-Max-Age` is set to
cache preflights. No cookies, so `Access-Control-Allow-Credentials` stays off.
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

**Estimate.** One "mark owned" for a single-Pokémon card writes about 5 to 7
rows (two table rows, two index updates, the collection's update time, possibly
hidden primary-key indexes). Planning value: **8 rows**, to be measured in C2
from D1's reported `rows_written`.

- Writes: 100,000 ÷ 8 ≈ 12,500 cards marked per day for the whole app. Marking
  a 300-card binder costs about 2,400 rows (2.4 % of the day).
- Reads: a per-set summary scans one collection's rows; a 5,000-card
  collection costs about 5,000 rows read per summary.
- Requests: each API call can cost two Worker requests (preflight plus the call)
  unless preflights are cached. The proxy's current usage is still to be measured.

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

| Risk                                                   | Mitigation                                                                                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| A user loses their code and their collection           | Clear warning in Settings; easy copy button; no promise of recovery                                                                     |
| A token is stolen (copied, or read by injected script) | XSS discipline (React escaping, no `dangerouslySetInnerHTML`); Content Security Policy considered in C3; user can delete the collection |
| A script exhausts the daily budget                     | Rate limit on creation (per IP) and on writes (per collection), a quota per collection, body size limit (C5)                            |
| A bad migration destroys data                          | Never edit an applied migration; expand and contract; staging first; Time Travel restore practised (C6)                                 |
| A schema mistake found after launch                    | This review; constraint tests in C2; forward migrations only                                                                            |
| Shared request budget with the proxy                   | Preflight caching; measure the proxy's usage; scheduled usage check (C9)                                                                |
| Scope creep                                            | Non-goals in section 3                                                                                                                  |

## 8. Open questions

- Does D1 count writes to hidden primary-key indexes? Measure in C2.
- Quota of distinct cards per collection (D-C9, with the C2 measurement).
- Retention of abandoned collections (D-C10, C5).
- Staging environment (D-C11, C6).
- Where per-set progress appears in the UI (D-C12, C8).
- The proxy's real daily request count.

## 9. Decisions

| ID   | Decision               | Answer                                       |
| ---- | ---------------------- | -------------------------------------------- |
| D-C1 | Where the API lives    | New Worker, new repository                   |
| D-C2 | Language               | TypeScript                                   |
| D-C3 | Routing                | Hand-written router; revisit past ~15 routes |
| D-C4 | Identity               | Capability token, hash stored at rest        |
| D-C5 | Plan                   | Workers Free                                 |
| Q1   | Quantity               | Kept: 1–99, in the API and the UI            |
| Q2   | Variants and condition | Non-goal                                     |
| Q3   | Per-set total          | The set's `total` (secret rares included)    |

12-05-2026: walking skeleton for the collection API

Built pokemon-finder-collection-api as a walking skeleton: one route, GET /v1/health,
with TypeScript, lint, format check, 29 tests and a CI pipeline that deploys and runs
a smoke test. Doing the plumbing first means that from here on, a failure can only be
logic, not config or credentials.

Wrangler and Vitest both strip TypeScript types without checking them. My tests passed
while tsc found 13 type errors, so `npm run typecheck` is its own CI step. The Env type
is generated from wrangler.jsonc, so the config is the only source of truth.

CORS is added once, at the end of fetch, so no route (and no 500) can forget it. The
rate limiter uses namespace 2001, because reusing the proxy's 1001 would share its
counters. A preflight is cached per URL, so per-card routes cost a preflight per new
card. That's open question Q4 for C4.

Creating a Worker needs Workers Admin, but deploying one only needs Editor. So I
created the Worker by hand in the dashboard, and the CI token has Editor on this
Worker only. The smoke test checks the exact body, because the Hello World
placeholder also answered 200 at the same URL. A ruleset on main now requires a PR
and a green `check`.

12-09-2026: the collection database

The collection API now has a D1 database. Its schema is built only by numbered
migration files in migrations/, applied in order to every database: my laptop,
the tests, and the real one. A migration that has been applied to a shared
database is never edited, because Wrangler only records file names, not
contents. I proved it: I edited an applied migration, Wrangler said "No
migrations to apply", and a fresh database built from the same files got a
different schema.

SQLite is permissive by default: it stored the text 'lots' in an INTEGER
column without complaining. So every table is STRICT. A CHECK lets NULL
through, so CHECKs always come with NOT NULL. A CHECK is a promise forever, so it
forbids the impossible, not the unlikely: dex numbers go up to 9999, not 1025.

I measured that D1 counts the hidden primary-key index as a written row. So the
two tables with composite keys are WITHOUT ROWID, and collections use an INTEGER
PRIMARY KEY (the id is never shown, so a UUID bought nothing). Marking a card
owned costs 4 written rows instead of the 8 I planned in: about 25,000 marks
a day on the free plan.

Indexes are designed from the queries. The dex index turns 2,001 rows read into
5 for the most frequent read. I left out the index by set: it would tax every
new card for a query whose frequency I don't know yet, and adding an index later
is a safe migration. Set data is copied onto each owned card instead of a shared
sets table, because it comes from the client: a shared table would let one
client change everyone's totals.

The tests now run inside workerd against a real local D1, rebuilt from the
migrations before every test. A test on the query plan caught that
ORDER BY c.card_id made the dex query read the whole collection (2,004 rows);
ORDER BY p.card_id reads 5. Both return the same rows, so only the plan test
could see it.

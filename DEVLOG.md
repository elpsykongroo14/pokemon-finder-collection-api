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

12-12-2026: collection tokens

The collection API now knows whose collection a request is about, without
accounts. POST /v1/collections makes a token from 32 random bytes
(crypto.getRandomValues, never Math.random, which is predictable), shows it
as pfc_ plus 43 base64url characters, and returns it exactly once.

The database stores only the SHA-256 of the token. A fast hash is right here
because 256 random bits cannot be guessed, unlike a password, and there is no
salt because the lookup needs the same hash every time: one read in the UNIQUE
index. A copy of the database contains nothing that opens a collection.

Every route now says whether it is public or needs a collection. Protected
handlers are wrapped so they only run with a collection id, and TypeScript
refuses to route one unwrapped. A test walks the route table and expects a 401
from every route that is not on a short public list, so a new route cannot
forget authentication. Malformed and unknown tokens get the same 401, and no
route can answer 403, because a client can only name its own collection.

Creating a collection is the only write without a token and costs 2 rows, so
it has its own limit: 3 a minute per IP. Without it, one script could spend
the whole day's writes in a few hours.

12-19-2026: the collection API

Every route of the collection API works now: mark a card owned, change its
quantity, unmark it, list the cards showing one Pokémon, get progress per set,
and delete everything. PUT carries the card's whole state ("quantity is 3",
never "add one"), so a retry after a lost response cannot double anything, and
DELETE answers 204 even for a card that was not owned.

Input is checked twice on purpose: the validator checks the real range and
answers 400, the database refuses only the impossible. I derived the card id
pattern from all 20,776 real ids instead of guessing; ex10-? is a real card,
and its ? must be percent-encoded.

The quota uses a counter column instead of COUNT(*). Counting on every new card
would have cost about 12.5 million reads to fill one 5,000-card collection,
more than two days of the free budget. The counter only stays true because it
changes in the same transaction as the card, decided inside that transaction.

Three bugs got past tests that looked fine: a migration without its last
semicolon (the tests split statements, Wrangler does not), a counter test that
never unmarked an owned card, and a docs check whose parser found 3 error codes
out of 15. Since then CI applies migrations the way Wrangler does, npm run dev
migrates my local database first, and tests check their own strength.

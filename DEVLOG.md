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

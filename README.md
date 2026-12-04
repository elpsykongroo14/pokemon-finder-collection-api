# One pipeline for the collection API.

#

# pull request ──► check (format, lint, typecheck, tests, dry-run deploy)

# push to main ──► check ──► deploy ──► smoke test production

#

# Nothing reaches production without passing `check` on the same commit.

name: Pipeline

on:
pull_request:
branches: [main]
push:
branches: [main]

# least privilege: this workflow only reads the repository

permissions:
contents: read

# a newer push to the same pull request makes the older run pointless:

# cancel it. runs on main are never cancelled (they deploy); they queue.

concurrency:
group: ${{ github.workflow }}-${{ github.ref }}
cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
check:
runs-on: ubuntu-latest
timeout-minutes: 10
steps: - uses: actions/checkout@v4 - uses: actions/setup-node@v4
with:
node-version: 22
cache: npm # wrangler, typescript, vitest... exactly as recorded in package-lock.json - run: npm ci - name: Check formatting
run: npm run format:check - name: Lint
run: npm run lint # `wrangler types` first (Env comes from wrangler.jsonc), then tsc. # the only step that checks types: wrangler and vitest both strip them - name: Typecheck
run: npm run typecheck - name: Tests
run: npm test - name: Deploy dry run (bundles and lists bindings, uploads nothing)
run: npm run deploy:dry-run

deploy:
needs: check
if: github.event_name == 'push' && github.ref == 'refs/heads/main'
runs-on: ubuntu-latest
timeout-minutes: 10 # the GitHub environment that holds this repo's Cloudflare token, # limited to the main branch in the repository settings
environment: production # at most one production deploy at a time: a second one waits # (false = queue it, never cancel a deploy that is running)
concurrency:
group: collection-api-production
cancel-in-progress: false
steps: - uses: actions/checkout@v4 - uses: actions/setup-node@v4
with:
node-version: 22
cache: npm - run: npm ci - name: Deploy
run: npm run deploy
env:
CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }} # API_URL is configuration, not a secret: an environment VARIABLE - name: Smoke test production
run: bash scripts/smoke.sh "${{ vars.API_URL }}"

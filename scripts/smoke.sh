#!/usr/bin/env bash
# Smoke test: does a deployed collection API answer correctly?
#
#   usage: scripts/smoke.sh <base-url>
#   e.g.:  scripts/smoke.sh https://collection-api.tcg-proxy.workers.dev
#
# One definition, used by every caller: the production deploy (now), the
# staging deploy (C6) and the scheduled check (C9). Exits non-zero on any
# failure, which fails the CI job that ran it.

# -e: stop at the first failing command; -u: an unset variable is an error;
# -o pipefail: a pipeline fails if any command in it fails, not only the last
set -euo pipefail

# ${1:?...}: stop with this message if no base URL (or an empty one) was given
BASE_URL="${1:?usage: scripts/smoke.sh <base-url>}"
ORIGIN="https://pokemon-finder-react-b8o.pages.dev"

fail() {
  echo "SMOKE TEST FAILED: $1" >&2
  exit 1
}

headers_file="$(mktemp)"
trap 'rm -f "$headers_file"' EXIT

echo "GET $BASE_URL/v1/health (Origin: $ORIGIN)"

# --fail: an HTTP status of 400 or more is an error (curl exits non-zero)
# --retry 5 --retry-delay 3 --retry-all-errors: a Worker deployed seconds ago
#   may not answer everywhere yet, so retry ANY failure (404 included) for
#   about 15 seconds before giving up
body="$(curl --silent --show-error --fail \
  --retry 5 --retry-delay 3 --retry-all-errors \
  --dump-header "$headers_file" \
  --header "Origin: $ORIGIN" \
  "$BASE_URL/v1/health")" || fail "no successful answer from /v1/health"

echo "body: $body"

# the exact body, not only a 200: anything else that answers 200 at this URL
# (an old version, a placeholder Worker) must not pass
[[ "$body" == '{"ok":true}' ]] || fail "unexpected body"

# header names are case-insensitive, and each line ends with \r
allow_origin="$(grep -i '^access-control-allow-origin:' "$headers_file" |
  cut -d' ' -f2 | tr -d '\r')" || true
[[ "$allow_origin" == "$ORIGIN" ]] ||
  fail "Access-Control-Allow-Origin was '$allow_origin', expected '$ORIGIN'"

echo "smoke test passed"
#!/usr/bin/env bash
# Walk through every route of a running collection API, end to end.
#
#   usage: bash scripts/walkthrough.sh <base-url>
#   e.g.:  bash scripts/walkthrough.sh http://localhost:8787   (npm run dev)
#
# It creates ONE collection, marks, changes, reads and unmarks cards, checks
# the main refusals, then deletes the collection: every route, with the
# exact status (and body, where it is deterministic). It leaves nothing behind:
# if a check fails half-way, the collection is still deleted on exit.
#
# Not covered here, because they need many requests: 409 quota_exceeded (5,000
# cards) and 429 rate_limited. The test suite covers both.
#

# -e: stop at the first failing command; -u: an unset variable is an error;
# -o pipefail: a pipeline fails if any command in it fails, not only the last
set -euo pipefail

BASE_URL="${1:?usage: bash scripts/walkthrough.sh <base-url>}"
ORIGIN="https://pokemon-finder-react-b8o.pages.dev"

TOKEN=""          # the collection token, once created
DELETED="no"      # set once DELETE /v1/collection has succeeded
STATUS=""         # the last response's status code
BODY=""           # the last response's body
body_file="$(mktemp)"

# on exit, whatever happened: delete the collection if it still exists, and
# the temporary file. "|| true": cleanup must never turn success into failure
cleanup() {
  if [[ -n "$TOKEN" && "$DELETED" == "no" ]]; then
    curl --silent --output /dev/null -X DELETE \
      -H "Authorization: Bearer $TOKEN" "$BASE_URL/v1/collection" || true
    echo "cleanup: collection deleted"
  fi
  rm -f "$body_file"
}
trap cleanup EXIT

# send METHOD PATH [BODY] [CONTENT_TYPE], WITH the collection token if there
# is one. sets STATUS and BODY. a body is sent as application/json unless
# another content type is given.
call() {
  local method="$1" path="$2" data="${3-}" type="${4-application/json}"
  local args=(--silent --show-error --output "$body_file"
    --write-out '%{http_code}' -X "$method" -H "Origin: $ORIGIN")
  if [[ -n "$TOKEN" ]]; then args+=(-H "Authorization: Bearer $TOKEN"); fi
  if [[ -n "$data" ]]; then args+=(-H "Content-Type: $type" --data "$data"); fi
  STATUS="$(curl "${args[@]}" "$BASE_URL$path")"
  BODY="$(cat "$body_file")"
}

# the same, WITHOUT any token
call_anonymous() {
  local saved="$TOKEN"
  TOKEN=""
  call "$@"
  TOKEN="$saved"
}

# check WHAT STATUS [EXACT_BODY]: the last response must have this status, and
# this exact body when one is given
check() {
  local what="$1" status="$2"
  if [[ "$STATUS" != "$status" ]] || { [[ $# -ge 3 ]] && [[ "$BODY" != "$3" ]]; }; then
    echo "FAILED: $what" >&2
    echo "  got:      $STATUS $BODY" >&2
    echo "  expected: $status ${3-}" >&2
    exit 1
  fi
  echo "ok  $STATUS  $what"
}

# check that the last error response carries this error code
check_code() {
  local what="$1" status="$2" code="$3"
  check "$what" "$status"
  [[ "$BODY" == *"\"code\":\"$code\""* ]] || {
    echo "FAILED: $what: expected error code $code, got $BODY" >&2
    exit 1
  }
}

PIKACHU='{"quantity":1,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}'
PIKACHU_3='{"quantity":3,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}'
ZEKROM='{"quantity":1,"setId":"sm9","setName":"Team Up","setTotal":198,"dexNumbers":[644,25]}'
UNOWN='{"quantity":1,"setId":"ex10","setName":"Unseen Forces","setTotal":145,"dexNumbers":[201]}'

echo "walking through $BASE_URL"

# --- public routes, identity
call_anonymous GET /v1/health
check "GET /v1/health" 200 '{"ok":true}'

call_anonymous GET /v1/collection
check_code "GET /v1/collection without a token" 401 unauthorized

call_anonymous POST /v1/collections
check "POST /v1/collections" 201
TOKEN="$(sed -E 's/^\{"token":"([^"]+)"\}$/\1/' <<<"$BODY")"
[[ "$TOKEN" =~ ^pfc_[A-Za-z0-9_-]{43}$ ]] || {
  echo "FAILED: the token does not look like pfc_ + 43 base64url characters" >&2
  exit 1
}

call GET /v1/collection
check "GET /v1/collection with the token" 204 ""

# --- marking cards
call PUT /v1/collection/cards/base1-58 "$PIKACHU"
check "PUT a new card" 201 \
  '{"card":{"cardId":"base1-58","quantity":1,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}}'

call PUT /v1/collection/cards/base1-58 "$PIKACHU_3"
check "PUT the same card with quantity 3" 200 \
  '{"card":{"cardId":"base1-58","quantity":3,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}}'

call PUT /v1/collection/cards/sm9-33 "$ZEKROM"
check "PUT a card showing two Pokémon (dex numbers come back sorted)" 201 \
  '{"card":{"cardId":"sm9-33","quantity":1,"setId":"sm9","setName":"Team Up","setTotal":198,"dexNumbers":[25,644]}}'

# "ex10-?" must be percent-encoded: a bare "?" would start the query string
call PUT /v1/collection/cards/ex10-%3F "$UNOWN"
check "PUT a card whose id contains '?' (sent as %3F)" 201 \
  '{"card":{"cardId":"ex10-?","quantity":1,"setId":"ex10","setName":"Unseen Forces","setTotal":145,"dexNumbers":[201]}}'

# --- reading
call GET "/v1/collection/cards?dex=25"
check "GET the owned cards showing Pikachu" 200 \
  '{"cards":[{"cardId":"base1-58","quantity":3},{"cardId":"sm9-33","quantity":1}]}'

call GET /v1/collection/summary
check "GET the summary" 200 \
  '{"cards":3,"copies":5,"sets":[{"setId":"base1","setName":"Base","owned":1,"total":102},{"setId":"ex10","setName":"Unseen Forces","owned":1,"total":145},{"setId":"sm9","setName":"Team Up","owned":1,"total":198}]}'

# --- refusals
call PUT /v1/collection/cards/base1-58 '{"quantity":0}'
check_code "PUT with quantity 0" 400 invalid_quantity

call PUT /v1/collection/cards/base1-58 "$PIKACHU" text/plain
check_code "PUT sent as text/plain" 415 unsupported_media_type

call PUT /v1/collection/cards/base1-58 "{\"padding\":\"$(printf 'x%.0s' {1..3000})\"}"
check_code "PUT with a 3 KB body" 413 payload_too_large

call PUT "/v1/collection/cards/not%20a%20card" "$PIKACHU"
check_code "PUT with a malformed card id" 400 invalid_card_id

call GET "/v1/collection/cards?dex=0"
check_code "GET cards with dex=0" 400 invalid_dex

call POST /v1/collection
check_code "POST to /v1/collection (wrong method)" 405 method_not_allowed

call GET /v1/nothing-here
check_code "GET an unknown path" 404 not_found

# --- unmarking
call DELETE /v1/collection/cards/base1-58
check "DELETE an owned card" 204 ""

call DELETE /v1/collection/cards/base1-58
check "DELETE it again (idempotent)" 204 ""

call GET "/v1/collection/cards?dex=25"
check "GET Pikachu's cards after the unmark" 200 \
  '{"cards":[{"cardId":"sm9-33","quantity":1}]}'

# --- deleting everything
call DELETE /v1/collection
check "DELETE the whole collection" 204 ""
DELETED="yes"

call GET /v1/collection
check_code "GET /v1/collection with the deleted collection's token" 401 unauthorized

echo "walkthrough passed: every route answered as expected"
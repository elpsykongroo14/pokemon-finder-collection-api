//validation at the boundary: turns what a client sent (a path parameter, a
//query string, a parsed JSON body of type unknown) into a typed. checked
//value, or into the reason it was refused.
//
//every function here is pure: input in,  verdict out. no database, no
//response, no clock. the caller decides what a refusal looks like (a 400 in
//the one error format), so these functions are unit tested without HTTP.
//
//two layers check the same data, on purpose:
//- here, the REAL range: what a correct client sends today (dex 1-1025,
//at most 3 dex numbers, set totals that exist). a refusal here is a clear
//400 with a code the client can act on.
//- in the database (migrations/), the IMPOSSIBLE: a check refuses what can
//never be right whatever the code does. a refusal there is a bug, a 500

import type { ErrorCode, PutCardRequest } from "./contract";

//a verdict: either the checked value, or the error code and a message.
//a discriminated union again: after 'if (!result.ok)', TypeScript knows
//'code' and 'message' exist; otherwise it knows 'value' does.
export type Validation<T> =
  { ok: true; value: T } | { ok: false; code: ErrorCode; message: string };

function invalid(code: ErrorCode, message: string): Validation<never> {
  return { ok: false, code, message };
}

//limits a correct client never exceeds today (see docs/API.md).
export const QUANTITY_MIN = 1;
export const QUANTITY_MAX = 99;
//the highest national dex number in the TCG data (november 2026). Generation
//10 (2027) will add species: raise this when their cards are released.
export const MAX_DEX = 1025;
//"Moltres & Zapdos & Articuno-GX": three is the most any card shows.
export const MAX_DEX_PER_CARD = 3;
//the largest set total in the TCG data is 304; 999 leaves room for growth.
export const SET_TOTAL_MAX = 999;
//counted in characters (code points), like SQLite's length() in the CHECK.
export const SET_NAME_MAX = 100;

//a TCG card id, derived from all 20,776 ids in the TCG data (November 2026):
//the set id (lowercase letters and digits), exactly one "-", then the number
//as printed: digits, letters, "_" ("cel25c-15_A1"), "!" or "?" (the two Unown
//cards "ex10-!" and "ex10-?"). the longest real parts are 11 and 7
//characters; the bounds (20 and 15) leave room, and stay under the database's
//40-character CHECK.
//
//linear time whatever the input: each quantifier is bounded, and the two
//classes cannot both match the "-" between them, so there is nothing to
//backtrack into.
export const CARD_ID_PATTERN = /^([a-z0-9]{1,20})-([A-Za-z0-9_!?]{1,15})$/;

//a dex number in a query string: digits only, no leading zero, at most four.
//checked as text BEFORE converting, because Number() accepts far too much:
//Number("") is 0, Number(" 25 ") is 25, Number("0x19") is 25, Number("2.5e1")
//is 25, and parseInt("25abc") is 25.
const DEX_QUERY_PATTERN = /^[1-9][0-9]{0,3}$/;

//control characters (Unicode category Cc: U+0000-U+001F and U+007F-U+009F).
//no real set name has one; they break logs and displays.
const CONTROL_CHARACTER = /\p{Cc}/u;

//true for an integer (a JSON number with no fractional part) in [min, max].
//Number.isInteger refuses NaN, Infinity, 2.5 and every non-number ("2").
function isIntegerBetween(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

//the card id from the URL (the router has already percent decoded it).
export function validateCardId(cardId: string): Validation<string> {
  if (!CARD_ID_PATTERN.test(cardId)) {
    return invalid(
      "invalid_card_id",
      'cardId must be a TCG card id such as "base1-58"',
    );
  }
  return { ok: true, value: cardId };
}

//GET /v1/vollection/cards?dex=n exactly one dex parameter, 1 to MAX-DEX
export function validateDexQuery(url: URL): Validation<number> {
  const values = url.searchParams.getAll("dex");
  const [text] = values;
  if (values.length !== 1 || text === undefined) {
    return invalid("invalid_dex", "send exactly one dex query parameter");
  }
  //the pattern guarantees Number() sees 1-4 plain digits
  const dex = DEX_QUERY_PATTERN.test(text) ? Number(text) : NaN;
  if (!isIntegerBetween(dex, 1, MAX_DEX)) {
    return invalid(
      "invalid_dex",
      `dex must be an integer from 1 to ${MAX_DEX}`,
    );
  }
  return { ok: true, value: dex };
}

//reads a property only if the object itself has it. 'body.quantity' would
//also find a property inherited from Object.prototype, so a polluted
//prototype elsewhere in the process could supply a value the client never
//sent. Object.hasOwn looks at the object alone.
function own(object: object, key: string): unknown {
  return Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key]
    : undefined;
}

//PUT /v1/collection/cards/{cardId}: the body, checked against the card id
//(already validated) it will be stored under.
//
//the result is a NEW object built field by field from checked values, never
//the parsed body itself: a field the contract does not name (an "addedAt",
//a "collectionId") can never travel into a database write ("mass
//assignment"). unknown fields are therefore ignored, not refused.
export function validatePutCard(
  body: unknown,
  cardId: string,
): Validation<PutCardRequest> {
  //typeof null is "object", and an array is an object too
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalid("invalid_body", "the body must be a JSON object");
  }

  const quantity = own(body, "quantity");
  if (!isIntegerBetween(quantity, QUANTITY_MIN, QUANTITY_MAX)) {
    return invalid(
      "invalid_quantity",
      `quantity must be an integer from ${QUANTITY_MIN} to ${QUANTITY_MAX}`,
    );
  }

  //every card id starts with its set's id (true of all 20,776 real ids), so
  //the set id is checked against the car id: a client that sends one
  //card's set data under another card's id is refused, not stored.
  const setId = own(body, "setId");
  const cardSetId = cardId.slice(0, cardId.indexOf("-"));
  if (setId !== cardSetId) {
    return invalid(
      "invalid_set",
      `setId must be "${cardSetId}", the card id's part before the "-"`,
    );
  }

  const setName = own(body, "setName");
  if (
    typeof setName !== "string" ||
    setName.trim() === "" ||
    setName.trim() !== setName || //no leading or trailing whitespace
    //a string can hold half of a UTF-16 surrogate pair ("\ud800" in JSON):
    //not real text, it cannot be stored as valid UTF-8
    !setName.isWellFormed() ||
    CONTROL_CHARACTER.test(setName) ||
    //[...s] splits by code point; s.length counts UTF-16 units, which would
    //count an emoji as 2 where SQLite counts 1
    [...setName].length > SET_NAME_MAX
  ) {
    return invalid(
      "invalid_set",
      `setName must be the set's name: 1 to ${SET_NAME_MAX} characters, no control characters, no surrounding spaces`,
    );
  }

  const setTotal = own(body, "setTotal");
  if (!isIntegerBetween(setTotal, 1, SET_TOTAL_MAX)) {
    return invalid(
      "invalid_set",
      `setTotal must be an integer from 1 to ${SET_TOTAL_MAX}`,
    );
  }

  //0 is allowed: trainers energies and a few Pokemon cards show no dex
  //number. duplicates are refused here because the database's primary key
  //would refuse them with an error the client woudl see as a 500.
  const dexNumbers = own(body, "dexNumbers");
  if (
    !Array.isArray(dexNumbers) ||
    dexNumbers.length > MAX_DEX_PER_CARD ||
    !dexNumbers.every((dex) => isIntegerBetween(dex, 1, MAX_DEX)) ||
    new Set(dexNumbers).size !== dexNumbers.length
  ) {
    return invalid(
      "invalid_dex_numbers",
      `dexNumbers must be a list of at most ${MAX_DEX_PER_CARD} distinct integers from 1 to ${MAX_DEX}`,
    );
  }

  //the checks above proved the types; the casts only tell typeScript so
  //the dex numbers are copied and sorted: one canonical order to store and return
  return {
    ok: true,
    value: {
      quantity: quantity as number,
      setId: cardSetId,
      setName,
      setTotal: setTotal as number,
      dexNumbers: (dexNumbers as number[]).toSorted((a, b) => a - b),
    },
  };
}

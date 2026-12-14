//unit tests for src/validate.ts. the functions are pure, so no database and
//no HTTP: a value in, a verdict out.
//
//each validator is tested at three levels: real values the client will send
//(taken from the TCG data), the exact boundaries of every range, and hostile
//input a broken or malicious client could send.

import { describe, expect, it } from "vitest";
import type { PutCardRequest } from "../src/contract";
import {
  CARD_ID_PATTERN,
  MAX_DEX,
  validateCardId,
  validateDexQuery,
  validatePutCard,
} from "../src/validate";

//a valid body for "base1-58" (Pikachu, Base Set); each test changes one field
const VALID: PutCardRequest = {
  quantity: 2,
  setId: "base1",
  setName: "Base",
  setTotal: 102,
  dexNumbers: [25],
};

//the body with some fields replaced (or removed, with `undefined`)
function body(changes: Record<string, unknown>): unknown {
  const result: Record<string, unknown> = { ...VALID, ...changes };
  for (const key of Object.keys(changes)) {
    if (changes[key] === undefined) delete result[key];
  }
  return result;
}

describe("validateCardId", () => {
  //real ids from the TCG data, chosen for their shapes: plain, a "pt5"
  //sub-set, a gallery prefix, uppercase promo numbers, "_" variants, and the
  //two Unown cards whose numbers are "!" and "?"
  it.each([
    "base1-58",
    "swsh12pt5-160",
    "swsh12pt5gg-GG01",
    "swshp-SWSH170",
    "bw11-RC1",
    "cel25c-15_A1",
    "ex10-!",
    "ex10-?",
    "neo1-9",
  ])("accepts the real id %s", (cardId) => {
    expect(validateCardId(cardId)).toEqual({ ok: true, value: cardId });
  });

  it.each([
    ["empty", ""],
    ["no dash", "base158"],
    ["two dashes", "base1-58-2"],
    ["an empty set part", "-58"],
    ["an empty number", "base1-"],
    ["uppercase in the set part", "Base1-58"],
    ["a space", "base1 58"],
    ["a slash (a decoded %2F)", "base1/58"],
    ["a dot segment", "../collection"],
    ["SQL", "base1-58'; DROP TABLE owned_cards; --"],
    ["a set part of 21 characters", "a".repeat(21) + "-1"],
    ["a number of 16 characters", "base1-" + "1".repeat(16)],
    ["a non-ASCII letter", "basé1-58"],
    ["a newline at the end", "base1-58\n"],
  ])("refuses %s", (_label, cardId) => {
    expect(validateCardId(cardId)).toEqual({
      ok: false,
      code: "invalid_card_id",
      message: 'cardId must be a TCG card id such as "base1-58"',
    });
  });

  it("accepts the longest id the bounds allow, which still fits the database's 40-character CHECK", () => {
    const longest = "a".repeat(20) + "-" + "1".repeat(15);
    expect(longest.length).toBeLessThanOrEqual(40);
    expect(validateCardId(longest).ok).toBe(true);
  });

  it("answers in linear time on a long hostile input (no catastrophic backtracking)", () => {
    const hostile = "a".repeat(100_000) + "-";
    const start = performance.now();
    CARD_ID_PATTERN.test(hostile);
    CARD_ID_PATTERN.test("a-" + "1".repeat(100_000));
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe("validateDexQuery", () => {
  const query = (search: string) =>
    validateDexQuery(new URL(`https://api.test/v1/collection/cards${search}`));

  it.each([
    ["?dex=1", 1],
    ["?dex=25", 25],
    [`?dex=${MAX_DEX}`, MAX_DEX],
  ])("accepts %s", (search, dex) => {
    expect(query(search)).toEqual({ ok: true, value: dex });
  });

  it.each([
    ["no parameter", ""],
    ["an empty value", "?dex="],
    ["two values", "?dex=25&dex=26"],
    ["zero", "?dex=0"],
    ["one past the highest", `?dex=${MAX_DEX + 1}`],
    ["a negative number", "?dex=-25"],
    ["a decimal", "?dex=25.0"],
    ["an exponent (Number() would say 25)", "?dex=2.5e1"],
    ["hexadecimal (Number() would say 25)", "?dex=0x19"],
    ["surrounding spaces (Number() would say 25)", "?dex=%2025%20"],
    ["trailing letters (parseInt() would say 25)", "?dex=25abc"],
    ["a leading zero", "?dex=025"],
    ["a plus sign", "?dex=%2B25"],
    ["five digits", "?dex=10000"],
    ["a name instead of a number", "?dex=pikachu"],
  ])("refuses %s", (_label, search) => {
    const result = query(search);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_dex");
  });
});

describe("validatePutCard", () => {
  it("accepts a valid body and returns a new, checked object", () => {
    const input = body({});
    const result = validatePutCard(input, "base1-58");

    expect(result).toEqual({ ok: true, value: VALID });
    if (result.ok) expect(result.value).not.toBe(input);
  });

  it("accepts real data: a three-Pokémon card, a set name with accents, the largest total", () => {
    const result = validatePutCard(
      {
        quantity: 1,
        setId: "sm115",
        setName: "HS—Unleashed Pokémon",
        setTotal: 304,
        dexNumbers: [146, 144, 145],
      },
      "sm115-44",
    );
    //the dex numbers come back sorted: one canonical order
    expect(result).toEqual({
      ok: true,
      value: {
        quantity: 1,
        setId: "sm115",
        setName: "HS—Unleashed Pokémon",
        setTotal: 304,
        dexNumbers: [144, 145, 146],
      },
    });
  });

  it("accepts a card that shows no Pokémon (trainers, energies)", () => {
    expect(validatePutCard(body({ dexNumbers: [] }), "base1-58").ok).toBe(true);
  });

  it("ignores fields the contract does not name, and never copies them", () => {
    const result = validatePutCard(
      body({ collectionId: 7, addedAt: 0, isAdmin: true }),
      "base1-58",
    );
    expect(result).toEqual({ ok: true, value: VALID });
  });

  it("does not let a JSON __proto__ key change anything", () => {
    //JSON.parse makes "__proto__" an ordinary own property, not the prototype
    const parsed: unknown = JSON.parse(
      '{"__proto__":{"quantity":5},"quantity":2,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}',
    );
    expect(validatePutCard(parsed, "base1-58")).toEqual({
      ok: true,
      value: VALID,
    });
  });

  it("reads only the body's own properties, never inherited ones", () => {
    //a body with every field on its prototype and none of its own
    const inherited: unknown = Object.create(VALID);
    const result = validatePutCard(inherited, "base1-58");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_quantity");
  });

  it.each([
    ["null", null],
    ["an array", [VALID]],
    ["a string", "quantity=2"],
    ["a number", 2],
  ])("refuses %s as the body", (_label, value) => {
    expect(validatePutCard(value, "base1-58")).toEqual({
      ok: false,
      code: "invalid_body",
      message: "the body must be a JSON object",
    });
  });

  describe("quantity", () => {
    it.each([1, 99])("accepts the bound %d", (quantity) => {
      expect(validatePutCard(body({ quantity }), "base1-58").ok).toBe(true);
    });

    it("accepts 2.0, which JSON and JavaScript treat as the integer 2", () => {
      expect(
        validatePutCard(
          JSON.parse(
            '{"quantity":2.0,"setId":"base1","setName":"Base","setTotal":102,"dexNumbers":[25]}',
          ),
          "base1-58",
        ),
      ).toEqual({ ok: true, value: VALID });
    });

    it.each([
      ["missing", undefined],
      ["0", 0],
      ["100", 100],
      ["-1", -1],
      ["-0", -0],
      ["2.5", 2.5],
      ["the string '2'", "2"],
      ["null", null],
      ["true", true],
      ["NaN", NaN],
      ["Infinity (what JSON.parse makes of 1e400)", JSON.parse("1e400")],
      ["an array", [2]],
    ])("refuses %s", (_label, quantity) => {
      expect(validatePutCard(body({ quantity }), "base1-58")).toEqual({
        ok: false,
        code: "invalid_quantity",
        message: "quantity must be an integer from 1 to 99",
      });
    });
  });

  describe("set fields", () => {
    it.each([
      ["a setId that is not the card's set", { setId: "base2" }],
      ["a missing setId", { setId: undefined }],
      ["a setId with different case", { setId: "BASE1" }],
      ["an empty setName", { setName: "" }],
      ["a setName of spaces", { setName: "   " }],
      ["a setName with surrounding spaces", { setName: " Base " }],
      ["a setName with a control character", { setName: "Base\u0000" }],
      ["a setName with a newline", { setName: "Base\nSet" }],
      ["a setName with half a surrogate pair", { setName: "Base\ud800" }],
      ["a setName of 101 characters", { setName: "a".repeat(101) }],
      ["a setName that is not a string", { setName: 7 }],
      ["a setTotal of 0", { setTotal: 0 }],
      ["a setTotal of 1000", { setTotal: 1000 }],
      ["a setTotal as text", { setTotal: "102" }],
      ["a missing setTotal", { setTotal: undefined }],
    ])("refuses %s", (_label, changes) => {
      const result = validatePutCard(body(changes), "base1-58");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid_set");
    });

    it("counts setName in characters, like SQLite: 100 emoji are accepted", () => {
      //each emoji is 2 UTF-16 units (setName.length would say 200)
      const setName = "🃏".repeat(100);
      expect(validatePutCard(body({ setName }), "base1-58").ok).toBe(true);
    });

    it("accepts the bounds of setTotal, 1 and 999", () => {
      for (const setTotal of [1, 999]) {
        expect(validatePutCard(body({ setTotal }), "base1-58").ok).toBe(true);
      }
    });
  });

  describe("dexNumbers", () => {
    it.each([
      ["missing", undefined],
      ["not a list", 25],
      ["four numbers", [1, 2, 3, 4]],
      ["a duplicate (the primary key would refuse it with a 500)", [25, 25]],
      ["0", [0]],
      ["one past the highest", [MAX_DEX + 1]],
      ["a decimal", [25.5]],
      ["a number as text", ["25"]],
      ["null inside", [null]],
    ])("refuses %s", (_label, dexNumbers) => {
      const result = validatePutCard(body({ dexNumbers }), "base1-58");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid_dex_numbers");
    });

    it("accepts the bounds 1 and MAX_DEX", () => {
      expect(
        validatePutCard(body({ dexNumbers: [1, MAX_DEX] }), "base1-58").ok,
      ).toBe(true);
    });
  });

  it("reports the first problem in a fixed order: quantity, set, dex numbers", () => {
    const result = validatePutCard(
      { quantity: 0, setId: "x", dexNumbers: "no" },
      "base1-58",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_quantity");
  });
});

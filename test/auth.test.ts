//unit tests for src/auth.ts: making, hashing, reading and resolving tokens.
//
//most of these functions are pure, so they are tested directly. the tests
//that touch the database use the real local D1, empty and freshly migrated
//before every test (test/apply-migrations.ts).

import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  authenticate,
  generateToken,
  hashToken,
  parseBearer,
} from "../src/auth";

//a fixed, well-formed token: the one the 0xfb test builds
const TOKEN = "pfc_" + "-_v7".repeat(10) + "-_s";

//stores a collection whose token is `token`, the way creation will (Part 3):
//only the hash goes into the database. returns the new collection's id.
async function storeCollection(token: string): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, 1, 1) RETURNING id",
  )
    .bind(await hashToken(token))
    .first<{ id: number }>();
  if (row === null) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("generateToken", () => {
  it("makes the prefix followed by 43 base64url characters", () => {
    const token = generateToken();

    expect(token.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(token).toHaveLength(TOKEN_PREFIX.length + 43);
    expect(token).toMatch(TOKEN_PATTERN);
  });

  it("carries exactly 32 bytes (256 bits) after the prefix", () => {
    const secret = generateToken().slice(TOKEN_PREFIX.length);
    const bytes = Uint8Array.fromBase64(secret, { alphabet: "base64url" });

    expect(bytes).toHaveLength(32);
  });

  it("takes its bytes from crypto.getRandomValues and encodes them as base64url", () => {
    //replace the random source with a known one: every byte is 0xfb
    //(11111011), whose bits regroup into the sextets 62 and 63, the two
    //characters where base64 and base64url differ ("+/" versus "-_").
    const random = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
        if (array instanceof Uint8Array) array.fill(0xfb);
        return array;
      });

    const token = generateToken();

    //computed independently with Node: Buffer.alloc(32, 0xfb).toString("base64url")
    expect(token).toBe("pfc_" + "-_v7".repeat(10) + "-_s");
    expect(random).toHaveBeenCalledTimes(1);
  });

  it("never uses Math.random", () => {
    const mathRandom = vi.spyOn(Math, "random");

    generateToken();

    expect(mathRandom).not.toHaveBeenCalled();
  });

  it("does not repeat itself over 1,000 tokens (a sanity check, not a proof)", () => {
    const tokens = new Set(Array.from({ length: 1000 }, generateToken));

    expect(tokens.size).toBe(1000);
  });
});

describe("hashToken", () => {
  it("matches the published SHA-256 test vector for 'abc'", async () => {
    //FIPS 180-2, appendix B.1: the reference answer every SHA-256 must give
    expect(await hashToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashes the whole token, prefix included", async () => {
    const token = "pfc_" + "-_v7".repeat(10) + "-_s";

    //computed independently with Node's crypto.createHash("sha256")
    expect(await hashToken(token)).toBe(
      "9984dff140f152d69a24f47daf56a57f7fb1fc2240a6a574ef995b2fae082cbd",
    );
  });

  it("gives 64 lowercase hex characters, the same every time for the same token", async () => {
    const token = generateToken();
    const first = await hashToken(token);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashToken(token)).toBe(first);
  });

  it("gives different hashes for tokens that differ by one character", async () => {
    const token = generateToken();
    const last = token.at(-1) === "A" ? "B" : "A";
    const neighbour = token.slice(0, -1) + last;

    expect(await hashToken(neighbour)).not.toBe(await hashToken(token));
  });

  it("produces a value the database's CHECK on token_hash accepts", async () => {
    const hash = await hashToken(generateToken());

    const row = await env.DB.prepare(
      "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, 1, 1) RETURNING token_hash",
    )
      .bind(hash)
      .first<{ token_hash: string }>();

    expect(row?.token_hash).toBe(hash);
  });
});

describe("parseBearer", () => {
  it.each([
    ["an absent header", null],
    ["an empty header", ""],
  ])("treats %s as missing credentials", (_label, header) => {
    expect(parseBearer(header)).toEqual({ kind: "missing" });
  });

  it.each([
    ["the scheme as written in the RFC", `Bearer ${TOKEN}`],
    ["a lowercase scheme", `bearer ${TOKEN}`],
    ["an uppercase scheme", `BEARER ${TOKEN}`],
    ["several spaces after the scheme", `Bearer   ${TOKEN}`],
  ])("accepts %s", (_label, header) => {
    expect(parseBearer(header)).toEqual({ kind: "token", token: TOKEN });
  });

  it.each([
    ["a token without a scheme", TOKEN],
    ["another scheme", `Basic ${TOKEN}`],
    ["a scheme with no credentials", "Bearer"],
    ["a scheme and a space only", "Bearer "],
    ["a tab instead of a space", `Bearer\t${TOKEN}`],
    ["no space at all", `Bearer${TOKEN}`],
    ["a token with the wrong prefix", `Bearer ghp_${TOKEN.slice(4)}`],
    ["a token with an uppercase prefix", `Bearer PFC_${TOKEN.slice(4)}`],
    ["a token one character short", `Bearer ${TOKEN.slice(0, -1)}`],
    ["a token one character long", `Bearer ${TOKEN}A`],
    [
      "a token with a standard base64 character",
      `Bearer ${TOKEN.slice(0, -1)}+`,
    ],
    ["two joined Authorization headers", `Bearer ${TOKEN}, Bearer ${TOKEN}`],
    ["something after the token", `Bearer ${TOKEN} extra`],
    ["a very long header", `Bearer ${"a".repeat(100_000)}`],
  ])("refuses %s as malformed", (_label, header) => {
    expect(parseBearer(header)).toEqual({ kind: "malformed" });
  });
});

describe("authenticate", () => {
  it("resolves a stored token to its collection's id", async () => {
    const id = await storeCollection(TOKEN);

    expect(await authenticate(`Bearer ${TOKEN}`, env.DB)).toEqual({
      kind: "authenticated",
      collectionId: id,
    });
  });

  it("tells two collections apart by their tokens", async () => {
    const otherToken = generateToken();
    const first = await storeCollection(TOKEN);
    const second = await storeCollection(otherToken);

    expect(await authenticate(`Bearer ${otherToken}`, env.DB)).toEqual({
      kind: "authenticated",
      collectionId: second,
    });
    expect(second).not.toBe(first);
  });

  it("answers missing when no credentials were offered", async () => {
    expect(await authenticate(null, env.DB)).toEqual({ kind: "missing" });
  });

  it("answers invalid for a well-formed token that matches no collection", async () => {
    await storeCollection(TOKEN);

    expect(await authenticate(`Bearer ${generateToken()}`, env.DB)).toEqual({
      kind: "invalid",
    });
  });

  it("answers invalid, the same way, for a malformed token", async () => {
    expect(await authenticate("Bearer nope", env.DB)).toEqual({
      kind: "invalid",
    });
  });

  it("never finds a collection from its stored hash used as a token", async () => {
    //someone who has a copy of the database holds hashes, not tokens
    await storeCollection(TOKEN);
    const hash = await hashToken(TOKEN);

    expect(await authenticate(`Bearer ${hash}`, env.DB)).toEqual({
      kind: "invalid",
    });
  });

  it("refuses a malformed token without hashing it or reading the database", async () => {
    //a database that fails the test if it is used at all
    const prepare = vi.fn(() => {
      throw new Error("the database must not be queried");
    });
    const db = { prepare } as unknown as D1Database;
    const digest = vi.spyOn(crypto.subtle, "digest");

    expect(await authenticate("Bearer nope", db)).toEqual({ kind: "invalid" });
    expect(prepare).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
  });
});

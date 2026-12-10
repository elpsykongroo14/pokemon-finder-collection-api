//unit tests for sec/auth.ts: making and hashing collection tokens.
//
//these functions have no http and no database, so theyre tested directly.
//one test does touch the database: it checks that the hash we produce is the
//exact shape the schema's check collections.token_hash accepts

import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  generateToken,
  hashToken,
} from "../src/auth";

afterEach(() => {
  vi.resetAllMocks();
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

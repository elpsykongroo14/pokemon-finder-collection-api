//identity without accounts: the collection token.
//
//a collection token is a capability: a long random secret that grants access
//to one collection by itself. whoever holds it can read and change that
//collection; there is no separate "who are you" step. so the token must be
//impossible to guess, and the database must never hold a usable copy of it.
//
//this file only knows about tokens: making and hashing one,
//reading one from an authorization header, and turning one into a collection id.
//only authenticate() touches the database, and only through src/store.ts;
//everything else is a pure function of its input. nothing here builds an
//HTTP response: what a refusal looks like is decided by the caller

import { findCollectionIdByTokenHash } from "./store";

//"pfc" = pokemon finder collection. the prefix carries no secret: it makes a
//token recognisable to a human and to a search (logs, a grep over a repo, a
//redaction rule). everything after it is the secret part.
export const TOKEN_PREFIX = "pfc_";

//32 random bytes = 256 bits of entropy. 128 bits would already be ungessable;
//256 is the usual margin for long lived secrets and costs nothing here.
const TOKEN_BYTES = 32;

//the exact shape of every token generateToken() makes: the prefix, then 43
//base64url characters (32 bytes = 256 bits, 6 bits per character, rounded up)
//anchored at both ends (^ ... $): nothing before, nothing after.
export const TOKEN_PATTERN = /^pfc_[A-Za-z0-9_-]{43}$/;

//a new token, for a new collection. shown to the user once, never stored.
export function generateToken(): string {
  //getRandomValues fills the array from the runtime's cryptographically
  //secure random number generator (csprng). never Math.random(): it is fast
  //and statistically fine, but predicatble, which is fatal for a secret.
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);

  //base64url: the base64 alphabet with "-" and "_" instead of "+" and "/",
  //so the token is safe in a URL, a header a file name or a copy paste.
  //the "=" padding at the end carries no information, so it is left out
  return (
    TOKEN_PREFIX + bytes.toBase64({ alphabet: "base64url", omitPadding: true })
  );
}

//the value stored in collection.token_hash: SHA-256 of the whole token
//(prefix included), as 64 lowercase hexadecimal characters, the exact form
//the database's CHECK accepts.
//
//a fast hash is right for this secret, unlike for a password: the token has
//256 random bits, so there is nothing to guess faster. no salt either: the
//hash must be the same every time, because the database finds a collection
//by looking that hash up in an index
export async function hashToken(token: string): Promise<string> {
  //a hash works on bytes, not on text: TextEncoder turns the string into its
  //UTF-8 bytes (one byte per character for a token's ASCII characters)
  const data = new TextEncoder().encode(token);

  //web crypto's digest is asynchronous (a promise), whatever the input size
  const digest = await crypto.subtle.digest("SHA-256", data);

  //32 bytes -> 64 hex characters, two per byte, lowercase
  return new Uint8Array(digest).toHex();
}

//what an authorization header contains, as far as we are concerned
//"missing": the client offered no credentials at all
//"malformed": it offered something that cannot be one of our tokens.
//"token": a well formed token; wether it exists is not known yet
export type BearerCredentials =
  | { kind: "missing" }
  | { kind: "malformed" }
  | { kind: "token"; token: string };

//the Bearer scheme (RFC 6750): the scheme name, one or more spaces, then the
//credentials. the scheme name is case-insensitive (RFC 9110, section 11.1),
//hence the "i" flag; the token itself is checked, case-sensitively, by
//TOKEN_PATTERN afterwards. "\S+" up to "$" means the credentials contain no
//whitespace at all, which also refuses two joined headers ("Bearer a, Bearer b").
//no part of the pattern can match the same characters as its neighbour
//(" +" only spaces, "\S+" never a space), so it runs in linear time whatever
//the input: no catastrophic backtracking.
const BEARER_PATTERN = /^Bearer +(\S+)$/i;

//reads the value of an authorization header. pure: a string in a verdict out.
//headers.get() returns null when the header is absent and has already
//trimmed surrounding whitespace.
export function parseBearer(header: string | null): BearerCredentials {
  //an empty header offers no credentials, exactly like an absent one
  if (header === null || header === "") return { kind: "missing" };

  const match = BEARER_PATTERN.exec(header);
  const token = match?.[1];
  if (token === undefined || !TOKEN_PATTERN.test(token)) {
    return { kind: "malformed" };
  }
  return { kind: "token", token };
}

//the outcome of authenticating a request.
//"missing" and "invalid" are kept apart because the 401 that answers them
//differs slightly (RFC 6750: no error code when nothing was offered).
//"invalid" deliberately covers both a malformed token and a well-formed one
//that matches no collection: the client must not be able to tell them apart.
export type Authentication =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "authenticated"; collectionId: number };

//the Authorization header's value -> whose collection this request is about.
export async function authenticate(
  header: string | null,
  db: D1Database,
): Promise<Authentication> {
  const credentials = parseBearer(header);
  if (credentials.kind === "missing") return { kind: "missing" };

  //a malformed token is refused before any work: no hash, no database read.
  //garbage costs us nothing, which matters when every row read is budget.
  if (credentials.kind === "malformed") return { kind: "invalid" };

  const tokenHash = await hashToken(credentials.token);
  const collectionId = await findCollectionIdByTokenHash(db, tokenHash);
  return collectionId === null
    ? { kind: "invalid" }
    : { kind: "authenticated", collectionId };
}

//identity without accounts: the collection token.
//
//a collection token is a capability: a long random secret that grants access
//to one collection by itself. whoever holds it can read and change that
//collection; there is no separate "who are you" step. so the token must be
//impossible to guess, and the database must never hold a usable copy of it.
//
//this file only knows about tokens: making and hashing one. it knows
//nothing about HTTP or the database, so every function is tested on its own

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

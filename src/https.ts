//respone helpers. every response this API sends is built here so every
//response has the same shape and the same headers

//the error codes this API can send now live in the contract (src/contract.ts)
//next to every other shape a client sees; the helpers below accept only these
import type { ErrorCode, ErrorResponse } from "./contract";

//headers on every JSON response
//not store: answers contain a user's collection; no browser or proxy cache.
//may keep a copy or answer from one.
//nosniff: the browser must trust content-type and never guess.
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export function json(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

//the one error format:
//{"error": {"code": "...", "message": "...", "requestId": "..."}}
//requestId is added at the end of the pipeline, by withRequestId below: the
//code that decides on an error does not need to know it
export function error(
  status: number,
  code: ErrorCode,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(status, { error: { code, message } }, extraHeaders);
}

//204 No Content: success, and nothing to say. no body, so no Content-type;
//no-store still, because even an empty success is about one user's data
export function noContent(): Response {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}

//the realm names the protected space in the WWW-Authenticate challenge, it
//is informative only: clients show or log it, nothing checks it.
const REALM = 'Bearer realm="collection-api"';

//401: the request did not prove it may use a collection.
//HTTP require a WWW-Authenticate heaer on every 401: the "challenge" that
//says which scheme to use (RFC 9110). RFC 6750 adds: when then client sent
//no credentials, the challenge carries no error code; when it sent a token
//that is not valid (malformed, unknown, or deleted), error="invalid_token".
//the messages say what the client did, never wether a collection exists
export function unauthorized(reason: "missing" | "invalid"): Response {
  if (reason === "missing") {
    return error(
      401,
      "unauthorized",
      "Send the collection token in an Authorization: Bearer header.",
      { "WWW-Authenticate": REALM },
    );
  }

  return error(401, "unauthorized", "The collection token is not valid.", {
    "WWW-Authenticate": `${REALM}, error="invalid_token"`,
  });
}

//the request id, on its way out (called once, in src/index.ts, on every
//response, crashes included). it is a cross-cutting concern, like CORS:
//added in one place, so no route can forget it.
//- every response gets an X-Request-Id header (readable in curl and in the
//  browser's network panel);
//- an error response also gets it in its body, error.requestId, where the
//  app's code can read it (a header would need CORS's Expose-Headers).
//returns the error code too, for the request's log line.
//error bodies are small (well under 1 KB) and always built by error()
//above, so reading one back and writing it again costs almost nothing.
export async function withRequestId(
  response: Response,
  requestId: string,
): Promise<{ response: Response; code: ErrorCode | null }> {
  const headers = new Headers(response.headers);
  headers.set("X-Request-Id", requestId);
  const init = { status: response.status, headers };

  if (response.status < 400) {
    return { response: new Response(response.body, init), code: null };
  }

  //the body as error() built it: code and message, not yet the id
  const body = (await response.json()) as {
    error: { code: ErrorCode; message: string };
  };
  const withId: ErrorResponse = { error: { ...body.error, requestId } };
  return {
    response: new Response(JSON.stringify(withId), init),
    code: body.error.code,
  };
}

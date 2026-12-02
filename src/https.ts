//respone helpers. every response this API sends is built here so every
//response has the same shape and the same headers

//the error codes this API can send. a union of string literals, not plain
//`string`: a typo such as "not_fund" is a type error, and the react client
//can handle each code knowing the full list
export type ErrorCode =
  "not_found" | "method_not_allowed" | "rate_limited" | "internal_error";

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
//{"error": {"code": "...", "message": "..."}}
export function error(
  status: number,
  code: ErrorCode,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(status, { error: { code, message } }, extraHeaders);
}

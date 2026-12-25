//the API's logs: one structured line per request, and  one per internal
//error (console.log and console.error). nothing else in src/ writes to
//the console.
//
//structured: each line is an object, not a sentence. workers logs extracts
//an object's fields and indexes them, so the dashboard can filter and count
//by field ("status = 500", "route = PUT /v1/collection/cards/:cardId").
//
//an ALLOWLIST: RequestLog below lists every field a request line may carry,
//and logRequest accepts nothing else. a header, a body, a token or an IP
//address cannot be logged by accident: there is no field to put it in.
//deliberately left out:
//- the client IP (personal data) and every request header (Authorization
//  carries the token; Workers Logs' own redaction of it is a heuristic);
//- the query string and the raw path (the route PATTERN is logged instead:
//  a fixed list of values, and nothing an attacker can choose);
//- the collection id: would let anyone reading the logs follow one
//  collection across requests. a line is about a request, not a person.

import type { ErrorCode } from "./contract";

export interface RequestLog {
  requestId: string; //also in the response: X-Request-Id, and error bodies
  method: string;
  //the matched route's pattern ("PUT /v1/collection/cards/:cardId"),
  route: string;
  status: number;
  code: ErrorCode | null; //the error code of an error response, else null
  //wall time from the request's arrival to its answer. inside workerd the
  //clock only moves during I/O (a defence against timing attacks), so this
  //is time spent waiting for D1 and the limiters, not CPU time
  durationMs: number;
  colo: string | null; //the Cloudflare location that ran it ("CDG")
  //Cloudflare's own id for the request (the CF-Ray header): the key to
  //find it in Cloudflare's logs and its automatic invocation log
  cfRay: string | null;
}

export function logRequest(entry: RequestLog): void {
  //an object, not JSON.stringify(...): Workers Logs indexes its fields
  console.log({ message: "request", ...entry });
}

//the longest error message kept in a log line: enough to read not enough to
//fill the log with an attacker's input if a message ever carried some
const MAX_ERROR_TEXT = 500;

//an error the code did not expect (a bug, an outage), turned into a 500.
//"internal error", not "unhandled error": it is handled, by the top-level
//catch in src/index.ts; it was not expected.
export function logInternalError(requestId: string, err: unknown): void {
  const error =
    err instanceof Error
      ? {
          name: err.name,
          message: err.message.slice(0, MAX_ERROR_TEXT),
          stack: err.stack?.slice(0, 4 * MAX_ERROR_TEXT) ?? null,
        }
      : {
          name: "non-Error value",
          message: String(err).slice(0, MAX_ERROR_TEXT),
        };
  //console.error, not console.log: Workers Logs records the level, so the
  //dashboard can filter and alert on errors alone
  console.error({ message: "internal error", requestId, error });
}

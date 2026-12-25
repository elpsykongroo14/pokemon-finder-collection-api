//collection-api: the pokemon finder collection tracker's back end.
//
//every request goes through the same steps, in this order:
//1) CORS preflight (OPTIONS): answered at once, nothing else runs
//2) rate limit by client IP (an IPv6 client by its /64): 429 above the limit
//3) routing: 404 for an unknown path, 405 for a known path with the wrong method
//4) the route's handler
//whatever comes out (an answer, a refusal, or a crash turned into a 500)
//leaves through the same three steps, at the end: the request id is added,
//one log line is written, and the CORS headers are added.

import { allowedOrigin, preflight, withCors } from "./cors";
import { error, withRequestId } from "./https";
import { ipKey } from "./ip";
import { logInternalError, logRequest } from "./log";
import { matchRoute } from "./router";
import { routes } from "./routes";

//what handle() found out about the request, for its log line. a mutable
//object passed in, so even a crash after routing still knows the route
interface Trace {
  route: string;
}

async function handle(
  request: Request,
  env: Env,
  origin: string | null,
  trace: Trace,
): Promise<Response> {
  //1) preflight: the browser asking permission, not a real request.
  //not rate limited, like in the proxy: a preflight is cheap and blocking
  //it would only turn a 429 into a confusing CORS error in the browser.
  //logged like every request: preflights count against the account's daily requests.
  if (request.method === "OPTIONS") {
    trace.route = "OPTIONS (preflight)";
    return preflight(origin);
  }

  //2) rate limit. cloudflare sets CF-Connecting-IP in production;
  //'wrangler dev' does not, and the limiter rejects a null key, so local requests
  //share one "local" bucket (same fallback as the proxy).
  //ipKey: an IPv4 address counts as itself, an IPv6 address by its first 64
  //bits, the block one connection usually owns (src/ip.ts, D-C18). the same
  //key goes to the handlers, so the creation limit counts the same way
  const clientKey = ipKey(request.headers.get("CF-Connecting-IP") ?? "local");
  const { success } = await env.API_RATE_LIMITER.limit({ key: clientKey });
  if (!success) {
    return error(
      429,
      "rate_limited",
      "Too many requests. Try again in a minute.",
      { "Retry-After": "60" },
    );
  }

  //3) routing
  const { pathname } = new URL(request.url);
  const match = matchRoute(routes, request.method, pathname);

  if (match.kind === "not_found") {
    return error(404, "not_found", "No such route.");
  }

  if (match.kind === "method_not_allowed") {
    //the allow header is required with a 405: it says which methods are accepted
    return error(
      405,
      "method_not_allowed",
      `Use ${match.allowed.join(" or ")} for this route.`,
      { Allow: match.allowed.join(", ") },
    );
  }

  //4) the handler. the route is known from here on: its pattern, never the
  //raw path, goes in the log (see src/log.ts)
  trace.route = `${match.route.method} ${match.route.path}`;
  return match.route.handler({ request, env, params: match.params, clientKey });
}

export default {
  async fetch(request, env): Promise<Response> {
    //a fresh random id per request (a version 4 UUID, 122 random bits).
    //never taken from the request: a client-chosen id could collide with
    //another request's on purpose, or carry text meant for whoever reads
    //the logs
    const requestId = crypto.randomUUID();
    const started = Date.now();
    //decided before anything can fail, so even a crash's 500 can carry it
    const origin = allowedOrigin(request);
    const trace: Trace = { route: "unmatched" };

    let response: Response;
    try {
      response = await handle(request, env, origin, trace);
    } catch (err) {
      // a bug or an outage we did not expect. The details go to the log,
      // where we can read them; the client gets a fixed message, because
      // error text can reveal internals (file names, SQL, library versions),
      // and the request id, so the two can be matched
      logInternalError(requestId, err);
      response = error(500, "internal_error", "Something went wrong.");
    }

    const finished = await withRequestId(response, requestId);
    logRequest({
      requestId,
      method: request.method,
      route: trace.route,
      status: finished.response.status,
      code: finished.code,
      durationMs: Date.now() - started,
      colo: request.cf?.colo ?? null,
      cfRay: request.headers.get("CF-Ray"),
    });

    return withCors(finished.response, origin);
  },
} satisfies ExportedHandler<Env>;

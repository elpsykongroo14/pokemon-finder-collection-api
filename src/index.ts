//collection-api: the pokemon finder collection tracker's back end.
//
//every request goes through the same steps, in this order:
//1) CORS preflight (OPTIONS): answered at once, nothing else runs
//2) rate limit by client IP: 429 above the limit
//3) routing: 404 for an unknown path, 405 for a known path with the wrong method
//4) the route's handler
//whatever comes out (an answer, a refusal, or a crash turned into a 500)
//gets the CORS headers in one place, at the end.

import { allowedOrigin, preflight, withCors } from "./cors";
import { error } from "./https";
import { ipKey } from "./ip";
import { matchRoute } from "./router";
import { routes } from "./routes";

async function handle(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  //1) preflight: the browser asking permission, not a real request.
  //not rate limited, like in the proxy: a preflight is cheap and blocking
  //it would only turn a 429 into a confusing CORS error in the browser
  if (request.method === "OPTIONS") return preflight(origin);

  //2) rate limit. cloudflare sets CF-Connecting-IP in production;
  //'wrangler dev' does not, and the limiter rejects a null key, so local requests
  //share one "local" bucket (same fallback as the proxy)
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

  //4) the handler
  return match.route.handler({ request, env, params: match.params, clientKey });
}

export default {
  async fetch(request, env): Promise<Response> {
    //decided before anything can fail, so even a crash's 500 can carry it
    const origin = allowedOrigin(request);

    let response: Response;
    try {
      response = await handle(request, env, origin);
    } catch (err) {
      // a bug or an outage we did not expect. The details go to the log,
      // where we can read them; the client gets a fixed message, because
      // error text can reveal internals (file names, SQL, library versions)
      console.error("unhandled error", err);
      response = error(500, "internal_error", "Something went wrong.");
    }

    return withCors(response, origin);
  },
} satisfies ExportedHandler<Env>;

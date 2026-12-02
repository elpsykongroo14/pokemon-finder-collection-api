//CORS for the collection API, same allowlist as the proxy: two local vite
//origins by exact match, and the react app's Pages hosts (production and
//every preview subdomain) by one anchored pattern.
//
//reminder: CORS is not security. it telles browsers which pages may read our
//answers. curl, scripts an servers ignore it. the token is the security

const ALLOWED_ORIGINS: readonly string[] = [
  "https://localhost:5173", //vite dev server
  "https://localhost:4173", //vite preview, used by the react app's playwright tests
];

//https only, one optional subdomain label, nothing before of after the host
const ALLOWED_ORIGIN_PATTERN =
  /^https:\/\/([a-z0-9-]+\.)?pokemon-finder-react-b8o\.pages\.dev$/;

//methods and request headers the browser may use in a real request after
//a preflight. authorization carries the collection token; Content-Type
//is listed because "application/json" is not a safelisted content type.
const ALLOW_METHODS = "GET, POST, PUT, DELETE";
const ALLOW_HEADERS = "Authorization, Content-Type";

//how long the browser may reuse a preflight answer, in seconds. chromium
//caps this at 7200s (2 hours), its what chromium will actually honour
//so its the honest number
const PREFLIGHT_MAX_AGE = "7200";

//returns the request's origin if it is allowed, otherwise null
export function allowedOrigin(request: Request): string | null {
  const origin = request.headers.get("Origin");
  if (origin == null) return null;
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  return ALLOWED_ORIGIN_PATTERN.test(origin) ? origin : null;
}

//the answer to a preflight (options). the permission itself
//(access-control-allow-origin) is added by withCors, like on every response.
export function preflight(origin: string | null): Response {
  const headers: Record<string, string> = {};
  if (origin !== null) {
    headers["Access-Control-Allow-Methods"] = ALLOW_METHODS;
    headers["Access-Control-Allow-Headers"] = ALLOW_HEADERS;
    headers["Access-Control-Max-Age"] = PREFLIGHT_MAX_AGE;
  }
  return new Response(null, { status: 204, headers });
}

//adds the cors headers to any response. called once in index.ts, on every
//response the worker sends, errors include, so no route can forget them.
export function withCors(response: Response, origin: string | null): Response {
  //a copy: a response's headers can be read only (for example, a response
  //that came from fetch()), so we never mutate one we were handed
  const result = new Response(response.body, response);
  result.headers.set("Vary", "Origin");
  if (origin !== null) {
    result.headers.set("Access-Control-Allow-Origin", origin);
  }
  return result;
}

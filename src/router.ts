//a small router: given a method and a path, find the route that handles it.
//
//it knows nothing about this API, HTTP responses or cloudflare: it only
//matches strings. deciding what a 404 or 405 looks like is index.ts's job

export interface Route<H> {
  method: string; //"GET", "PUT", ...
  path: string; //"/v1/health", or with parameters: "/v1/collection/cards/:cardId"
  handler: H;
}

//the three possible outcomes. 'kind' tells them apart (a discriminated union):
//after checking 'match.kind === "found"', TypeScript knows 'route' and
//'params' exist; after "method_not_allowed", it knows 'allowed' exists.
export type Match<H> =
  | { kind: "found"; route: Route<H>; params: Record<string, string> }
  | { kind: "method_not_allowed"; allowed: string[] }
  | { kind: "not_found" };

//compares the one route's path with the request's path, segment by segment.
//returns the captured parameters, or null if the paths do not match.
function matchPath(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  //"/v1/collection/cards/base1-58" -> ["v1", "collection", "cards", "base1-58"]
  //a trailing slash gives an empty last segment, so "/v1/health/" does not
  //match "/v1/health": one URL per resource, no guessing
  const expected = pattern.split("/").slice(1);
  const actual = pathname.split("/").slice(1);
  if (expected.length !== actual.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i++) {
    //noUncheckedIndexedAccess types these as string | undefined; the length
    //check above guarantees both exist, and '?? ""' states that to TypeScript
    const want = expected[i] ?? "";
    const got = actual[i] ?? "";

    if (want.startsWith(":")) {
      //a parameter: it captures any non empty segment
      if (got === "") return null;
      try {
        //"%20" in the URL -> " " in the parameter
        params[want.slice(1)] = decodeURIComponent(got);
      } catch {
        //malformed escape such as "%E0%A4%A": no route matches it
        return null;
      }
    } else if (want !== got) {
      return null;
    }
  }
  return params;
}

export function matchRoute<H>(
  routes: readonly Route<H>[],
  method: string,
  pathname: string,
): Match<H> {
  //methods of routes whose PATH matched but whose METHOD did not:
  //the difference between "this URL does not exist" (404) and
  //"this URL exists but not with this method" (405)
  const allowed: string[] = [];

  for (const route of routes) {
    const params = matchPath(route.path, pathname);
    if (params === null) continue;
    if (route.method === method) return { kind: "found", route, params };
    allowed.push(route.method);
  }

  return allowed.length > 0
    ? { kind: "method_not_allowed", allowed }
    : { kind: "not_found" };
}

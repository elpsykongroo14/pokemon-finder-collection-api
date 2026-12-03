//unit tests for the router: plain strings in, a match out.
//no requests, no response, worker: a router.ts knows nothing about them,
//so its tests do no need them either

import { describe, expect, it } from "vitest";
import { matchRoute, type Route } from "../src/router";

//the handler can be any value: the router only hands it back.
//stringsa make it obvious in a failure message which route was found
const routes: readonly Route<string>[] = [
  { method: "GET", path: "/v1/health", handler: "health" },
  { method: "GET", path: "/v1/items/:id", handler: "get item" },
  { method: "PUT", path: "/v1/items/:id", handler: "put item" },
];

describe("matchRoute", () => {
  it("finds a route by method and exact path", () => {
    const match = matchRoute(routes, "GET", "/v1/health");

    expect(match.kind).toBe("found");
    if (match.kind !== "found") return; //narrows the type for the lines below
    expect(match.route.handler).toBe("health");
    expect(match.params).toEqual({});
  });

  it("captures a path parameter", () => {
    const match = matchRoute(routes, "PUT", "/v1/items/base1-58");

    expect(match.kind).toBe("found");
    if (match.kind !== "found") return;
    expect(match.route.handler).toBe("put item");
    expect(match.params).toEqual({ id: "base1-58" });
  });

  it("decodes an escaped parameter", () => {
    const match = matchRoute(routes, "GET", "/v1/items/a%20b");

    expect(match.kind === "found" && match.params).toEqual({ id: "a b" });
  });

  it("answers method_not_allowed with every method the path accepts", () => {
    const match = matchRoute(routes, "DELETE", "/v1/items/base1-58");

    expect(match).toEqual({
      kind: "method_not_allowed",
      allowed: ["GET", "PUT"],
    });
  });

  it.each([
    ["an unknown path", "/v1/nope"],
    ["a trailing slash", "/v1/health/"],
    ["an extra segment", "/v1/health/extra"],
    ["a missing segment", "/v1"],
    ["an empty parameter", "/v1/items/"],
    ["a malformed escape in a parameter", "/v1/items/%E0%A4%A"],
  ])("answers not_found for %s", (_label, path) => {
    expect(matchRoute(routes, "GET", path)).toEqual({ kind: "not_found" });
  });
});

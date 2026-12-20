//guard tests: docs/API.md must describe the API that really exists.
//
//documentation that is not checked drifts: a route gets added, the reference
//does not. these tests compare the document with the code it describes:
//- the route table in src/routes.ts, the source of truth for routes;
//- the ErrorCode union in src/contract.ts, the source of truth for errors.
//a type does not exist at runtime, so the union is read from the file's text
//("?raw": Vite imports a file as a string).

import { describe, expect, it } from "vitest";
import apiDoc from "../docs/API.md?raw";
import contractSource from "../src/contract.ts?raw";
import { routeDefinitions } from "../src/routes";

//"/v1/collection/cards/:cardId" is written "{cardId}" in the document, as in
//the API's own descriptions
function documentedPath(path: string): string {
  return path.replace(/:(\w+)/g, "{$1}");
}

//every "### METHOD /path" heading of the document
function documentedRoutes(): string[] {
  return [...apiDoc.matchAll(/^### ([A-Z]+ \/\S+)$/gm)].map(
    (match) => match[1] ?? "",
  );
}

//every member of `export type ErrorCode = | "a" | "b" ...;` in the contract.
//line comments are removed first: one of them contains a ";", which would
//otherwise end the union early (found by the length check below)
function errorCodes(): string[] {
  const code = contractSource.replace(/\/\/.*$/gm, "");
  const union = /export type ErrorCode =([\s\S]*?);/.exec(code);
  if (union?.[1] === undefined) throw new Error("ErrorCode union not found");
  return [...union[1].matchAll(/\|\s*"([a-z_]+)"/g)].map((m) => m[1] ?? "");
}

describe("docs/API.md", () => {
  it("has a section for every route in the route table, and no other", () => {
    const routes = routeDefinitions.map(
      (route) => `${route.method} ${documentedPath(route.path)}`,
    );

    expect(documentedRoutes().toSorted()).toEqual(routes.toSorted());
  });

  it("lists every error code of the contract in its error table", () => {
    const codes = errorCodes();
    //the parser itself must have found the union: an empty list would make
    //the next assertion pass without checking anything
    expect(codes.length).toBeGreaterThanOrEqual(15);

    const missing = codes.filter(
      (code) =>
        !new RegExp(`^\\| \\d{3} +\\| \`${code}\` +\\|`, "m").test(apiDoc),
    );
    expect(missing).toEqual([]);
  });
});

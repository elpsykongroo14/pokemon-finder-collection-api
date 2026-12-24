//scripts/owned-sets-drift.sql is the drift check run by hand with wrangler
//(it cannot import TypeScript), so it is a copy of OWNED_SETS_DRIFT in
//src/store.ts, the query the tests run. a copy that is not checked drifts
//from its original: this test keeps the two identical, whitespace and
//comments aside ("?raw": Vite imports a file as a string).

import { expect, it } from "vitest";
import script from "../scripts/owned-sets-drift.sql?raw";
import { OWNED_SETS_DRIFT } from "../src/store";

//the SQL without "--" comment lines, runs of whitespace or the final ";"
function normalize(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/;\s*$/, "")
    .trim();
}

it("scripts/owned-sets-drift.sql is the same query as OWNED_SETS_DRIFT", () => {
  expect(normalize(script)).toBe(normalize(OWNED_SETS_DRIFT));
});

it("is not trivially equal: both contain the whole query", () => {
  expect(normalize(script)).toMatch(
    /^SELECT 'wrong' AS problem, .* c\.set_id = s\.set_id \)$/,
  );
});

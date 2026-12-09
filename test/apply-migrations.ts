//loaded before each test file (vitest.config.ts, setupFiles), inside workerd;
//the beforeEach below then runs before every single test.
//
//every test starts from the same state: an empty database whose schema was
//built by the same migration files production uses. so a test can never
//depend on what an earlier test left behind, nor run against a schema that
//the migrations would not produce.

import { applyD1Migrations, reset, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

//TEST_MIGRATIONS exist only in tests (vitest.config.ts adds it). declaring it
//on the global Env type would let production code believe it exists too, so
//the claim is made here, once, where it is true.
const { TEST_MIGRATIONS } = env as typeof env & {
  TEST_MIGRATIONS: D1Migration[];
};

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

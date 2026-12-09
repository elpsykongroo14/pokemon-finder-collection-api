//vitest runs here, in Node.js the tests themselves run inside workerd (the
//workers runtime), with the bindings from wrangler.jsonc, simulated locally.

import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      //read the migration files here (Node can read the disk) and hand them to
      //the tests as an extra binfing; test/apply-migration.ts applies them
      const migrations = await readD1Migrations(
        path.join(import.meta.dirname, "migrations"),
      );
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        //never let a test reach Cloudflare resource
        remoteBindings: false,
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      };
    }),
  ],
  test: {
    //runs before every test file, inside workerd
    setupFiles: ["./test/apply-migrations.ts"],
  },
});

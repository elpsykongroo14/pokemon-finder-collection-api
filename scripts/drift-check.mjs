//runs the owned_sets drift check (scripts/owned-sets-drift.sql) against the
//local or the remote database, the same way on Windows, macOS and Linux.
//
//  npm run db:drift -- --local
//  npm run db:drift -- --remote
//
//exit code: 0 no drift, 1 drift found (the rows are printed), 2 wrong usage
//or wrangler failed. so it can be used in a script or a CI step.
//
//why a Node script and not a one-line shell command: on Windows, npx and npm
//run wrangler through a .cmd file, that is, through cmd.exe, and cmd.exe ends
//a command at the first line break. a SQL text with line breaks passed in
//--command "..." is cut right after "--command": wrangler then sees no value
//and refuses. here, Node starts wrangler itself (spawnSync with an argument
//array and no shell): the SQL reaches wrangler as one argument, untouched,
//whatever the platform.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const where = process.argv[2];
if (where !== "--local" && where !== "--remote") {
  console.error("usage: npm run db:drift -- --local | --remote");
  process.exit(2);
}

//the query without its "--" comment lines, on one line. a "--" line would
//also be read by wrangler as an option, not as SQL. \s+ includes the \r of
//Windows line endings, so a CRLF checkout gives the same text
const sql = readFileSync(
  new URL("./owned-sets-drift.sql", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join(" ")
  .replace(/\s+/g, " ")
  .trim();

//wrangler's own entry file, from this project's node_modules (the version in
//the lockfile), started with the node that runs this script
const wrangler = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);

const run = spawnSync(
  process.execPath,
  [
    wrangler,
    "d1",
    "execute",
    "collection-api",
    where,
    "--json",
    "--command",
    sql,
  ],
  //stdin and stderr pass through (wrangler's prompts and errors stay
  //visible); stdout is captured to read the JSON
  { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] },
);

if (run.status !== 0) {
  console.error(`wrangler failed (exit code ${run.status})`);
  if (run.stdout) console.error(run.stdout);
  process.exit(2);
}

//with --json, wrangler prints an array: one entry per statement, each with
//its rows in "results"
const rows = JSON.parse(run.stdout).flatMap((statement) => statement.results);

if (rows.length === 0) {
  console.log(`no drift: owned_sets agrees with owned_cards (${where})`);
  process.exit(0);
}

console.error(`DRIFT: ${rows.length} disagreement(s) (${where})`);
console.table(rows);
process.exit(1);

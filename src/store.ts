//the data access layer: every SQL statement the API runs lives in this file
//
//handlers never write SQL themselves; they call a named function here, so:
//- each query is written once, with bound parameters (never pasted input);
//- tests can import the exact SQL and check its query plan, so a query that
//stops using its index fails CI instead of quietly reading more rows;
//- the rest of the code speaks in intentions ("find the collection for this
// hash"), not in tables and collumns.
//
//functions take the D1Database, not the whole env: they need nothing else.

//one indexed read: the unique constraint on token_hash created an index
//(sqlite_autoindex_collections_1) that holds token_hash and the rowid (id)
//so this query never touches the table itself (a covering index).
export const FIND_COLLECTION_BY_TOKEN_HASH =
  "SELECT id FROM collections WHERE token_hash = ?";

//the id of the collection whose token hashes to tokenHash, or null if none
export async function findCollectionIdByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<number | null> {
  //first() returns the first row, or null when there is none
  const row = await db
    .prepare(FIND_COLLECTION_BY_TOKEN_HASH)
    .bind(tokenHash)
    .first<{ id: number }>();
  return row?.id ?? null;
}

//a new collection row. "RETURNING id" hands back the id SQLite assigned in
//the same statement: no second query, and no way to read another request's
//row by mistake (as "SELECT MAX(id)" could, if two requests interleaved).
//cost: 2 rows written (the row, and its entry in the UNIQUE index on
//token_hash) and 1 row read (the uniqueness check in that index).
export const INSERT_COLLECTION =
  "INSERT INTO collections (token_hash, created_at, updated_at) VALUES (?, ?, ?) RETURNING id";

//store a new collection whose token hashes to tokenHash; returns its id.
//'now' is passed in (milliseconds since 1970, UTC), never read from the clock
//here: the caller owns time so tests can fix it.
export async function insertCollection(
  db: D1Database,
  tokenHash: string,
  now: number,
): Promise<number> {
  const row = await db
    .prepare(INSERT_COLLECTION)
    .bind(tokenHash, now, now)
    .first<{ id: number }>();
  //an INSERT ...RETURNING that succeeded always returns its rows; a failed
  //one throws instead. so null here would be a bug in D1 or in this code.
  if (row === null) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

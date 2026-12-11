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

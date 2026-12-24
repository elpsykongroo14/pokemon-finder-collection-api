-- owned_sets drift check: every (collection, set) where owned_sets disagrees
-- with owned_cards. no rows means the invariant of migration 0003 holds.
-- a copy of OWNED_SETS_DRIFT in src/store.ts, kept identical by
-- test/drift-script.test.ts. it reads every owned card: run it by hand, rarely.
--
-- run it with:  npm run db:drift -- --local   (or --remote)
-- (scripts/drift-check.mjs: the same on Windows, macOS and Linux. a shell
-- one-liner with --command "$(...)" does not work on Windows: cmd.exe cuts
-- the SQL at its first line break)

SELECT 'wrong' AS problem, truth.collection_id, truth.set_id
FROM (
  SELECT collection_id, set_id, COUNT(*) AS owned, SUM(quantity) AS copies
  FROM owned_cards
  GROUP BY collection_id, set_id
) AS truth
LEFT JOIN owned_sets AS s
  ON s.collection_id = truth.collection_id AND s.set_id = truth.set_id
WHERE s.owned IS NOT truth.owned OR s.copies IS NOT truth.copies
UNION ALL
SELECT 'extra' AS problem, s.collection_id, s.set_id
FROM owned_sets AS s
WHERE NOT EXISTS (
  SELECT 1 FROM owned_cards AS c
  WHERE c.collection_id = s.collection_id AND c.set_id = s.set_id
);
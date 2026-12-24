-- owned_sets drift check: every (collection, set) where owned_sets disagrees
-- with owned_cards. no rows means the invariant of migration 0003 holds.
-- a copy of OWNED_SETS_DRIFT in src/store.ts, kept identical by
-- test/drift-script.test.ts. it reads every owned card: run it by hand, rarely.
--
-- locally:  npx wrangler d1 execute collection-api --local --file scripts/owned-sets-drift.sql
-- remotely: npx wrangler d1 execute collection-api --remote --command "$(grep -v '^--' scripts/owned-sets-drift.sql)"
-- (grep -v drops these comment lines: Wrangler would read a value that
-- starts with "--" as an option, not as SQL)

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
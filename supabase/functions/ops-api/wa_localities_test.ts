// deno-lint-ignore-file no-import-prefix
// The repair suburb backfill migration carries the WA locality list in SQL;
// this keeps it word for word the list deriveSuburbFromAddress reads.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { WA_LOCALITIES } from "./wa_localities.ts";

const MIGRATION = new URL(
  "../../migrations/20261130090000_repair_jobs_site_suburb_backfill.sql",
  import.meta.url,
);

Deno.test("the backfill migration's locality list is wa_localities.ts", async () => {
  const sql = await Deno.readTextFile(MIGRATION);
  const block = sql.slice(
    sql.indexOf("WITH localities(name) AS ("),
    sql.indexOf("\naddresses AS ("),
  );
  const names = [...block.matchAll(/\('((?:[^']|'')*)'\)/g)].map((match) =>
    match[1].replaceAll("''", "'")
  );
  assertEquals(names, [...WA_LOCALITIES]);
});

Deno.test("the migration's longest run matches the longest listed locality", async () => {
  const sql = await Deno.readTextFile(MIGRATION);
  const longest = Math.max(
    ...WA_LOCALITIES.map((name) => name.split(" ").length),
  );
  assertEquals(sql.includes(`LEAST(${longest}, CASE`), true);
});

Deno.test("the locality list is upper case, sorted and has no repeats", () => {
  assertEquals(
    WA_LOCALITIES.every((name) => /^[A-Z][A-Z '-]*$/.test(name)),
    true,
  );
  assertEquals([...WA_LOCALITIES], [...new Set(WA_LOCALITIES)].sort());
});

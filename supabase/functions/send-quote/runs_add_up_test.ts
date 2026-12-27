// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { runsDoNotAddUpRefusal } from "./runs_add_up.ts";

const run = (c: number, n: number, whole = c + n) => ({
  totals: { run_total_inc: whole, client_share_inc: c, neighbour_share_inc: n },
});

Deno.test("runs that add up to the job are sent", () => {
  assertEquals(
    runsDoNotAddUpRefusal({ totalIncGST: 15235, runs: [run(7617.5, 7617.5)] }),
    null,
  );
});

Deno.test("a cent or so of rounding is not a refusal", () => {
  assertEquals(
    runsDoNotAddUpRefusal({ totalIncGST: 7095.2035, runs: [run(3547.61, 3547.58)] }),
    null,
  );
});

Deno.test("removal and custom lines on no run are refused before sending", () => {
  // The shape of a live job sent in November 2026: runs $4,809.05, job $8,363.30.
  const r = runsDoNotAddUpRefusal({ totalIncGST: 8363.3, runs: [run(2404.52, 2404.53)] });
  assertEquals(r?.status, 400);
  assertEquals(r?.body.code, "RUNS_DO_NOT_ADD_UP");
  assertEquals(r?.body.runs_total_inc, 4809.05);
  assertEquals(r?.body.job_total_inc, 8363.3);
});

Deno.test("a client-only run is counted by its run total", () => {
  const r = runsDoNotAddUpRefusal({
    totalIncGST: 7488.25,
    runs: [{ totals: { run_total_inc: 4651, client_share_inc: 4651, neighbour_share_inc: 0 } }],
  });
  assertEquals(r?.body.code, "RUNS_DO_NOT_ADD_UP");
});

Deno.test("no runs or no total is left to the other gates", () => {
  assertEquals(runsDoNotAddUpRefusal({ totalIncGST: 100, runs: [] }), null);
  assertEquals(runsDoNotAddUpRefusal({ runs: [run(1, 1)] }), null);
  assertEquals(runsDoNotAddUpRefusal(null), null);
});

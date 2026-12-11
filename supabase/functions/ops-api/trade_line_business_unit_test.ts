// deno-lint-ignore-file no-import-prefix no-explicit-any
import { assert, assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  availableBusinessUnits,
  businessUnitOptionFromStored,
  BusinessUnitPickError,
  defaultBusinessUnitKey,
  optionForPick,
  pickForExtraItem,
  readBusinessUnitPicks,
  TEMP_FENCING_OPTION,
  withAssignmentJobIds,
  withBusinessUnitsOnHours,
  withBusinessUnitsOnJobModes,
} from "./trade_line_business_unit.ts";
import { stampTradeInvoiceLineBusinessUnits } from "./index.ts";

const XERO_TODAY = [
  "ASSESSMENT REPORTS", "ROOF REPORTS", "Super annuation", "SW - BUILDS", "SW - DECKING", "SW - FENCING",
  "SW - GROUP", "SW - INSURANCE WORK", "SW - LABOUR HIRE", "SW - MAKESAFE", "SW - PATIOS",
  "SW - PRIVATE ROOFING", "SW - RENOVATIONS", "SW - RESTORATION", "SW- Sheds",
];

function optionsClient(names: string[] | null, jobs: any[] = []) {
  const updates: any[] = [];
  return {
    updates,
    from(table: string) {
      const q: any = {
        _table: table,
        _filters: [] as any[],
        _update: null as any,
        select() { return q; },
        eq(col: string, v: unknown) { q._filters.push(["eq", col, v]); return q; },
        in(col: string, v: unknown) { q._filters.push(["in", col, v]); return q; },
        update(patch: any) { q._update = patch; return q; },
        then(resolve: (r: any) => unknown) {
          if (q._update) { updates.push({ table, patch: q._update, filters: q._filters }); return Promise.resolve({ error: null }).then(resolve); }
          if (table === "xero_tracking_options") {
            if (names === null) return Promise.resolve({ data: null, error: { message: "down" } }).then(resolve);
            return Promise.resolve({ data: names.map((option_name) => ({ option_name, status: "ACTIVE", category_name: "Business Unit" })), error: null }).then(resolve);
          }
          if (table === "jobs") {
            const ids = (q._filters.find((f: any) => f[0] === "in") || [])[2] || [];
            return Promise.resolve({ data: jobs.filter((j) => ids.includes(j.id)), error: null }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return q;
    },
  };
}

Deno.test("the crew see the owner's six units; temp fencing only once Xero has the option", async () => {
  const today = await availableBusinessUnits(optionsClient(XERO_TODAY), "org");
  assertEquals(today.units.map((u) => u.label), ["Fencing", "Patios", "Sheds", "Insurance", "Restoration"]);
  const later = await availableBusinessUnits(optionsClient([...XERO_TODAY, TEMP_FENCING_OPTION]), "org");
  assertEquals(later.units.map((u) => u.label), ["Fencing", "Temp fencing", "Patios", "Sheds", "Insurance", "Restoration"]);
  const down = await availableBusinessUnits(optionsClient(null), "org");
  assertEquals(down.units.length, 0);
  assert(down.unavailable);
});

Deno.test("each job starts on its own unit", async () => {
  const keys = (await availableBusinessUnits(optionsClient(XERO_TODAY), "org")).keys;
  const withTemp = (await availableBusinessUnits(optionsClient([...XERO_TODAY, TEMP_FENCING_OPTION]), "org")).keys;
  assertEquals(defaultBusinessUnitKey({ job_number: "SWRESTO-261784", type: "makesafe", makesafe_job_family: "restoration" }, keys), "restoration");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWMS-261500", type: "makesafe", makesafe_job_family: "general_makesafe" }, keys), "insurance");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWMS-261501", type: "makesafe", makesafe_job_family: "roof_report" }, keys), "insurance");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWMS-261502", type: "makesafe", makesafe_job_family: "temp_fence_makesafe" }, keys), "insurance");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWMS-261502", type: "makesafe", makesafe_job_family: "temp_fence_makesafe" }, withTemp), "temp_fencing");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWF-26101", type: "fencing" }, keys), "fencing");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWP-26101", type: "patio" }, keys), "patios");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWI-26101", type: "insurance" }, keys), "insurance");
  assertEquals(defaultBusinessUnitKey({ job_number: "SWR-26101", type: "repair" }, keys), "insurance");
  // Not one of the six: no starting pick, the line is tracked by its job as before.
  assertEquals(defaultBusinessUnitKey({ job_number: "SWD-26101", type: "decking" }, keys), null);
  assertEquals(defaultBusinessUnitKey({ job_number: "SWL-26101", type: "labour_hire" }, keys), null);
});

Deno.test("insurance lands where the job's income goes", () => {
  assertEquals(optionForPick("insurance", { job_number: "SWMS-261500", type: "makesafe" }), "SW - MAKESAFE");
  assertEquals(optionForPick("insurance", { job_number: "SWR-26101", type: "repair" }), "SW - MAKESAFE");
  assertEquals(optionForPick("insurance", { job_number: "SWI-26101", type: "insurance" }), "SW - INSURANCE WORK");
  assertEquals(optionForPick("insurance", { job_number: "SWF-26101", type: "fencing" }), "SW - INSURANCE WORK");
  assertEquals(optionForPick("insurance", null), "SW - INSURANCE WORK");
  assertEquals(optionForPick("restoration", { job_number: "SWMS-261500", type: "makesafe" }), "SW - RESTORATION");
  assertEquals(optionForPick("sheds", null), "SW- Sheds");
});

Deno.test("picks are one per job, checked against the list", async () => {
  const offered = await availableBusinessUnits(optionsClient(XERO_TODAY), "org");
  const body = withAssignmentJobIds({
    manual_assignments: [
      { assignment_id: "a1", business_unit: "restoration" },
      { assignment_id: "a2", business_unit: "restoration" },
      { assignment_id: "a3" },
    ],
    extra_items: [
      { job_id: "j2", business_unit: "insurance" },
      { job_id: null, business_unit: "sheds", type: "Travel" },
    ],
  }, new Map([["a1", "j1"], ["a2", "j1"], ["a3", "j3"]]));
  const picks = readBusinessUnitPicks(body, offered);
  assertEquals([...picks.byJob.entries()], [["j1", "restoration"], ["j2", "insurance"]]);
  assertEquals(pickForExtraItem(body.extra_items[1], offered), "sheds");

  const twoWays = { manual_assignments: [{ job_id: "j1", business_unit: "fencing" }, { job_id: "j1", business_unit: "patios" }] };
  const err = assertThrows(() => readBusinessUnitPicks(twoWays, offered, () => "SWF-26101"), BusinessUnitPickError);
  assertEquals((err as BusinessUnitPickError).code, "business_unit_conflict");
  assert(err.message.startsWith("SWF-26101 has lines marked for two different parts of the business"));

  const unknown = assertThrows(() => readBusinessUnitPicks({ extra_items: [{ job_id: "j1", business_unit: "temp_fencing" }] }, offered), BusinessUnitPickError);
  assertEquals((unknown as BusinessUnitPickError).code, "business_unit_unknown");
});

Deno.test("a stored pick counts only when it is one of the units' Xero options", () => {
  assertEquals(businessUnitOptionFromStored("SW - RESTORATION"), "SW - RESTORATION");
  assertEquals(businessUnitOptionFromStored("SW - MAKESAFE"), "SW - MAKESAFE");
  assertEquals(businessUnitOptionFromStored("SW - DECKING"), null);
  assertEquals(businessUnitOptionFromStored("makesafe"), null);
  assertEquals(businessUnitOptionFromStored(null), null);
});

Deno.test("my_hours and job modes carry the list and each job's starting pick, and nothing on a failed read", async () => {
  const jobs = [{ id: "j1", job_number: "SWRESTO-261784", type: "makesafe", makesafe_job_family: "restoration" }];
  const hours = { assignments: [{ id: "a1", jobs: { id: "j1", job_number: "SWRESTO-261784", type: "makesafe" } }] };
  const out = await withBusinessUnitsOnHours(optionsClient(XERO_TODAY, jobs), "org", hours);
  assertEquals(out.business_units.map((u: any) => u.key), ["fencing", "patios", "sheds", "insurance", "restoration"]);
  assertEquals(out.assignments[0].business_unit_default, "restoration");
  assertEquals("metadata" in out.assignments[0].jobs, false);

  const same = await withBusinessUnitsOnHours(optionsClient(null, jobs), "org", hours);
  assertEquals(same, hours);

  const modes = await withBusinessUnitsOnJobModes(optionsClient(XERO_TODAY, jobs), "org", [{ job_id: "j1", invoice_mode: "hourly" }]);
  assertEquals(modes.jobs[0].business_unit_default, "restoration");
  assertEquals(modes.business_units?.length, 5);
});

Deno.test("a saved invoice's picks are stamped by line position after the persist", async () => {
  const client = optionsClient(XERO_TODAY);
  await stampTradeInvoiceLineBusinessUnits(client, "inv-1", [
    { line_position: 0, business_unit: "SW - RESTORATION" },
    { line_position: 1 },
    { line_position: 2, business_unit: "SW - RESTORATION" },
    { line_position: 3, business_unit: "SW - MAKESAFE" },
    { line_position: 4, business_unit: "not a unit" },
  ]);
  assertEquals(client.updates.map((u) => [u.patch.business_unit, u.filters]), [
    ["SW - RESTORATION", [["eq", "trade_invoice_id", "inv-1"], ["in", "line_position", [0, 2]]]],
    ["SW - MAKESAFE", [["eq", "trade_invoice_id", "inv-1"], ["in", "line_position", [3]]]],
  ]);
});

const INDEX = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

Deno.test("the bill line takes the pick first, then the job's own unit", () => {
  const start = INDEX.indexOf("case 'generate_trade_invoice': {");
  const generate = INDEX.slice(start, INDEX.indexOf("case 'my_invoices':", start));
  assert(generate.includes("Tracking: businessUnitTracking(l.business_unit) || xeroTracking(l.job_number || '')"));
  assert(generate.includes("Tracking: businessUnitTracking(e.business_unit) || (e.job_number ? xeroTracking(e.job_number) : divToTracking(e.division || ''))"));
  assert(generate.includes("readBusinessUnitPicks("));
  const pushStart = INDEX.indexOf("async function pushTradeInvoiceToXeroAction");
  const push = INDEX.slice(pushStart, INDEX.indexOf("\nfunction json(", pushStart));
  assert(push.includes("businessUnitOptionFromStored(line.business_unit) || trackingCategoryForJob(line.job_number || '')"));
});

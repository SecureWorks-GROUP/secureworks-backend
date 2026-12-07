import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  normaliseScopeItems,
  normaliseScopeLine,
  resolveWorkOrderClassification,
  workOrderClassificationFor,
  workOrderClassificationLabel,
} from "./work_order_classification.ts";

// The one example table for the classification rule. The SQL twin,
// public.work_order_classification_for (20261207150000), must give the same
// answer for every row: change both together.
export const CLASSIFICATION_EXAMPLES: ReadonlyArray<[string, Record<string, unknown>, string]> = [
  ["fencing", {}, "fencing"],
  ["patio", {}, "patio"],
  ["labour_hire", {}, "labour_hire"],
  ["repair", {}, "insurance_repair"],
  ["makesafe", {}, "makesafe"],
  ["makesafe", { makesafe_job_family: "general_makesafe" }, "makesafe"],
  ["makesafe", { makesafe_job_family: "restoration" }, "restoration"],
  ["makesafe", { makesafe_job_family: "roof_report" }, "roof_report"],
  ["makesafe", { makesafe_job_family: "temp_fence_makesafe" }, "temporary_fencing"],
  ["makesafe", { makesafe_job_family: "temporary_fencing" }, "temporary_fencing"],
  ["makesafe", { makesafe_job_family: "repair" }, "insurance_repair"],
  ["makesafe", { ses_family: "repair", makesafe_job_family: "restoration" }, "insurance_repair"],
  ["insurance", { insurance_job_type: "restoration", makesafe_job_family: "roof_report" }, "restoration"],
  ["insurance", {}, "insurance_repair"],
  ["fencing", { makesafe_job_family: "repair" }, "insurance_repair"],
  ["miscellaneous", {}, "general"],
  ["general", {}, "general"],
  ["", {}, "general"],
];

Deno.test("classification: every example in the shared table", () => {
  for (const [type, metadata, want] of CLASSIFICATION_EXAMPLES) {
    assertEquals(workOrderClassificationFor(type, metadata), want, `${type} ${JSON.stringify(metadata)}`);
  }
});

Deno.test("classification: a stored value we know wins, anything else falls back to the job", () => {
  assertEquals(resolveWorkOrderClassification("patio", { type: "fencing" }), "patio");
  assertEquals(resolveWorkOrderClassification(null, { type: "fencing" }), "fencing");
  assertEquals(resolveWorkOrderClassification("spaceship", { type: "repair" }), "insurance_repair");
  assertEquals(resolveWorkOrderClassification(undefined, null), "general");
  assertEquals(workOrderClassificationLabel("insurance_repair"), "Insurance repair");
  assertEquals(workOrderClassificationLabel("nope"), "General");
});

Deno.test("scope lines: every door's shape reads the same way", () => {
  // Fencing quote fill.
  assertEquals(
    normaliseScopeLine({ description: "Supply and install 1.8 m Colorbond", qty: 24, unit: "m", line_key: "a" }),
    { description: "Supply and install 1.8 m Colorbond", quantity: 24, unit: "m", hours: null },
  );
  // Patio day rates: days are not hours.
  assertEquals(
    normaliseScopeLine({ task: "Install patio frame", days: 2, people: 2, unit: "day" }),
    { description: "Install patio frame", quantity: null, unit: "day", hours: null },
  );
  // Make-safe item and details.
  assertEquals(
    normaliseScopeLine({ item: "Tarp roof", details: "Rear bedroom, 4 x 6 tarp" }),
    { description: "Tarp roof - Rear bedroom, 4 x 6 tarp", quantity: null, unit: null, hours: null },
  );
  // Restoration hours.
  assertEquals(
    normaliseScopeLine({ description: "Moisture inspection", quantity: 2, unit: "hours" }),
    { description: "Moisture inspection", quantity: 2, unit: "hours", hours: 2 },
  );
  assertEquals(normaliseScopeLine({ description: "Strip out", hours: 1.5 })?.hours, 1.5);
  assertEquals(normaliseScopeLine({ description: "Bad", hours: -1 })?.hours, null);
  assertEquals(normaliseScopeLine({ qty: 3 }), null);
  assertEquals(normaliseScopeItems([{ description: "A" }, null, "x", { item: "B" }]).map((l) => l.description), ["A", "B"]);
  assertEquals(normaliseScopeItems("not a list"), []);
});

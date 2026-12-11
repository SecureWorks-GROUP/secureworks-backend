import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { completionClaim, completionVisitForStorage, readCompletionVisit } from "./restoration_completion_claim.ts";
import { readSetupVisit } from "./restoration_setup_visit.ts";
import type { RestorationQuote } from "./restoration_workflow.ts";

function line(line_id: string, kind: any, description: string, quantity: number, unit: string | null, unit_price_ex_gst: number) {
  return { line_id, kind, description, quantity, unit, unit_price_ex_gst, line_total_ex_gst: Math.round(quantity * unit_price_ex_gst * 100) / 100 };
}
function quote(number: string, lines: any[]): RestorationQuote {
  const sub = Math.round(lines.reduce((a, l) => a + l.line_total_ex_gst, 0) * 100) / 100;
  return { revision: 1, quote_number: number, status: "approved", lines, subtotal_ex_gst: sub } as any;
}
// Butler SWRESTO-261800 Q1 (the editor test uses the same quote and the same answers).
const BUTLER = quote("SWRESTO-261800-Q1", [
  line("l1", "other", "Initial site set-up and moisture mapping", 1, "item", 180),
  line("l2", "other", "Strip-out works, main bathroom and robe\n- Install and position drying equipment", 1, "item", 550),
  line("l3", "disposal", "Removal and disposal: skirting, wall scrapings, debris, tip fees", 1, "item", 180),
  line("l4", "equipment", "Dehumidifier hire: 1 unit x 5 days", 5, "day", 80),
  line("l5", "equipment", "Air mover hire: 4 units (2 main bathroom, 2 robe) x 5 days", 20, "unit-day", 27),
  line("l6", "equipment", "RCD safety box hire: 2 units x 5 days", 10, "unit-day", 3.5),
  line("l7", "other", "Moisture check-up visit during the hire: readings and equipment check", 1, "item", 180),
  line("l8", "other", "Equipment removal: final moisture readings, collect equipment from site", 1, "item", 180),
]);
const PNG = "data:image/png;base64,iVBORw0KGgo=";

function butlerPlan() {
  return {
    markup: {
      visits: [
        { id: "v1", n: 1, type: "initial", date: "2026-12-04" },
        { id: "v2", n: 2, type: "setup", date: "2026-12-08" },
        { id: "v3", n: 3, type: "monitoring", date: "2026-12-10" },
        { id: "v4", n: 4, type: "final", label: "Completion visit", date: "2026-12-13" },
      ],
      equipment: [
        { id: "u1", type: "dehumidifier", label: "DH-1", placed: "v2", wasPlanned: true, removed: "v4", photos: [{ visit: "v2", photo: "p.jpg" }] },
        { id: "u2", type: "airMover", label: "AM-1", placed: "v2", wasPlanned: true, removed: "v4", photos: [{ visit: "v2", photo: "p.jpg" }] },
        { id: "u3", type: "airMover", label: "AM-2", placed: "v2", wasPlanned: true, removed: "v3", photos: [{ visit: "v2", photo: "p.jpg" }] },
        { id: "u4", type: "airMover", label: "AM-3", placed: "v1", status: "not_needed", wasPlanned: true },
      ],
      removals: [{ id: "x9", status: "done", doneVisit: "v4" }],
      notes: [{ id: "n1", t: "2026-12-13T01:20:00Z", text: "All dry. Equipment out.", source: "voice", visit: "v4" }],
      setup: {
        visit: "v2", by: "Jean", startedAt: "2026-12-08T01:00:00Z", completedAt: "2026-12-08T03:00:00Z", stripOut: "later",
        counts: { installed: 3, notNeeded: 1, arrivalPhotos: 1, stripOut: "later" },
        arrival: [{ id: "a1", photo: "a.jpg" }],
        signoff: { method: "phone", name: "Demo Owner" },
      },
      completion: {
        visit: "v4", by: "Jean", startedAt: "2026-12-13T01:00:00Z", completedAt: "2026-12-13T02:00:00Z",
        photos: [{ id: "cp1", photo: "c.jpg" }], leftOnSite: {},
        signoff: { method: "signed", name: "Demo Owner", signature: { photo: PNG } },
      } as Record<string, any>,
    },
  };
}

Deno.test("final claim: Butler matches the editor (claim 1 stays $180, hire for the unit-days used)", () => {
  const p = butlerPlan();
  const setup = readSetupVisit(p)!;
  assertEquals(setup.strip_out, "later", "claim 1 frozen as billed, though the strip-out is done now");
  assertEquals(setup.units.map((u) => u.id), ["u1", "u2", "u3", "u4"], "units collected later were still on hire from setup");
  const cv = readCompletionVisit(p)!;
  assertEquals(cv.missing, []);
  assertEquals([cv.collected, cv.left_on_site, cv.job_days, cv.checkups], [3, 0, 5, 1]);
  const c = completionClaim(BUTLER, p, { job_number: "SWRESTO-261800", builder_reference: "MLR-1PO-2", site: "1 Demo St, Butler", claim1_invoice: "INV-1" })!;
  const by = Object.fromEntries(c.lines.map((l) => [l.line_id, l]));
  assertEquals(by.l1.group, "before");
  assertEquals([by.l2.claim_amount_ex_gst, by.l3.claim_amount_ex_gst], [550, 180]);
  assertEquals([by.l4.claim_quantity, by.l4.claim_amount_ex_gst], [5, 400]);
  assertEquals([by.l5.claim_quantity, by.l5.claim_amount_ex_gst], [7, 189]);
  assert(/13 under the quote/.test(by.l5.note), by.l5.note);
  assertEquals([by.l6.claim_quantity, by.l6.claim_amount_ex_gst], [10, 35]);
  assertEquals([by.l7.claim_amount_ex_gst, by.l7.check, by.l8.claim_amount_ex_gst], [180, false, 180]);
  assertEquals([c.claimed_before_ex_gst, c.claimed_now_ex_gst, c.gst, c.claimed_now_inc_gst, c.not_billed_ex_gst, c.quote_total_ex_gst], [180, 1714, 171.4, 1885.4, 351, 2245]);
  assertEquals(c.invoice_lines.reduce((a, l) => Math.round((a + l.quantity * l.unit_price) * 100) / 100, 0), 1714);
  assertEquals(c.invoice_lines.find((l) => /Air mover/.test(l.description))!.quantity, 7);
  assertEquals(c.invoice_note, "Final invoice against work order MLR-1PO-2 (quote SWRESTO-261800-Q1), 1 Demo St, Butler. Balance of the approved quote after part payment invoice INV-1.");
  assertEquals(c.reference, "SWRESTO-261800 MLR-1PO-2 Final claim");
});

Deno.test("final claim: Lynwood shape reproduces INV-1937 ($1,172.50 ex GST)", () => {
  const LYNWOOD = quote("SWRESTO-261719-Q1", [
    line("a", "other", "Initial site set-up and moisture mapping", 1, "item", 180),
    line("b", "labour", "Strip-out: remove skirting and vanity kick", 15.25, "hr", 120),
    line("c", "equipment", "Dehumidifier hire: 1 unit x 5 days", 5, "day", 80),
    line("d", "equipment", "Air mover hire: 4 units x 5 days", 20, "unit-day", 27),
    line("e", "equipment", "RCD safety box hire: 3 units x 5 days", 15, "unit-day", 3.5),
    line("f", "other", "Equipment removal: final moisture readings, collect equipment", 1, "item", 180),
  ]);
  const p = butlerPlan();
  const m = p.markup as any;
  m.visits = m.visits.filter((v: any) => v.id !== "v3");
  m.equipment = [
    { id: "d1", type: "dehumidifier", placed: "v2", removed: "v4" },
    ...[1, 2, 3, 4].map((i) => ({ id: "a" + i, type: "airMover", placed: "v2", removed: "v4" })),
  ];
  m.setup.counts.stripOut = "done";
  const c = completionClaim(LYNWOOD, p, { job_number: "SWRESTO-261719" })!;
  assertEquals(c.claimed_before_ex_gst, 2010);
  assertEquals(c.claimed_now_ex_gst, 1172.5);
  assertEquals(c.not_billed_ex_gst, 0);
  assertEquals(c.invoice_lines.map((l) => [l.quantity, l.unit_price]), [[5, 80], [20, 27], [15, 3.5], [1, 180]]);
  assert(/after progress claim 1\.$/.test(c.invoice_note), c.invoice_note);
});

Deno.test("final claim: left for others, office overrides, longer hire than quoted, missing steps", () => {
  const p = butlerPlan();
  const m = p.markup as any;
  m.removals = [{ id: "x9", status: "proposed" }];
  m.completion.worksLeft = "others";
  m.completion.claimOverride = { l7: "none", l8: "now" };
  m.visits[1].date = "2026-12-01";
  const c = completionClaim(BUTLER, p, { job_number: "J" })!;
  const by = Object.fromEntries(c.lines.map((l) => [l.line_id, l]));
  assertEquals([by.l2.group, by.l3.group], ["none", "none"]);
  assertEquals(by.l7.group, "none");
  assertEquals(by.l4.claim_quantity, 5);
  assert(/7 over the quote, not billed/.test(by.l4.note), by.l4.note);
  m.completion.completedAt = undefined;
  m.completion.signoff = null;
  m.equipment[0].removed = undefined;
  m.equipment[1].removed = undefined;
  m.completion.leftOnSite = { [m.equipment[1].id]: "Still drying" };
  m.completion.photos = [{ id: "b1", photo: "data:image/png;base64,AA", stage: "before" }];
  m.notes = [];
  const cv = readCompletionVisit(p)!;
  assertEquals(cv.complete, false);
  assertEquals(cv.missing, ["no_answers", "no_after_photos"]);
  assertEquals([cv.units[0].state, cv.units[1].state], ["collected", "left_on_site"], "gear still on site counts as collected unless the tech said it stays");
  assertEquals([cv.before_photos, cv.after_photos], [1, 0]);
  m.readings = [
    { id: "r1", n: 1, value: 30, visit: "v1", history: [{ visit: "v1", value: 30 }, { visit: "v4", value: 12 }] },
    { id: "r2", n: 2, value: 28, visit: "v1", history: [{ visit: "v1", value: 28 }] },
    { id: "s1", kind: "photo", visit: "v1" },
  ];
  assertEquals(readCompletionVisit(p)!.missing, ["no_readings", "no_answers", "no_after_photos"], "a point not re-measured with no reason");
  m.completion.readingsNote = "Wall lined over already";
  const cv2 = readCompletionVisit(p)!;
  assertEquals([cv2.points, cv2.points_measured, cv2.missing[0]], [2, 1, "no_answers"]);
  assertEquals(readCompletionVisit({ markup: { visits: [{ id: "v1" }] } }), null);
});

Deno.test("final claim: a check-up quoted but not recorded is flagged for the office", () => {
  const p = butlerPlan();
  (p.markup as any).visits = (p.markup as any).visits.filter((v: any) => v.id !== "v3");
  (p.markup as any).equipment[2].removed = "v4";
  const c = completionClaim(BUTLER, p, { job_number: "J" })!;
  assertEquals(c.checks.length, 1);
  assert(/recorded 0 check-up visits/.test(c.checks[0]), c.checks[0]);
});

Deno.test("final claim: the stored summary carries no money", () => {
  const stored = completionVisitForStorage(readCompletionVisit(butlerPlan())!, "scan-1", "ops@example.com", "2026-12-13T04:00:00Z");
  const out = JSON.stringify(stored);
  assert(!/\$|price|"total|_ex_gst|amount/i.test(out), out);
  assertEquals(stored.collected, 3);
});

import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  readSetupVisit,
  setupClaimGroup,
  setupProgressClaim,
  setupVisitForStorage,
} from "./restoration_setup_visit.ts";
import type { RestorationQuote } from "./restoration_workflow.ts";

// Butler SWRESTO-261800 Q1, approved 7 Dec 2026, total $2,245 ex GST.
function line(line_id: string, kind: any, description: string, quantity: number, unit: string | null, unit_price_ex_gst: number) {
  return { line_id, kind, description, quantity, unit, unit_price_ex_gst, line_total_ex_gst: Math.round(quantity * unit_price_ex_gst * 100) / 100 };
}
const BUTLER: RestorationQuote = {
  revision: 1,
  quote_number: "SWRESTO-261800-Q1",
  status: "approved",
  lines: [
    line("l1", "other", "Initial site set-up and moisture mapping", 1, "item", 180),
    line("l2", "other", "Strip-out works, main bathroom and robe\n- Install and position drying equipment", 1, "item", 550),
    line("l3", "disposal", "Removal and disposal: skirting, wall scrapings, debris, tip fees", 1, "item", 180),
    line("l4", "equipment", "Dehumidifier hire: 1 unit x 5 days", 5, "day", 80),
    line("l5", "equipment", "Air mover hire: 4 units (2 main bathroom, 2 robe) x 5 days", 20, "unit-day", 27),
    line("l6", "equipment", "RCD safety box hire: 2 units x 5 days", 10, "unit-day", 3.5),
    line("l7", "other", "Moisture check-up visit during the hire: readings and equipment check", 1, "item", 180),
    line("l8", "other", "Equipment removal: final moisture readings, collect equipment from site", 1, "item", 180),
  ],
  subtotal_ex_gst: 2245,
  gst: 224.5,
  total_inc_gst: 2469.5,
  scope_of_works: null,
  exclusions: null,
  validity_days: 30,
  prepared_by: "test",
  prepared_at: "2026-12-05T00:00:00Z",
  document_id: null,
  pdf_url: null,
  sent: null,
  decision: null,
} as any;

const PNG = "data:image/png;base64,iVBORw0KGgo=";
function plan(over: Record<string, any> = {}) {
  return {
    markup: {
      visits: [
        { id: "v1", n: 1, type: "initial", date: "2026-12-04" },
        { id: "v2", n: 2, type: "setup", date: "2026-12-08" },
      ],
      currentVisit: "v2",
      equipment: [
        { id: "e1", type: "dehumidifier", label: "DH-1", pos: [1, 1], placed: "v2", wasPlanned: true, photos: [{ visit: "v2", photo: "photos/e1.jpg" }] },
        { id: "e2", type: "airMover", label: "AM-1", pos: [2, 1], placed: "v2", wasPlanned: true, photos: [{ visit: "v2", photo: "photos/e2.jpg" }] },
        { id: "e3", type: "airMover", label: "AM-2", pos: [3, 1], placed: "v1", status: "not_needed", wasPlanned: true, notNeededReason: "Area already dry" },
        { id: "x9", type: "airMover", label: "OLD", pos: [3, 1], placed: "v1" },
      ],
      removals: [{ id: "r1", status: "done", doneVisit: "v2" }],
      setup: {
        visit: "v2",
        by: "Jean",
        startedAt: "2026-12-08T01:00:00Z",
        completedAt: "2026-12-08T03:10:00Z",
        arrival: [{ id: "a1", photo: "photos/a1.jpg" }],
        signoff: { method: "signed", name: "Demo Owner", role: "owner", at: "2026-12-08T01:10:00Z", signature: { photo: PNG } },
      },
      ...over,
    },
  };
}

Deno.test("setup visit: claim groups match the editor rule", () => {
  assertEquals(setupClaimGroup(BUTLER.lines[0], "later"), "now"); // set-up
  assertEquals(setupClaimGroup(BUTLER.lines[1], "done"), "now"); // strip-out
  assertEquals(setupClaimGroup(BUTLER.lines[1], "later"), "later");
  assertEquals(setupClaimGroup(BUTLER.lines[3], "done"), "hire");
  assertEquals(setupClaimGroup(BUTLER.lines[6], "done"), "later"); // check-up
  assertEquals(setupClaimGroup(BUTLER.lines[7], "done"), "later"); // retrieval
  assertEquals(setupClaimGroup({ kind: "other", description: "Check-up during the hire" }, "done"), "later");
  assertEquals(setupClaimGroup({ kind: "other", description: "Scaffold hire" }, "done"), "hire");
});

Deno.test("setup visit: reads the plan, Butler claim is $910 now and no hire", () => {
  const setup = readSetupVisit(plan())!;
  assert(setup);
  assertEquals(setup.visit_id, "v2");
  assertEquals(setup.complete, true);
  assertEquals(setup.missing, []);
  assertEquals([setup.in_place, setup.not_needed, setup.to_go], [2, 1, 0]);
  assertEquals(setup.units.map((u) => u.id), ["e1", "e2", "e3"]); // x9 was never quoted
  assertEquals(setup.strip_out, "done");
  const claim = setupProgressClaim(BUTLER, setup, { job_number: "SWRESTO-261800", builder_reference: "MLR-1" });
  assertEquals(claim.claimed_now_ex_gst, 910);
  assertEquals(claim.gst, 91);
  assertEquals(claim.claimed_now_inc_gst, 1001);
  assertEquals(claim.hire_not_claimed_ex_gst, 975);
  assertEquals(claim.still_to_come_ex_gst, 360);
  assertEquals(claim.quote_total_ex_gst, 2245);
  assertEquals(claim.invoice_lines.length, 3);
  assertEquals(claim.invoice_lines.reduce((a, l) => a + l.unit_price, 0), 910);
  assert(!claim.invoice_lines.some((l) => /hire/i.test(l.description)));
  assertEquals(claim.reference, "SWRESTO-261800 MLR-1 Progress claim 1");
});

Deno.test("setup visit: strip-out left for later is not claimed; an override wins", () => {
  const p = plan({ removals: [{ id: "r1", status: "proposed" }] });
  (p.markup as any).setup.stripOut = "later";
  const setup = readSetupVisit(p)!;
  assertEquals(setup.strip_out, "later");
  assertEquals(setupProgressClaim(BUTLER, setup, { job_number: "J" }).claimed_now_ex_gst, 180);
  (p.markup as any).setup.claimOverride = { l3: "now" };
  assertEquals(setupProgressClaim(BUTLER, readSetupVisit(p)!, { job_number: "J" }).claimed_now_ex_gst, 360);
});

Deno.test("setup visit: what is missing is named, and no setup visit is null", () => {
  const p = plan();
  const m = p.markup as any;
  m.setup.arrival = [];
  m.setup.signoff = { method: "signed", name: "Demo Owner" };
  m.equipment[1] = { ...m.equipment[1], photos: [] };
  m.equipment.push({ id: "e4", pos: [1, 2], status: "planned", placed: "v1" });
  const setup = readSetupVisit(p)!;
  assertEquals(setup.missing, ["arrival_photos", "site_signoff", "equipment_to_go", "equipment_without_photo"]);
  assertEquals(readSetupVisit({ markup: { visits: [{ id: "v1", type: "initial" }] } }), null);
});

Deno.test("setup visit: the stored summary carries no money", () => {
  const stored = setupVisitForStorage(readSetupVisit(plan())!, "scan-1", "ops@example.com", "2026-12-08T04:00:00Z");
  const textOut = JSON.stringify(stored);
  assert(!/\$|price|"total|_ex_gst|amount|"(now|hire|later)"/i.test(textOut), textOut);
  assertEquals(stored.in_place, 2);
});

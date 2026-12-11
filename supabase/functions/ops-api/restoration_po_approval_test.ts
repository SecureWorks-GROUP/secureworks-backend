// Pure rules of the builder-approval automation (restoration_po_approval.ts).
// Every name, address and number here is invented.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildRestorationPoOwnerText,
  buildRestorationQuoteWorkOrder,
  buildRestorationTradeText,
  builderAdminName,
  matchOpenRestorationJob,
  orderReadsAsRestoration,
  restorationPoQuoteMatch,
  restorationTradePay,
  restorationWorksVisitHours,
} from "./restoration_po_approval.ts";
import { MONEY_IN_TEXT } from "./job_additional_work_orders.ts";

function quote(over: Record<string, unknown> = {}): any {
  return {
    revision: 1,
    quote_number: "Q-1",
    status: "sent",
    subtotal_ex_gst: 1845,
    gst: 184.5,
    total_inc_gst: 2029.5,
    scope_of_works: null,
    exclusions: null,
    validity_days: 30,
    prepared_by: "x",
    prepared_at: "2026-12-01T00:00:00Z",
    document_id: null,
    pdf_url: null,
    sent: null,
    decision: null,
    lines: [
      { line_id: "a", kind: "other", description: "Strip-out works - Lift the robe carpet and underlay - Remove the wet skirting", quantity: 1, unit: null, unit_price_ex_gst: 420, line_total_ex_gst: 420 },
      { line_id: "b", kind: "equipment", description: "Dehumidifier (per day): 4 days", quantity: 4, unit: "day", unit_price_ex_gst: 85, line_total_ex_gst: 340 },
      { line_id: "c", kind: "equipment", description: "Air mover (per day)", quantity: 8, unit: "day", unit_price_ex_gst: 45, line_total_ex_gst: 360 },
      { line_id: "d", kind: "disposal", description: "Waste disposal and tip fees", quantity: 1, unit: null, unit_price_ex_gst: 180, line_total_ex_gst: 180 },
    ],
    ...over,
  };
}

Deno.test("restoration po rules: the order must match the CURRENT sent quote to the cent", () => {
  assertEquals(restorationPoQuoteMatch({ quotes: [quote()] }, 1845).kind, "approve");
  assertEquals(restorationPoQuoteMatch({ quotes: [quote()] }, 1845.01).kind, "value_mismatch");
  assertEquals(restorationPoQuoteMatch({ quotes: [quote()] }, null).kind, "value_unread");
  assertEquals(restorationPoQuoteMatch({ quotes: [] }, 1845).kind, "no_quote");
  assertEquals(restorationPoQuoteMatch({ quotes: [quote({ status: "draft" })] }, 1845).kind, "quote_not_sent");
  assertEquals(restorationPoQuoteMatch({ quotes: [quote({ status: "declined" })] }, 1845).kind, "quote_declined");
  assertEquals(restorationPoQuoteMatch({ quotes: [quote({ status: "approved" })] }, 1845).kind, "already_approved");
  // An older revision that matched does not count once a newer one is current.
  assertEquals(
    restorationPoQuoteMatch({ quotes: [quote(), quote({ revision: 2, quote_number: "Q-1-2", subtotal_ex_gst: 990 })] }, 1845).kind,
    "value_mismatch",
  );
});

Deno.test("restoration po rules: the works visit is a fixed 3, 5 or 6 hours, never the strip-out hours", () => {
  // Gwelup shape: strip-out plus disposal = demo and a tip run = 6 h.
  assertEquals(restorationWorksVisitHours(quote().lines), 6);
  // Drying equipment only: 3 h.
  const fansOnly = [{ line_id: "e", kind: "equipment", description: "Air mover (per day)", quantity: 10, unit: "day", unit_price_ex_gst: 30, line_total_ex_gst: 300 }] as any;
  assertEquals(restorationWorksVisitHours(fansOnly), 3);
  assertEquals(restorationWorksVisitHours([]), 3);
  // Demo with no tip run: 5 h.
  const demo = [{ line_id: "a", kind: "labour", description: "Strip-out", quantity: 2, unit: "hr", unit_price_ex_gst: 120, line_total_ex_gst: 240 }] as any;
  assertEquals(restorationWorksVisitHours(demo), 5);
  // A long strip-out with a tip run is still 6 h (it used to come out at 9 h).
  const long = [
    { line_id: "a", kind: "labour", description: "Strip-out", quantity: 6.2, unit: "hr", unit_price_ex_gst: 120, line_total_ex_gst: 744 },
    { line_id: "d", kind: "disposal", description: "Debris disposal", quantity: 1, unit: "ea", unit_price_ex_gst: 180, line_total_ex_gst: 180 },
  ] as any;
  assertEquals(restorationWorksVisitHours(long), 6);
  assertEquals(restorationTradePay(8), 358.4);
});

Deno.test("restoration po rules: one draft for the trade, in two parts, with no money in its words", () => {
  const draft = buildRestorationQuoteWorkOrder({
    quote: quote(),
    builderName: "Example Builder",
    claimRef: "MLR-41563",
    siteAddress: "9 Sample Road, Testville",
    clientName: "Alex Example",
    clientPhone: "0400000001",
  } as any);
  assertEquals(draft.works_hours, 6);
  assertEquals(draft.return_hours, 2);
  assertEquals(draft.hours, 8);
  assertEquals(draft.agreed_labour_ex, 358.4);
  const parts = [...new Set(draft.scope_items.map((item) => item.part))];
  assertEquals(parts.length, 2);
  const hoursByPart = draft.scope_items.reduce((acc: Record<string, number>, item) => {
    acc[item.part] = (acc[item.part] || 0) + (item.hours || 0);
    return acc;
  }, {});
  assertEquals(Object.values(hoursByPart), [6, 2]);
  assert(draft.scope_items.some((item) => /robe carpet/i.test(item.description)));
  assert(draft.scope_items.some((item) => /tip/i.test(item.description)));
  for (const words of [draft.title, draft.special_instructions, ...draft.scope_items.map((i) => i.description)]) {
    assert(!MONEY_IN_TEXT.test(words), words);
  }
});

Deno.test("restoration po rules: a quote line priced in its words never reaches the trade", () => {
  const priced = quote({
    lines: [{ line_id: "a", kind: "other", description: "Strip-out - Lift carpet at $420", quantity: 1, unit: null, unit_price_ex_gst: 420, line_total_ex_gst: 420 }],
  });
  const draft = buildRestorationQuoteWorkOrder({ quote: priced } as any);
  for (const item of draft.scope_items) assert(!MONEY_IN_TEXT.test(item.description));
});

Deno.test("restoration po rules: reading the order", () => {
  assert(orderReadsAsRestoration({ identity: { jobFamily: null }, pdfDocuments: [{ status: "extracted", text: "Restoration - TO BE COMPLETED" }] }));
  assert(!orderReadsAsRestoration({ identity: { jobFamily: "repair" }, pdfDocuments: [{ status: "extracted", text: "Restoration" }] }));
  assert(!orderReadsAsRestoration({ identity: { jobFamily: null }, pdfDocuments: [{ status: "extracted", text: "Make Safe" }] }));
  assertEquals(builderAdminName("Admin Name Sam Coordinator Office Contact 08 0000"), "Sam Coordinator");
  assertEquals(builderAdminName("nothing here"), null);
});

Deno.test("restoration po rules: the open restoration job on the claim", () => {
  const row = (id: string, over: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) => ({
    job_id: id,
    external_ref: "MLB-41563",
    requesting_company_slug: "mlb",
    jobs: {
      id,
      job_number: `SWRESTO-${id}`,
      type: "makesafe",
      status: "processing",
      metadata: { makesafe_job_family: "restoration", builder_po_number: "PO-66000", ...meta },
      ...over,
    },
  });
  const identity = { builderSlug: "mlb", externalRefCanonical: "MLB-41563", builderWoCanonical: null, builderPoCanonical: "PO-66388" };
  const one = matchOpenRestorationJob(identity, [row("1")], ["MLB"]);
  assertEquals(one.kind === "one" && one.relation, "different");
  assertEquals(matchOpenRestorationJob({ ...identity, builderPoCanonical: "PO-66000" }, [row("1")], ["MLB"]).kind === "one", true);
  assertEquals(matchOpenRestorationJob(identity, [row("1", { status: "cancelled" })], ["MLB"]).kind, "none");
  assertEquals(matchOpenRestorationJob(identity, [row("1", {}, { makesafe_job_family: "repair" })], ["MLB"]).kind, "none");
  assertEquals(matchOpenRestorationJob(identity, [row("1"), row("2")], ["MLB"]).kind, "many");
});

Deno.test("restoration po rules: the texts", () => {
  const trade = buildRestorationTradeText({
    tradeName: "Pat Trade", jobNumber: "SWRESTO-1", jobId: "j1", siteAddress: "9 Sample Road",
    clientName: "Alex", clientPhone: "0400", woNumber: "WO-2", worksHours: 6, returnHours: 2,
  });
  assert(!MONEY_IN_TEXT.test(trade));
  assert(trade.includes("WO-2") && trade.includes("6 hours") && trade.includes("Open in Crew: https://secureworks-group.github.io/secureworks-ux/crew/#/job/j1") && trade.includes("book the date in the SecureWorks Crew app") && !trade.includes("trade.html"));
  const owner = buildRestorationPoOwnerText({
    jobNumber: "SWRESTO-1", suburb: "Testville", builderName: "Sam", purchaseOrder: "PO-66388",
    orderValueExGst: 1845, match: { kind: "approve", quote: quote() } as any, approvalRecorded: true,
    movedToWorks: true, workOrder: { wo_number: "WO-2", hours: 8 }, workOrderProblem: null, tradeTexted: true,
  });
  assert(owner.includes("matches quote Q-1") && owner.includes("Works") && owner.includes("WO-2"));
  const mismatch = buildRestorationPoOwnerText({
    jobNumber: "SWRESTO-1", suburb: "Testville", builderName: "Sam", purchaseOrder: "PO-66388",
    orderValueExGst: 1000, match: { kind: "value_mismatch", quote: quote() } as any, approvalRecorded: false,
    movedToWorks: false, workOrder: null, workOrderProblem: null, tradeTexted: false,
  });
  assert(mismatch.includes("needs you"));
});

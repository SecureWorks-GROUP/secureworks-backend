// deno-lint-ignore-file no-explicit-any no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { PDFDocument } from "npm:pdf-lib@1.17.1";
import {
  appendReportPages,
  pickPlacementPages,
  readReportPlacementPages,
} from "./work_order_pack_report_pages.ts";
import { buildWorkOrderPack, type WorkOrderPackRow } from "./work_order_pack.ts";
import {
  packIsOneWorkOrder,
  packSummaryLine,
  partLabel,
  renderWorkOrderPackPdf,
  reportPagesLines,
} from "./work_order_pack_render.ts";
import { approvedWorksPo } from "./work_order_pack_store.ts";

// The page texts of the Gwelup report (SWRESTO-261784), as unpdf reads them.
const GWELUP_PAGES = [
  "Water Damage Assessment\n2 Old Balcatta Road, Gwelup WA 6018\nCLAIM / JOB REF",
  "Water Damage Assessment\nFindings\nI N S P E C T I O N S U M M A R Y",
  "Water Damage Assessment\nFindings (continued)\nA F F E C T E D M AT E R I A L S",
  "Water Damage Assessment\nRecommendation and drying plan\nR E C O M M E N D E D W O R K S",
  "Water Damage Assessment\nMarked-up photos\nThe site photos with the findings and the proposed works",
  "Water Damage Assessment\nMarked-up photos (continued)\nAdjoining wall in the hanging bay",
  "Water Damage Assessment\nMarked-up photos (continued)\nBuilt-in drawer unit against the wet wall",
  "Water Damage Assessment\nMarked-up photos (continued)\nPhotograph of the owner's printed ground floor plan",
  "Water Damage Assessment\nMarked-up floor plan\nIndicative layout, not to scale.",
  "Water Damage Assessment\nReading photos\nThe meter display at each reading. See the marked-up floor plan.",
  "Water Damage Assessment\nMoisture readings\nValues as displayed by the meter",
];

Deno.test("report pages: Gwelup's drying plan, marked-up photos and floor plan, nothing else", () => {
  assertEquals(pickPlacementPages(GWELUP_PAGES).map((p) => p.page), [4, 5, 6, 7, 8, 9]);
  assertEquals(pickPlacementPages(GWELUP_PAGES)[0].heading, "Recommendation and drying plan");
  assertEquals(pickPlacementPages(GWELUP_PAGES)[5].heading, "Marked-up floor plan");
});

Deno.test("report pages: a title mentioned further down a page does not pick it", () => {
  const page = "Water Damage Assessment\nReading photos\n" + "x ".repeat(120) + "see the Marked-up photos";
  assertEquals(pickPlacementPages([page]), []);
});

Deno.test("report pages: a page with an amount on it is never attached", () => {
  const pages = [
    "Water Damage Assessment\nRecommendation and drying plan\nDrying $180 a day",
    "Water Damage Assessment\nMarked-up photos\nWall",
  ];
  assertEquals(pickPlacementPages(pages).map((p) => p.page), [2]);
});

Deno.test("report pages: a fire report (no such pages) attaches nothing", () => {
  assertEquals(pickPlacementPages(["Fire Make-Safe Report\nWorks completed", "Photos"]), []);
});

Deno.test("report pages: no report on the job is no pages, never an error", async () => {
  const none = await readReportPlacementPages("job", () => {
    throw Object.assign(new Error("none"), { refusal: { code: "mailer_ops_report_missing" } });
  });
  assertEquals(none, null);
  const broken = await readReportPlacementPages("job", () =>
    Promise.resolve({ job_document_id: "d", file_name: "r.pdf", bytes: new Uint8Array([1, 2, 3]) }));
  assertEquals(broken, null);
});

async function pdfOf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595.92, 841.92]);
  return await doc.save();
}

Deno.test("report pages: copied onto the back of the work order, in order", async () => {
  const out = await appendReportPages(await pdfOf(2), await pdfOf(11), [{ page: 4, heading: "x" }, { page: 9, heading: "y" }, { page: 40, heading: "gone" }], {
    jobNumber: "SWRESTO-261784",
    tradeName: "Jean Crous",
    pageCount: 11,
  });
  assertEquals((await PDFDocument.load(out)).getPageCount(), 4);
});

const JEAN = "44c1f557-f7b2-4f99-9b6b-d7a0f904a0f5";
const rows: WorkOrderPackRow[] = [
  {
    id: "d2405842-68f2-4e08-8406-0242f0dfa22a", kind: "job", status: "approved", wo_number: "WO-SWRESTO-261784",
    title: null, agreed_labour_ex: 88, scope_items: [{ unit: "hours", quantity: 2, description: "Inspection" }],
    assigned_user_id: null, approved_at: "2026-12-01T09:34:27Z",
  },
  {
    id: "372e36c3-5863-453a-b063-717252f36282", kind: "additional", status: "approved", wo_number: "WO-SWRESTO-261784-2",
    title: "Strip-out and drying set-up (walk-in robe)", agreed_labour_ex: 268.8,
    scope_items: [{ hours: 4.5, description: "Strip-out and set-up" }, { hours: 1.5, description: "Tip run" }],
    assigned_user_id: JEAN, approved_at: "2026-12-09T04:27:30Z", classification: "restoration",
  },
  {
    id: "21ef19b3-fff8-49cd-bc25-52df7ca97bca", kind: "additional", status: "approved", wo_number: "WO-SWRESTO-261784-3",
    title: "Return visit: final readings and equipment pick-up", agreed_labour_ex: 89.6,
    scope_items: [{ hours: 2, description: "Final readings and pick-up" }],
    assigned_user_id: JEAN, approved_at: "2026-12-09T04:27:32Z", classification: "restoration",
  },
];
const job = {
  id: "2cbe6651-3ed5-4772-b795-a99cc4a65933", job_number: "SWRESTO-261784", site_address: "2 Old Balcatta Road, Gwelup",
  type: "makesafe", metadata: { makesafe_job_family: "restoration" },
};
const report = {
  document_id: "862aad5a-9375-417c-b6d1-0ab82109b5a6",
  file_name: "Restoration_Report_-_SWRESTO-261784_-_MLR-41563.pdf",
  page_count: 11,
  pages: pickPlacementPages(GWELUP_PAGES),
};

Deno.test("restoration: one work order in parts, the report pages named and in the version", async () => {
  const base = { job, builder_reference: "MLR-41563", trade: { id: JEAN, name: "Jean Crous" }, rows };
  const withReport = await buildWorkOrderPack({ ...base, report });
  const without = await buildWorkOrderPack(base);
  assert(packIsOneWorkOrder(withReport));
  assertEquals(withReport.report_pages?.pages.length, 6);
  assertEquals(without.report_pages, null);
  assert(withReport.content_hash !== without.content_hash, "a new report is a new version");
  assertEquals(packSummaryLine(withReport), "Revision 3. Original order $88.00 plus 2 variations $358.40: revised total $446.40 ex GST, super included (10 hours).");
  assertEquals(partLabel(withReport.work_orders[0], withReport), "Inspection for the report and quote");
  assert(reportPagesLines(withReport, true)[0].includes("6 pages: recommendation and drying plan, marked-up photos and marked-up floor plan"));
  assert(!reportPagesLines(withReport, true).join(" ").includes("not approved"));
  assert(reportPagesLines(withReport, false)[0].includes("Open it on this job"));
  const pdf = await renderWorkOrderPackPdf(withReport, { issuedOn: "2026-12-09", reportAttached: true });
  assert(pdf.bytes.length > 1000);
});

Deno.test("fencing and other work: same order and variations layout, report pages never attach", async () => {
  const fence = await buildWorkOrderPack({
    job: { id: "j", job_number: "SWF-1", site_address: "1 Road", type: "fencing" },
    builder_reference: null,
    trade: { id: JEAN, name: "Jean Crous" },
    rows: [{ ...rows[0], scope_items: [{ hours: 2, description: "Fence" }] }],
    report,
  });
  assertEquals(fence.report_pages, null);
  assert(packIsOneWorkOrder(fence));
  assertEquals(packSummaryLine(fence), "Revision 1. Original order: $88.00 ex GST, super included (2 hours).");
  const { partLabel } = await import("./work_order_pack_render.ts");
  assertEquals(partLabel(fence.work_orders[0], fence), fence.work_orders[0].label);
  const billed = await buildWorkOrderPack({
    job: { id: "j", job_number: "SWF-1", site_address: "1 Road", type: "fencing" },
    builder_reference: null,
    trade: { id: JEAN, name: "Jean Crous" },
    rows: [{ ...rows[0], scope_items: [{ hours: 2, description: "Fence" }] }],
    invoiced_ex: 50,
  });
  assertEquals(
    packSummaryLine(billed),
    "Revision 1. Original order: $88.00 ex GST, super included (2 hours). Invoiced to date $50.00, balance to bill $38.00.",
  );
});

Deno.test("restoration: the purchase order is the one that approved the works", () => {
  assertEquals(
    approvedWorksPo({
      builder_po_number: "PO-66000",
      restoration: { quotes: [{ status: "approved", decision: { evidence_kind: "purchase_order", evidence_ref: "Purchase order MLR-41563PO-66388, emailed" } }] },
    }),
    "PO-66388",
  );
  assertEquals(approvedWorksPo({ restoration: { quotes: [{ status: "sent" }] } }), null);
  assertEquals(approvedWorksPo(null as any), null);
});

Deno.test("restoration: one row whose lines name parts prints each visit as a part with its own amount", async () => {
  const { packParts } = await import("./work_order_pack_render.ts");
  const works: WorkOrderPackRow = {
    id: "aaaaaaaa-0000-4000-8000-000000000001", kind: "additional", status: "approved", wo_number: "WO-SWRESTO-261784-2",
    title: "Restoration works", agreed_labour_ex: 358.4, classification: "restoration", assigned_user_id: JEAN,
    approved_at: "2026-12-09T05:00:00Z",
    scope_items: [
      { part: "Works visit", hours: 4.5, description: "Strip-out and set-up" },
      { part: "Works visit", hours: 1.5, description: "Tip run" },
      { part: "Return visit", hours: 2, description: "Final readings and pick-up" },
    ],
  };
  const pack = await buildWorkOrderPack({ job, builder_reference: "MLR-41563", trade: { id: JEAN, name: "Jean Crous" }, rows: [rows[0], works] });
  const parts = packParts(pack);
  assertEquals(parts.map((p) => [p.n, p.label, p.hours, p.amount_ex, p.amount_in_part]), [
    [1, "Inspection for the report and quote", 2, 88, 1],
    [2, "Works visit", 6, 268.8, 2],
    [3, "Return visit", 2, 89.6, 3],
  ]);
  assertEquals(parts[2].amount_covers, null);
  assertEquals(packSummaryLine(pack), "Revision 2. Original order $88.00 plus 1 variation $358.40: revised total $446.40 ex GST, super included (10 hours).");
  assertEquals(parts.map((p) => p.item), ["Original order", "Variation 1", "Variation 1"]);
  const money = { ...works, scope_items: [{ part: "Visit $50", hours: 1, description: "x" }] };
  let refused = "";
  try {
    await buildWorkOrderPack({ job, builder_reference: null, trade: { id: JEAN, name: "Jean" }, rows: [money] });
  } catch (e: any) {
    refused = e.code;
  }
  assertEquals(refused, "money_in_text");
});

Deno.test("restoration: one running document, already-invoiced parts kept in it and marked", async () => {
  const { packParts, packInvoicedOrders, packAllocated } = await import("./work_order_pack_render.ts");
  const pack = await buildWorkOrderPack({
    job, builder_reference: "MLR-41563", trade: { id: JEAN, name: "Jean Crous" }, rows, report, invoiced_ex: 88,
  });
  assertEquals(packInvoicedOrders(pack).map((o) => o.wo_number), ["WO-SWRESTO-261784"]);
  assertEquals(packParts(pack).map((p) => [p.n, p.hours, p.amount_ex, p.invoiced]), [
    [1, 2, 88, true],
    [2, 6, 268.8, false],
    [3, 2, 89.6, false],
  ]);
  assertEquals(packAllocated(pack), { hours: 8, ex: 358.4 });
  assertEquals(
    packSummaryLine(pack),
    "Revision 3. Original order $88.00 plus 2 variations $358.40: revised total $446.40 ex GST, super included (10 hours). " +
      "Invoiced to date $88.00, balance to bill $358.40.",
  );
  const none = await buildWorkOrderPack({ job, builder_reference: "MLR-41563", trade: { id: JEAN, name: "Jean Crous" }, rows, report });
  assert(none.content_hash !== pack.content_hash, "what is invoiced is in the version");
  const pdf = await renderWorkOrderPackPdf(pack, { issuedOn: "2026-12-09", reportAttached: true });
  assert(pdf.bytes.length > 1000);
});

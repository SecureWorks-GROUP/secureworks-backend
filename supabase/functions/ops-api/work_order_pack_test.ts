import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildWorkOrderPack,
  canonicalJson,
  lineHours,
  perthDay,
  packWorkOrders,
  type WorkOrderPackInput,
  WorkOrderPackError,
  type WorkOrderPackRow,
} from "./work_order_pack.ts";
import { packSummaryLine, packVersion, workOrderPackFileName } from "./work_order_pack_render.ts";

const JEAN = "44c1f557-f7b2-4f99-9b6b-d7a0f904a0f5";
const OTHER = "11111111-2222-4333-8444-555555555555";

function main(over: Partial<WorkOrderPackRow> = {}): WorkOrderPackRow {
  return {
    id: "f472d29e-aa8f-476c-885d-6293d3544dab",
    kind: "job",
    status: "approved",
    wo_number: "WO-SWRESTO-261800",
    title: null,
    agreed_labour_ex: "88.00",
    scope_items: [{ unit: "hours", quantity: 2, description: "Attend site: moisture inspection, readings, photos and room scan" }],
    special_instructions: "2 hours, inspection for the report and quote.",
    assigned_user_id: null,
    approved_at: "2026-12-04T00:11:09Z",
    ...over,
  };
}

function extra(over: Partial<WorkOrderPackRow> = {}): WorkOrderPackRow {
  return {
    id: "1584f833-0720-455e-939b-d6cc5e9bcea8",
    kind: "additional",
    status: "approved",
    wo_number: "WO-SWRESTO-261800-2",
    title: "Initial attendance: third hour on site",
    agreed_labour_ex: "46.40",
    scope_items: [{ hours: 1, description: "Third hour on site, and removal of wet robe carpet" }],
    special_instructions: null,
    scheduled_date: "2026-12-04",
    assigned_user_id: JEAN,
    approved_at: "2026-12-04T06:36:24Z",
    ...over,
  };
}

function input(rows: WorkOrderPackRow[], trade = JEAN): WorkOrderPackInput {
  return {
    job: { id: "84c9c517-207e-4b7f-9e8a-455d55b8849d", job_number: "SWRESTO-261800", site_address: "6 Chipping Cres, Butler" },
    builder_reference: "MLR-41649 / PO-66172",
    trade: { id: trade, name: "Jean Crous" },
    rows,
  };
}

Deno.test("Butler: the main and the additional work order make one pack, 3 hours, $134.40", async () => {
  const pack = await buildWorkOrderPack(input([extra(), main()]));
  assertEquals(pack.work_orders.map((o) => o.wo_number), ["WO-SWRESTO-261800", "WO-SWRESTO-261800-2"]);
  assertEquals(pack.work_orders.map((o) => o.agreed_ex), [88, 46.4]);
  assertEquals(pack.total_ex, 134.4);
  assertEquals(pack.total_hours, 3);
  assertEquals(pack.amount_basis, "ex_gst_super_included");
  assert(pack.content_hash.startsWith("sha256:"));
  assertEquals(
    packSummaryLine(pack),
    "Revision 2. Original order $88.00 plus 1 variation $46.40: revised total $134.40 ex GST, super included (3 hours).",
  );
});

Deno.test("another trade's named work order is never in the pack, nor its amount", async () => {
  const theirs = extra({ id: "aaaaaaaa-0000-4000-8000-000000000001", wo_number: "WO-X-3", assigned_user_id: OTHER, agreed_labour_ex: 999 });
  const pack = await buildWorkOrderPack(input([main(), extra(), theirs]));
  assertEquals(pack.work_orders.length, 2);
  assert(!JSON.stringify(pack).includes("999"));
  assert(!pack.work_orders.some((o) => o.wo_number === "WO-X-3"));
});

Deno.test("the other trade sees the shared main work order only", async () => {
  const pack = await buildWorkOrderPack(input([main(), extra()], OTHER));
  assertEquals(pack.work_orders.map((o) => o.wo_number), ["WO-SWRESTO-261800"]);
  assertEquals(pack.total_ex, 88);
});

Deno.test("a draft counts for nothing and is never shown", async () => {
  const pack = await buildWorkOrderPack(input([main(), extra({ status: "draft" })]));
  assertEquals(pack.work_orders.length, 1);
  await assertRejects(
    () => buildWorkOrderPack(input([main({ status: "draft" })])),
    WorkOrderPackError,
    "no approved work order",
  );
});

Deno.test("money typed into the words refuses the pack rather than print a second figure", async () => {
  for (const row of [
    main({ special_instructions: "Pay $88 for this" }),
    main({ special_instructions: "2 hours at 44 per hour" }),
    main({ scope_items: [{ description: "Strip-out ($550)" }] }),
    extra({ title: "Third hour $46.40" }),
  ]) {
    const err = await assertRejects(() => buildWorkOrderPack(input([row])), WorkOrderPackError);
    assertEquals(err.code, "money_in_text");
  }
});

Deno.test("a work order with no readable amount refuses the pack", async () => {
  const err = await assertRejects(() => buildWorkOrderPack(input([main({ agreed_labour_ex: null })])), WorkOrderPackError);
  assertEquals(err.code, "work_order_amount_missing");
});

Deno.test("hours: a line's own hours, else its quantity in hours; unknown stays unknown", async () => {
  assertEquals(lineHours({ hours: 1.5 }), 1.5);
  assertEquals(lineHours({ quantity: 2, unit: "hrs" }), 2);
  assertEquals(lineHours({ quantity: 12, unit: "m" }), null);
  const pack = await buildWorkOrderPack(input([main({ scope_items: [{ description: "Fence 12 m", quantity: 12, unit: "m" }] }), extra()]));
  assertEquals(pack.work_orders[0].hours, null);
  assertEquals(pack.total_hours, null);
});

Deno.test("the version follows the records: same records same hash, a changed amount a new one", async () => {
  const a = await buildWorkOrderPack(input([main(), extra()]));
  const b = await buildWorkOrderPack(input([extra(), main()]));
  const c = await buildWorkOrderPack(input([main({ agreed_labour_ex: 89.6 }), extra()]));
  assertEquals(a.content_hash, b.content_hash);
  assert(a.content_hash !== c.content_hash);
  assertEquals(packVersion(a.content_hash).length, 12);
  assertEquals(canonicalJson({ b: 1, a: [2, { d: null, c: "x" }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
});

Deno.test("order: by approval, main first on a tie; only job and additional kinds", () => {
  const rows = packWorkOrders([
    extra({ approved_at: "2026-12-04T00:00:00Z" }),
    main({ approved_at: "2026-12-04T00:00:00Z" }),
    main({ id: "crew-1", kind: "crew" }),
  ], JEAN);
  assertEquals(rows.map((r) => r.kind), ["job", "additional"]);
});

Deno.test("file name and Perth day", () => {
  assertEquals(workOrderPackFileName({ job_number: "SWRESTO-261800", trade_name: "Jean Crous" }), "Work Order - SWRESTO-261800 - Jean-Crous.pdf");
  assertEquals(perthDay(new Date("2026-12-04T17:30:00Z")), "2026-12-05");
});

Deno.test("pack: classification comes from the main work order, builder numbers only on builder work", async () => {
  const input: WorkOrderPackInput = {
    job: {
      id: "84c9c517-207e-4b7f-9e8a-455d55b8849d",
      job_number: "SWRESTO-261800",
      site_address: "6 Chipping Cres, Butler",
      type: "makesafe",
      metadata: { makesafe_job_family: "restoration" },
    },
    builder_reference: "MLR-41649",
    builder_po: "PO-65390",
    trade: { id: JEAN, name: "Jean Crous" },
    rows: [main(), extra({ classification: "insurance_repair" })],
  };
  const pack = await buildWorkOrderPack(input);
  assertEquals([pack.classification, pack.classification_label, pack.builder_po], ["restoration", "Restoration", "PO-65390"]);
  assertEquals(pack.work_orders.map((o) => o.classification), ["restoration", "insurance_repair"]);
  const fence = await buildWorkOrderPack({ ...input, job: { ...input.job, type: "fencing", metadata: {} } });
  assertEquals([fence.classification, fence.builder_po], ["fencing", null]);
});

Deno.test("pack: a work order the office set to nothing is not printed", async () => {
  const pack = await buildWorkOrderPack({
    job: { id: "j", job_number: "SWRESTO-261806", site_address: null },
    builder_reference: null,
    trade: { id: JEAN, name: "Jean Crous" },
    rows: [main({ agreed_labour_ex: 0 }), extra()],
  });
  assertEquals(pack.work_orders.map((o) => o.wo_number), ["WO-SWRESTO-261800-2"]);
  const err = await assertRejects(
    () =>
      buildWorkOrderPack({
        job: { id: "j", job_number: "SWRESTO-261806", site_address: null },
        builder_reference: null,
        trade: { id: JEAN, name: "Jean Crous" },
        rows: [main({ agreed_labour_ex: "0.00" })],
      }),
    WorkOrderPackError,
  );
  assertEquals(err.code, "no_approved_work_order");
});

Deno.test("pack: make-safe item and details lines are printed, not dropped", async () => {
  const pack = await buildWorkOrderPack({
    job: { id: "j", job_number: "SWMS-261200", site_address: null, type: "makesafe", metadata: {} },
    builder_reference: null,
    trade: { id: JEAN, name: "Jean Crous" },
    rows: [main({ scope_items: [{ item: "Tarp roof", details: "Rear bedroom" }] })],
  });
  assertEquals(pack.work_orders[0].lines.map((l) => l.description), ["Tarp roof - Rear bedroom"]);
  assertEquals(pack.classification, "makesafe");
});

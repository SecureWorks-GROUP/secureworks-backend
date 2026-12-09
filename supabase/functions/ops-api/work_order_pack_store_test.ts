import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { readWorkOrderPack } from "./work_order_pack_store.ts";
import { WorkOrderPackError } from "./work_order_pack.ts";

const ORG = "00000000-0000-0000-0000-000000000001";
const JOB = "84c9c517-207e-4b7f-9e8a-455d55b8849d";
const JEAN = "44c1f557-f7b2-4f99-9b6b-d7a0f904a0f5";
const MAIN = "f472d29e-aa8f-476c-885d-6293d3544dab";

type Answer = { data: unknown; error: unknown };

// A query chain that answers per table; every filter is recorded and ignored.
function fakeClient(answers: Record<string, Answer>) {
  const calls: Array<{ table: string; steps: string[] }> = [];
  return {
    calls,
    from(table: string) {
      const call = { table, steps: [] as string[] };
      calls.push(call);
      const answer = () => answers[table] ?? { data: null, error: null };
      const chain: any = {
        then: (ok: (v: Answer) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(answer()).then(ok, bad),
        maybeSingle: () => {
          const a = answer();
          return Promise.resolve({ data: Array.isArray(a.data) ? a.data[0] ?? null : a.data, error: a.error });
        },
      };
      for (const step of ["select", "eq", "in", "order", "range", "limit"]) {
        chain[step] = (...args: unknown[]) => {
          call.steps.push(`${step}:${JSON.stringify(args)}`);
          return chain;
        };
      }
      return chain;
    },
  };
}

function rows() {
  return [
    {
      id: MAIN, job_id: JOB, kind: "job", status: "approved", wo_number: "WO-SWRESTO-261800", title: null,
      agreed_labour_ex: "88.00", scope_items: [{ unit: "hours", quantity: 2, description: "Inspection" }],
      special_instructions: null, assigned_user_id: null, approved_at: "2026-12-04T00:11:09Z", amount_change_id: null,
    },
    {
      id: "1584f833-0720-455e-939b-d6cc5e9bcea8", job_id: JOB, kind: "additional", status: "approved",
      wo_number: "WO-SWRESTO-261800-2", title: "Third hour", agreed_labour_ex: "46.40",
      scope_items: [{ hours: 1, description: "Third hour, robe carpet" }], special_instructions: null,
      assigned_user_id: JEAN, approved_at: "2026-12-04T06:36:24Z", amount_change_id: "chg-additional",
    },
  ];
}

function answers(over: Record<string, Answer> = {}): Record<string, Answer> {
  return {
    jobs: { data: { id: JOB, org_id: ORG, job_number: "SWRESTO-261800", site_address: "6 Chipping Cres, Butler" }, error: null },
    makesafe_job_details: { data: { external_ref: "MLR-41649" }, error: null },
    users: { data: { id: JEAN, name: "Jean Crous", org_id: ORG }, error: null },
    work_orders: { data: rows(), error: null },
    // The additional order's own approval change is left out; an office change of +1.60 on the main one counts.
    work_order_amount_changes: {
      data: [{ id: "chg-additional", work_order_id: MAIN, delta_ex: 46.4 }, { id: "chg-office", work_order_id: MAIN, delta_ex: 1.6 }],
      error: null,
    },
    ...over,
  };
}

Deno.test("store: builds Jean's Butler pack with the office amount change folded in, as the invoice cap reads it", async () => {
  const client = fakeClient(answers());
  const pack = await readWorkOrderPack(client, { jobId: JOB, tradeId: JEAN, orgId: ORG });
  assertEquals(pack.builder_reference, "MLR-41649");
  assertEquals(pack.work_orders.map((o) => o.agreed_ex), [89.6, 46.4]);
  assertEquals(pack.total_ex, 136);
  const wo = client.calls.find((c) => c.table === "work_orders")!;
  assertEquals(wo.steps.some((s) => s.startsWith('eq:["status","approved"]')), true);
});

Deno.test("store: a job in another company is not found", async () => {
  const client = fakeClient(answers());
  const err = await assertRejects(
    () => readWorkOrderPack(client, { jobId: JOB, tradeId: JEAN, orgId: "99999999-0000-4000-8000-000000000000" }),
    WorkOrderPackError,
  );
  assertEquals(err.code, "job_not_found");
});

Deno.test("store: a trade from another company is refused", async () => {
  const client = fakeClient(answers({ users: { data: { id: JEAN, name: "X", org_id: "other" }, error: null } }));
  const err = await assertRejects(() => readWorkOrderPack(client, { jobId: JOB, tradeId: JEAN }), WorkOrderPackError);
  assertEquals(err.code, "trade_not_found");
});

Deno.test("store: unreadable reads fail closed, never 'no work order'", async () => {
  for (const table of ["jobs", "work_orders", "makesafe_job_details", "work_order_amount_changes"]) {
    const client = fakeClient(answers({ [table]: { data: null, error: { message: "boom" } } }));
    const err = await assertRejects(() => readWorkOrderPack(client, { jobId: JOB, tradeId: JEAN }), WorkOrderPackError);
    assertEquals([table, err.code, err.status], [table, "work_order_pack_unreadable", 503]);
  }
});

Deno.test("store: bad ids are refused before any read", async () => {
  const client = fakeClient(answers());
  const err = await assertRejects(() => readWorkOrderPack(client, { jobId: "nope", tradeId: JEAN }), WorkOrderPackError);
  assertEquals(err.code, "job_id_invalid");
  assertEquals(client.calls.length, 0);
});

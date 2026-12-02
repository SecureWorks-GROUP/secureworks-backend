// deno-lint-ignore-file no-import-prefix no-explicit-any require-await
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  _pipelineForTest,
  listPOs,
  listSuppliers,
  listWorkOrders,
  parseBoundedListLimit,
} from "./index.ts";

const ORG_ID = "00000000-0000-0000-0000-000000000001";

function makeLimitProbeClient(tables: Record<string, Array<Record<string, unknown>>>) {
  const limitsRecorded: Record<string, number[]> = {};

  function from(table: string) {
    let rowLimit: number | null = null;
    const eqFilters: Array<[string, unknown]> = [];
    const neqFilters: Array<[string, unknown]> = [];
    let selectSpec = "";

    const apply = () => {
      if (table === "jobs" && selectSpec === "id, pricing_json") return [];
      let rows = [...(tables[table] || [])];
      for (const [col, val] of eqFilters) {
        rows = rows.filter((r) => r[col] === val);
      }
      for (const [col, val] of neqFilters) {
        rows = rows.filter((r) => r[col] !== val);
      }
      return rowLimit == null ? rows : rows.slice(0, rowLimit);
    };

    const builder: any = {
      select: (spec: string) => {
        selectSpec = spec;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        eqFilters.push([col, val]);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        neqFilters.push([col, val]);
        return builder;
      },
      in: () => builder,
      ilike: () => builder,
      not: () => builder,
      or: () => builder,
      is: () => builder,
      order: () => builder,
      limit: (value: number) => {
        rowLimit = value;
        if (!(table === "jobs" && selectSpec === "id, pricing_json")) {
          (limitsRecorded[table] ||= []).push(value);
        }
        return builder;
      },
      range: (fromIdx: number, toIdx: number) =>
        Promise.resolve({ data: apply().slice(fromIdx, toIdx + 1), error: null }),
      maybeSingle: () => Promise.resolve({ data: apply()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
        Promise.resolve({ data: apply(), error: null }).then(resolve, reject),
    };
    return builder;
  }

  return { client: { from }, limitsRecorded };
}

Deno.test("parseBoundedListLimit enforces defaults, valid numbers, and max caps", () => {
  assertEquals(parseBoundedListLimit(undefined, 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams(), 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit="), 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit=abc"), 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit=0"), 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit=-5"), 200, 500), 200);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit=25"), 200, 500), 25);
  assertEquals(parseBoundedListLimit(new URLSearchParams("limit=9999"), 200, 500), 500);
});

Deno.test("pipeline applies explicit .limit() (default 1000, explicit limit honored, search sliced)", async () => {
  const jobs = Array.from({ length: 30 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    org_id: ORG_ID,
    type: "fencing",
    status: "scheduled",
    client_name: i % 2 === 0 ? `Smith ${i + 1}` : `Jones ${i + 1}`,
    site_address: `${i + 1} Main St`,
    site_suburb: "Perth",
    job_number: `SWF-${26000 + i}`,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
  }));

  const dflt = makeLimitProbeClient({ jobs });
  const r1 = await _pipelineForTest(dflt.client, new URLSearchParams("type=fencing"));
  assertEquals(dflt.limitsRecorded.jobs, [1000]);
  assertEquals(r1.total, 30);

  const explicit = makeLimitProbeClient({ jobs });
  const r2 = await _pipelineForTest(explicit.client, new URLSearchParams("type=fencing&limit=7"));
  assertEquals(explicit.limitsRecorded.jobs, [7]);
  assertEquals(r2.total, 7);

  const capped = makeLimitProbeClient({ jobs });
  await _pipelineForTest(capped.client, new URLSearchParams("type=fencing&limit=9999"));
  assertEquals(capped.limitsRecorded.jobs, [1000]);

  const searched = makeLimitProbeClient({ jobs });
  const r4 = await _pipelineForTest(searched.client, new URLSearchParams("type=fencing&search=Smith&limit=3"));
  assertEquals(searched.limitsRecorded.jobs, [1000]);
  assertEquals(r4.total, 3);
});

Deno.test("listPOs applies default 200, explicit limit, and 500 cap", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: `po-${i + 1}`,
    org_id: ORG_ID,
    status: "draft",
    supplier_name: "Stratco",
  }));

  const dflt = makeLimitProbeClient({ purchase_orders: rows });
  await listPOs(dflt.client, new URLSearchParams());
  assertEquals(dflt.limitsRecorded.purchase_orders, [200]);

  const small = makeLimitProbeClient({ purchase_orders: rows });
  const out = await listPOs(small.client, new URLSearchParams("limit=4"));
  assertEquals(small.limitsRecorded.purchase_orders, [4]);
  assertEquals(out.purchase_orders.length, 4);

  const over = makeLimitProbeClient({ purchase_orders: rows });
  await listPOs(over.client, new URLSearchParams("limit=2000"));
  assertEquals(over.limitsRecorded.purchase_orders, [500]);
});

Deno.test("listWorkOrders applies default 200, explicit limit, and 500 cap", async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: `wo-${i + 1}`,
    org_id: ORG_ID,
    kind: "crew",
    status: "sent",
  }));

  const dflt = makeLimitProbeClient({ work_orders: rows, feature_flags: [] });
  await listWorkOrders(dflt.client, new URLSearchParams());
  assertEquals(dflt.limitsRecorded.work_orders, [200]);

  const small = makeLimitProbeClient({ work_orders: rows, feature_flags: [] });
  const out = await listWorkOrders(small.client, new URLSearchParams("limit=3"));
  assertEquals(small.limitsRecorded.work_orders, [3]);
  assertEquals(out.work_orders.length, 3);

  const over = makeLimitProbeClient({ work_orders: rows, feature_flags: [] });
  await listWorkOrders(over.client, new URLSearchParams("limit=1200"));
  assertEquals(over.limitsRecorded.work_orders, [500]);
});

Deno.test("listSuppliers applies default 200, explicit limit, and 500 cap", async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `sup-${i + 1}`,
    org_id: ORG_ID,
    is_active: true,
    name: `Supplier ${i + 1}`,
  }));

  const dflt = makeLimitProbeClient({ suppliers: rows });
  await listSuppliers(dflt.client);
  assertEquals(dflt.limitsRecorded.suppliers, [200]);

  const small = makeLimitProbeClient({ suppliers: rows });
  const out = await listSuppliers(small.client, new URLSearchParams("limit=5"));
  assertEquals(small.limitsRecorded.suppliers, [5]);
  assertEquals(out.suppliers.length, 5);

  const over = makeLimitProbeClient({ suppliers: rows });
  await listSuppliers(over.client, new URLSearchParams("limit=999"));
  assertEquals(over.limitsRecorded.suppliers, [500]);
});

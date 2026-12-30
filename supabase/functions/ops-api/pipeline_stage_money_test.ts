// deno-lint-ignore-file no-explicit-any no-import-prefix
// Stage money on the Jobs board (pipeline_stage_money.ts): the rules, and the
// pipeline wiring. Without `stage_money=1` the answer and the invoice read are
// what they were; with it, each stage carries total, received and left to
// invoice, staff only.
import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildStageMoney,
  isStageMoneyRequested,
  stageMoneyInvoiceCents,
  stageMoneyJobValueCents,
} from "./pipeline_stage_money.ts";
import { _pipelineForTest } from "./index.ts";

type Row = Record<string, any>;

// ── The rules ────────────────────────────────────────────────────────────────

Deno.test("stage money: only stage_money=1 asks for it", () => {
  assertEquals(isStageMoneyRequested(new URLSearchParams("stage_money=1")), true);
  assertEquals(isStageMoneyRequested(new URLSearchParams("stage_money=true")), false);
  assertEquals(isStageMoneyRequested(new URLSearchParams("")), false);
});

Deno.test("stage money: a job's price is totalIncGST only, never the unlabelled total", () => {
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: 3000 }), 300000);
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: "4500.50" }), 450050);
  // The card's `value` falls back to pricing_json.total; this figure never does.
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: null, pj_total: 1200 }), null);
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: 0 }), null);
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: "" }), null);
  assertEquals(stageMoneyJobValueCents({ pj_total_inc: "abc" }), null);
  assertEquals(stageMoneyJobValueCents({}), null);
});

Deno.test("stage money: an invoice counts once issued; drafts, voided and bills never do", () => {
  const cents = stageMoneyInvoiceCents([
    { job_id: "a", invoice_type: "ACCREC", status: "PAID", total: 1500, amount_paid: 1500 },
    { job_id: "a", invoice_type: "ACCREC", status: "AUTHORISED", total: "1000.10", amount_paid: "250.05" },
    { job_id: "a", invoice_type: "ACCREC", status: "DRAFT", total: 999, amount_paid: 0 },
    { job_id: "a", invoice_type: "ACCREC", status: "VOIDED", total: 999, amount_paid: 0 },
    { job_id: "a", invoice_type: "ACCREC", status: "DELETED", total: 999, amount_paid: 0 },
    { job_id: "a", invoice_type: "ACCREC", status: null, total: 999, amount_paid: 999 },
    { job_id: "a", invoice_type: "ACCPAY", status: "PAID", total: 700, amount_paid: 700 },
    { job_id: null, invoice_type: "ACCREC", status: "PAID", total: 5, amount_paid: 5 },
    { job_id: "b", invoice_type: "ACCREC", status: "paid", total: 10, amount_paid: null },
  ]);
  assertEquals(cents.get("a"), { invoiced: 250010, paid: 175005 });
  assertEquals(cents.get("b"), { invoiced: 1000, paid: 0 });
  assertEquals(cents.size, 2);
});

Deno.test("stage money: Shaun's example, three jobs in one stage", () => {
  const block = buildStageMoney(
    { awaiting_supplier: [{ id: "j1" }, { id: "j2" }, { id: "j3" }], scheduled: [] },
    new Map([["j1", 300000], ["j2", 450000], ["j3", 120000]]),
    [
      // j1: deposit paid. j2: deposit sent, half of it paid. j3: nothing yet.
      { job_id: "j1", invoice_type: "ACCREC", status: "PAID", total: 1500, amount_paid: 1500 },
      { job_id: "j2", invoice_type: "ACCREC", status: "AUTHORISED", total: 2250, amount_paid: 1000 },
    ],
    { complete: true },
  );
  assertEquals(block.status, "ok");
  assertEquals(block.gst, "inc");
  assertEquals(block.complete, true);
  assertEquals(block.columns.awaiting_supplier, {
    jobs: 3,
    priced_jobs: 3,
    value_inc: 8700,
    invoiced_inc: 3750,
    paid_inc: 2500,
    left_to_invoice_inc: 4950,
  });
  // An empty stage is zeros, and still has its key.
  assertEquals(block.columns.scheduled, {
    jobs: 0,
    priced_jobs: 0,
    value_inc: 0,
    invoiced_inc: 0,
    paid_inc: 0,
    left_to_invoice_inc: 0,
  });
});

Deno.test("stage money: a job with no price is counted out, and its payment still counts", () => {
  const block = buildStageMoney(
    { complete: [{ id: "priced" }, { id: "unpriced" }] },
    new Map<string, number | null>([["priced", 100000], ["unpriced", null]]),
    [{ job_id: "unpriced", invoice_type: "ACCREC", status: "PAID", total: 400, amount_paid: 400 }],
    { complete: true },
  );
  assertEquals(block.columns.complete, {
    jobs: 2,
    priced_jobs: 1,
    value_inc: 1000,
    invoiced_inc: 400,
    paid_inc: 400,
    // The unpriced job has no known amount left; the priced one is untouched.
    left_to_invoice_inc: 1000,
  });
});

Deno.test("stage money: a job invoiced above its price takes nothing off another job", () => {
  const block = buildStageMoney(
    { invoiced: [{ id: "over" }, { id: "open" }] },
    new Map([["over", 100000], ["open", 200000]]),
    [{ job_id: "over", invoice_type: "ACCREC", status: "PAID", total: 1300, amount_paid: 1300 }],
    { complete: true },
  );
  assertEquals(block.columns.invoiced.left_to_invoice_inc, 2000);
  assertEquals(block.columns.invoiced.invoiced_inc, 1300);
});

Deno.test("stage money: many cents add up exactly", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `j${i}` }));
  const block = buildStageMoney(
    { accepted: rows },
    new Map(rows.map((r) => [r.id, 10])), // ten cents each
    rows.map((r) => ({ job_id: r.id, invoice_type: "ACCREC", status: "PAID", total: 0.1, amount_paid: 0.1 })),
    { complete: true },
  );
  assertEquals(block.columns.accepted.value_inc, 30);
  assertEquals(block.columns.accepted.paid_inc, 30);
  assertEquals(block.columns.accepted.left_to_invoice_inc, 0);
});

Deno.test("stage money: unread invoices are null, never $0", () => {
  const block = buildStageMoney(
    { accepted: [{ id: "j1" }] },
    new Map([["j1", 100000]]),
    null,
    { complete: false },
  );
  assertEquals(block.status, "failed");
  assertEquals(block.complete, false);
  assertEquals(block.columns.accepted, {
    jobs: 1,
    priced_jobs: 1,
    value_inc: 1000,
    invoiced_inc: null,
    paid_inc: null,
    left_to_invoice_inc: null,
  });
});

// ── The pipeline wiring ──────────────────────────────────────────────────────

type Call = { table: string; select: string };

/** A PostgREST fake: the board's jobs read gets `boardJobs`, every other table its rows by job id. */
function fakeClient(
  boardJobs: Row[],
  tables: Record<string, Row[]> = {},
  opts: { fail?: string } = {},
) {
  const calls: Call[] = [];
  return {
    calls,
    from(table: string) {
      const call: Call = { table, select: "" };
      calls.push(call);
      const preds: ((r: Row) => boolean)[] = [];
      let board = false;
      const q: any = {
        select(cols: string) {
          call.select = cols;
          board = table === "jobs" && cols.startsWith("id, type, status");
          return q;
        },
        or: () => q,
        not: () => q,
        is: () => q,
        neq: () => q,
        range: () => q,
        order: () => q,
        limit: () => q,
        eq(col: string, v: any) {
          preds.push((r) => !(col in r) || r[col] === v);
          return q;
        },
        in(col: string, vs: any[]) {
          preds.push((r) => !(col in r) || vs.includes(r[col]));
          return q;
        },
        then(ok: any, bad: any) {
          if (opts.fail === table) {
            return Promise.resolve({ data: null, error: { message: "boom" } }).then(ok, bad);
          }
          if (board) return Promise.resolve({ data: boardJobs, error: null }).then(ok, bad);
          const rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)));
          return Promise.resolve({ data: rows, error: null }).then(ok, bad);
        },
      };
      return q;
    },
  };
}

function job(id: string, status: string, totalInc: number | null, extra: Row = {}): Row {
  return {
    id,
    type: "fencing",
    status,
    client_name: "Resident",
    client_phone: null,
    site_address: null,
    site_suburb: "Perth",
    pj_total_inc: totalInc,
    pj_total: null,
    pj_split_neighbours: null,
    pj_job_neighbours: null,
    ghl_contact_id: null,
    ghl_opportunity_id: null,
    job_number: `SWF-${id}`,
    accepted_at: null,
    approvals_at: null,
    deposit_at: null,
    processing_at: null,
    scheduled_at: null,
    completed_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    deposit_invoice_id: null,
    deposit_amount: null,
    council_required: null,
    ...extra,
  };
}

const BOARD = [
  job("j1", "awaiting_supplier", 3000),
  job("j2", "awaiting_supplier", 4500),
  job("j3", "awaiting_supplier", 1200),
  // `deposit` cards are drawn in the Accepted column; their money goes there too.
  job("j4", "deposit", 2000),
  job("j5", "accepted", null, { pj_total: 800 }),
];

const INVOICES = [
  { job_id: "j1", invoice_type: "ACCREC", status: "PAID", reference: "SWF-j1 DEP", total: 1500, amount_paid: 1500 },
  { job_id: "j2", invoice_type: "ACCREC", status: "AUTHORISED", reference: "SWF-j2 DEP", total: 2250, amount_paid: 1000 },
  { job_id: "j4", invoice_type: "ACCREC", status: "PAID", reference: "SWF-j4 DEP", total: 1000, amount_paid: 1000 },
];

Deno.test("pipeline: stage_money=1 gives staff each stage's total, received and left to invoice", async () => {
  const client = fakeClient(BOARD, { xero_invoices: INVOICES });
  const result: any = await _pipelineForTest(
    client,
    new URLSearchParams("type=fencing&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals(result.stage_money.status, "ok");
  assertEquals(result.stage_money.gst, "inc");
  assertEquals(result.stage_money.complete, true);
  assertEquals(result.stage_money.columns.awaiting_supplier, {
    jobs: 3,
    priced_jobs: 3,
    value_inc: 8700,
    invoiced_inc: 3750,
    paid_inc: 2500,
    left_to_invoice_inc: 4950,
  });
  assertEquals(result.stage_money.columns.accepted, {
    jobs: 2,
    priced_jobs: 1,
    value_inc: 2000,
    invoiced_inc: 1000,
    paid_inc: 1000,
    left_to_invoice_inc: 1000,
  });
  // Every column the board draws has its figures, and no other key.
  assertEquals(
    Object.keys(result.stage_money.columns).sort(),
    Object.keys(result.columns).sort(),
  );
  for (const [status, rows] of Object.entries(result.columns) as [string, Row[]][]) {
    assertEquals(result.stage_money.columns[status].jobs, rows.length);
  }
  // The invoice read asked for the amounts.
  const invoiceRead = client.calls.find((c) => c.table === "xero_invoices");
  assert(invoiceRead?.select.includes("total"));
  assert(invoiceRead?.select.includes("amount_paid"));
});

Deno.test("pipeline: without the flag, or for a caller who is not staff, nothing changes", async () => {
  const plain = fakeClient(BOARD, { xero_invoices: INVOICES });
  const before: any = await _pipelineForTest(plain, new URLSearchParams("type=fencing"));
  assertEquals("stage_money" in before, false);
  assertEquals(
    plain.calls.find((c) => c.table === "xero_invoices")?.select,
    "job_id, status, invoice_type, reference",
  );

  // Staff, no flag.
  const staffNoFlag = fakeClient(BOARD, { xero_invoices: INVOICES });
  const noFlag: any = await _pipelineForTest(
    staffNoFlag,
    new URLSearchParams("type=fencing"),
    { includeStageMoney: true },
  );
  assertEquals(JSON.stringify(noFlag), JSON.stringify(before));

  // Flag, not staff.
  const notStaff = fakeClient(BOARD, { xero_invoices: INVOICES });
  const refused: any = await _pipelineForTest(
    notStaff,
    new URLSearchParams("type=fencing&stage_money=1"),
  );
  assertEquals(JSON.stringify(refused), JSON.stringify(before));
  assertEquals(
    notStaff.calls.find((c) => c.table === "xero_invoices")?.select,
    "job_id, status, invoice_type, reference",
  );

  // With the flag the cards themselves are untouched: only the block is added.
  const withFlag: any = await _pipelineForTest(
    fakeClient(BOARD, { xero_invoices: INVOICES }),
    new URLSearchParams("type=fencing&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals(JSON.stringify(withFlag.columns), JSON.stringify(before.columns));
  assertEquals(withFlag.total, before.total);
});

Deno.test("pipeline: stage money is never added to the Repairs board or the Dispatch list", async () => {
  const dispatch: any = await _pipelineForTest(
    fakeClient(BOARD, { xero_invoices: INVOICES }),
    new URLSearchParams("dispatch=1&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals("stage_money" in dispatch, false);
  const repairs: any = await _pipelineForTest(
    fakeClient(BOARD, { xero_invoices: INVOICES }),
    new URLSearchParams("type=repair&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals("stage_money" in repairs, false);
});

Deno.test("pipeline: a failed invoice read says so and never shows $0 received", async () => {
  const result: any = await _pipelineForTest(
    fakeClient(BOARD, { xero_invoices: INVOICES }, { fail: "xero_invoices" }),
    new URLSearchParams("type=fencing&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals(result.stage_money.status, "failed");
  assertEquals(result.stage_money.columns.awaiting_supplier, {
    jobs: 3,
    priced_jobs: 3,
    value_inc: 8700,
    invoiced_inc: null,
    paid_inc: null,
    left_to_invoice_inc: null,
  });
  assert(result.enrichment_errors.includes("pipeline.xero_invoices"));
});

Deno.test("pipeline: an empty board still answers the block", async () => {
  const result: any = await _pipelineForTest(
    fakeClient([]),
    new URLSearchParams("type=fencing&stage_money=1"),
    { includeStageMoney: true },
  );
  assertEquals(result.total, 0);
  assertEquals(result.stage_money.status, "ok");
  assertEquals(result.stage_money.columns.awaiting_supplier.jobs, 0);
  assertEquals(result.stage_money.columns.awaiting_supplier.value_inc, 0);
});

Deno.test("pipeline: a read that stopped at its row limit says the figures may be short", async () => {
  const result: any = await _pipelineForTest(
    fakeClient(BOARD, { xero_invoices: INVOICES }),
    new URLSearchParams(`type=fencing&stage_money=1&limit=${BOARD.length}`),
    { includeStageMoney: true },
  );
  assertEquals(result.stage_money.complete, false);
});

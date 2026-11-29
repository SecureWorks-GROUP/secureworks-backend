// deno-lint-ignore-file no-import-prefix no-explicit-any
// Trade app three-tier access model (Captain ruling 2026-08-17):
//
//   1. Office (admin / owner / ops_manager)   everything, everywhere.
//   2. Division manager (users.managed_verticals contains the job's vertical)
//                                              everything on that trade's jobs,
//                                              quote included, allocation rights.
//   3. Allocated trade (job_assignments row, is_lead TRUE OR FALSE — no
//      difference)                             everything on the job EXCEPT
//                                              quote MONEY. TRD-4 keeps quote
//                                              writing + quote numbers.
//
// One predicate carries the decision (resolveTradeJobAccessTier); one rule
// carries the quote fence (tradeQuoteVisibleForTier). This suite proves both
// directions for every tier — granted AND refused — and drives the REAL
// trade_job_detail / trade_labour_budget handlers so a helper that is correct
// but unwired cannot pass.

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  _getServiceReportForTest,
  _myJobsPersonalRecencyFilter,
  _resolveManagerVisibility,
  _scopeCalendarPayloadToVerticals,
  _submitServiceReportForTest,
  _tradeDocumentsForAllocatedTrade,
  _tradeJobDetailForTest,
  _tradeQuoteExtractForTest,
  _tradeCompleteMyJobForTest,
  _tradeLogMyJobHoursForTest,
  _myMoneyForTest,
  _completeMyWorkOrdersForInvoiceForTest,
  _presentTradeInvoiceSafeForTest,
  _pickHoursAssignmentForTest,
  _tradeWaiveNeighbourSignoffForTest,
  _tradeLabourBudgetForTest,
  _tradeScopeSummary,
  ApiError,
  projectTradePurchaseOrders,
  assertAllocatedTradeQuotePackProjection,
  projectAllocatedTradeQuotePacks,
  redactTradeQuotePackMoney,
  redactTradeScopeQuote,
  redactTradeWorkOrderScopeItems,
  redactTradeWorkOrdersForAllocated,
  sanitizeTradeAllocatedJobNotes,
  tradeLabourCostVisibleForTier,
  resolveTradeJobAccessTier,
  TRADE_JOB_SERVICE_REPORT_COLUMNS,
  TRADE_PRICED_WORK_ORDER_DOCUMENT_TYPES,
  TRADE_QUOTE_DOCUMENT_TYPES,
  tradeIsDesignatedLead,
  tradeJobAccessRefusal,
  tradeLeadJobIds,
  tradeQuoteVisibleForTier,
  tradeViewerQuoteVisibleForJob,
} from "./index.ts";
import { packTradeQuote } from "../_shared/trade_quote_pack/pack_trade_quote.ts";

// ── Stub client ─────────────────────────────────────────────────────────────
// Same generic chainable stand-in the crew-visibility suite uses: accumulates
// predicates and resolves against in-memory tables, so the tests exercise the
// real query chains the handlers issue.

type Tables = Record<string, any[]>;

function makeClient(tables: Tables, recorded: any[] = []) {
  function builder(table: string) {
    const preds: Array<(r: any) => boolean> = [];
    const rec: any = { table, eq: {}, neq: {}, is: {} };
    recorded.push(rec);
    let limitN: number | null = null;
    let rangeN: [number,number] | null = null;
    let selectCols: string[] | null = null;
    const run = () => {
      let rows = (tables[table] || []).filter((r) => preds.every((p) => p(r)));
      if (limitN != null) rows = rows.slice(0, limitN);
      if (rangeN) rows = rows.slice(rangeN[0],rangeN[1]+1);
      // Honour a plain column projection (no embeds / wildcard) so a column the
      // handler does NOT select — pricing_json, say — cannot reach the payload
      // through the stub and hide a real leak or fake one.
      if (selectCols) {
        rows = rows.map((r) => {
          const out: any = {};
          for (const c of selectCols!) if (c in (r || {})) out[c] = r[c];
          return out;
        });
      }
      return { data: rows, error: null };
    };
    const api: any = {
      select: (cols?: string) => {
        const c = String(cols || "").trim();
        rec.select = c;
        selectCols = c && c !== "*" && !c.includes("(") && !c.includes(":")
          ? c.split(",").map((x) => x.trim()).filter(Boolean)
          : null;
        return api;
      },
      order: () => api,
      range: (start:number,end:number) => {rangeN=[start,end];return api;},
      limit: (n: number) => {
        limitN = n;
        return api;
      },
      eq: (c: string, v: any) => {
        rec.eq[c] = v;
        preds.push((r) => String((c === "is_ghost" ? r?.[c] ?? false : r?.[c]) ?? "") === String(v));
        return api;
      },
      neq: (c: string, v: any) => {
        rec.neq[c] = v;
        preds.push((r) => String(r?.[c] ?? "") !== String(v));
        return api;
      },
      in: (c: string, vals: any[]) => {
        preds.push((r) => vals.map(String).includes(String(r?.[c] ?? "")));
        return api;
      },
      is: (c: string, v: any) => {
        rec.is[c] = v;
        preds.push((r) => (r?.[c] ?? null) === v);
        return api;
      },
      not: () => api,
      // PostgREST or=(a.op.v,...): enough of the grammar for the self-added
      // contact filter the tier check carries (is.null, eq, neq).
      or: (expr: string) => {
        const terms = expr.split(",").map((t) => {
          const [c, op, ...rest] = t.split(".");
          const v = rest.join(".");
          if (op === "is" && v === "null") return (r: any) => (r?.[c] ?? null) === null;
          if (op === "eq") return (r: any) => String(r?.[c] ?? "") === v;
          if (op === "neq") return (r: any) => r?.[c] != null && String(r[c]) !== v;
          throw new Error(`fake or(): unsupported term ${t}`);
        });
        preds.push((r) => terms.some((f) => f(r)));
        return api;
      },
      single: () => {
        const { data } = run();
        return Promise.resolve({ data: data[0] ?? null, error: null });
      },
      maybeSingle: () => {
        const { data } = run();
        return Promise.resolve({ data: data[0] ?? null, error: null });
      },
      then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
      insert: (row: any) => {
        const rec = { id: row?.id || `${table}-${(tables[table] || []).length + 1}`, ...row };
        (tables[table] ||= []).push(rec);
        const inserted = { data: rec, error: null };
        const chain: any = {
          select: () => chain,
          single: () => Promise.resolve(inserted),
          maybeSingle: () => Promise.resolve(inserted),
          then: (res: any, rej: any) => Promise.resolve(inserted).then(res, rej),
        };
        return chain;
      },
      update: (row: any) => {
        // PostgREST applies every filter regardless of call order, so the
        // match is resolved lazily at the terminal (after any trailing .eq()).
        let applied: any = null;
        const apply = () => {
          if (applied) return applied;
          const matched = (tables[table] || []).filter((r) => preds.every((p) => p(r)));
          for (const r of matched) Object.assign(r, row);
          applied = { data: matched[0] ?? null, error: null };
          return applied;
        };
        const chain: any = {
          select: () => chain,
          eq: (c: string, v: any) => { api.eq(c, v); return chain; },
          single: () => Promise.resolve(apply()),
          maybeSingle: () => Promise.resolve(apply()),
          then: (res: any, rej: any) => Promise.resolve(apply()).then(res, rej),
        };
        return chain;
      },
    };
    return api;
  }
  return {
    from: (t: string) => builder(t),
    storage: {
      createBucket: async () => ({}),
      from(bucket: string) {
        return {
          upload: async () => ({ error: null }),
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://storage.test/${bucket}/${path}` },
          }),
        };
      },
    },
  };
}

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const JOB_FENCE = "job-fence";
const JOB_PATIO = "job-patio";
const JOB_MS = "job-ms";
const JOB_FENCE_B = "job-fence-b";
const HENRY = "u-henry"; // fencing division manager, not on any crew
const LEAD = "u-lead"; // allocated, is_lead=true
const CREW = "u-crew"; // allocated, is_lead=false
const STRANGER = "u-stranger"; // no vertical, no allocation
const OFFICE = "u-ops"; // ops_manager

// The quote as the scoping tools actually write it into jobs.scope_json.
const QUOTE_SCOPE = {
  tool: "patio",
  config: { totalMetres: 42, colour: "Monument", margin: 12 /* structural key on a config, still stripped by name */ },
  client: { notes: "Gate on the left" },
  pricing: {
    addonRows: [{ desc: "Extra post", sell: 250 }],
    extrasRows: [{ desc: "Skip bin", sell: 350 }],
    labour: { trades: 2, days: 3, dayRate: 400, sell: 3200 },
  },
    notes: {
    pricingNotes: "Priced at 35% margin",
    noteQuote: "Quote note text",
    noteWorkOrder: "Use 90x90 posts",
    noteInternal: "Client is a repeat customer. Do not mention $9,999",
  },
  _pricing_json: { totalExGST: 8000, totalIncGST: 8800, marginPct: 35 },
  patios: [{
    options: [{
      label: "Standard",
      pricing: { labour: { days: 2, dayRate: 400, sell: 1600 } },
      _pricing_json: { totalIncGST: 6600 },
    }],
  }],
  // Real production keys from the scope_json audit in
  // _shared/release_packet/adapters/LOOP2_DRYRUN_REPORT.md §2: fencing writes
  // job.pricePerMetre (x runs[].length = the quoted total), patio writes a
  // top-level job_costs.
  job_costs: { labour: 2400, materials: 3100, total: 5500 },
  job: {
    _pricing_json: { totalExGST: 5000 },
    pricePerMetre: 125,
    runs: [{ length: 10 }],
    siteNotes: "Park on the verge. Extra $9,999",
    supplierNotes: "Call before arrival. Charge 1,200 ex GST",
    quote: {
      quote_number: "Q-NARR",
      description: "Supply and install Monument fencing with a gate on the left.",
      materials: [{ name: "90x90 posts", qty: 12, unit_price: 45, total: 540 }],
      lineTotalEx: 540,
      gstAmount: 54,
      quotedTotal: 594,
    },
  },
};

function stampFrozenSentQuote(doc: any, sentAt = "2026-09-01T00:00:00Z") {
  doc.sent_at = sentAt;
  doc.trade_pack_json = packTradeQuote({
    quote_number: doc.quote_number,
    job_document_id: doc.id,
    sent_at: sentAt,
    job_type: "fencing",
    scope_json: structuredClone(QUOTE_SCOPE),
    pricing_json: { payment_terms: "50% deposit + 50% on completion", valid_days: 30 },
    source: "frozen",
  });
  return doc;
}

function seed(): Tables {
  return {
    jobs: [
      {
        id: JOB_FENCE,
        org_id: ORG_A,
        type: "fencing",
        status: "scheduled",
        job_number: "SWF-26091",
        client_name: "Client One",
        site_address: "1 Fence St",
        site_suburb: "Midland",
        scope_json: structuredClone(QUOTE_SCOPE),
        pricing_json: { labourTotal: 3200, total: 8800 },
        notes: "Park on the verge. Extra $9,999. Charge 1,200 excluding GST. Client approved $9,999 excluding GST.",
        metadata: { builder_po_number: "PO-1" },
      },
      {
        id: JOB_PATIO,
        org_id: ORG_A,
        type: "patio",
        status: "scheduled",
        job_number: "SWP-26100",
        scope_json: structuredClone(QUOTE_SCOPE),
      },
      {
        id: JOB_MS,
        org_id: ORG_A,
        type: "makesafe",
        status: "in_progress",
        job_number: "SWMS-26900",
        scope_json: {},
      },
      {
        id: JOB_FENCE_B,
        org_id: ORG_B,
        type: "fencing",
        status: "scheduled",
        job_number: "SWF-99001",
        scope_json: structuredClone(QUOTE_SCOPE),
      },
    ],
    // Lead and crew are both allocated to the fencing job. Henry is on none.
    // Every row carries the WORTHLESS default role so a role-based lead read
    // would wrongly call the crew member a lead too.
    job_assignments: [
      { id: "a-lead", job_id: JOB_FENCE, user_id: LEAD, status: "scheduled", is_lead: true, role: "lead_installer" },
      { id: "a-crew", job_id: JOB_FENCE, user_id: CREW, status: "scheduled", is_lead: false, role: "lead_installer" },
      { id: "a-crew-patio", job_id: JOB_PATIO, user_id: CREW, status: "scheduled", is_lead: false, role: "lead_installer" },
      { id: "a-crew-b", job_id: JOB_FENCE_B, user_id: CREW, status: "scheduled", is_lead: false, role: "lead_installer" },
    ],
    job_documents: [
      { id: "d-wo", job_id: JOB_FENCE, type: "work_order", visible_to_trades: true, file_name: "wo.pdf" },
      { id: "d-supplier-wo", job_id: JOB_FENCE, type: "supplier_work_order", visible_to_trades: true, file_name: "swo.pdf" },
      // ops flagged this QUOTE visible — the flag must not be enough.
      { id: "d-quote-vis", job_id: JOB_FENCE, type: "quote", visible_to_trades: true, file_name: "quote.pdf", quote_number: "Q-1" },
      { id: "d-quote-hid", job_id: JOB_FENCE, type: "quote", visible_to_trades: false, file_name: "quote-v2.pdf", quote_number: "Q-2" },
      { id: "d-invoice", job_id: JOB_FENCE, type: "invoice", visible_to_trades: true, file_name: "inv.pdf" },
      { id: "d-supplier-quote", job_id: JOB_FENCE, type: "supplier_quote", visible_to_trades: true, file_name: "sq.pdf" },
      { id: "d-internal", job_id: JOB_FENCE, type: "general", visible_to_trades: false, file_name: "internal.pdf" },
    ],
    job_media: [],
    job_events: [],
    job_service_reports: [],
    work_orders: [{
      id: "wo-1",
      job_id: JOB_FENCE,
      wo_number: "WO-1",
      scope_items: [{
        description: "Install fence Total $850",
        name: "Fence run $850",
        label: "Front run $850",
        title: "WO line $850",
        instructions: "Use 90x90 posts. Charge $850 extra.",
        notes: "Priced $850 — hide from trade",
        text: "Line text $850",
        quantity: 10,
        unit: "m",
        rate: 85,
        unit_price: 85,
        total: 850,
        unitPriceEx: 77,
        lineTotalEx: 777,
        gstAmount: 7.7,
        quotedTotal: 784,
        cost: 12,
        pricing: { amount: 99 },
      }],
      special_instructions: "Park on the verge. Charge $9,999 extra.",
      status: "sent",
    }],
    purchase_orders: [{ id: "po-1", job_id: JOB_FENCE, status: "sent", total: 1000, line_items: [{ description: "Labour install", quantity: 2, unit_price: 300 }] }],
    makesafe_job_details: [],
    makesafe_roof_report_drafts: [],
    trade_rates: [],
    users: [],
  };
}

const viewer = (
  id: string,
  role: string,
  managedVerticals: string[] = [],
  seeEverything = false,
) => ({
  id,
  email: `${id}@example.test`,
  orgId: ORG_A,
  role,
  managedVerticals,
  seeEverything,
});

const office = (seeEverything: boolean) =>
  _resolveManagerVisibility({ role: "irrelevant", managedVerticals: [], seeEverything }).isDispatcher;

async function detail(t: Tables, v: ReturnType<typeof viewer>) {
  const isOffice = office(v.seeEverything);
  return await _tradeJobDetailForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_FENCE }),
    v as any,
    isOffice,
  );
}

// ── The predicate itself ─────────────────────────────────────────────────────

// Captain ruling 2026-09-24: Trade App office tier comes from the explicit
// see-everything flag (users.trade_sees_all_jobs), never from role alone —
// admin/owner/ops_manager is the Ops Dashboard staff-role set and is
// unchanged there, but it no longer implies Trade App "office" by itself.
Deno.test("tier: office (admin / owner / ops_manager) role ALONE no longer grants office — the see-everything flag is required", async () => {
  for (const role of ["admin", "owner", "ops_manager"]) {
    const isOffice = _resolveManagerVisibility({ role, managedVerticals: [] }).isDispatcher;
    assertEquals(isOffice, false, role);
    const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, OFFICE, {
      isOffice,
      access: { orgId: ORG_A, managedVerticals: [] },
    });
    assertEquals(d.tier, "none", role);
    assertEquals(d.quoteVisible, false, role);
  }
});

Deno.test("tier: see-everything (Shaun/Marnin/Jan/Esther) is office everywhere and sees the quote, regardless of role", async () => {
  for (const role of ["admin", "owner", "ops_manager", "crew", "lead_installer"]) {
    const isOffice = _resolveManagerVisibility({
      role,
      managedVerticals: [],
      seeEverything: true,
    }).isDispatcher;
    assertEquals(isOffice, true, role);
    const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, OFFICE, {
      isOffice,
      access: { orgId: ORG_A, managedVerticals: [] },
    });
    assertEquals(d.tier, "office", role);
    assertEquals(d.quoteVisible, true, role);
  }
});

Deno.test("tier: a fencing division manager is division_manager on a fencing job they are NOT allocated to, and sees the quote", async () => {
  const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, HENRY, {
    access: { orgId: ORG_A, managedVerticals: ["fencing"] },
  });
  assertEquals(d.tier, "division_manager");
  assertEquals(d.reason, "vertical_manager");
  assertEquals(d.quoteVisible, true);
});

Deno.test("tier: a manager who is ALSO on the crew keeps the manager tier (Henry sees the quote on his own jobs)", async () => {
  const t = seed();
  t.job_assignments.push({ id: "a-henry", job_id: JOB_FENCE, user_id: HENRY, status: "scheduled", is_lead: false, role: "lead_installer" });
  const d = await resolveTradeJobAccessTier(makeClient(t), JOB_FENCE, HENRY, {
    access: { orgId: ORG_A, managedVerticals: ["fencing"] },
  });
  assertEquals(d.tier, "division_manager");
});

Deno.test("tier: a fencing division manager is REFUSED on a patio job (another trade) — none", async () => {
  const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_PATIO, HENRY, {
    access: { orgId: ORG_A, managedVerticals: ["fencing"] },
  });
  assertEquals(d.tier, "none");
  assertEquals(d.reason, "not_assigned");
  assert(tradeJobAccessRefusal(d) instanceof Error);
});

Deno.test("tier: lead (is_lead=true) and crew (is_lead=false) BOTH resolve to allocated — no difference — and neither sees the quote", async () => {
  const lead = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, LEAD, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  const crew = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, CREW, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(lead.tier, "allocated");
  assertEquals(crew.tier, "allocated");
  assertEquals(lead.quoteVisible, false);
  assertEquals(crew.quoteVisible, false);
  assertEquals({ tier: lead.tier, quoteVisible: lead.quoteVisible, reason: lead.reason },
    { tier: crew.tier, quoteVisible: crew.quoteVisible, reason: crew.reason });
});

Deno.test("tier: a trade with no managed vertical and no allocation is refused — none", async () => {
  const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE, STRANGER, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(d.tier, "none");
  assertEquals(d.reason, "not_assigned");
  assertEquals(tradeJobAccessRefusal(d)?.message, "You are not assigned to this job");
});

Deno.test("tier: another tenant is refused first, even for a manager of that vertical or an allocated crew row", async () => {
  const mgr = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE_B, HENRY, {
    access: { orgId: ORG_A, managedVerticals: ["fencing"] },
  });
  assertEquals(mgr.tier, "none");
  assertEquals(mgr.reason, "tenant_mismatch");
  const crew = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE_B, CREW, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(crew.tier, "none");
  assertEquals(crew.reason, "tenant_mismatch");
  const foreignRefusal = tradeJobAccessRefusal(crew);
  assert(foreignRefusal instanceof ApiError);
  assertEquals(foreignRefusal.message, "Job not found");
  assertEquals(foreignRefusal.status, 404);
  assertEquals(foreignRefusal.body, { error: "Job not found", code: "job_not_found" });
});

Deno.test("tier: missing and tenant-mismatched jobs share the same generic 404", async () => {
  const missing = await resolveTradeJobAccessTier(makeClient(seed()), "job-missing", CREW, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  const foreign = await resolveTradeJobAccessTier(makeClient(seed()), JOB_FENCE_B, CREW, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(missing.tier, "none");
  assertEquals(foreign.tier, "none");
  assertEquals(missing.reason, foreign.reason);
  assertEquals(missing.job, null);
  assertEquals(foreign.job, null);
  const missingRefusal = tradeJobAccessRefusal(missing);
  const foreignRefusal = tradeJobAccessRefusal(foreign);
  assertEquals(missingRefusal?.message, foreignRefusal?.message);
  assertEquals(missingRefusal instanceof ApiError, true);
  assertEquals(foreignRefusal instanceof ApiError, true);
  assertEquals((missingRefusal as ApiError).status, 404);
  assertEquals((foreignRefusal as ApiError).status, 404);
});

// makesafe_open RETIRED 2026-09-24 (Captain ruling: "only hugo/ whoever
// that's allocated a make safe from now on"). An unallocated trade with no
// see-everything or make-safe category-manager standing is now refused
// exactly like on any other vertical — the report door is gone.
Deno.test("tier: the retired MakeSafe field-report exception now refuses an unallocated trade, same as any other vertical", async () => {
  const d = await resolveTradeJobAccessTier(makeClient(seed()), JOB_MS, STRANGER, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(d.tier, "none");
  assertEquals(d.quoteVisible, false);
  assertEquals(d.reason, "not_assigned");
});

Deno.test("tier: the predicate never reads job_assignments.role", async () => {
  const recorded: any[] = [];
  await resolveTradeJobAccessTier(makeClient(seed(), recorded), JOB_FENCE, CREW, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  const assignmentReads = recorded.filter((r) => r.table === "job_assignments");
  assert(assignmentReads.length > 0);
  for (const r of assignmentReads) {
    assertEquals("role" in r.eq, false);
    assertEquals("is_lead" in r.eq, false, "is_lead is display only, never a tier input");
  }
});

Deno.test("quote rule: exactly office and division_manager see the quote", () => {
  assertEquals(tradeQuoteVisibleForTier("office"), true);
  assertEquals(tradeQuoteVisibleForTier("division_manager"), true);
  assertEquals(tradeQuoteVisibleForTier("allocated"), false);
  assertEquals(tradeQuoteVisibleForTier("makesafe_open"), false);
  assertEquals(tradeQuoteVisibleForTier("none"), false);
});

Deno.test("list quote fence: office everywhere; manager only in-vertical; crew never", () => {
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "patio" }, { isOffice: true, managedVerticals: [] }),
    true,
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "fencing" }, { isOffice: false, managedVerticals: ["fencing"] }),
    true,
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "patio" }, { isOffice: false, managedVerticals: ["fencing"] }),
    false,
    "a fencing manager's open-pool permission must not quote-unlock a patio card",
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "makesafe" }, { isOffice: false, managedVerticals: ["fencing"] }),
    false,
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "makesafe" }, { isOffice: false, managedVerticals: ["makesafe"] }),
    true,
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob({ type: "fencing" }, { isOffice: false, managedVerticals: [] }),
    false,
  );
  assertEquals(
    tradeViewerQuoteVisibleForJob(
      { type: "insurance", job_number: "SWMS-261199" },
      { isOffice: false, managedVerticals: ["makesafe"] },
    ),
    true,
    "SWMS- identity is the makesafe vertical",
  );
});

// ── trade_job_detail: the real payload, per tier ─────────────────────────────

function quoteLeakProbe(payload: any): string[] {
  const leaks: string[] = [];
  const clone = payload && typeof payload === "object" ? structuredClone(payload) : payload;
  if (clone && Array.isArray(clone.quote_packs)) {
    for (const pack of clone.quote_packs) {
      if (pack && typeof pack === "object") delete pack.quote_number;
    }
  }
  const text = JSON.stringify(clone);
  for (
    const needle of [
      "_pricing_json",
      "totalIncGST",
      "totalExGST",
      "marginPct",
      "pricingNotes",
      "\"sell\"",
      "dayRate",
      "Q-2",
      "quote.pdf",
      "inv.pdf",
      "8800",
      "8000",
      // Audited production money keys (LOOP2_DRYRUN_REPORT.md §2).
      "pricePerMetre",
      "job_costs",
      "5500",
      "540",
      "850",
      "lineTotalEx",
      "gstAmount",
      "quotedTotal",
      "594",
      "unitPriceEx",
      "777",
      "784",
      "wo.pdf",
      "swo.pdf",
    ]
  ) {
    if (text.includes(needle)) leaks.push(needle);
  }
  return leaks;
}

Deno.test("trade_job_detail: the LEAD gets the job, work order, PO, docs — and no quote by any route", async () => {
  const p = await detail(seed(), viewer(LEAD, "lead_installer"));
  assertEquals(p.access_tier, "allocated");
  assertEquals(p.quote_visible, false);
  assertEquals(p.job.id, JOB_FENCE);
  assertEquals(p.workOrders.length, 1);
  assertEquals(p.purchaseOrders.length, 1);
  assertEquals(p.quote_packs || [], [], "unsent quotes do not become a trade pack");
  assertEquals(p.quote_extracts || [], [], "unsent quotes do not mint an extract pointer");
  assertEquals(quoteLeakProbe(p), [], "no sell price, rate, or quote PDF in the allocated payload");
  // Documents: flagged-visible non-quote, non-priced-WO docs only. The
  // visible-flagged QUOTE, client INVOICE, and full priced work-order PDFs
  // are gone; the supplier quote (a supplier's price to us) stays. Quote
  // numbers on remaining rows are kept. JSON workOrders stay allowlisted.
  assertEquals(p.documents.map((d: any) => d.id).sort(), ["d-supplier-quote"]);
  assertEquals(p.workOrderDocuments, []);
  // Labour headcount/days survive; dayRate is a price and is stripped.
  assertEquals(p.job.scope_json.pricing, { labour: { trades: 2, days: 3 } });
  assertEquals(p.job.scope_json.notes, {
    noteQuote: "Quote note text",
    noteWorkOrder: "Use 90x90 posts",
    noteInternal: "Client is a repeat customer. Do not mention",
  });
  assertEquals(p.job.notes, null);
  assertEquals(p.job.scope_json.job.siteNotes, "Park on the verge. Extra");
  assertEquals(p.job.scope_json.job.supplierNotes, undefined);
  assertEquals(p.job.scope_json.config.totalMetres, 42);
  assertEquals(p.job.scope_json.job.quote, {
    quote_number: "Q-NARR",
    description: "Supply and install Monument fencing with a gate on the left.",
    materials: [{ name: "90x90 posts", qty: 12 }],
  });
  assertEquals(p.workOrders[0].scope_items, [{
    name: "Fence run",
    label: "Front run",
    title: "WO line",
    text: "Line text",
    quantity: 10,
    unit: "m",
  }]);
  assertEquals(p.workOrders[0].special_instructions, undefined);
  assertEquals(p.workOrder.scope_items[0].rate, undefined);
  assertEquals(p.workOrder.scope_items[0].total, undefined);
  assertEquals(p.workOrder.scope_items[0].unit_price, undefined);
});

Deno.test("trade_job_detail: allocated trade sees sent quote packs by number, never the PDF or sell", async () => {
  const t = seed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  vis.sent_at = "2026-09-01T00:00:00Z";
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.access_tier, "allocated");
  assertEquals(p.quote_visible, false);
  assertEquals(p.quote_packs.length, 1);
  assertEquals(p.quote_packs[0].quote_number, "Q-1");
  assertEquals(p.quote_packs[0].status, "sent");
  // Legacy sent quote on an ACTIVE job (status scheduled): frozen on this
  // first trade read (Captain 2026-09-08), so the extract exists from now on.
  assertEquals(p.quote_packs[0].source, "frozen");
  assert(typeof p.quote_packs[0].frozen_late_at === "string");
  assert(Array.isArray(vis.trade_pack_json?.items), "late freeze wrote trade_pack_json on the sent doc");
  assertEquals(vis.trade_pack_json.source, "frozen");
  assertEquals(vis.trade_pack_json.frozen_late_at, p.quote_packs[0].frozen_late_at);
  const install = (p.quote_packs[0].items || []).find((i: any) => i.kind === "install_m");
  assertEquals(install?.quantity, 10);
  assertEquals(install?.unit_price, undefined, "allocated trades never see installer or sell rates");
  assertEquals(install?.line_total, undefined);
  assertEquals("unit_price" in (install || {}), false);
  assertEquals("line_total" in (install || {}), false);
  assertEquals(p.documents.map((d: any) => d.id).sort(), ["d-supplier-quote"]);
  assertEquals(p.workOrderDocuments, []);
  assertEquals(p.quote_extracts.length, 1, "late-frozen sent quote mints the extract pointer in the same read");
  assertEquals(p.quote_extracts[0].quote_number, "Q-1");
  assertAllocatedTradeQuotePackProjection(p.quote_packs[0]);
  assertEquals("pricing_json" in (p.job || {}), false, "live pricing_json must not ride the trade payload");
  assertEquals(JSON.stringify(p.documents).includes("quote.pdf"), false);
  assertEquals(JSON.stringify(p.quote_extracts).includes("quote.pdf"), false);
  assertEquals(quoteLeakProbe(p), [], "quote number on the pack is allowed; sell, rates and PDF are not");
});

Deno.test("trade_job_detail: allocated extract pointer requires a frozen pack plus client send", async () => {
  const t = seed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  stampFrozenSentQuote(vis);
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.quote_extracts, [{
    type: "trade_quote_extract",
    label: "Quote extract",
    action: "trade_quote_extract",
    job_document_id: "d-quote-vis",
    quote_number: "Q-1",
    status: "sent",
    sent_at: "2026-09-01T00:00:00Z",
    filename: "SWF-26091-Q-1-trade-extract.html",
  }]);
  assertEquals(p.quote_packs[0].source, "frozen");
  assertEquals(JSON.stringify(p.quote_extracts).includes("quote.pdf"), false);
  assertEquals(quoteLeakProbe(p), [], "extract pointer is price-free");
});

Deno.test("trade_quote_extract: allocated trade gets printable HTML with no money", async () => {
  const t = seed();
  stampFrozenSentQuote(t.job_documents.find((d: any) => d.id === "d-quote-vis"));
  const htmlRes = await _tradeQuoteExtractForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_FENCE, format: "html" }),
    {},
    viewer(LEAD, "lead_installer"),
    false,
  );
  assertEquals(htmlRes.status, 200);
  assertEquals(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await htmlRes.text();
  assert(html.includes("Client One"));
  assert(html.includes("Midland"));
  assert(html.includes("50% deposit + 50% on completion"));
  assertEquals(html.includes("$"), false);
  assertEquals(html.includes("8800"), false);
  assertEquals(html.includes("quote.pdf"), false);
  assertEquals(html.toLowerCase().includes("gst"), false);

  const jsonRes = await _tradeQuoteExtractForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_FENCE, document_id: "d-quote-vis" }),
    {},
    viewer(LEAD, "lead_installer"),
    false,
  );
  const body = await jsonRes.json();
  assertEquals(body.schema, "secureworks.trade-quote-extract/v1");
  assertEquals(body.type, "trade_quote_extract");
  assertEquals(body.filename, "SWF-26091-Q-1-trade-extract.html");
  assertEquals(body.extract.customer.name, "Client One");
  assertEquals(JSON.stringify(body.extract).includes("$"), false);
  assertEquals(JSON.stringify(body.extract).includes("unit_price"), false);
  assertEquals(JSON.stringify(body.extract).includes("line_total"), false);
});

Deno.test("trade_quote_extract: sent quote without a frozen pack is 404", async () => {
  const t = seed();
  t.job_documents.find((d: any) => d.id === "d-quote-vis").sent_at = "2026-09-01T00:00:00Z";
  await assertRejects(
    () =>
      _tradeQuoteExtractForTest(
        makeClient(t),
        new URLSearchParams({ jobId: JOB_FENCE }),
        {},
        viewer(LEAD, "lead_installer"),
        false,
      ),
    ApiError,
    "No sent quote extract for this job",
  );
});

Deno.test("trade_quote_extract: frozen pack without client send is 404", async () => {
  const t = seed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  stampFrozenSentQuote(vis);
  vis.sent_at = null;
  vis.accepted_at = null;
  await assertRejects(
    () =>
      _tradeQuoteExtractForTest(
        makeClient(t),
        new URLSearchParams({ jobId: JOB_FENCE }),
        {},
        viewer(LEAD, "lead_installer"),
        false,
      ),
    ApiError,
    "No sent quote extract for this job",
  );
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.quote_packs || [], [], "unsent frozen pack is not a trade pack");
  assertEquals(p.quote_extracts || [], [], "unsent frozen pack is not an extract");
});

Deno.test("trade_job_detail: pre-send sent_to_client=false stays unpublished even with sent_at", async () => {
  const t = seed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  vis.sent_at = "2026-09-01T00:00:00Z";
  vis.sent_to_client = false;
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.quote_packs || [], [], "pre-send quote rows are not trade packs");
  assertEquals(p.quote_extracts || [], [], "pre-send quote rows are not extracts");
});

Deno.test("trade_job_detail: in-flight send claim is not quote-pack publication", async () => {
  const t = seed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  vis.send_claimed_at = "2026-09-06T00:00:00Z";
  vis.sent_to_client = false;
  vis.sent_at = null;
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.quote_packs || [], [], "in-flight /send claim is not a trade pack");
  assertEquals(p.quote_extracts || [], [], "in-flight /send claim is not an extract");
});

Deno.test("redactTradeQuotePackMoney fail-closes ad-hoc percent payment language", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    customer: { name: "50% upfront client" },
    terms: { payment_terms: "balance due", valid_days: 30 },
    items: [{ kind: "install_m", description: "Pay 40 percent now", quantity: 10, unit: "m" }],
  }]);
  assertEquals(out[0].customer?.name, null);
  assertEquals(out[0].terms?.payment_terms, null);
  assertEquals(out[0].items[0].description, null);
  assertAllocatedTradeQuotePackProjection(out[0]);
  const sealed = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    terms: { payment_terms: "50% deposit + 50% on completion", valid_days: 30 },
    items: [{ kind: "install_m", description: "Install 10m", quantity: 10, unit: "m" }],
  }]);
  assertEquals(sealed[0].terms?.payment_terms, "50% deposit + 50% on completion");
  assertEquals(sealed[0].items[0].description, "Install 10m");
  assertAllocatedTradeQuotePackProjection(sealed[0]);
  const leftover = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    customer: { name: "Payment in dollars", site_address: "paid in bucks" },
    terms: { payment_terms: "50% deposit + 50% on completion", valid_days: 30 },
    summary: "Payment 50 leftover",
    items: [{ kind: "info", description: "Pay on site", quantity: 1, unit: "ea" }],
  }]);
  assertEquals(leftover[0].customer?.name, null);
  assertEquals(leftover[0].customer?.site_address, null);
  assertEquals(leftover[0].summary, null);
  assertEquals(leftover[0].items[0].description, null);
  assertEquals(leftover[0].terms?.payment_terms, "50% deposit + 50% on completion");
  assertAllocatedTradeQuotePackProjection(leftover[0]);
  const generic = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    summary: "Price review / cost estimate / USD pricing",
    items: [
      { kind: "info", description: "Deposit required", quantity: 1, unit: "dollars" },
      { kind: "info", description: "fee schedule", quantity: 1, unit: "bucks" },
      { kind: "info", description: "GST exclusive", quantity: 1, unit: "USD" },
      { kind: "info", description: "Rear posts", quantity: 4, unit: "AUD" },
      { kind: "info", description: "Side sheets", quantity: 2, unit: "GST" },
      { kind: "install_m", description: "Rear 19m", quantity: 19, unit: "m" },
    ],
  }]);
  assertEquals(generic[0].summary, null);
  assertEquals(generic[0].items[0].description, null);
  assertEquals(generic[0].items[0].unit, undefined);
  assertEquals(generic[0].items[1].description, null);
  assertEquals(generic[0].items[1].unit, undefined);
  assertEquals(generic[0].items[2].description, null);
  assertEquals(generic[0].items[2].unit, undefined);
  assertEquals(generic[0].items[3].description, "Rear posts");
  assertEquals(generic[0].items[3].unit, undefined);
  assertEquals(generic[0].items[4].description, "Side sheets");
  assertEquals(generic[0].items[4].unit, undefined);
  assertEquals(generic[0].items[5].description, "Rear 19m");
  assertEquals(generic[0].items[5].unit, "m");
  assertEquals(JSON.stringify(generic).includes("Price review"), false);
  assertEquals(JSON.stringify(generic).includes("cost estimate"), false);
  assertEquals(JSON.stringify(generic).includes("Deposit required"), false);
  assertEquals(JSON.stringify(generic).includes("dollars"), false);
  assertEquals(JSON.stringify(generic).includes("USD"), false);
  assertEquals(JSON.stringify(generic).includes("AUD"), false);
  assertEquals(JSON.stringify(generic).includes("GST"), false);
  assertAllocatedTradeQuotePackProjection(generic[0]);
});

Deno.test("projectAllocatedTradeQuotePacks redacts then fail-closes before emit", () => {
  const emitted = projectAllocatedTradeQuotePacks([{
    quote_number: "Q-1",
    summary: "Price review / cost estimate / USD pricing",
    items: [
      { kind: "info", description: "Deposit required", quantity: 1, unit: "dollars" },
      { kind: "install_m", description: "Rear 19m", quantity: 19, unit: "m" },
    ],
  }]);
  assertEquals(emitted[0].summary, null);
  assertEquals(emitted[0].items[0].description, null);
  assertEquals(emitted[0].items[0].unit, undefined);
  assertEquals(emitted[0].items[1].description, "Rear 19m");
  assertEquals(emitted[0].items[1].unit, "m");
  assertAllocatedTradeQuotePackProjection(emitted[0]);
});

Deno.test("trade_quote_extract: unsent quote is 404 and a stranger is refused", async () => {
  await assertRejects(
    () =>
      _tradeQuoteExtractForTest(
        makeClient(seed()),
        new URLSearchParams({ jobId: JOB_FENCE }),
        {},
        viewer(LEAD, "lead_installer"),
        false,
      ),
    ApiError,
    "No sent quote extract for this job",
  );
  await assertRejects(
    () =>
      _tradeQuoteExtractForTest(
        makeClient(seed()),
        new URLSearchParams({ jobId: JOB_FENCE }),
        {},
        viewer(STRANGER, "lead_installer"),
        false,
      ),
    ApiError,
    "Job not found",
  );
});

Deno.test("TRD6-22-002 trade_quote_extract hides same-tenant unassigned jobs as generic 404", async () => {
  const t = seed();
  const refuse = async (jobId: string, userId: string) => {
    try {
      await _tradeQuoteExtractForTest(
        makeClient(t),
        new URLSearchParams({ jobId }),
        {},
        viewer(userId, "lead_installer"),
        false,
      );
      throw new Error("expected extract access refusal");
    } catch (error) {
      assert(error instanceof ApiError);
      return error;
    }
  };
  const unassigned = await refuse(JOB_FENCE, STRANGER);
  const missing = await refuse("job-missing", LEAD);
  const foreign = await refuse(JOB_FENCE_B, LEAD);
  for (const error of [unassigned, missing, foreign]) {
    assertEquals(error.status, 404);
    assertEquals(error.message, "Job not found");
    assertEquals(error.body, { error: "Job not found", code: "job_not_found" });
  }
});

function extractJobsErrorClient(error: { message: string; code?: string }) {
  const client = makeClient(seed());
  const origFrom = client.from.bind(client);
  client.from = (t: string) => {
    const inner = origFrom(t);
    if (t !== "jobs") return inner;
    const origSelect = inner.select.bind(inner);
    inner.select = (cols?: string) => {
      const chain = origSelect(cols);
      chain.maybeSingle = () => Promise.resolve({ data: null, error });
      chain.single = () => Promise.resolve({ data: null, error });
      return chain;
    };
    return inner;
  };
  return client;
}

Deno.test("TRD6-30-003 trade_quote_extract maps thrown access refusals to the same generic 404", async () => {
  const refuse = async (client: ReturnType<typeof makeClient>) => {
    try {
      await _tradeQuoteExtractForTest(
        client,
        new URLSearchParams({ jobId: JOB_FENCE }),
        {},
        viewer(LEAD, "lead_installer"),
        false,
      );
      throw new Error("expected extract access refusal");
    } catch (error) {
      assert(error instanceof ApiError);
      return error;
    }
  };
  const assignment = await refuse(extractJobsErrorClient({
    message: "You are not assigned to this job",
  }));
  const missingRow = await refuse(extractJobsErrorClient({
    code: "PGRST116",
    message: "JSON object requested, multiple (or no) rows returned",
  }));
  for (const error of [assignment, missingRow]) {
    assertEquals(error.status, 404);
    assertEquals(error.message, "Job not found");
    assertEquals(error.body, { error: "Job not found", code: "job_not_found" });
  }
});

Deno.test("TRD6-30-003 trade_quote_extract keeps true job-read faults as server errors", async () => {
  try {
    await _tradeQuoteExtractForTest(
      extractJobsErrorClient({
        code: "42703",
        message: "column jobs.secret does not exist",
      }),
      new URLSearchParams({ jobId: JOB_FENCE }),
      {},
      viewer(LEAD, "lead_installer"),
      false,
    );
    throw new Error("expected extract server fault");
  } catch (error) {
    assert(error instanceof ApiError);
    assertEquals(error.status, 503);
    assertEquals(error.message, "Quote extract unavailable");
  }
});

Deno.test("trade_job_detail: the CREW member gets EXACTLY what the lead gets", async () => {
  const lead = await detail(seed(), viewer(LEAD, "crew"));
  const crew = await detail(seed(), viewer(CREW, "crew"));
  assertEquals(crew, lead);
});

Deno.test("trade_job_detail: allocated path money-sanitizes job event and media notes", async () => {
  const t = seed();
  t.job_events = [{
    id: "e-note",
    job_id: JOB_FENCE,
    event_type: "note",
    detail_json: {
      text: "Client approved $9,999 excluding GST",
      message: "Charge $9,999 extra",
      description: "Approved total 9,999 ex GST",
      body: "Fee 1,200 exclusive of GST",
      content: "Plus 80 +GST",
      amount: 9999,
      qty: 2,
    },
    created_at: "2026-09-01T00:00:00Z",
    users: { name: "Ops" },
  }];
  t.job_media = [{
    id: "p-note",
    job_id: JOB_FENCE,
    type: "photo",
    phase: "install",
    storage_url: "https://cdn.example.test/object/sign/media/1725234567/front.jpg",
    thumbnail_url: "https://cdn.example.test/thumbs/18400-front.jpg",
    po_id: "po-18400",
    created_at: "2026-09-01T00:00:00Z",
    attendance_cycle_id: "cycle-18400",
    cycle_attribution: { attendance_cycle_id: "cycle-18400", cycle_number: 1 },
    label: "Front run $9,999",
    notes: "Front run priced 1,200 exclusive of GST",
    amount: 9999,
  }];
  const allocated = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(allocated.notes[0].detail_json.text, "Client approved");
  assertEquals(allocated.notes[0].detail_json.message, undefined);
  assertEquals(allocated.notes[0].detail_json.description, undefined);
  assertEquals(allocated.notes[0].detail_json.body, undefined);
  assertEquals(allocated.notes[0].detail_json.content, "Plus");
  assertEquals(allocated.notes[0].detail_json.amount, undefined);
  assertEquals(allocated.notes[0].detail_json.qty, 2);
  assertEquals(allocated.media[0].label, "Front run");
  assertEquals(allocated.media[0].notes, undefined);
  assertEquals(allocated.media[0].id, "p-note");
  assertEquals(allocated.media[0].phase, "install");
  assertEquals(allocated.media[0].type, "photo");
  assertEquals(
    allocated.media[0].storage_url,
    "https://cdn.example.test/object/sign/media/1725234567/front.jpg",
  );
  assertEquals(allocated.media[0].thumbnail_url, "https://cdn.example.test/thumbs/18400-front.jpg");
  assertEquals(allocated.media[0].po_id, "po-18400");
  assertEquals(allocated.media[0].created_at, "2026-09-01T00:00:00Z");
  assertEquals(allocated.media[0].attendance_cycle_id, "cycle-18400");
  assertEquals(allocated.media[0].cycle_attribution, {
    attendance_cycle_id: "cycle-18400",
    cycle_number: 1,
  });
  assertEquals(allocated.media[0].amount, undefined);
  assertEquals(JSON.stringify(allocated.notes).includes("9999"), false);
  assertEquals(allocated.media[0].notes, undefined);
  const office = await detail(t, viewer(OFFICE, "ops_manager", [], true));
  assertEquals(office.notes[0].detail_json.text, "Client approved $9,999 excluding GST");
  assertEquals(office.notes[0].detail_json.message, "Charge $9,999 extra");
  assertEquals(office.notes[0].detail_json.amount, 9999);
  assertEquals(office.media[0].label, "Front run $9,999");
  assertEquals(office.media[0].notes, "Front run priced 1,200 exclusive of GST");
  assertEquals(
    office.media[0].storage_url,
    "https://cdn.example.test/object/sign/media/1725234567/front.jpg",
  );
});

// makesafe_open RETIRED 2026-09-24. An unallocated crew member with no
// see-everything or make-safe category-manager standing is now refused
// trade_job_detail outright on a make-safe job — there is no more open
// report door to prove redaction through, so this proves the refusal itself;
// the redaction assertions this test used to carry now live entirely on the
// `allocated` case in "trade_job_detail: allocated strips MakeSafe billing
// overlay" below.
Deno.test("trade_job_detail: an unallocated crew member is refused on a make-safe job (no more open report door)", async () => {
  const t = seed();
  t.job_documents.push({
    id: "d-ms-wo",
    job_id: JOB_MS,
    type: "work_order",
    visible_to_trades: true,
    file_name: "ms-wo.pdf",
  });
  t.work_orders.push({
    id: "wo-ms",
    job_id: JOB_MS,
    wo_number: "WO-MS",
    special_instructions: "Attend after hours. Charge $9,999 extra.",
    scope_items: [{ description: "Make safe $850", quantity: 1, unit: "lot", rate: 85 }],
    status: "sent",
  });
  await assertRejects(
    () =>
      _tradeJobDetailForTest(
        makeClient(t),
        new URLSearchParams({ jobId: JOB_MS }),
        viewer(STRANGER, "crew") as any,
        false,
      ),
    Error,
    "You are not assigned to this job",
  );
});

Deno.test("trade_job_detail: allocated strips MakeSafe billing overlay", async () => {
  const t = seed();
  t.jobs.find((j: any) => j.id === JOB_MS).notes = "Attend after hours.";
  t.makesafe_job_details = [{
    job_id: JOB_MS,
    requesting_company_slug: "mlb",
    requesting_company_name: "ML Builders",
    external_ref: "MLB-27000",
    substatus: "waiting_on_trade_report",
    attendance_cycle_id: "cycle-ms",
    cycle_number: 2,
    reattend_count: 1,
    invoice_notes: "Bill $9,999. Rate 85. Invoice INV-1240.",
    billing_rules: { rate: 85, amount: 9999, labour_hours: 3 },
    invoice_ready_at: "2026-09-01T00:00:00Z",
    special_instructions: "Use 90x90 posts. Charge 1200 extra.",
    safety_requirements: "Watch the GST registration. Total 9999.",
  }];
  t.job_assignments.push({
    id: "a-ms-lead",
    job_id: JOB_MS,
    user_id: LEAD,
    status: "scheduled",
    is_lead: true,
    role: "lead_installer",
  });
  const allocated = await _tradeJobDetailForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_MS }),
    viewer(LEAD, "lead_installer") as any,
    false,
  );
  // makesafe_open retired 2026-09-24: an unallocated stranger is refused
  // outright now, proven separately above — only the allocated tier's
  // redaction is exercised here.
  for (const p of [allocated]) {
    assertEquals(p.quote_visible, false);
    assertEquals(p.makesafe_details.invoice_notes, undefined);
    assertEquals(p.makesafe_details.billing_rules, undefined);
    assertEquals(p.makesafe_details.invoice_ready_at, undefined);
    assertEquals(p.makesafe_details.cycle_number, 2);
    assertEquals(p.makesafe_details.reattend_count, 1);
    assertEquals(p.makesafe_details.attendance_cycle_id, "cycle-ms");
    assertEquals(p.makesafe_details.external_ref, "MLB-27000");
    assertEquals(p.makesafe_details.special_instructions, undefined);
    assertEquals(p.makesafe_details.safety_requirements, undefined);
    assertEquals(JSON.stringify(p.makesafe_details).includes("9999"), false);
    assertEquals(JSON.stringify(p.makesafe_details).includes("INV-1240"), false);
    assertEquals(JSON.stringify(p.makesafe_details).includes("\"rate\""), false);
  }
  const officeP = await _tradeJobDetailForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_MS }),
    viewer(OFFICE, "ops_manager", [], true) as any,
    true,
  );
  assertEquals(officeP.quote_visible, true);
  assertEquals(officeP.makesafe_details.invoice_notes, "Bill $9,999. Rate 85. Invoice INV-1240.");
  assertEquals(officeP.makesafe_details.billing_rules, { rate: 85, amount: 9999, labour_hours: 3 });
  assertEquals(officeP.makesafe_details.invoice_ready_at, "2026-09-01T00:00:00Z");
  assertEquals(officeP.makesafe_details.special_instructions, "Use 90x90 posts. Charge 1200 extra.");
});

Deno.test("trade_job_detail: allocated service reports drop money and keep hours", async () => {
  const t = seed();
  t.job_service_reports = [{
    id: "sr-1",
    job_id: JOB_FENCE,
    status: "submitted",
    cycle_number: 1,
    attendance_cycle_id: "cycle-1",
    notes: "Installed rear run. Charge 1200 extra. Total 9999.",
    checklist_json: {
      labour_hours: 3,
      hours_per_trade: 3,
      rate: 85,
      amount: 9999,
      total: 255,
      materials: "Sheets $99",
      items: [{ label: "Pickets", quantity: 4, rate: 13.5 }],
    },
    billed_total: 9999,
    quoted_amount: 8800,
  }];
  const allocated = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(allocated.serviceReport.id, "sr-1");
  assertEquals(allocated.serviceReport.cycle_number, 1);
  assertEquals(allocated.serviceReport.notes, undefined);
  assertEquals(allocated.serviceReport.checklist_json.labour_hours, 3);
  assertEquals(allocated.serviceReport.checklist_json.hours_per_trade, 3);
  assertEquals(allocated.serviceReport.checklist_json.rate, undefined);
  assertEquals(allocated.serviceReport.checklist_json.amount, undefined);
  assertEquals(allocated.serviceReport.checklist_json.total, undefined);
  assertEquals(allocated.serviceReport.checklist_json.materials, "Sheets");
  assertEquals(allocated.serviceReport.checklist_json.items, [{ label: "Pickets", quantity: 4 }]);
  assertEquals(allocated.serviceReport.billed_total, undefined);
  assertEquals(allocated.serviceReport.quoted_amount, undefined);
  assertEquals(allocated.serviceReports[0].notes, allocated.serviceReport.notes);
  assertEquals(JSON.stringify(allocated.serviceReport).includes("9999"), false);
  assertEquals(JSON.stringify(allocated.serviceReports).includes("8800"), false);
  const officeP = await detail(t, viewer(OFFICE, "ops_manager", [], true));
  assertEquals(officeP.serviceReport.notes, "Installed rear run. Charge 1200 extra. Total 9999.");
  assertEquals(officeP.serviceReport.checklist_json.rate, 85);
  // billed_total / quoted_amount are not operational columns — the trade
  // path no longer select('*'), so they cannot fail open even for office.
  assertEquals(officeP.serviceReport.billed_total, undefined);
  assertEquals(officeP.serviceReport.quoted_amount, undefined);
});

Deno.test("trade_job_detail: service-report read projects operational columns, never '*'", async () => {
  const t = seed();
  t.job_service_reports = [{
    id: "sr-cols",
    job_id: JOB_FENCE,
    status: "submitted",
    notes: "On site",
  }];
  const recorded: any[] = [];
  await _tradeJobDetailForTest(
    makeClient(t, recorded),
    new URLSearchParams({ jobId: JOB_FENCE }),
    viewer(LEAD, "lead_installer") as any,
    false,
  );
  const reportReads = recorded.filter((r) => r.table === "job_service_reports");
  assertEquals(reportReads.length > 0, true);
  for (const r of reportReads) {
    assertEquals(r.select, TRADE_JOB_SERVICE_REPORT_COLUMNS);
    assertEquals(String(r.select || "").includes("*"), false);
  }
});

const MONEY_REPORT = {
  id: "sr-door",
  job_id: JOB_FENCE,
  status: "submitted",
  submitted_by: LEAD,
  cycle_number: 1,
  attendance_cycle_id: "cycle-1",
  notes: "Installed rear run. Charge 1200 extra. Total 9999.",
  checklist_json: {
    labour_hours: 3,
    hours_per_trade: 3,
    rate: 85,
    amount: 9999,
    total: 255,
    materials: "Sheets $99",
  },
  billed_total: 9999,
  quoted_amount: 8800,
};

Deno.test("get_service_report: allocated / makesafe_open never see money-bearing rows", async () => {
  const t = seed();
  t.job_service_reports = [{ ...MONEY_REPORT }];
  const recorded: any[] = [];
  const allocated = await _getServiceReportForTest(
    makeClient(t, recorded),
    new URLSearchParams({ jobId: JOB_FENCE }),
    LEAD,
    { orgId: ORG_A, managedVerticals: [] },
    false,
  );
  assertEquals(allocated.report.id, "sr-door");
  assertEquals(allocated.report.submitted_by, LEAD);
  assertEquals(allocated.report.cycle_number, 1);
  assertEquals(allocated.report.notes, undefined);
  assertEquals(allocated.report.checklist_json.labour_hours, 3);
  assertEquals(allocated.report.checklist_json.rate, undefined);
  assertEquals(allocated.report.checklist_json.amount, undefined);
  assertEquals(allocated.report.billed_total, undefined);
  assertEquals(allocated.report.quoted_amount, undefined);
  assertEquals(JSON.stringify(allocated.report).includes("9999"), false);
  const reportReads = recorded.filter((r) => r.table === "job_service_reports");
  assertEquals(reportReads.some((r) => r.select === TRADE_JOB_SERVICE_REPORT_COLUMNS), true);
  assertEquals(reportReads.every((r) => !String(r.select || "").includes("*")), true);
});

Deno.test("get_service_report: office keeps raw notes and checklist money", async () => {
  const t = seed();
  t.job_service_reports = [{ ...MONEY_REPORT }];
  const officeP = await _getServiceReportForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_FENCE }),
    OFFICE,
    { orgId: ORG_A, managedVerticals: [] },
    true,
  );
  assertEquals(officeP.report.notes, "Installed rear run. Charge 1200 extra. Total 9999.");
  assertEquals(officeP.report.checklist_json.rate, 85);
  assertEquals(officeP.report.checklist_json.amount, 9999);
  assertEquals(officeP.report.billed_total, undefined);
  assertEquals(officeP.report.quoted_amount, undefined);
});

Deno.test("submit_service_report: allocated response is projected the same as trade_job_detail", async () => {
  const t = seed();
  const allocated = await _submitServiceReportForTest(
    makeClient(t),
    {
      jobId: JOB_FENCE,
      userId: LEAD,
      checklist: {
        labour_hours: 3,
        rate: 85,
        amount: 9999,
        materials: "Sheets $99",
      },
      notes: "Installed rear run. Charge 1200 extra. Total 9999.",
      status: "submitted",
    },
    { orgId: ORG_A, managedVerticals: [] },
    false,
  );
  assertEquals(allocated.report.submitted_by, LEAD);
  assertEquals(allocated.report.status, "submitted");
  assertEquals(allocated.report.notes, undefined);
  assertEquals(allocated.report.checklist_json.labour_hours, 3);
  assertEquals(allocated.report.checklist_json.rate, undefined);
  assertEquals(allocated.report.checklist_json.amount, undefined);
  assertEquals(allocated.report.checklist_json.materials, "Sheets");
  assertEquals(JSON.stringify(allocated.report).includes("9999"), false);
});

Deno.test("submit_service_report: office keeps raw notes and checklist money", async () => {
  const t = seed();
  const officeP = await _submitServiceReportForTest(
    makeClient(t),
    {
      jobId: JOB_FENCE,
      userId: OFFICE,
      checklist: { labour_hours: 3, rate: 85, amount: 9999 },
      notes: "Installed rear run. Charge 1200 extra. Total 9999.",
      status: "submitted",
    },
    { orgId: ORG_A, managedVerticals: [] },
    true,
  );
  assertEquals(officeP.report.notes, "Installed rear run. Charge 1200 extra. Total 9999.");
  assertEquals(officeP.report.checklist_json.rate, 85);
  assertEquals(officeP.report.checklist_json.amount, 9999);
});

const WALKTHROUGH_URL = "https://cdn.example.test/jobs/swf-26101/walkthrough.mp4";

Deno.test("trade_job_detail: promotes a job.scopeMedia walkthrough even when scope photos already exist", async () => {
  const t = seed();
  const job = t.jobs.find((j: any) => j.id === JOB_FENCE);
  job.scope_json = {
    ...job.scope_json,
    scopeMedia: {
      photos: [{ label: "Front", url: "https://cdn.example.test/jobs/swf-26101/front.jpg" }],
    },
    job: {
      ...job.scope_json.job,
      scopeMedia: {
        videoWalkthrough: WALKTHROUGH_URL,
        videoFileName: "site-walkthrough.mov",
        videoSize: 18432000,
      },
    },
  };
  t.job_media = [{
    id: "photo-scope",
    job_id: JOB_FENCE,
    phase: "scope",
    type: "photo",
    storage_url: "https://cdn.example.test/jobs/swf-26101/front.jpg",
    label: "Front",
  }];
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  const videos = (p.media || []).filter((m: any) => m.type === "video");
  assertEquals(videos.length, 1);
  assertEquals(videos[0].storage_url, WALKTHROUGH_URL);
  assertEquals(videos[0].phase, "scope");
  assertEquals(videos[0].label, "Walkthrough");
  assertEquals((p.currentCycleMedia || []).some((m: any) => m.type === "video"), true);
  assertEquals(quoteLeakProbe(p), []);
});

Deno.test("trade_job_detail: a video past the 200-row media page still reaches media", async () => {
  const t = seed();
  const photos = Array.from({ length: 200 }, (_, i) => ({
    id: `photo-${i}`,
    job_id: JOB_FENCE,
    type: "photo",
    phase: "completion",
    storage_url: `https://cdn.example.test/jobs/swf-26101/p-${i}.jpg`,
    created_at: `2026-09-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
  }));
  t.job_media = [
    ...photos,
    {
      id: "walk-late",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      label: "Walkthrough",
      storage_url: WALKTHROUGH_URL,
      created_at: "2026-09-02T00:00:00Z",
    },
  ];
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  const videos = (p.media || []).filter((m: any) => m.type === "video");
  assertEquals(videos.length, 1);
  assertEquals(videos[0].id, "walk-late");
  assertEquals(videos[0].storage_url, WALKTHROUGH_URL);
  assertEquals((p.currentCycleMedia || []).some((m: any) => m.id === "walk-late"), true);
});

Deno.test("trade_job_detail: reattend cycle filter still returns the unbound walkthrough", async () => {
  const t = seed();
  t.jobs.find((j: any) => j.id === JOB_FENCE).type = "makesafe";
  t.makesafe_job_details = [{
    job_id: JOB_FENCE,
    attendance_cycle_id: "cycle-2",
    cycle_number: 2,
    reattend_count: 1,
    last_reattend_at: "2026-09-01T00:00:00Z",
  }];
  t.job_media = [
    {
      id: "new-photo",
      job_id: JOB_FENCE,
      type: "photo",
      phase: "completion",
      attendance_cycle_id: "cycle-2",
      cycle_attribution: "bound",
    },
    {
      id: "walk",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      label: "Walkthrough",
      storage_url: WALKTHROUGH_URL,
    },
  ];
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals((p.media || []).map((m: any) => m.id).sort(), ["new-photo", "walk"]);
  assertEquals(p.currentCyclePhotoCount, 1);
});

Deno.test("trade_job_detail: existing video rows must be playable HTTPS to reach the trade payload", async () => {
  const t = seed();
  t.job_media = [
    {
      id: "https-walk",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      label: "Walkthrough",
      storage_url: WALKTHROUGH_URL,
    },
    {
      id: "http-walk",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      storage_url: "http://cdn.example.test/jobs/swf-26101/walkthrough.mp4",
    },
    {
      id: "data-walk",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      storage_url: "data:video/mp4;base64,AAAA",
    },
    {
      id: "blob-walk",
      job_id: JOB_FENCE,
      type: "video",
      phase: "scope",
      storage_url: "blob:https://local/abc",
    },
  ];
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  const videos = (p.media || []).filter((m: any) => m.type === "video");
  assertEquals(videos.map((m: any) => m.id), ["https-walk"]);
  assertEquals(videos[0].storage_url, WALKTHROUGH_URL);
});

Deno.test("trade_job_detail: allocated drops numeric top-level job.notes", async () => {
  const t = seed();
  t.jobs[0].notes = 85;
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.access_tier, "allocated");
  assertEquals(p.job.notes, null);
  assertEquals(JSON.stringify(p.job).includes("\"85\""), false);
});

Deno.test("trade_job_detail: the fencing division manager sees the quote docs and the raw scope (office parity within the trade)", async () => {
  const p = await detail(seed(), viewer(HENRY, "lead_installer", ["fencing"]));
  assertEquals(p.access_tier, "division_manager");
  assertEquals(p.quote_visible, true);
  assertEquals(p.documents.map((d: any) => d.id).sort(), ["d-internal", "d-invoice", "d-quote-hid", "d-quote-vis", "d-supplier-quote", "d-supplier-wo", "d-wo"]);
  assertEquals(p.job.scope_json._pricing_json.totalIncGST, 8800);
  assertEquals(p.job.notes, "Park on the verge. Extra $9,999. Charge 1,200 excluding GST. Client approved $9,999 excluding GST.");
  assertEquals(p.job.scope_json.job.siteNotes, "Park on the verge. Extra $9,999");
  assertEquals(p.job.scope_json.notes.noteInternal, "Client is a repeat customer. Do not mention $9,999");
  assertEquals(p.workOrders[0].scope_items[0].rate, 85);
  assertEquals(p.workOrders[0].special_instructions, "Park on the verge. Charge $9,999 extra.");
  assertEquals(p.workOrderDocuments.map((d: any) => d.id).sort(), ["d-supplier-wo", "d-wo"]);
});

Deno.test("trade_job_detail: allocated scopeSummary is built from the redacted no-money projection", async () => {
  const t = seed();
  const job = t.jobs.find((j: any) => j.id === JOB_FENCE);
  job.scope_json = {
    ...job.scope_json,
    job: {
      ...job.scope_json.job,
      material: "Colorbond $9,999",
      colour: "Monument 9,999 ex GST",
      quotedTotals: [594],
    },
  };
  const allocated = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(JSON.stringify(allocated.job.scope_json).includes("594"), false);
  assertEquals(JSON.stringify(allocated.scopeSummary).includes("9999"), false);
  assertEquals(JSON.stringify(allocated.scopeSummary).includes("594"), false);
  assertEquals(allocated.scopeSummary.includes("Colorbond"), true);
  assertEquals(allocated.scopeSummary.includes("Monument"), true);
  const office = await detail(t, viewer(OFFICE, "ops_manager", [], true));
  assertEquals(office.scopeSummary.includes("$9,999") || office.job.scope_json.job.material.includes("$9,999"), true);
  assertEquals(office.job.scope_json.job.quotedTotals, [594]);
});

Deno.test("_tradeScopeSummary strips money only when asked — office full-quote line stays raw", () => {
  const job = {
    type: "fencing",
    scope_json: {
      job: {
        runs: [{ length: 10 }],
        material: "Colorbond $9,999",
        colour: "Monument",
        sheetHeight: 1800,
      },
    },
  };
  assertEquals(_tradeScopeSummary(job), "10m, Colorbond $9,999, Monument, 1800mm high");
  // $9,999, eats the list comma (amount class includes ','). Pin the leftover.
  assertEquals(_tradeScopeSummary(job, { sanitizeMoney: true }), "10m, Colorbond Monument, 1800mm high");
});

Deno.test("trade_job_detail: allocated PO line descriptions are money-sanitized; office keeps raw wording", async () => {
  const t = seed();
  t.purchase_orders = [{
    id: "po-money",
    job_id: JOB_FENCE,
    po_number: "PO-99",
    supplier_name: "Acme Sheets $99.50",
    status: "sent",
    notes: "Charge 1200 extra. Total 9999.",
    delivery_date: "2026-08-20",
    line_items: [{
      description: "Sheets $99.50. Total 9999.",
      quantity: 12,
      unit_price: 99.5,
    }],
  }];
  const allocated = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(allocated.quote_visible, false);
  const allocatedLine = allocated.purchaseOrders[0].line_items[0];
  assertEquals(allocatedLine.description, "");
  assertEquals(allocatedLine.quantity, 12);
  assertEquals(allocatedLine.unit_price, undefined);
  assertEquals(allocated.purchaseOrders[0].supplier_name, "Acme Sheets");
  assertEquals(JSON.stringify(allocated.purchaseOrders).includes("99.50"), false);
  assertEquals(JSON.stringify(allocated.purchaseOrders).includes("9999"), false);
  const office = await detail(t, viewer(OFFICE, "ops_manager", [], true));
  assertEquals(office.quote_visible, true);
  assertEquals(office.purchaseOrders[0].line_items[0].description, "Sheets $99.50. Total 9999.");
  assertEquals(office.purchaseOrders[0].supplier_name, "Acme Sheets $99.50");
  assertEquals(office.purchaseOrders[0].line_items[0].unit_price, undefined);
  const projectedHidden = projectTradePurchaseOrders(t.purchase_orders, false)[0];
  const projectedOffice = projectTradePurchaseOrders(t.purchase_orders, true)[0];
  assertEquals(projectedHidden.line_items[0].description, "");
  assertEquals(projectedHidden.notes, "");
  assertEquals(projectedHidden.supplier_name, "Acme Sheets");
  assertEquals(projectedOffice.line_items[0].description, "Sheets $99.50. Total 9999.");
  assertEquals(projectedOffice.notes, "Charge 1200 extra. Total 9999.");
  assertEquals(projectedOffice.supplier_name, "Acme Sheets $99.50");
  t.purchase_orders = [{
    id: "po-ms",
    job_id: JOB_MS,
    supplier_name: "Acme Sheets $99.50",
    status: "sent",
    line_items: [{ description: "Sheets $99.50. Total 9999.", quantity: 12, unit_price: 99.5 }],
  }];
  // makesafe_open retired 2026-09-24: an unallocated stranger no longer gets
  // an open report door onto this make-safe job at all.
  await assertRejects(
    () =>
      _tradeJobDetailForTest(
        makeClient(t),
        new URLSearchParams({ jobId: JOB_MS }),
        viewer(STRANGER, "crew") as any,
        false,
      ),
    Error,
    "You are not assigned to this job",
  );
});

Deno.test("projectTradePurchaseOrders allocated lines keep only scalars; office may keep nested quantity", () => {
  const pos = [{
    id: "po-nested",
    po_number: "PO-NEST",
    supplier_name: "Acme",
    status: "sent",
    total: 18400,
    pricing: { sell: 18400, rate: 85 },
    line_items: [{
      description: "Sheets 99.50",
      quantity: { count: 12, rate: 99.5, billed: 9999 },
      unit: { name: "ea", unit_price: 99.5 },
      pricing: { sell: 1200 },
    }],
  }];
  const allocated = projectTradePurchaseOrders(pos, false)[0];
  assertEquals(allocated.line_items[0], { description: "Sheets", quantity: 0, unit: undefined });
  assertEquals(allocated.total, undefined);
  assertEquals(allocated.pricing, undefined);
  assertEquals(JSON.stringify(allocated).includes("99.5"), false);
  assertEquals(JSON.stringify(allocated).includes("18400"), false);
  assertEquals(JSON.stringify(allocated).includes("9999"), false);
  const office = projectTradePurchaseOrders(pos, true)[0];
  assertEquals(office.line_items[0].description, "Sheets 99.50");
  assertEquals(office.line_items[0].quantity, { count: 12, rate: 99.5, billed: 9999 });
  assertEquals(office.total, 18400);
  assertEquals(office.pricing, { sell: 18400, rate: 85 });
});

Deno.test("projectTradePurchaseOrders allocated drops money-shaped PO units; office keeps raw unit", () => {
  const pos = [{
    id: "po-unit",
    po_number: "PO-UNIT",
    supplier_name: "Acme",
    status: "sent",
    line_items: [{
      description: "Sheets Deposit 85",
      quantity: 12,
      unit: "AUD 9,999",
    }, {
      description: "Panels",
      quantity: 12,
      unit: "85",
    }, {
      description: "Posts",
      quantity: 4,
      unit: "999",
    }],
  }];
  const allocated = projectTradePurchaseOrders(pos, false)[0];
  assertEquals(allocated.line_items[0].description, "");
  assertEquals(allocated.line_items[0].quantity, 12);
  assertEquals(allocated.line_items[0].unit, undefined);
  assertEquals(allocated.line_items[1].unit, undefined);
  assertEquals(allocated.line_items[2].unit, undefined);
  assertEquals(JSON.stringify(allocated).includes("9,999"), false);
  assertEquals(JSON.stringify(allocated).includes("AUD"), false);
  assertEquals(JSON.stringify(allocated.line_items).includes("\"85\""), false);
  assertEquals(JSON.stringify(allocated.line_items).includes("999"), false);
  const office = projectTradePurchaseOrders(pos, true)[0];
  assertEquals(office.line_items[0].description, "Sheets Deposit 85");
  assertEquals(office.line_items[0].unit, "AUD 9,999");
  assertEquals(office.line_items[1].unit, "85");
  assertEquals(office.line_items[2].unit, "999");
});

Deno.test("trade_job_detail: office gets the same as the manager", async () => {
  const p = await detail(seed(), viewer(OFFICE, "ops_manager", [], true));
  assertEquals(p.access_tier, "office");
  assertEquals(p.quote_visible, true);
  assertEquals(p.job.scope_json._pricing_json.totalIncGST, 8800);
  assertEquals(p.documents.length, 7);
  assertEquals(p.workOrderDocuments.map((d: any) => d.id).sort(), ["d-supplier-wo", "d-wo"]);
});

Deno.test("trade_job_detail: a trade with no vertical and no allocation is refused outright", async () => {
  await assertRejects(
    () => detail(seed(), viewer(STRANGER, "crew")),
    Error,
    "not assigned",
  );
});

Deno.test("trade_job_detail: a patio-only manager is refused on the fencing job", async () => {
  await assertRejects(
    () => detail(seed(), viewer(HENRY, "lead_installer", ["patio"])),
    Error,
    "not assigned",
  );
});

Deno.test("trade_job_detail: another tenant's manager is refused before anything is read", async () => {
  await assertRejects(
    () =>
      _tradeJobDetailForTest(
        makeClient(seed()),
        new URLSearchParams({ jobId: JOB_FENCE_B }),
        viewer(HENRY, "lead_installer", ["fencing"]) as any,
        false,
      ),
    ApiError,
    "Job not found",
  );
});

// ── The pure redactor and document filter ───────────────────────────────────

Deno.test("redactTradeScopeQuote allowlists quote/quotes so unknown money keys cannot fail open", () => {
  const r = redactTradeScopeQuote({
    job: {
      quote: {
        quote_number: "Q-NARR",
        description: "Supply and install Monument fencing with a gate on the left.",
        materials: [{ name: "90x90 posts", qty: 12, unit_price: 45, total: 540 }],
        lineTotalEx: 540,
        gstAmount: 54,
        quotedTotal: 594,
      },
      quotes: [{
        quote_number: "Q-ALLOW",
        narrative: "Gate on the left",
        lineTotalEx: 99,
      }],
    },
  });
  assertEquals(r.job.quote, {
    quote_number: "Q-NARR",
    description: "Supply and install Monument fencing with a gate on the left.",
    materials: [{ name: "90x90 posts", qty: 12 }],
  });
  assertEquals(r.job.quotes, [{
    quote_number: "Q-ALLOW",
    narrative: "Gate on the left",
  }]);
  assertEquals(quoteLeakProbe(r), []);
});

Deno.test("redactTradeScopeQuote money-sanitizes retained narrative and description leaves", () => {
  const r = redactTradeScopeQuote({
    notes: {
      noteQuote: "Quote writing Total $9,999 plus AUD 1,200",
      noteWorkOrder: "Use 90x90 posts",
      noteInternal: "Client is a repeat customer. Do not mention $9,999",
    },
    job: {
      siteNotes: "Park on the verge. Extra $9,999",
      supplierNotes: "Call before arrival. Charge 1,200 ex GST. Total 9,999 AUD",
      quote: {
        quote_number: "Q-NARR",
        description: "Supply and install. Total A$ 9,999 Approved total 9,999 ex GST",
        narrative: "Gate on the left $ 1,200 extra Total 9,999 AUD",
        name: "Monument package $9,999",
        label: "Front run AUD 1,200",
        title: "Quote title A$ 80",
        materials: [{ name: "90x90 posts $45", qty: 12, title: "Posts $45" }],
      },
    },
  });
  assertEquals(r.notes.noteQuote, undefined);
  assertEquals(r.notes.noteWorkOrder, "Use 90x90 posts");
  assertEquals(r.notes.noteInternal, "Client is a repeat customer. Do not mention");
  assertEquals(r.job.siteNotes, "Park on the verge. Extra");
  assertEquals(r.job.supplierNotes, undefined);
  assertEquals(r.job.quote.quote_number, "Q-NARR");
  assertEquals(r.job.quote.description, undefined);
  assertEquals(r.job.quote.narrative, undefined);
  assertEquals(r.job.quote.name, "Monument package");
  assertEquals(r.job.quote.label, "Front run");
  assertEquals(r.job.quote.title, "Quote title");
  assertEquals(r.job.quote.materials, [{ name: "90x90 posts", qty: 12, title: "Posts" }]);
  assertEquals(JSON.stringify(r).includes("9999"), false);
  assertEquals(JSON.stringify(r).includes("1200"), false);
});

Deno.test("redactTradeScopeQuote fail-closes leftover currency, tax, and invoice prose", () => {
  const r = redactTradeScopeQuote({
    notes: {
      noteQuote: "€18",
      noteWorkOrder: "tax included",
      noteInternal: "invoice attached",
      noteSafe: "Park on the verge",
    },
    job: {
      siteNotes: "＄18 extra",
      quote: {
        quote_number: "Q-NARR",
        description: "tax included on the invoice attached",
        narrative: "Gate on the left",
      },
    },
    terms: {
      payment_terms: "50% deposit + 50% on completion",
    },
  });
  assertEquals(r.notes.noteQuote, undefined);
  assertEquals(r.notes.noteWorkOrder, undefined);
  assertEquals(r.notes.noteInternal, undefined);
  assertEquals(r.notes.noteSafe, "Park on the verge");
  assertEquals(r.job.siteNotes, undefined);
  assertEquals(r.job.quote.description, undefined);
  assertEquals(r.job.quote.narrative, "Gate on the left");
  assertEquals(r.terms.payment_terms, "50% deposit + 50% on completion");
});

Deno.test("redactTradeScopeQuote drops bare numeric string leaves on the quote-object allowlist", () => {
  const r = redactTradeScopeQuote({
    job: {
      quote: {
        quote_number: "Q-NARR",
        description: "9999",
        narrative: "85.00",
        notes: "Gate on the left",
        qty: "12",
      },
    },
  });
  assertEquals(r.job.quote.quote_number, "Q-NARR");
  assertEquals(r.job.quote.description, undefined);
  assertEquals(r.job.quote.narrative, undefined);
  assertEquals(r.job.quote.notes, "Gate on the left");
  assertEquals(r.job.quote.qty, "12");
  assertEquals(JSON.stringify(r).includes("9999"), false);
  assertEquals(JSON.stringify(r).includes("85.00"), false);
  assertEquals(quoteLeakProbe(r), []);
});

Deno.test("redactTradeScopeQuote strips nested numeric quote/quotes the same as a bare top-level quote", () => {
  const r = redactTradeScopeQuote({
    job: {
      quote: { quote: 594, quotes: ["$9,999", { quote_number: "Q-NEST", quote: 777 }] },
    },
  });
  assertEquals(r.job.quote, { quotes: [{ quote_number: "Q-NEST" }] });
  assertEquals(quoteLeakProbe(r), []);
  assertEquals(JSON.stringify(r).includes("9999"), false);
});

Deno.test("redactTradeScopeQuote strips the quote at every depth and keeps the rest", () => {
  const r = redactTradeScopeQuote(structuredClone(QUOTE_SCOPE));
  assertEquals(r._pricing_json, undefined);
  assertEquals(r.job._pricing_json, undefined);
  assertEquals(r.job.runs, [{ length: 10 }]);
  assertEquals(r.patios[0].options[0]._pricing_json, undefined);
  assertEquals(r.patios[0].options[0].pricing, { labour: { days: 2 } });
  assertEquals(r.patios[0].options[0].label, "Standard");
  assertEquals(r.pricing, { labour: { trades: 2, days: 3 } });
  assertEquals(r.notes.pricingNotes, undefined);
  assertEquals(r.notes.noteQuote, "Quote note text");
  assertEquals(r.notes.noteWorkOrder, "Use 90x90 posts");
  assertEquals(r.notes.noteInternal, "Client is a repeat customer. Do not mention");
  assertEquals(r.job.siteNotes, "Park on the verge. Extra");
  assertEquals(r.job.supplierNotes, undefined);
  assertEquals(r.client, { notes: "Gate on the left" });
  assertEquals(r.job.quote.quote_number, "Q-NARR");
  assertEquals(r.job.quote.description.includes("Monument"), true);
  assertEquals(r.job.quote.materials, [{ name: "90x90 posts", qty: 12 }]);
  assertEquals(quoteLeakProbe(r), []);
});

Deno.test("redactTradeScopeQuote strips the audited production money keys: fencing pricePerMetre and patio job_costs", () => {
  const r = redactTradeScopeQuote(structuredClone(QUOTE_SCOPE));
  // pricePerMetre x the surviving runs[].length reconstructs the quoted total
  // outright, so it has to go while the construction key length stays.
  assertEquals(r.job.pricePerMetre, undefined);
  assertEquals(r.job.runs, [{ length: 10 }]);
  assertEquals(r.job_costs, undefined);
  assertEquals(quoteLeakProbe(r), []);
});

Deno.test("redactTradeScopeQuote fails CLOSED at the recursion cap: a branch past the limit is dropped, never returned raw", () => {
  let deep: any = { sell: 9999, totalIncGST: 8800, pricePerMetre: 125 };
  for (let i = 0; i < 20; i++) deep = { level: deep };
  const r = redactTradeScopeQuote({ config: { totalMetres: 42 }, deep });
  // Everything inside the cap is still redacted normally...
  assertEquals(r.config, { totalMetres: 42 });
  // ...and nothing past it survives verbatim.
  assertEquals(quoteLeakProbe(r), []);
  assertEquals(JSON.stringify(r).includes("9999"), false);
});

Deno.test("redactTradeScopeQuote: an over-deep entry inside an ARRAY is dropped, not left as a hole", () => {
  let deep: any = { sell: 9999 };
  for (let i = 0; i < 20; i++) deep = [deep];
  const r = redactTradeScopeQuote({ rows: deep });
  assertEquals(quoteLeakProbe(r), []);
  assertEquals(JSON.stringify(r).includes("null"), false);
});

Deno.test("redactTradeScopeQuote: a pricing block with no labour becomes empty, a string blob is parsed, null stays null", () => {
  assertEquals(redactTradeScopeQuote({ pricing: { addonRows: [{ sell: 1 }] } }), { pricing: {} });
  assertEquals(redactTradeScopeQuote(JSON.stringify({ a: 1, _pricing_json: {} })), {});
  assertEquals(redactTradeScopeQuote(null), null);
  assertEquals(redactTradeScopeQuote("not json"), null);
});

Deno.test("redactTradeScopeQuote walks nested labour keep-key values so money cannot fail open", () => {
  const r = redactTradeScopeQuote({
    pricing: {
      labour: {
        trades: 2,
        days: { count: 3, rate: 400, billed: 9999, sell: 3200 },
        labourers: "2 at $85/hour",
      },
    },
  });
  assertEquals(r.pricing, {
    labour: {
      trades: 2,
      days: { count: 3 },
      labourers: "2 at /hour",
    },
  });
  assertEquals(JSON.stringify(r).includes("400"), false);
  assertEquals(JSON.stringify(r).includes("9999"), false);
  assertEquals(JSON.stringify(r).includes("3200"), false);
  assertEquals(JSON.stringify(r).includes("85"), false);
  assertEquals(JSON.stringify(r).includes("$"), false);
});

Deno.test("redactTradeScopeQuote rejects leftover money language on numeric-key strings", () => {
  const r = redactTradeScopeQuote({
    job: {
      qty: "50% upfront",
      quantity: "amount 9,999",
      hours: "amount 9,999",
      hours_per_trade: "50% deposit",
      labour_hours: "12",
      extras: { qty: "12", quantity: 10, hours: "2 trades" },
    },
  });
  assertEquals(r.job.qty, undefined);
  assertEquals(r.job.quantity, undefined);
  assertEquals(r.job.hours, undefined);
  assertEquals(r.job.hours_per_trade, undefined);
  assertEquals(r.job.labour_hours, "12");
  assertEquals(r.job.extras, { qty: "12", quantity: 10, hours: "2 trades" });
});

Deno.test("redactTradeScopeQuote drops unlisted numeric money keys and keeps construction quantities", () => {
  const r = redactTradeScopeQuote({
    config: { totalMetres: 42, colour: "Monument" },
    job: {
      runs: [{ length: 10, sellEx: 1250, quoted_ex: 1375 }],
      lineSell: 9999,
      extras: { sellPriceEx: 250, qty: 3 },
      quotedEx: "850",
    },
  });
  assertEquals(r.config, { totalMetres: 42, colour: "Monument" });
  assertEquals(r.job.runs, [{ length: 10 }]);
  assertEquals(r.job.lineSell, undefined);
  assertEquals(r.job.extras, { qty: 3 });
  assertEquals(r.job.quotedEx, undefined);
  assertEquals(JSON.stringify(r).includes("1250"), false);
  assertEquals(JSON.stringify(r).includes("1375"), false);
  assertEquals(JSON.stringify(r).includes("9999"), false);
  assertEquals(JSON.stringify(r).includes("250"), false);
  assertEquals(JSON.stringify(r).includes("850"), false);
});

Deno.test("redactTradeScopeQuote drops numeric money arrays under unlisted keys", () => {
  const r = redactTradeScopeQuote({
    quotedTotals: [594],
    extras: { sellEx: [1250, "850"] },
    qty: [12, 14],
    job: { runs: [{ length: 10 }], quotedTotals: [594] },
  });
  assertEquals(r.quotedTotals, []);
  assertEquals(r.extras.sellEx, []);
  assertEquals(r.qty, [12, 14]);
  assertEquals(r.job.runs, [{ length: 10 }]);
  assertEquals(r.job.quotedTotals, []);
  assertEquals(JSON.stringify(r).includes("594"), false);
  assertEquals(JSON.stringify(r).includes("1250"), false);
  assertEquals(JSON.stringify(r).includes("850"), false);
});

Deno.test("_tradeDocumentsForAllocatedTrade: honours the flag AND drops quote-bearing and priced WO types whatever the flag says", () => {
  const docs = seed().job_documents;
  assertEquals(_tradeDocumentsForAllocatedTrade(docs).map((d) => d.id).sort(), ["d-supplier-quote"]);
  assertEquals([...TRADE_QUOTE_DOCUMENT_TYPES].sort(), ["invoice", "quote"]);
  assertEquals([...TRADE_PRICED_WORK_ORDER_DOCUMENT_TYPES].sort(), ["supplier_work_order", "work_order"]);
  assertEquals(TRADE_QUOTE_DOCUMENT_TYPES.has("roof_report"), false);
  assertEquals(TRADE_PRICED_WORK_ORDER_DOCUMENT_TYPES.has("roof_report"), false);
});

Deno.test("_tradeDocumentsForAllocatedTrade keeps a fee-free roof_report for allocated viewers", () => {
  const out = _tradeDocumentsForAllocatedTrade([
    { id: "d-roof", type: "roof_report", visible_to_trades: true, file_name: "Roof Inspection Report.pdf" },
    { id: "d-quote", type: "quote", visible_to_trades: true },
  ]);
  assertEquals(out.map((d) => d.id), ["d-roof"]);
});

Deno.test("_tradeDocumentsForAllocatedTrade keeps quote_number on a remaining non-quote, non-priced-WO row", () => {
  const docs = [
    { id: "d-wo", type: "work_order", visible_to_trades: true, quote_number: "Q-WO" },
    { id: "d-supplier-wo", type: "supplier_work_order", visible_to_trades: true, quote_number: "Q-SWO" },
    { id: "d-sq", type: "supplier_quote", visible_to_trades: true, quote_number: "Q-KEEP" },
    { id: "d-quote", type: "quote", visible_to_trades: true, quote_number: "Q-HIDE" },
  ];
  const out = _tradeDocumentsForAllocatedTrade(docs);
  assertEquals(out.map((d) => d.id), ["d-sq"]);
  assertEquals(out[0].quote_number, "Q-KEEP");
});

Deno.test("redactTradeWorkOrderScopeItems drops rate/total/unit_price and keeps the writing", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      { description: "Posts", quantity: 4, unit: "ea", rate: 20, unit_price: 20, total: 80, price: 20 },
    ]),
    [{ description: "Posts", quantity: 4, unit: "ea" }],
  );
});

Deno.test("redactTradeWorkOrderScopeItems is allowlist-only — unknown money and nested pricing do not fail open", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      {
        description: "Posts",
        quantity: 4,
        unit: "ea",
        instructions: "Use 90x90 posts",
        unitPriceEx: 20,
        lineTotalEx: 80,
        gstAmount: 8,
        quotedTotal: 88,
        cost: 12,
        pricing: { amount: 80 },
      },
    ]),
    [{ description: "Posts", quantity: 4, unit: "ea", instructions: "Use 90x90 posts" }],
  );
});

Deno.test("redactTradeWorkOrderScopeItems drops non-object and nested-array entries", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      "$9,999",
      [{ description: "Hidden", unitPriceEx: 20, quotedTotal: 88 }],
      { description: "Posts", quantity: 4, unit: "ea" },
    ]),
    [{ description: "Posts", quantity: 4, unit: "ea" }],
  );
  assertEquals(redactTradeWorkOrderScopeItems("$9,999"), []);
});

Deno.test("redactTradeWorkOrderScopeItems drops numeric narrative scalars and keeps quantity", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      { description: 85, instructions: 85, notes: 85, name: 85, label: 85, title: 85, text: 85, quantity: 4, unit: "ea" },
      { description: "Posts", quantity: 4, unit: "ea" },
    ]),
    [
      { quantity: 4, unit: "ea" },
      { description: "Posts", quantity: 4, unit: "ea" },
    ],
  );
});

Deno.test("redactTradeWorkOrderScopeItems drops bare money unit/kind and keeps approved vocabulary", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      { kind: "85", unit: "85", description: "Posts", quantity: 4 },
      { kind: "install_m", unit: "m", description: "Rear", quantity: 19 },
      { kind: "999", units: "999", description: "Gate", quantity: 1 },
    ]),
    [
      { description: "Posts", quantity: 4 },
      { kind: "install_m", unit: "m", description: "Rear", quantity: 19 },
      { description: "Gate", quantity: 1 },
    ],
  );
});

Deno.test("redactTradeWorkOrderScopeItems money-sanitizes every retained string leaf", () => {
  assertEquals(
    redactTradeWorkOrderScopeItems([
      {
        description: "Posts Total $9,999",
        instructions: "Charge AUD 1,200 extra Total 9,999 AUD Approved total 9,999 ex GST",
        notes: "Priced A$ 80",
        name: "Front $9,999",
        label: "Run $ 40",
        title: "Line $9,999",
        text: "Text $9,999",
        quantity: 4,
        unit: "ea",
      },
    ]),
    [{
      name: "Front",
      label: "Run",
      title: "Line",
      text: "Text",
      quantity: 4,
      unit: "ea",
    }],
  );
});

Deno.test("redactTradeWorkOrdersForAllocated money-sanitizes special_instructions and other WO prose", () => {
  const out = redactTradeWorkOrdersForAllocated([
    {
      id: "wo-18400",
      wo_number: "WO-18400",
      status: "sent",
      scheduled_date: "2026-08-20",
      special_instructions: "Park on the verge. Charge $9,999 extra Approved total 9,999 ex GST",
      notes: "Installer note $1,200 Total 9,999 AUD",
      scope_items: [{
        description: "Posts Total $850",
        quantity: 4,
        unit: "ea",
        rate: 20,
      }],
    },
  ]);
  assertEquals(out[0].id, "wo-18400");
  assertEquals(out[0].wo_number, "WO-18400");
  assertEquals(out[0].status, "sent");
  assertEquals(out[0].scheduled_date, "2026-08-20");
  assertEquals(out[0].special_instructions, undefined);
  assertEquals(out[0].notes, undefined);
  assertEquals(out[0].scope_items, [{ quantity: 4, unit: "ea" }]);
  assertEquals(JSON.stringify(out).includes("9999"), false);
  assertEquals(JSON.stringify(out).includes("1200"), false);
  assertEquals(JSON.stringify(out).includes("850"), false);
});

Deno.test("redactTradeWorkOrdersForAllocated drops nested money objects and unrecognised quote amounts", () => {
  const out = redactTradeWorkOrdersForAllocated([
    {
      id: "wo-2",
      wo_number: "WO-2",
      status: "sent",
      quoted_total: 850,
      pricing: { sell: 18400, rate: 85 },
      special_instructions: "Attend site. Quote 850. Monument fencing 18400.",
      scope_items: [{ description: "Make safe", quantity: 1, unit: "lot" }],
    },
  ]);
  assertEquals(out[0].quoted_total, undefined);
  assertEquals(out[0].pricing, undefined);
  assertEquals(out[0].special_instructions, "Attend site. Quote. Monument fencing .");
  assertEquals(JSON.stringify(out).includes("850"), false);
  assertEquals(JSON.stringify(out).includes("18400"), false);
});

Deno.test("redactTradeQuotePackMoney allowlists pack fields and omits item money keys", () => {
  const out = redactTradeQuotePackMoney([
    {
      quote_number: "Q-1",
      lineTotalEx: 300,
      gstAmount: 30,
      quotedTotal: 330,
      items: [{
        kind: "install_m",
        description: "Install",
        quantity: 10,
        unit_price: 30,
        line_total: 300,
        lineTotalEx: 300,
        gstAmount: 30,
      }],
    },
  ]);
  assertEquals(out[0].quote_number, "Q-1");
  assertEquals(redactTradeQuotePackMoney([{ quote_number: "$18,400" }])[0].quote_number, null);
  assertEquals(redactTradeQuotePackMoney([{ quote_number: "50% deposit" }])[0].quote_number, null);
  assertEquals(redactTradeQuotePackMoney([{ quote_number: "rate 850" }])[0].quote_number, null);
  assertEquals(out[0].lineTotalEx, undefined);
  assertEquals(out[0].gstAmount, undefined);
  assertEquals(out[0].quotedTotal, undefined);
  assertEquals(out[0].items[0], {
    kind: "install_m",
    description: "Install",
    quantity: 10,
  });
  assertEquals("unit_price" in out[0].items[0], false);
  assertEquals("line_total" in out[0].items[0], false);
  assertAllocatedTradeQuotePackProjection(out[0]);
});

Deno.test("redactTradeQuotePackMoney allowlists customer and terms without money keys", () => {
  const out = redactTradeQuotePackMoney([
    {
      quote_number: "Q-1",
      customer: {
        name: "Pat Client $9,999",
        phone: "0412 000 111",
        email: "pat@example.test",
        site_address: "12 Fence St $850",
        site_suburb: "Midland",
        deposit_amount: 4400,
      },
      terms: {
        payment_terms: "50% deposit + 50% on completion $9,999",
        valid_days: 30,
        valid_until: "2026-10-01",
        deposit_percent: 50,
      },
    },
  ]);
  assertEquals(out[0].customer, {
    name: "Pat Client",
    phone: "0412 000 111",
    email: "pat@example.test",
    site_address: "12 Fence St",
    site_suburb: "Midland",
  });
  assertEquals(out[0].terms, {
    payment_terms: "50% deposit + 50% on completion",
    valid_days: 30,
    valid_until: "2026-10-01",
  });
  assertEquals("deposit_amount" in (out[0].customer || {}), false);
  assertEquals("deposit_percent" in (out[0].terms || {}), false);
  assertEquals(JSON.stringify(out).includes("9999"), false);
  assertEquals(JSON.stringify(out).includes("4400"), false);
  assertAllocatedTradeQuotePackProjection(out[0]);
});

Deno.test("redactTradeQuotePackMoney fail-closes money tokens on every customer and terms string", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    customer: {
      name: "USD Client",
      phone: "0412 $18,400",
      email: "fee@example.test",
      site_address: "12 cost street",
      site_suburb: "rate suburb",
    },
    terms: {
      payment_terms: "Pay the deposit now",
      valid_days: 30,
      valid_until: "valid until price review",
    },
  }]);
  assertEquals(out[0].customer, {
    name: null,
    phone: null,
    email: null,
    site_address: null,
    site_suburb: null,
  });
  assertEquals(out[0].terms, {
    payment_terms: null,
    valid_days: 30,
    valid_until: null,
  });
  assertAllocatedTradeQuotePackProjection(out[0]);
  assertEquals(redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    terms: { payment_terms: "Payment on completion", valid_days: 30 },
  }])[0].terms?.payment_terms, null);
  assertEquals(redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    terms: { payment_terms: "Net 30", valid_days: 30 },
  }])[0].terms?.payment_terms, null);
});

Deno.test("redactTradeQuotePackMoney keeps sealed phrase only on payment_terms", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    customer: { name: "50% deposit + 50% on completion" },
    terms: { payment_terms: "50% deposit + 50% on completion $9,999", valid_days: 30 },
    items: [{
      kind: "info",
      description: "50% deposit + 50% on completion",
      quantity: 1,
    }],
    summary: "50% deposit + 50% on completion",
  }]);
  assertEquals(out[0].customer?.name, null);
  assertEquals(out[0].summary, null);
  assertEquals(out[0].items[0].description, null);
  assertEquals(out[0].terms?.payment_terms, "50% deposit + 50% on completion");
  assertAllocatedTradeQuotePackProjection(out[0]);
});

Deno.test("redactTradeQuotePackMoney nulls a nested quantity object instead of copying it", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    items: [{
      kind: "install_m",
      description: "Install Quote 850",
      quantity: { billed: 9999, rate: 85 },
      unit_price: 30,
    }],
  }]);
  assertEquals(out[0].items[0].quantity, null);
  assertEquals(out[0].items[0].description, "Install Quote");
  assertEquals(JSON.stringify(out).includes("9999"), false);
  assertEquals(JSON.stringify(out).includes("850"), false);
});

Deno.test("redactTradeQuotePackMoney omits pack notes so sell figures cannot ride the allocated projection", () => {
  const out = redactTradeQuotePackMoney([
    {
      quote_number: "Q-1",
      notes: "Priced $9,999 inc GST — do not show the trade",
      items: [],
    },
  ]);
  assertEquals(out[0].quote_number, "Q-1");
  assertEquals("notes" in out[0], false);
  assertEquals(JSON.stringify(out).includes("9999"), false);
});

Deno.test("redactTradeQuotePackMoney drops money-shaped unit and kind scalars", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    items: [
      { kind: "install_m", description: "Install Deposit 85", quantity: 10, unit: "AUD 9,999" },
      { kind: "AUD 9,999", description: "Sell line", quantity: 1, unit: "ea" },
      { kind: "install_m", description: "Rear", quantity: 19, unit: "m" },
      { kind: "install_m", description: "Sheets", quantity: 12, unit: "85" },
      { kind: "85", description: "Hidden", quantity: 1, unit: "999" },
    ],
  }]);
  assertEquals(out[0].items.map((i: any) => i.kind), ["install_m", "install_m", "install_m"]);
  assertEquals(out[0].items[0].description, null);
  assertEquals(out[0].items[0].unit, undefined);
  assertEquals(out[0].items[1].unit, "m");
  assertEquals(out[0].items[2].unit, undefined);
  assertEquals(JSON.stringify(out).includes("AUD"), false);
  assertEquals(JSON.stringify(out).includes("9,999"), false);
  assertEquals(JSON.stringify(out).includes("\"85\""), false);
  assertEquals(JSON.stringify(out).includes("999"), false);
});

Deno.test("redactTradeQuotePackMoney drops numeric-only summaries and descriptions", () => {
  const out = redactTradeQuotePackMoney([{
    quote_number: "Q-1",
    summary: 85,
    items: [
      { kind: "install_m", description: 85, quantity: 10, unit: "m" },
      { kind: "install_m", description: "999", quantity: 2, unit: "ea" },
      { kind: "install_m", description: "Rear 19m", quantity: 19, unit: "m" },
    ],
  }]);
  assertEquals(out[0].summary, null);
  assertEquals(out[0].items[0].description, null);
  assertEquals(out[0].items[1].description, null);
  assertEquals(out[0].items[2].description, "Rear 19m");
  assertEquals(JSON.stringify(out).includes("\"85\""), false);
});

Deno.test("sanitizeTradeAllocatedJobNotes drops numeric top-level notes and keeps writing / objects", () => {
  assertEquals(sanitizeTradeAllocatedJobNotes(85), null);
  assertEquals(sanitizeTradeAllocatedJobNotes("85"), null);
  assertEquals(
    sanitizeTradeAllocatedJobNotes("Park on the verge. Extra $9,999"),
    "Park on the verge. Extra",
  );
  assertEquals(sanitizeTradeAllocatedJobNotes("2 trades over 3 days"), "2 trades over 3 days");
  const walked = sanitizeTradeAllocatedJobNotes({
    noteWorkOrder: "Use 90x90 posts",
    sell: 9999,
    amount: 85,
  });
  assertEquals(walked, { noteWorkOrder: "Use 90x90 posts" });
});

Deno.test("redactTradeQuotePackMoney omits kind:note items and strips $ figures from summary and descriptions", () => {
  const out = redactTradeQuotePackMoney([
    {
      quote_number: "Q-1",
      summary: "Install 10m Total $9,999 AUD 1,200 A$ 80 $ 40 Total 9,999 AUD Approved total 9,999 ex GST",
      items: [
        { kind: "install_m", description: "Install fence Total $9,999 AUD 1,200 Total 9,999 AUD", quantity: 10, unit: "m" },
        { kind: "note", description: "Priced $9,999 — installer note", quantity: 1, unit: "lot" },
      ],
    },
  ]);
  assertEquals(out[0].summary, null);
  assertEquals(out[0].items.map((i: any) => i.kind), ["install_m"]);
  assertEquals(out[0].items[0].description, null);
  assertEquals(JSON.stringify(out).includes("9999"), false);
  assertEquals(JSON.stringify(out).includes("1200"), false);
});

// ── Lead designation reads is_lead, never role ──────────────────────────────

Deno.test("lead surfaces: tradeLeadJobIds / tradeIsDesignatedLead read is_lead=true and never job_assignments.role", async () => {
  const recorded: any[] = [];
  const c = makeClient(seed(), recorded);
  assertEquals(await tradeLeadJobIds(c, LEAD), [JOB_FENCE]);
  // The crew member carries the default role 'lead_installer' on every row and
  // is STILL not a lead anywhere.
  assertEquals(await tradeLeadJobIds(c, CREW), []);
  assertEquals(await tradeIsDesignatedLead(c, LEAD, JOB_FENCE), true);
  assertEquals(await tradeIsDesignatedLead(c, CREW, JOB_FENCE), false);
  for (const r of recorded.filter((r) => r.table === "job_assignments")) {
    assertEquals(r.eq.is_lead, true);
    assertEquals("role" in r.eq, false);
  }
});

// ── trade_labour_budget through the tier ─────────────────────────────────────

Deno.test("trade_labour_budget: an allocated trade passes but the QUOTED labour figure never funds the budget", async () => {
  const t = seed();
  t.purchase_orders = []; // no labour PO → the old code fell back to pricing_json.labourTotal (3200)
  const p = await _tradeLabourBudgetForTest(makeClient(t), new URLSearchParams({ jobId: JOB_FENCE }), CREW, false, {
    orgId: ORG_A,
    managedVerticals: [],
  });
  assertEquals("labour_budget" in p, false);
  assertEquals(JSON.stringify(p).includes("3200"), false);
});

Deno.test("trade_labour_budget: the division manager passes (was refused by the strict assignment check) and gets the quoted labour fallback", async () => {
  const t = seed();
  t.purchase_orders = [];
  const p = await _tradeLabourBudgetForTest(makeClient(t), new URLSearchParams({ jobId: JOB_FENCE }), HENRY, false, {
    orgId: ORG_A,
    managedVerticals: ["fencing"],
  });
  assertEquals(p.labour_budget, 3200);
});

// makesafe_open is retired (Captain ruling 2026-09-24): the shared tier
// predicate used to grant it to ANY signed-in trade on ANY make-safe job (it
// asked whether the job is a make-safe, never whether it is open to this
// caller) — a field-report door that this response, naming every assigned
// crew member, their hours, their trade_rates.hourly_rate and the cost
// derived from it, was never the right fit for. Now the predicate refuses an
// unallocated caller outright, so there is no open-pool carve-out left to
// prove here — only that the refusal still holds.
Deno.test("trade_labour_budget: an unallocated stranger is refused — another trade's pay is not a report-door read", async () => {
  const t = seed();
  t.job_assignments.push({
    id: "a-ms-lead",
    job_id: JOB_MS,
    user_id: LEAD,
    status: "complete",
    is_lead: true,
    role: "lead_installer",
    started_at: "2026-08-01T00:00:00Z",
    completed_at: "2026-08-01T06:00:00Z",
  });
  t.trade_rates = [{ user_id: LEAD, hourly_rate: 95, effective_from: "2026-01-01", effective_to: null }];
  t.users = [{ id: LEAD, name: "Lead Installer" }];

  // Control: makesafe_open retired 2026-09-24 — the tier is now 'none'
  // outright, so the refusal below is the tier predicate's doing directly,
  // not a labour-budget-specific carve-out of a still-live open door.
  const tier = await resolveTradeJobAccessTier(makeClient(t), JOB_MS, STRANGER, {
    access: { orgId: ORG_A, managedVerticals: [] },
  });
  assertEquals(tier.tier, "none");

  await assertRejects(
    () =>
      _tradeLabourBudgetForTest(makeClient(t), new URLSearchParams({ jobId: JOB_MS }), STRANGER, false, {
        orgId: ORG_A,
        managedVerticals: [],
      }),
    Error,
    "not assigned",
  );
});

Deno.test("trade_labour_budget: an allocated crew member on that same make-safe gets hours only, never a rate", async () => {
  const t = seed();
  t.job_assignments.push({
    id: "a-ms-lead",
    job_id: JOB_MS,
    user_id: LEAD,
    status: "complete",
    is_lead: true,
    role: "lead_installer",
    started_at: "2026-08-01T00:00:00Z",
    completed_at: "2026-08-01T06:00:00Z",
  });
  t.trade_rates = [{ user_id: LEAD, hourly_rate: 95, effective_from: "2026-01-01", effective_to: null }];
  t.users = [{ id: LEAD, name: "Lead Installer" }];

  const p = await _tradeLabourBudgetForTest(makeClient(t), new URLSearchParams({ jobId: JOB_MS }), LEAD, false, {
    orgId: ORG_A,
    managedVerticals: [],
  });
  assertEquals(p.trades.length, 1);
  assertEquals(p.trades[0], { user_id: LEAD, name: "Trade", hours: 6, shifts: 1 });
  assertEquals("rate" in p.trades[0], false);
});

// Ruling 17: no labour budget, rate, cost or remainder on any trade surface.
const LABOUR_MONEY_KEYS = new Set(["labour_budget", "total_cost", "remainder", "rate", "cost"]);
function labourMoneyKeysIn(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => labourMoneyKeysIn(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
      ...(LABOUR_MONEY_KEYS.has(k) ? [`${path}.${k}`] : []),
      ...labourMoneyKeysIn(v, `${path}.${k}`),
    ]);
  }
  return [];
}

function labourFixture() {
  const t = seed();
  t.job_assignments.push(
    { id: "a-l1", job_id: JOB_FENCE, user_id: LEAD, scheduled_date: "2026-08-03", status: "complete", is_lead: true, role: "lead_installer", started_at: "2026-08-03T00:00:00Z", completed_at: "2026-08-03T04:00:00Z" },
    { id: "a-l2", job_id: JOB_FENCE, user_id: LEAD, scheduled_date: "2026-08-04", status: "complete", is_lead: true, role: "lead_installer", started_at: "2026-08-04T00:00:00Z", completed_at: "2026-08-04T03:30:00Z" },
    { id: "a-c1", job_id: JOB_FENCE, user_id: CREW, scheduled_date: "2026-08-03", status: "complete", is_lead: false, role: "lead_installer", started_at: "2026-08-03T00:00:00Z", completed_at: "2026-08-03T05:00:00Z" },
  );
  // Made-up rate for the lead only; the crew member has no rate history.
  t.trade_rates = [{ id: "r-1", user_id: LEAD, hourly_rate: 10, effective_from: "2026-01-01", effective_to: null }];
  return t;
}

Deno.test("trade_labour_budget: an allocated trade's response carries no budget, rate, cost or remainder anywhere, and never reads trade_rates", async () => {
  const recorded: any[] = [];
  const p = await _tradeLabourBudgetForTest(makeClient(labourFixture(), recorded), new URLSearchParams({ jobId: JOB_FENCE }), CREW, false, {
    orgId: ORG_A,
    managedVerticals: [],
  });
  assertEquals(labourMoneyKeysIn(p), []);
  assertEquals(p, {
    rate_assumed: 0,
    rate_missing: 0,
    total_hours: 12.5,
    trades: [
      { user_id: LEAD, name: "Trade", hours: 7.5, shifts: 2 },
      // A crewmate with no rate history still shows: no rate is read for this tier.
      { user_id: CREW, name: "Trade", hours: 5, shifts: 1 },
    ],
  });
  const tablesRead = recorded.map((r) => r.table);
  assertEquals(tablesRead.includes("trade_rates"), false);
  assertEquals(tablesRead.includes("purchase_orders"), false);
  assertEquals(recorded.some((r) => String(r.select || "").includes("pricing_json")), false);
});

Deno.test("trade_labour_budget: an allocated trade's failed hours read refuses, never answers zero hours", async () => {
  const client = makeClient(labourFixture());
  let assignmentReads = 0;
  const failed: any = {
    select: () => failed,
    eq: () => failed,
    not: () => failed,
    then: (res: any) => res({ data: null, error: { code: "57014" } }),
  };
  // The tier check reads job_assignments first; only the hours read fails.
  const failing = {
    ...client,
    from: (table: string) =>
      table === "job_assignments" && ++assignmentReads === 2 ? failed : client.from(table),
  };
  await assertRejects(
    () =>
      _tradeLabourBudgetForTest(failing, new URLSearchParams({ jobId: JOB_FENCE }), CREW, false, {
        orgId: ORG_A,
        managedVerticals: [],
      }),
    Error,
    "labour_assignments_read_failed",
  );
});

Deno.test("trade_labour_budget: office and division manager responses are unchanged from main", async () => {
  const expected = {
    labour_budget: 600,
    rate_assumed: 0,
    rate_missing: 1,
    total_hours: 7.5,
    total_cost: 75,
    remainder: 525,
    trades: [{ user_id: LEAD, name: "Trade", hours: 7.5, rate: 10, cost: 75 }],
  };
  const office = await _tradeLabourBudgetForTest(makeClient(labourFixture()), new URLSearchParams({ jobId: JOB_FENCE }), OFFICE, true);
  assertEquals(JSON.stringify(office), JSON.stringify(expected));
  const manager = await _tradeLabourBudgetForTest(makeClient(labourFixture()), new URLSearchParams({ jobId: JOB_FENCE }), HENRY, false, {
    orgId: ORG_A,
    managedVerticals: ["fencing"],
  });
  assertEquals(JSON.stringify(manager), JSON.stringify(expected));
});

Deno.test("labour-cost rule: office, division manager and allocated pass; the open-pool exception and a stranger do not", () => {
  assertEquals(tradeLabourCostVisibleForTier("office"), true);
  assertEquals(tradeLabourCostVisibleForTier("division_manager"), true);
  assertEquals(tradeLabourCostVisibleForTier("allocated"), true);
  assertEquals(tradeLabourCostVisibleForTier("makesafe_open"), false);
  assertEquals(tradeLabourCostVisibleForTier("none"), false);
});

Deno.test("trade_labour_budget: an unallocated, unmanaged trade is refused", async () => {
  await assertRejects(
    () =>
      _tradeLabourBudgetForTest(makeClient(seed()), new URLSearchParams({ jobId: JOB_FENCE }), STRANGER, false, {
        orgId: ORG_A,
        managedVerticals: [],
      }),
    Error,
    "not assigned",
  );
});

// ── Division-manager office reads are bounded to their trade ─────────────────

Deno.test("_scopeCalendarPayloadToVerticals keeps only the manager's own trade(s), incl. SWMS-numbered make-safes for a make-safe manager", () => {
  const payload = {
    events: [
      { job_id: "j1", job_type: "fencing", job_number: "SWF-1" },
      { job_id: "j2", job_type: "patio", job_number: "SWP-1" },
      { job_id: "j3", job_type: "insurance", job_number: "SWMS-1" },
    ],
    deliveries: [{ job_id: "j1" }, { job_id: "j2" }],
    readiness: { j1: { ok: true }, j2: { ok: true }, j3: { ok: false } },
    truncated: false,
  };
  const fencing = _scopeCalendarPayloadToVerticals(payload, ["fencing"]);
  assertEquals(fencing.events.map((e: any) => e.job_id), ["j1"]);
  assertEquals(fencing.deliveries, [{ job_id: "j1" }]);
  assertEquals(Object.keys(fencing.readiness), ["j1"]);
  assertEquals(fencing.truncated, false);
  const ms = _scopeCalendarPayloadToVerticals(payload, ["makesafe"]);
  assertEquals(ms.events.map((e: any) => e.job_id), ["j3"]);
  const none = _scopeCalendarPayloadToVerticals(payload, []);
  assertEquals(none.events, []);
});

// ── my_jobs personal lane recency (Captain live report 2026-08-17) ───────────

Deno.test("my_jobs personal recency is window overlap: an ongoing span, a fresh start, or no date at all", () => {
  assertEquals(
    _myJobsPersonalRecencyFilter("2026-07-18"),
    "scheduled_end.gte.2026-07-18,and(scheduled_end.is.null,scheduled_date.gte.2026-07-18),scheduled_date.is.null",
  );
});

// ── Quote lines (the quote's own rows) + late freeze policy ──────────────────
// The client PDF prints pricing_json.runs[].items; the trade must see those
// rows minus money, plus the custom / removal line_items and the quote's
// writing (Captain 2026-09-08, SWF-261314 Woodvale).
const WOODVALE_PRICING = {
  job_description: "7m Colorbond Fencing — 1800mm Domain — Woodvale",
  totalExGST: 2065.25,
  totalIncGST: 2271.78,
  runs: [{
    run_label: "RHS",
    items: [
      { description: "Domain Ridgeside fencing — 7.1m", quantity: 7.1, unit: "m", unit_price_ex: 125, line_total_ex: 887.5, allocation: "client_only" },
      { description: "Retaining plinths (150mm)", quantity: 3, unit: "ea", unit_price_ex: 80, line_total_ex: 240 },
      { description: "Delivery (pro-rated)", quantity: 1, unit: "lot", unit_price_ex: 200, line_total_ex: 200 },
    ],
    totals: { subtotal_ex: 1327.5 },
  }],
  line_items: [
    { description: "3× Ridgeside (7.1m total)", quantity: 7.1, unit: "m", category: "fencing", sell_price: 125, total_sell: 887.5 },
    { description: "Retaining plinths (150mm COLORBOND)", quantity: 3, unit: "each", category: "materials", cost_price: 41, sell_price: 80 },
    { description: "Remove Colorbond fence", quantity: 5, unit: "m", category: "removal", total_sell: 150 },
    { description: "Jack hammering to make room for footings ", quantity: 1, unit: "job", category: "custom", sell_price: 200 },
    { description: "Removal of roots and vegetation", quantity: 1, unit: "job", category: "custom", sell_price: 200 },
    { description: "Delivery", quantity: 1, unit: "lot", category: "delivery", sell_price: 200 },
  ],
  deposit: { percent: 50, total_deposit_inc_gst: 1032.63 },
};

function woodvaleSeed(status = "processing"): Tables {
  const t = seed();
  const job = t.jobs.find((j: any) => j.id === JOB_FENCE);
  job.status = status;
  job.pricing_json = structuredClone(WOODVALE_PRICING);
  job.scope_json.job.siteNotes = "Deep ocean rails and plinths";
  job.scope_json.job.quote = {
    customLineItems: [{ qty: 1, desc: "Jack hammering to make room for footings ", unit: "job", price: 200 }],
    customDescription: "Our assessment is that a plinth is required to stop rust occurring and reducing the life span of the colourbond fence and an extra panel allowed as we identified 3 panels that no longer had Structural integrity - damaged due to storms and wind",
  };
  // A note that carries money is dropped WHOLE for the trade (fail closed),
  // never half-redacted.
  job.scope_json.job.removal = { notes: "Skip bin on the verge. Deposit $1,032.63 paid." };
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  vis.sent_at = "2026-08-26T06:25:18Z";
  vis.sent_to_client = true;
  return t;
}

Deno.test("quote lines: the allocated trade sees every quote row and the quote's writing, never a price", async () => {
  const t = woodvaleSeed();
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  const pack = p.quote_packs[0];
  const lines = pack.quote_lines.map((l: any) => `${l.description}|${l.quantity}|${l.unit}`);
  assertEquals(lines, [
    "Domain Ridgeside fencing — 7.1m|7.1|m",
    "Retaining plinths (150mm)|3|ea",
    "Delivery (pro-rated)|1|lot",
    "Remove Colorbond fence|5|m",
    "Jack hammering to make room for footings|1|job",
    "Removal of roots and vegetation|1|job",
  ], "run rows first, then the custom/removal flat rows; duplicates of run rows dropped");
  assertEquals(pack.quote_notes[0], "7m Colorbond Fencing — 1800mm Domain — Woodvale");
  assert(pack.quote_notes.some((n: string) => n.startsWith("Our assessment is that a plinth is required")));
  assert(pack.quote_notes.includes("Deep ocean rails and plinths"));
  assertEquals(pack.quote_notes.some((n: string) => /skip bin/i.test(n)), false, "money-bearing note is dropped whole for the trade");
  const blob = JSON.stringify(p.quote_packs);
  // "deposit" is allowed ONLY inside the sealed payment_terms phrase.
  assertEquals(pack.terms.payment_terms, "50% deposit + 50% on completion");
  for (const needle of ["$", "1,032", "1032", "887", "2065", "2271", "unit_price", "line_total", "sell_price", "cost_price", "total_deposit"]) {
    assertEquals(blob.includes(needle), false, `quote pack leaks ${needle}`);
  }
  for (const line of pack.quote_lines) assertEquals(Object.keys(line).sort(), ["description", "quantity", "unit"]);
  assertAllocatedTradeQuotePackProjection(pack);
  assertEquals(quoteLeakProbe(p), []);
});

Deno.test("quote lines: office sees the same rows and the extract HTML prints them without money", async () => {
  const t = woodvaleSeed();
  const office = await detail(t, viewer(OFFICE, "ops_manager", [], true));
  assertEquals(office.quote_packs[0].quote_lines.length, 6);
  // The late freeze from the office read wrote the pack; the extract now serves.
  const htmlRes = await _tradeQuoteExtractForTest(
    makeClient(t),
    new URLSearchParams({ jobId: JOB_FENCE, format: "html" }),
    {},
    viewer(LEAD, "lead_installer"),
    false,
  );
  assertEquals(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert(html.includes("Jack hammering to make room for footings"));
  assert(html.includes("Removal of roots and vegetation"));
  assert(html.includes("Deep ocean rails and plinths"));
  assert(html.includes("SecureWorks Group"));
  assertEquals(html.includes("SecureWorks WA"), false);
  assertEquals(html.includes("$"), false);
  assertEquals(html.includes("1,032"), false);
  assertEquals(html.includes("887"), false);
});

Deno.test("late freeze: a sent quote on a job still at quoted stays live and unfrozen", async () => {
  const t = woodvaleSeed("quoted");
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  const p = await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(p.quote_packs[0].source, "live_fallback");
  assertEquals(vis.trade_pack_json, undefined, "no write while the quote can still change");
  assertEquals(p.quote_extracts, []);
});

Deno.test("late freeze: a superseded sent quote is never frozen", async () => {
  const t = woodvaleSeed();
  const vis = t.job_documents.find((d: any) => d.id === "d-quote-vis");
  vis.superseded_at = "2026-08-27T00:00:00Z";
  await detail(t, viewer(LEAD, "lead_installer"));
  assertEquals(vis.trade_pack_json, undefined);
});

// ── Fencing completion evidence on the trade job + complete_my_job gate ──────
Deno.test("trade_job_detail: fencing job carries completion_evidence; complete_my_job refuses until it is on file", async () => {
  const t = woodvaleSeed();
  const lead = viewer(LEAD, "lead_installer");
  const before = await detail(t, lead);
  assert(before.completion_evidence);
  assertEquals(before.completion_evidence.applies, true);
  assertEquals(before.completion_evidence.satisfied, false);
  assertEquals(before.completion_evidence.photos_required, 3);
  assertEquals(before.completion_evidence.signoffs_required, 1, "blank neighbour row still means one affected neighbour");

  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  await assertRejects(
    () => _tradeCompleteMyJobForTest(makeClient(t), { jobId: JOB_FENCE }, lead as any, access),
    Error,
    "cannot be marked complete yet",
  );
  assertEquals(t.jobs.find((j: any) => j.id === JOB_FENCE).status, "processing");

  for (let i = 0; i < 3; i++) t.job_media.push({ id: `c${i}`, job_id: JOB_FENCE, phase: "completion", type: "photo", storage_url: "https://x/c.jpg" });
  t.job_media.push({ id: "ns1", job_id: JOB_FENCE, phase: "neighbour_signoff", type: "photo", storage_url: "https://x/ns.png", label: "Neighbour sign-off" });
  const after = await detail(t, lead);
  assert(after.completion_evidence);
  assertEquals(after.completion_evidence.satisfied, true);
  const done = await _tradeCompleteMyJobForTest(makeClient(t), { jobId: JOB_FENCE }, lead as any, access);
  assert(done.completion_evidence);
  assertEquals(done.completion_evidence.satisfied, true);
  assertEquals(t.jobs.find((j: any) => j.id === JOB_FENCE).status, "complete");
});

Deno.test("waive_neighbour_signoff: a reason is logged on the job and replaces the sign-off requirement", async () => {
  const t = woodvaleSeed();
  const lead = viewer(LEAD, "lead_installer");
  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  await assertRejects(
    () => _tradeWaiveNeighbourSignoffForTest(makeClient(t), { jobId: JOB_FENCE, reason: "" }, lead as any, access),
    Error,
    "Say why",
  );
  const res = await _tradeWaiveNeighbourSignoffForTest(makeClient(t), { jobId: JOB_FENCE, reason: "Front boundary fence, no neighbour" }, lead as any, access);
  assertEquals(res.ok, true);
  assert(res.completion_evidence);
  assertEquals(res.completion_evidence.waived, true);
  assertEquals(res.completion_evidence.signoffs_required, 0);
  const ev = t.job_events.find((e: any) => e.event_type === "neighbour_signoff_waived");
  assertEquals(ev.detail_json.reason, "Front boundary fence, no neighbour");
  assertEquals(ev.user_id, LEAD);
  // A stranger cannot waive.
  await assertRejects(
    () => _tradeWaiveNeighbourSignoffForTest(makeClient(t), { jobId: JOB_FENCE, reason: "nope" }, viewer(STRANGER, "crew") as any, access),
    Error,
  );
});

Deno.test("patio job: completion_evidence does not apply", async () => {
  const t = seed();
  const p = await _tradeJobDetailForTest(makeClient(t), new URLSearchParams({ jobId: JOB_PATIO }), viewer(CREW, "crew") as any, false);
  assert(p.completion_evidence);
  assertEquals(p.completion_evidence.applies, false);
  assertEquals(p.completion_evidence.satisfied, true);
});

// ── log_my_job_hours: one tap puts the hours on the trade's own week ─────────
Deno.test("log_my_job_hours: writes hours onto the trade's own assignment, completes it, dates it, audits it", async () => {
  const t = woodvaleSeed();
  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  const lead = viewer(LEAD, "lead_installer");
  const res = await _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: "2", source: "roof_report" }, lead as any, access);
  assertEquals(res.ok, true);
  assertEquals(res.hours, 2);
  const a = t.job_assignments.find((r: any) => r.id === "a-lead");
  assertEquals(a.hours_worked, 2);
  assertEquals(a.status, "complete");
  assert(a.completed_at, "completed_at stamped");
  assert(/^\d{4}-\d{2}-\d{2}$/.test(a.scheduled_date), "undated assignment is dated today so my_hours lists it");
  assertEquals(res.assignment.id, "a-lead");
  assert(/^\d{4}-\d{2}-\d{2}$/.test(res.week_ending));
  assertEquals(new Date(res.week_ending + "T00:00:00Z").getUTCDay(), 0, "week ends on a Sunday");
  const ev = t.job_events.filter((e: any) => e.event_type === "trade_hours_logged");
  assertEquals(ev.length, 1);
  assertEquals(ev[0].detail_json.hours, 2);
  assertEquals(ev[0].detail_json.source, "roof_report");
  assertEquals(ev[0].detail_json.previous_hours, null);
  // Someone else's assignment on the same job is untouched.
  assertEquals(t.job_assignments.find((r: any) => r.id === "a-crew").hours_worked, undefined);
});

Deno.test("log_my_job_hours: a re-tap replaces the hours (never doubles) and rounds to the quarter hour", async () => {
  const t = woodvaleSeed();
  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  const lead = viewer(LEAD, "lead_installer");
  await _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: 2 }, lead as any, access);
  const res = await _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: 3.1 }, lead as any, access);
  assertEquals(res.hours, 3);
  assertEquals(t.job_assignments.find((r: any) => r.id === "a-lead").hours_worked, 3);
  const ev = t.job_events.filter((e: any) => e.event_type === "trade_hours_logged");
  assertEquals(ev[1].detail_json.previous_hours, 2);
});

Deno.test("log_my_job_hours: refuses bad hours and an assignment already on an invoice", async () => {
  const t = woodvaleSeed();
  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  const lead = viewer(LEAD, "lead_installer");
  for (const bad of [0, -1, 25, "lots", null]) {
    await assertRejects(() => _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: bad }, lead as any, access), Error, "hours");
  }
  t.job_assignments.find((r: any) => r.id === "a-lead").invoiced_in = "INV-0042";
  await assertRejects(
    () => _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: 2 }, lead as any, access),
    Error,
    "already on invoice INV-0042",
  );
  assertEquals(t.job_assignments.find((r: any) => r.id === "a-lead").hours_worked, undefined);
});

Deno.test("log_my_job_hours: a trade with no assignment on a non make-safe job is refused (office allocates)", async () => {
  const t = woodvaleSeed();
  const access = { orgId: ORG_A, managedVerticals: [] as string[] };
  // The crew member is on JOB_FENCE too; move them off it so they have no assignment.
  t.job_assignments = t.job_assignments.filter((r: any) => r.id !== "a-crew");
  await assertRejects(
    () => _tradeLogMyJobHoursForTest(makeClient(t), { jobId: JOB_FENCE, hours: 2 }, viewer(CREW, "lead_installer") as any, access),
    Error,
  );
  assertEquals(t.job_assignments.filter((r: any) => r.user_id === CREW && r.job_id === JOB_FENCE).length, 0);
});

Deno.test("pickHoursAssignment: prefers in_progress, then the latest scheduled/confirmed, then the latest complete; never observers", () => {
  const pick = _pickHoursAssignmentForTest;
  assertEquals(pick([]), null);
  assertEquals(pick([{ id: "x", status: "cancelled" }]), null);
  assertEquals(pick([{ id: "obs", status: "scheduled", role: "makesafe_open" }]), null);
  assertEquals(pick([
    { id: "c1", status: "complete", scheduled_date: "2026-09-01" },
    { id: "c2", status: "complete", scheduled_date: "2026-09-05" },
  ]).id, "c2");
  assertEquals(pick([
    { id: "c2", status: "complete", scheduled_date: "2026-09-05" },
    { id: "s1", status: "scheduled", scheduled_date: "2026-09-02" },
    { id: "s2", status: "confirmed", scheduled_date: "2026-09-04" },
  ]).id, "s2");
  assertEquals(pick([
    { id: "s2", status: "confirmed", scheduled_date: "2026-09-04" },
    { id: "ip", status: "in_progress", scheduled_date: "2026-09-01" },
  ]).id, "ip");
});

// ── my_money: earned / paid / owed with a bad legacy row in the mix ──────────
Deno.test("my_money: totals by month and FY, paid state from Xero, one bad split row degrades alone", async () => {
  const t = woodvaleSeed();
  t.users.push({ id: "u-hugo", org_id: ORG_A, name: "Hugo", role: "lead_installer", trade_tier: 1, abn: "36 332 272 781", invoice_type: "hourly", trade_details: { gstRegistered: true }, xero_contact_id: "xc-1" });
  t.trade_invoices = [
    { id: "ti-paid", user_id: "u-hugo", invoice_number: "SW-INV-H-260801-020", week_end: "2026-08-02", status: "paid", xero_bill_status: "PAID", paid_at: "2026-08-10", amount_paid: 2420.6, subtotal_ex: 2470, gst: 247, gst_on: true, super_rate: 0.12, super_amount: 296.4, gross_earned: 2470, net_pay: 2173.6, total_inc: 2717, created_at: "2026-08-01T00:00:00Z" },
    { id: "ti-owed", user_id: "u-hugo", invoice_number: "SW-INV-H-260904-026", week_end: "2026-09-06", status: "pushed_to_xero", xero_bill_status: "AUTHORISED", amount_paid: 0, subtotal_ex: 1000, gst: 100, gst_on: true, super_rate: 0.12, super_amount: 120, gross_earned: 1000, net_pay: 880, total_inc: 1100, created_at: "2026-09-04T00:00:00Z" },
    // Legacy: a split that cannot reconcile (super with no gross).
    { id: "ti-bad", user_id: "u-hugo", week_end: "2026-09-06", status: "pushed_to_xero", xero_bill_status: "DRAFT", amount_paid: 0, subtotal_ex: 500, gst: 0, gst_on: false, super_amount: 999, gross_earned: null, net_pay: null, total_inc: 500, created_at: "2026-09-05T00:00:00Z" },
    { id: "ti-other", user_id: LEAD, week_end: "2026-09-06", status: "paid", xero_bill_status: "PAID", amount_paid: 50, total_inc: 55, created_at: "2026-09-05T00:00:00Z" },
  ];
  const me = { id: "u-hugo", email: "hugo@example.test", orgId: ORG_A, role: "lead_installer", managedVerticals: [] as string[] };
  const res = await _myMoneyForTest(makeClient(t), me as any, new URLSearchParams({ today: "2026-09-08" }));
  assertEquals(res.profile.gst_registered, true);
  assertEquals(res.profile.abn, "36 332 272 781");
  assertEquals(res.fy_label, "FY 2026/27");
  assertEquals(res.invoices.length, 3, "only my invoices");
  const bad = res.invoices.find((r: any) => r.id === "ti-bad");
  assert(bad);
  assertEquals(bad.figures_ok, false);
  assertEquals(bad.payable, 500, "cash figure still counts");
  assertEquals(res.month.invoices, 2);
  assertEquals(res.month.outstanding, 1480);
  assertEquals(res.fytd.paid_total, 2420.6);
  assertEquals(res.fytd.super_amount, 416.4);
  assertEquals(res.fytd.gst, 347);
  assertEquals(res.fytd.figures_incomplete, 1);
  assertEquals(res.months.map((m: any) => m.month), ["2026-09", "2026-08"]);
  const paid = res.invoices.find((r: any) => r.id === "ti-paid");
  assert(paid);
  assertEquals(paid.paid, true);
  assertEquals(paid.paid_at, "2026-08-10");
});

// Group WO field-ready V10: the office adds lines to a crew bill in Xero after
// our push. my_money is what the crew member reads as their pay, so it must be
// what Xero pays, each change named. Rows are Anthony's real invoices with the
// changes xero-sync records from their Xero bills (copy read 3 Nov 2026).
Deno.test("my_money: pay is what Xero pays after the office's own lines, each named (V10)", async () => {
  const t = woodvaleSeed();
  t.users.push({ id: "u-anthony", org_id: ORG_A, name: "Anthony", role: "crew", trade_tier: 1, invoice_type: "hourly", trade_details: {} });
  const money = (gross: number, superAmount: number, net: number) => ({ subtotal_ex: gross, gross_earned: gross, gst: 0, gst_on: false, super_rate: 0.12, super_amount: superAmount, net_pay: net, total_inc: gross });
  t.trade_invoices = [
    // SW-INV-A-261015-020: paid 16 Oct, Xero 581.68 after "Back payment on over payment" -50.00 (712).
    { id: "ti-a-020", user_id: "u-anthony", invoice_number: "SW-INV-A-261015-020", week_start: "2026-10-05", week_end: "2026-10-11", status: "paid", xero_bill_status: "PAID", paid_at: "2026-10-16", amount_paid: 581.68, ...money(672, 80.64, 631.68), created_at: "2026-10-15T11:33:14Z",
      xero_bill_total: 581.68, xero_adjustments_ex: -50, xero_adjustment_lines: [{ description: "Back payment on over payment", amount: -50, account_code: "712", kind: "office_line" }] },
    // SW-INV-A-261101-023: open, Xero 234.26 after "Repay Over payment" -50.00 (712).
    { id: "ti-a-023", user_id: "u-anthony", invoice_number: "SW-INV-A-261101-023", week_start: "2026-10-26", week_end: "2026-11-01", status: "pushed_to_xero", xero_bill_status: "AUTHORISED", amount_paid: 0, ...money(302.4, 36.29, 284.26), created_at: "2026-11-01T13:36:26Z",
      xero_bill_total: 234.26, xero_adjustments_ex: -50, xero_adjustment_lines: [{ description: "Repay Over payment", amount: -50, account_code: "712", kind: "office_line" }] },
  ];
  const me = { id: "u-anthony", email: "anthony@example.test", orgId: ORG_A, role: "crew", managedVerticals: [] as string[] };
  const res = await _myMoneyForTest(makeClient(t), me as any, new URLSearchParams({ today: "2026-11-03" }));
  const open: any = res.invoices.find((r: any) => r.id === "ti-a-023");
  assertEquals(open.payable, 234.26, "owed what Xero will pay");
  assertEquals(open.outstanding, 234.26);
  assertEquals(open.xero_adjustments.lines.map((l: any) => [l.description, l.amount]), [["Repay Over payment", -50]]);
  const paid: any = res.invoices.find((r: any) => r.id === "ti-a-020");
  assertEquals(paid.payable, 581.68);
  assertEquals(paid.xero_pays, 581.68);
  assertEquals(res.month.outstanding, 234.26);
  assertEquals(res.fytd.paid_total, 581.68);
});

Deno.test("presentTradeInvoiceSafe: a bad split row is returned flagged instead of throwing", () => {
  const out = _presentTradeInvoiceSafeForTest({ id: "x", super_amount: 999, gross_earned: null, net_pay: null, total_inc: 500 });
  assertEquals(out.id, "x");
  assertEquals(out.trade_payable, null);
  assertEquals(typeof out.figures_error, "string");
});

// ── complete-to-invoice: the trade's own work orders complete with the job ──
Deno.test("complete_my_job: the trade's own work order goes complete and the response names the invoice lane", async () => {
  const t = woodvaleSeed();
  t.work_orders[0].assigned_user_id = LEAD;
  t.work_orders[0].org_id = ORG_A;
  t.work_orders.push({ id: "wo-other", job_id: JOB_FENCE, org_id: ORG_A, wo_number: "WO-2", status: "sent", assigned_user_id: CREW, scope_items: [{ description: "x", quantity: 1, unit: "ea", rate: 1 }] });
  t.users.push({ id: "u-henry", org_id: ORG_A, name: "Henry", role: "lead_installer", trade_tier: 1, invoice_type: "per_metre" });
  const lead = { id: LEAD, email: "lead@example.test", orgId: ORG_A, role: "lead_installer", managedVerticals: [] as string[] };
  const res = await _completeMyWorkOrdersForInvoiceForTest(makeClient(t), lead as any, { id: JOB_FENCE });
  assertEquals(res.lane, "hours", "an hourly trade is paid through hours");
  assertEquals(res.work_orders.length, 1, "only my own work order");
  assertEquals(res.work_orders[0].id, "wo-1");
  assertEquals(res.work_orders[0].priced, true);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(res.work_orders[0].week_end));
  assertEquals(t.work_orders.find((w: any) => w.id === "wo-1").status, "complete");
  assert(t.work_orders.find((w: any) => w.id === "wo-1").completed_at, "completed_at anchors the invoice week");
  assertEquals(t.work_orders.find((w: any) => w.id === "wo-other").status, "sent", "someone else's work order is untouched");
  assertEquals(t.job_events.filter((e: any) => e.event_type === "work_order_completed_by_trade").length, 1);

  // Per-metre trade: the weekly work-order lane. Second call is idempotent.
  t.work_orders[0].assigned_user_id = "u-henry";
  const henry = { id: "u-henry", email: "henry@example.test", orgId: ORG_A, role: "lead_installer", managedVerticals: [] as string[] };
  const res2 = await _completeMyWorkOrdersForInvoiceForTest(makeClient(t), henry as any, { id: JOB_FENCE });
  assertEquals(res2.lane, "weekly_work_order");
  assertEquals(res2.work_orders[0].already_complete, true);
  assertEquals(t.job_events.filter((e: any) => e.event_type === "work_order_completed_by_trade").length, 1, "no second event on a repeat");
});

Deno.test("group end-work: missing or stale client confirmation leaves the job open before any completion write",async()=>{
 const t=woodvaleSeed();const lead=viewer(LEAD,"lead_installer");
 const job=t.jobs.find((j:any)=>j.id===JOB_FENCE);job.type="patio";
 t.group_work_orders=[{id:"group-confirmation",org_id:ORG_A,job_id:JOB_FENCE,status:"open",split_frozen_at:null,hours_changed_at:"2026-11-06T05:00:00Z"}];
 t.feature_flags=(t.feature_flags||[]).filter((f:any)=>f.flag_name!=="trade_invoice_requires_client_signoff_v1");
 t.feature_flags.push({flag_name:"trade_invoice_requires_client_signoff_v1",enabled:true});
 const access={orgId:ORG_A,managedVerticals:[] as string[]};
 await assertRejects(()=>_tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,access),Error,"client must sign off the current work");
 assertEquals(job.status,"processing");
 t.job_client_signoffs=[{id:"confirmation",org_id:ORG_A,job_id:JOB_FENCE,method:"office_on_behalf",happy:true,signed_name:"Invented Client",created_at:"2026-11-06T06:00:00Z",client_confirmed_on:"2026-11-06",work_done:"Installed agreed patio",captured_by:LEAD,captured_by_actor:"user:"+LEAD,capture_auth_source:"jwt",confirmation_kind:"written_confirmation",confirmation_reference:"Client email: invented reference"}];
 const done=await _tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,access);
 assertEquals(job.status,"complete");assertEquals(done.client_signoff.counts,true);
 job.status="processing";t.group_work_orders[0].signoff_required_after="2026-11-06T06:01:00Z";
 await assertRejects(()=>_tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,access),Error,"client must sign off the current work");
 assertEquals(job.status,"processing");
 t.job_client_signoffs[0].created_at="2026-11-06T06:02:00Z";
 t.job_client_signoffs[0].client_confirmed_on="2026-11-05";
 await assertRejects(()=>_tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,access),Error,"client must sign off the current work");
 assertEquals(job.status,"processing","an older dated confirmation cannot become fresh by being entered after reopening");
 // With the sign-off gate switch off, completion succeeds without blocking on client sign-off.
 t.feature_flags=t.feature_flags.filter((f:any)=>f.flag_name!=="trade_invoice_requires_client_signoff_v1");
 const doneNoGate=await _tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,access);
 assertEquals(job.status,"complete");assertEquals(Boolean(doneNoGate),true);
});

Deno.test("group-required patio without setup: installer completion refuses before changing the job",async()=>{
 const t=woodvaleSeed();const lead=viewer(LEAD,"lead_installer");
 const job=t.jobs.find((j:any)=>j.id===JOB_FENCE);job.type="patio";
 t.group_work_orders=[];t.feature_flags=(t.feature_flags||[]).filter((f:any)=>f.flag_name!=="patio_pay_group_only_v1" && f.flag_name!=="trade_invoice_requires_client_signoff_v1");
 t.feature_flags.push({flag_name:"patio_pay_group_only_v1",enabled:true},{flag_name:"trade_invoice_requires_client_signoff_v1",enabled:true});
 await assertRejects(()=>_tradeCompleteMyJobForTest(makeClient(t),{jobId:JOB_FENCE},lead as any,{orgId:ORG_A,managedVerticals:[]}),Error,"client must sign off the current work");
 assertEquals(job.status,"processing");
});

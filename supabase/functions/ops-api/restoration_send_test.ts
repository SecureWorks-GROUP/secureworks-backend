import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type SesEffectClaim,
  type SesEffectState,
  type SesExternalEffect,
  type SesExternalEffectStore,
} from "./ses_external_effects.ts";
import {
  assertRestorationInvoiceSendable,
  resolveRestorationPackRoles,
  resolveRestorationRecipient,
  restorationPackBody,
  restorationPackSubject,
  restorationSendBody,
  restorationQuoteNumberFromFileName,
  restorationSendSubject,
  sendRestorationDocumentAction,
} from "./restoration_send.ts";
import { SesActionError } from "./ses_reporting_actions.ts";

const JOB_ID = "b94fe335-6047-43eb-bd8c-a6df770eb505";
const AMBER = "coordinator@builder.example";
const PDF = new TextEncoder().encode("%PDF-1.4\n% restoration-send-test\n%%EOF\n");

class MemoryEffectStore implements SesExternalEffectStore {
  row: SesExternalEffect | null = null;
  dispatches = 0;
  claim(effect: Omit<SesExternalEffect, "state">, _owner: string): Promise<SesEffectClaim> {
    if (!this.row) {
      this.row = { ...effect, state: "reserved", id: "effect-1" };
      return Promise.resolve({ effect: { ...this.row }, claim_mode: "dispatch", duplicate_refused: false });
    }
    return Promise.resolve({
      effect: { ...this.row },
      claim_mode: this.row.state === "confirmed" ? "confirmed" : "reconcile",
      duplicate_refused: true,
    });
  }
  transition(
    operationKey: string,
    from: SesEffectState,
    to: SesEffectState,
    _eventKind: string,
    detail: Record<string, unknown>,
    _actor: string,
  ): Promise<SesExternalEffect> {
    if (!this.row || this.row.operation_key !== operationKey || this.row.state !== from) {
      return Promise.reject(new Error("bad transition"));
    }
    this.row = {
      ...this.row,
      state: to,
      external_id: String(detail.external_id || this.row.external_id || "") || null,
      provider_digest: (detail.provider_digest as Record<string, unknown>) || this.row.provider_digest,
    };
    if (to === "dispatching") this.dispatches++;
    return Promise.resolve({ ...this.row });
  }
}

type Row = Record<string, unknown>;

function makeClient(opts: {
  family?: string;
  invoiceStatus?: string;
  invoiceJobId?: string;
  recipients?: string[];
  cc?: string[];
  quoteDoc?: boolean;
} = {}) {
  const tables: Record<string, Row[]> = {
    jobs: [{
      id: JOB_ID,
      org_id: "00000000-0000-0000-0000-000000000001",
      type: "makesafe",
      job_number: "SWMS-261709",
      status: "in_progress",
      metadata: { makesafe_job_family: opts.family ?? "restoration" },
      site_address: "18A Devon Way",
      site_suburb: "Lynwood",
    }],
    makesafe_job_details: [{
      job_id: JOB_ID,
      requesting_company_id: "co-1",
      requesting_company_slug: "mlb",
      external_ref: "MLR-41228",
    }],
    makesafe_companies: [{ id: "co-1", slug: "mlb", name: "ML Builders", restoration_recipients: opts.recipients ?? [AMBER], restoration_cc: opts.cc ?? [] }],
    xero_invoices: [{
      xero_invoice_id: "inv-1",
      invoice_number: "INV-1891",
      invoice_type: "ACCREC",
      status: opts.invoiceStatus ?? "AUTHORISED",
      total: 275,
      amount_due: 275,
      reference: "MLR-41228",
      job_id: opts.invoiceJobId ?? JOB_ID,
    }],
    job_documents: opts.quoteDoc === false ? [] : [{
      id: "doc-q2",
      job_id: JOB_ID,
      type: "other",
      file_name: "Restoration Quote - SWMS-261709-Q2.pdf",
      pdf_url: "https://storage.example/quote-q2.pdf",
      storage_url: null,
      metadata: { restoration_document: "quote", quote_number: "SWMS-261709-Q2" },
      created_at: "2026-11-12T09:00:00Z",
    }],
    job_events: [],
  };
  const inserted: Row[] = [];
  function builder(table: string) {
    const filters: Array<(r: Row) => boolean> = [];
    let single = false;
    const run = () => {
      const rows = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
      return { data: single ? rows[0] ?? null : rows, error: null };
    };
    const chain: any = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      order: () => chain,
      limit: () => Promise.resolve(run()),
      maybeSingle: () => {
        single = true;
        return Promise.resolve(run());
      },
      insert: (row: Row) => {
        inserted.push({ table, ...row });
        return Promise.resolve({ error: null });
      },
    };
    return chain;
  }
  return { client: { from: builder }, inserted };
}

function deps(store: MemoryEffectStore, sends: Row[]) {
  let sent: Record<string, unknown> | null = null;
  return {
    makeMailGateway: (load: (h: string[]) => Promise<unknown[]>) => ({
      createDraftAndSend: async (route: Record<string, any>, context: any) => {
        const atts = await load(route.attachment_hashes);
        sends.push({ route, atts });
        sent = { message_id: "msg-1", operation_token: context.external_token };
        return sent as any;
      },
      reconcileSent: () => Promise.resolve((sent ? [sent] : []) as any),
    }),
    effectStore: store,
    fetchInvoicePdf: (_id: string) => Promise.resolve(PDF),
    fetchDocumentBytes: (_url: string) => Promise.resolve(PDF),
  };
}

const API = { mode: "api_key" as const, user: null };

Deno.test("restoration send: an authorised invoice goes to the builder's restoration contact, ses@ copied", async () => {
  const { client, inserted } = makeClient();
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "invoice", to: AMBER.toUpperCase(), xero_invoice_id: "inv-1", dry_run: false },
    deps(store, sends) as any,
  );
  assertEquals(result.success, true);
  assertEquals(result.to, [AMBER]);
  assertEquals(result.cc, ["ses@secureworkswa.com.au"]);
  assertEquals(sends.length, 1);
  assertStringIncludes(String((sends[0].route as Row).subject), "INV-1891");
  assertEquals(store.row?.effect_kind, "restoration_send");
  assertEquals(store.row?.state, "confirmed");
  assert(inserted.some((r) => r.event_type === "restoration_document_sent"));
});

Deno.test("restoration send: dry run sends nothing and claims nothing", async () => {
  const { client } = makeClient();
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "quote", to: AMBER },
    deps(store, sends) as any,
  );
  assertEquals(result.dry_run, true);
  assertEquals(sends.length, 0);
  assertEquals(store.row, null);
  assertEquals((result.document as Row).job_document_id, "doc-q2");
  assertStringIncludes(String(result.subject), "Quote SWMS-261709-Q2");
});

Deno.test("restoration send: a DRAFT, another job's or a purchase invoice is refused", async () => {
  for (const [opts, code] of [
    [{ invoiceStatus: "DRAFT" }, "restoration_send_invoice_not_authorised"],
    [{ invoiceJobId: "other-job" }, "restoration_send_invoice_other_job"],
  ] as const) {
    const { client } = makeClient(opts);
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "invoice", to: AMBER, xero_invoice_id: "inv-1" },
          deps(new MemoryEffectStore(), []) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), code);
  }
  try {
    assertRestorationInvoiceSendable({ job_id: JOB_ID, invoice_type: "ACCPAY", status: "AUTHORISED" }, JOB_ID);
    throw new Error("expected refusal");
  } catch (e) {
    assertEquals(refusalCode(e), "restoration_send_invoice_not_sales");
  }
});

Deno.test("restoration send: a make-safe card, an unlisted address and a routine are refused", async () => {
  const cases: Array<[Parameters<typeof makeClient>[0], Record<string, unknown>, unknown, string]> = [
    [{ family: "general_makesafe" }, { to: AMBER }, API, "restoration_send_not_restoration"],
    [{}, { to: "someone@else.example" }, API, "restoration_send_to_not_allowed"],
    [{}, { to: AMBER }, { mode: "routine", user: null }, "restoration_send_privileged_only"],
    [{}, { to: AMBER }, { mode: "jwt", user: { id: "u", email: "t@x", role: "lead_installer" } }, "restoration_send_privileged_only"],
  ];
  for (const [opts, extra, auth, code] of cases) {
    const { client } = makeClient(opts);
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          auth as any,
          { job_id: JOB_ID, kind: "invoice", xero_invoice_id: "inv-1", ...extra },
          deps(new MemoryEffectStore(), []) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), code);
  }
});

Deno.test("restoration send: no quote document on the job is refused", async () => {
  const { client } = makeClient({ quoteDoc: false });
  const err = await assertRejects(
    () =>
      sendRestorationDocumentAction(
        client,
        API,
        { job_id: JOB_ID, kind: "quote", to: AMBER },
        deps(new MemoryEffectStore(), []) as any,
      ),
    SesActionError,
  );
  assertEquals(refusalCode(err), "restoration_send_quote_missing");
});

Deno.test("restoration send: subject and body are plain and carry the builder reference", () => {
  assertEquals(
    restorationSendSubject({ kind: "invoice", documentLabel: "INV-1891", builderRef: "MLR-41228", site: "18A Devon Way, Lynwood", jobNumber: "SWMS-261709" }),
    "Tax invoice INV-1891 | MLR-41228 | 18A Devon Way, Lynwood",
  );
  const body = restorationSendBody({ kind: "quote", documentLabel: "Q2", builderRef: "MLR-41228", site: "Lynwood" });
  assertStringIncludes(body, "Please find attached our quote Q2 for MLR-41228, Lynwood.");
  assertEquals(resolveRestorationRecipient(" Coordinator@Builder.Example ", [AMBER]), AMBER);
});

function refusalCode(error: unknown): string | undefined {
  return ((error as SesActionError).refusal as { code?: string }).code;
}

Deno.test("restoration send: a filed quote's number is read from its file name", () => {
  assertEquals(restorationQuoteNumberFromFileName("Restoration Quote - SWMS-261709-Q1 - 64545.pdf"), "SWMS-261709-Q1");
  assertEquals(restorationQuoteNumberFromFileName("Restoration Quote - SWRESTO-261800-Q2.pdf"), "SWRESTO-261800-Q2");
  // A job number with letters in it (the made-up SWRESTO-TEST01) still gives the quote number,
  // so the subject never repeats the whole file name.
  assertEquals(restorationQuoteNumberFromFileName("Restoration Quote - SWRESTO-TEST01-Q1 - MLR-TEST01.pdf"), "SWRESTO-TEST01-Q1");
  assertEquals(restorationQuoteNumberFromFileName("quote.pdf"), "");
});

Deno.test("restoration send: the builder's restoration_cc is copied beside ses@, never the To twice", async () => {
  const { client } = makeClient({ cc: ["MLB.Mailer@PrimeEco.tech", AMBER, "ses@secureworkswa.com.au"] });
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "invoice", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
    deps(store, sends) as any,
  );
  assertEquals(result.cc, ["ses@secureworkswa.com.au", "mlb.mailer@primeeco.tech"]);
  assertEquals((sends[0].route as Row).cc, ["ses@secureworkswa.com.au", "mlb.mailer@primeeco.tech"]);
});

// ── kind "pack": the report, the quote and the invoice in one email ─────────

const REPORT_PDF = new TextEncoder().encode("%PDF-1.4\n% restoration-pack-report\n%%EOF\n");
const QUOTE_PDF = new TextEncoder().encode("%PDF-1.4\n% restoration-pack-quote\n%%EOF\n");
const INVOICE_PDF = new TextEncoder().encode("%PDF-1.4\n% restoration-pack-invoice\n%%EOF\n");

function packDeps(store: MemoryEffectStore, sends: Row[], over: Record<string, unknown> = {}) {
  return {
    ...deps(store, sends),
    fetchInvoicePdf: (_id: string) => Promise.resolve(INVOICE_PDF),
    fetchDocumentBytes: (_url: string) => Promise.resolve(QUOTE_PDF),
    resolveReport: (_jobId: string, preferred: string | null) =>
      Promise.resolve({
        job_document_id: preferred || "doc-report",
        file_name: "Restoration Report - SWMS-261709.pdf",
        bytes: REPORT_PDF,
        provenance_satisfied: "job_document_bound",
      }),
    ...over,
  };
}

Deno.test("restoration send: a pack is one email carrying the report, the quote and the invoice", async () => {
  const { client, inserted } = makeClient({ cc: ["mailer@builder.example"] });
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
    packDeps(store, sends) as any,
  );
  assertEquals(result.success, true);
  assertEquals(result.kind, "pack");
  assertEquals(sends.length, 1);
  const route = sends[0].route as Row;
  const atts = sends[0].atts as Array<Row>;
  assertEquals(atts.length, 3);
  assertEquals(atts.map((a) => a.name), [
    "Restoration Report - SWMS-261709.pdf",
    "Restoration Quote - SWMS-261709-Q2.pdf",
    "INV-1891.pdf",
  ]);
  assertEquals((route.attachment_hashes as string[]).length, 3);
  assertEquals(route.recipients, [AMBER]);
  assertEquals(route.cc, ["ses@secureworkswa.com.au", "mailer@builder.example"]);
  assertEquals(
    route.subject,
    "Report, quote SWMS-261709-Q2 and tax invoice INV-1891 | MLR-41228 | 18A Devon Way, Lynwood",
  );
  assertEquals((result.documents as Row[]).map((d) => d.role), ["report", "quote", "invoice"]);
  assertEquals((result.attachments as Row[]).length, 3);
  assertEquals(result.document, undefined);
  assertEquals(store.dispatches, 1);
  assertEquals(store.row?.state, "confirmed");
  assertEquals(inserted.filter((r) => r.event_type === "restoration_document_sent").length, 1);
});

Deno.test("restoration send: a pack dry run sends nothing and shows every attachment", async () => {
  const { client } = makeClient();
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1" },
    packDeps(store, sends) as any,
  );
  assertEquals(result.dry_run, true);
  assertEquals(sends.length, 0);
  assertEquals(store.row, null);
  assertEquals((result.attachments as Row[]).map((a) => a.role), ["report", "quote", "invoice"]);
  assertStringIncludes(String(result.body), "- Our report");
  assertStringIncludes(String(result.body), "- Our quote SWMS-261709-Q2");
  assertStringIncludes(String(result.body), "- Our tax invoice INV-1891");
});

Deno.test("restoration send: a pack refuses whole when one part cannot go", async () => {
  // A DRAFT invoice.
  {
    const { client } = makeClient({ invoiceStatus: "DRAFT" });
    const sends: Row[] = [];
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
          packDeps(new MemoryEffectStore(), sends) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), "restoration_send_invoice_not_authorised");
    assertEquals(sends.length, 0);
  }
  // No invoice named.
  {
    const { client } = makeClient();
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "pack", to: AMBER, dry_run: false },
          packDeps(new MemoryEffectStore(), []) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), "restoration_send_invoice_required");
  }
  // No quote on the job.
  {
    const { client } = makeClient({ quoteDoc: false });
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
          packDeps(new MemoryEffectStore(), []) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), "restoration_send_quote_missing");
  }
  // A part that is not a PDF.
  {
    const { client } = makeClient();
    const sends: Row[] = [];
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
          packDeps(new MemoryEffectStore(), sends, {
            fetchInvoicePdf: () => Promise.resolve(new TextEncoder().encode("<html>not a pdf</html>")),
          }) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), "restoration_send_not_pdf");
    assertEquals(sends.length, 0);
  }
  // Two parts with the same bytes.
  {
    const { client } = makeClient();
    const err = await assertRejects(
      () =>
        sendRestorationDocumentAction(
          client,
          API,
          { job_id: JOB_ID, kind: "pack", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
          packDeps(new MemoryEffectStore(), [], { fetchInvoicePdf: () => Promise.resolve(QUOTE_PDF) }) as any,
        ),
      SesActionError,
    );
    assertEquals(refusalCode(err), "restoration_send_pack_duplicate_document");
  }
});

Deno.test("restoration send: a pack may be the report and the invoice only, and keeps the To rule", async () => {
  const { client } = makeClient({ quoteDoc: false });
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    {
      job_id: JOB_ID,
      kind: "pack",
      to: AMBER,
      xero_invoice_id: "inv-1",
      documents: ["invoice", "report"],
      report_document_id: "doc-report-7",
      dry_run: false,
    },
    packDeps(store, sends) as any,
  );
  assertEquals((result.documents as Row[]).map((d) => d.role), ["report", "invoice"]);
  assertEquals((result.documents as Row[])[0].job_document_id, "doc-report-7");
  assertEquals((sends[0].atts as Row[]).length, 2);
  assertEquals(String((sends[0].route as Row).subject).startsWith("Report and tax invoice INV-1891"), true);
  assertEquals(String(result.body).includes("proceed with the quoted works"), false);

  const other = makeClient();
  const err = await assertRejects(
    () =>
      sendRestorationDocumentAction(
        other.client,
        API,
        { job_id: JOB_ID, kind: "pack", to: "someone@else.example", xero_invoice_id: "inv-1", dry_run: false },
        packDeps(new MemoryEffectStore(), []) as any,
      ),
    SesActionError,
  );
  assertEquals(refusalCode(err), "restoration_send_to_not_allowed");
});

Deno.test("restoration send: pack parts are a closed list of at least two, always in one order", () => {
  assertEquals(resolveRestorationPackRoles(undefined), ["report", "quote", "invoice"]);
  assertEquals(resolveRestorationPackRoles(["invoice", "quote"]), ["quote", "invoice"]);
  for (const bad of [["report"], ["report", "report"], ["report", "photos"], "report,quote", []]) {
    let code = "";
    try {
      resolveRestorationPackRoles(bad);
    } catch (err) {
      code = refusalCode(err);
    }
    assertEquals(code, "restoration_send_pack_documents_invalid");
  }
  const parts = [
    { role: "report" as const, label: "report" },
    { role: "quote" as const, label: "SWRESTO-1-Q1" },
  ];
  assertEquals(
    restorationPackSubject({ parts, builderRef: "MLB-1", site: "", jobNumber: "SWRESTO-1" }),
    "Report and quote SWRESTO-1-Q1 | MLB-1 | SWRESTO-1",
  );
  assertStringIncludes(restorationPackBody({ parts, builderRef: "MLB-1", site: "1 Test St", note: "A note." }), "A note.");
});

Deno.test("restoration send: a single invoice send is unchanged by the pack kind", async () => {
  const { client } = makeClient();
  const store = new MemoryEffectStore();
  const sends: Row[] = [];
  const result = await sendRestorationDocumentAction(
    client,
    API,
    { job_id: JOB_ID, kind: "invoice", to: AMBER, xero_invoice_id: "inv-1", dry_run: false },
    deps(store, sends) as any,
  );
  assertEquals(Object.keys(result).includes("documents"), false);
  assertEquals((result.attachment as Row).name, "INV-1891.pdf");
  assertEquals((result.document as Row).invoice_number, "INV-1891");
  assertEquals(((sends[0].route as Row).attachment_hashes as string[]).length, 1);
});

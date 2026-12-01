import { assertEquals, assert, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  FAST_REIMBURSEMENT_FLAG,
  FINANCE_REIMBURSEMENT_EMAIL,
  ESTHER_FALLBACK_PHONE,
  buildFastReimbursementBillBody,
  buildEstherReimbursementSms,
  inferReceiptGstStatus,
  processFastPersonalReimbursement,
} from "./expense_reimbursement_fast.ts";

function sampleExpense(overrides: Record<string, any> = {}) {
  return {
    id: "exp-fast-1",
    submitted_by: "user-trade-1",
    submitter_display_name: "Mitch Installer",
    vendor_name: "Bunnings Joondalup",
    receipt_date: new Date().toISOString().slice(0, 10),
    total_amount: 88.00,
    gst_amount: 8.00,
    gst_status: "unknown",
    category: "materials",
    payment_method: "personal_card",
    job_id: "job-1",
    stock_division: null,
    receipt_sha256: "a".repeat(64),
    receipt_storage_bucket: "expense-receipts",
    receipt_storage_path: "2026/receipt-1.jpg",
    receipt_photo_url: "https://example.test/receipt-1.jpg",
    line_items: [{ description: "Postcrete 20kg x4", quantity: 4, unit_price: 22.00, total: 88.00 }],
    status: "pending",
    xero_bill_id: null,
    unbooked_job_id: null,
    jobs: { job_number: "SWF-261700", type: "fencing", client_name: "Jane Smith" },
    ...overrides,
  };
}

Deno.test("fast reimbursement bill — always DRAFT, payable to trade ContactID, carries [job] prefix and Business Unit tracking", () => {
  const body = buildFastReimbursementBillBody(sampleExpense(), {
    tradeName: "Mitch Installer",
    tradeXeroContactId: "xero-contact-mitch",
    jobNumber: "SWF-261700",
    divisionOption: "SW - FENCING",
    accountCode: "400",
  });
  assertEquals(body.Type, "ACCPAY");
  assertEquals(body.Status, "DRAFT");
  assertEquals(body.LineAmountTypes, "Inclusive");
  assertEquals(body.Contact, { ContactID: "xero-contact-mitch" });
  assertStringIncludes(body.Reference, "[SWF-261700]");
  assertStringIncludes(body.LineItems[0].Description, "[SWF-261700] Reimbursement (Bunnings Joondalup): Postcrete 20kg x4");
  assertEquals(body.LineItems[0].AccountCode, "400");
  assertEquals(body.LineItems[0].TaxType, "INPUT");
  assertEquals(body.LineItems[0].Tracking, [{ Name: "Business Unit", Option: "SW - FENCING" }]);
});

Deno.test("inferReceiptGstStatus handles unknown/included/exempt cleanly", () => {
  assertEquals(inferReceiptGstStatus({ gst_status: "unknown", gst_amount: 8.0, total_amount: 88 }), "included");
  assertEquals(inferReceiptGstStatus({ gst_status: "unknown", gst_amount: 0, total_amount: 20 }), "exempt");
  assertEquals(inferReceiptGstStatus({ gst_status: "exempt", gst_amount: 0, total_amount: 20 }), "exempt");
});

Deno.test("Esther SMS text includes trade, dollar total, vendor, job, and finance inbox", () => {
  const sms = buildEstherReimbursementSms({
    tradeName: "Mitch Installer",
    totalAmount: 88,
    vendorName: "Bunnings Joondalup",
    destinationLabel: "SWF-261700 (Jane Smith)",
    xeroBillCreated: true,
  });
  assertStringIncludes(sms, "Mitch Installer");
  assertStringIncludes(sms, "$88.00");
  assertStringIncludes(sms, "SWF-261700");
  assertStringIncludes(sms, FINANCE_REIMBURSEMENT_EMAIL);
});

Deno.test("processFastPersonalReimbursement — creates Xero DRAFT, attaches receipt, emails finance, and texts Esther", async () => {
  const row = sampleExpense();
  const updatedRows: any[] = [];
  const fetchCalls: { url: string; method: string; body?: any }[] = [];
  const smsCalls: { phone: string; message: string }[] = [];
  const draftCalls: any[] = [];
  const xeroPosts: any[] = [];
  const events: any[] = [];

  const client: any = {
    storage: {
      from() {
        return {
          async download() {
            return { data: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: "image/jpeg" }), error: null };
          },
        };
      },
    },
    from(table: string) {
      let eqFilters: [string, unknown][] = [];
      let ilikeVal = "";
      return {
        select() { return this; },
        eq(k: string, v: unknown) { eqFilters.push([k, v]); return this; },
        ilike(_k: string, v: string) { ilikeVal = v; return this; },
        limit() { return this; },
        update(vals: any) { updatedRows.push({ table, vals }); return this; },
        async maybeSingle() {
          if (table === "feature_flags") {
            const flag = eqFilters.find(([k]) => k === "flag_name")?.[1];
            return { data: { enabled: flag === FAST_REIMBURSEMENT_FLAG || flag === "xero_draft_standard_v1" }, error: null };
          }
          if (table === "expense_receipts") return { data: row, error: null };
          if (table === "users") {
            if (ilikeVal.includes("esther")) return { data: { phone: "0417976472" }, error: null };
            return { data: { name: "Mitch Installer", xero_contact_id: "xero-mitch-id" }, error: null };
          }
          return { data: null, error: null };
        },
        then(resolve: (v: unknown) => void) {
          if (table === "feature_flags") {
            const flag = eqFilters.find(([k]) => k === "flag_name")?.[1];
            resolve({ data: [{ enabled: flag === FAST_REIMBURSEMENT_FLAG || flag === "xero_draft_standard_v1" }], error: null });
          } else if (table === "xero_account_rules") {
            resolve({ data: [{ source_kind: "expense_receipt", line_kind: "receipt_job", account_code: "400" }], error: null });
          } else if (table === "xero_tracking_options") {
            resolve({ data: [{ option_name: "SW - FENCING" }], error: null });
          } else {
            resolve({ data: [], error: null });
          }
        },
      };
    },
  };

  const fakeFetch: typeof fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), method: init?.method || "GET", body: init?.body });
    return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
  }) as typeof fetch;

  const res = await processFastPersonalReimbursement(client, {
    orgId: "org-1",
    expenseId: "exp-fast-1",
    preflight: () => ({ ok: true, reasons: [] }),
    receiptHasLiveTradeInvoice: async () => false,
    getToken: async () => ({ accessToken: "tok", tenantId: "ten" }),
    xeroPost: async (path, _t, _ten, body, _m, idem) => {
      xeroPosts.push({ path, body, idem });
      return { Invoices: [{ InvoiceID: "xero-bill-999" }] };
    },
    recordDraft: async (_c, args) => { draftCalls.push(args); },
    sendSms: async (phone, message) => { smsCalls.push({ phone, message }); return true; },
    logEvent: (_c, ev) => { events.push(ev); },
    resendApiKey: "re_test_key",
    fetchImpl: fakeFetch,
  });

  assertEquals(res.ran, true);
  assertEquals(res.xero_bill_id, "xero-bill-999");
  assertEquals(res.receipt_attached, true);
  assertEquals(res.finance_emailed, true);
  assertEquals(res.esther_texted, true);
  assertEquals(res.next_step, "reimbursement_draft_sent");

  // Xero DRAFT created for trade contact with Business Unit tracking
  assertEquals(xeroPosts.length, 1);
  assertEquals(xeroPosts[0].body.Invoices[0].Status, "DRAFT");
  assertEquals(xeroPosts[0].body.Invoices[0].Contact, { ContactID: "xero-mitch-id" });
  assertEquals(xeroPosts[0].body.Invoices[0].LineItems[0].Tracking, [{ Name: "Business Unit", Option: "SW - FENCING" }]);

  // Xero attachment + Resend email both fired
  assert(fetchCalls.some((c) => c.url.includes("/Invoices/xero-bill-999/Attachments/")));
  const resendCall = fetchCalls.find((c) => c.url === "https://api.resend.com/emails");
  assert(resendCall, "Finance Resend email must be sent");
  const emailJson = JSON.parse(String(resendCall!.body));
  assertEquals(emailJson.to, [FINANCE_REIMBURSEMENT_EMAIL]);
  assertEquals(emailJson.attachments.length, 1);

  // Esther texted at her phone
  assertEquals(smsCalls.length, 1);
  assertEquals(smsCalls[0].phone, ESTHER_FALLBACK_PHONE);

  // DB updated to pushed_to_xero + draft registered with hasSourceDocument=true
  assertEquals(updatedRows[0].vals.xero_bill_id, "xero-bill-999");
  assertEquals(updatedRows[0].vals.status, "pushed_to_xero");
  assertEquals(draftCalls[0].hasSourceDocument, true);
  assertEquals(events[0].event_type, "expense.reimbursement_fast_processed");
});

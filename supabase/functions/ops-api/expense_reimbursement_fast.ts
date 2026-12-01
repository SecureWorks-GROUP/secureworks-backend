// Fast trade personal-card reimbursement pathway (v2, behind fast_trade_reimbursement_v1).
//
// When a trade saves a personal_card receipt in the Trade Web App:
//   1. Automatically creates a separate Xero DRAFT ACCPAY bill payable to the trade
//      (account code from xero_account_rules, active Business Unit division tracking
//      tag, [<job_number>] line prefix so xero-invoice-sync links it to job_cost_lines
//      once finance approves it in Xero, due immediately for fast payback).
//   2. Attaches the receipt photo/PDF directly onto the Xero DRAFT bill.
//   3. Emails finance@secureworkswa.com.au (with the receipt attached + Xero link).
//   4. Texts Esther (users.phone for esther@secureworkswa.com.au, fallback 0417976472)
//      via GHL SMS so she knows to process the reimbursement right away.
//
// Always emits Status: 'DRAFT' in Xero — finance reviews & pays in Xero.
// Never fails the trade's receipt save if Xero, Resend, or GHL has a transient issue.

import {
  DIVISION_CATEGORY_NAME,
  accountRuleFor,
  draftDivisionTrackingOption,
  loadDraftStandard,
} from "../_shared/xero_draft_standard.ts";
import { readSwitch } from "../_shared/switch_cache.ts";
import { XERO_API_BASE, MAX_XERO_PDF_BYTES } from "./xero_attachment.ts";

export const FAST_REIMBURSEMENT_FLAG = "fast_trade_reimbursement_v1";
export const FINANCE_REIMBURSEMENT_EMAIL = "finance@secureworkswa.com.au";
export const ESTHER_EMAIL = "esther@secureworkswa.com.au";
export const ESTHER_FALLBACK_PHONE = "0417976472";

export function inferReceiptGstStatus(expense: {
  gst_status?: string | null;
  gst_amount?: number | string | null;
  total_amount?: number | string | null;
}): string {
  const current = String(expense.gst_status || "").trim().toLowerCase();
  if (current && current !== "unknown") return current;
  const gst = expense.gst_amount != null && expense.gst_amount !== ""
    ? Number(expense.gst_amount)
    : NaN;
  if (Number.isFinite(gst) && gst > 0) return "included";
  if (Number.isFinite(gst) && gst === 0) return "exempt";
  return Number(expense.total_amount || 0) > 0 ? "included" : "unknown";
}

function sanitizeReceiptFilename(raw: unknown, contentType = "image/jpeg"): string {
  const cleaned = String(raw || "")
    .split("/")
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 110);
  if (cleaned && /\.(jpe?g|png|webp|pdf)$/i.test(cleaned)) return cleaned;
  const ext = contentType.includes("pdf")
    ? "pdf"
    : contentType.includes("png")
    ? "png"
    : contentType.includes("webp")
    ? "webp"
    : "jpg";
  return `${cleaned || "receipt"}.${ext}`;
}

function contentTypeForPath(path: string, blobType?: string | null): string {
  const t = String(blobType || "").trim().toLowerCase();
  if (t.startsWith("image/") || t === "application/pdf") return t;
  const lower = String(path || "").toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function escHtml(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface FastReimbursementBillOptions {
  tradeName?: string | null;
  tradeXeroContactId?: string | null;
  jobNumber?: string | null;
  divisionOption?: string | null;
  accountCode?: string | null;
}

export function buildFastReimbursementBillBody(
  expense: any,
  opts: FastReimbursementBillOptions = {},
): Record<string, any> {
  const today = new Date().toISOString().split("T")[0];
  const jobNumber = String(opts.jobNumber || expense.jobs?.job_number || "").trim();
  const vendor = String(expense.vendor_name || "Unknown Vendor").trim();
  const stockDiv = String(expense.stock_division || "").trim();
  const jobPrefix = jobNumber ? `[${jobNumber}] ` : "";
  const accountCode = String(opts.accountCode || "400").trim() || "400";
  const division = String(opts.divisionOption || "").trim();
  const tracking = division
    ? [{ Name: DIVISION_CATEGORY_NAME, Option: division }]
    : undefined;

  const gstStatus = inferReceiptGstStatus(expense);
  const hasGst = gstStatus === "included" || Number(expense.gst_amount || 0) > 0;
  const taxType = hasGst ? "INPUT" : "EXEMPTEXPENSES";

  const tradeContactId = String(opts.tradeXeroContactId || "").trim();
  const tradeName = String(opts.tradeName || expense.submitter_display_name || "").trim();
  const contact = tradeContactId
    ? { ContactID: tradeContactId }
    : { Name: tradeName || vendor || "Trade Reimbursement" };

  const reference = jobNumber
    ? `[${jobNumber}] Reimbursement - ${vendor}`.slice(0, 255)
    : stockDiv
    ? `Reimbursement - ${vendor} (${stockDiv} stock)`.slice(0, 255)
    : `Reimbursement - ${vendor}`.slice(0, 255);

  const rawLines = Array.isArray(expense.line_items) ? expense.line_items : [];
  const totalAmount = Number(expense.total_amount || 0);

  const lineItems = rawLines.length > 0
    ? rawLines.map((li: any) => {
        const qty = Number(li.quantity || 1) || 1;
        const unit = Number(li.unit_price ?? li.unitPrice ?? li.total ?? 0);
        const desc = String(li.description || "Receipt item").trim();
        return {
          Description: `${jobPrefix}Reimbursement (${vendor}): ${desc}`.slice(0, 4000),
          Quantity: qty,
          UnitAmount: unit,
          AccountCode: accountCode,
          TaxType: taxType,
          ...(tracking ? { Tracking: tracking } : {}),
        };
      })
    : [{
        Description: `${jobPrefix}Reimbursement (${vendor}) - ${expense.category || "materials"}`.slice(0, 4000),
        Quantity: 1,
        UnitAmount: totalAmount,
        AccountCode: accountCode,
        TaxType: taxType,
        ...(tracking ? { Tracking: tracking } : {}),
      }];

  return {
    Type: "ACCPAY",
    Status: "DRAFT",
    LineAmountTypes: "Inclusive",
    Contact: contact,
    Date: expense.receipt_date || today,
    DueDate: expense.receipt_date || today,
    Reference: reference,
    LineItems: lineItems,
  };
}

export async function attachReceiptBytesToXeroBill(input: {
  invoiceId: string;
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  accessToken: string;
  tenantId: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  if (!input.invoiceId || !input.bytes?.length || input.bytes.length > MAX_XERO_PDF_BYTES) {
    return false;
  }
  const safeName = sanitizeReceiptFilename(input.filename, input.contentType);
  const url = `${XERO_API_BASE}/Invoices/${encodeURIComponent(input.invoiceId)}/Attachments/${encodeURIComponent(safeName)}?IncludeOnline=false`;
  const doFetch = input.fetchImpl ?? fetch;
  const resp = await doFetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Xero-tenant-id": input.tenantId,
      "Content-Type": input.contentType,
      Accept: "application/json",
    },
    body: input.bytes as unknown as BodyInit,
  });
  if (!resp.ok) {
    void resp.body?.cancel().catch(() => {});
    return false;
  }
  void resp.body?.cancel().catch(() => {});
  return true;
}

export function buildEstherReimbursementSms(input: {
  tradeName: string;
  totalAmount: number;
  vendorName: string;
  destinationLabel: string;
  xeroBillCreated: boolean;
  unbooked?: boolean;
}): string {
  const amt = Number(input.totalAmount || 0).toFixed(2);
  const unbookedNote = input.unbooked ? " (Note: trade not booked on job - please verify)" : "";
  if (input.xeroBillCreated) {
    return `SecureWorks Reimbursement: ${input.tradeName} claimed $${amt} (${input.vendorName}) for ${input.destinationLabel}. Xero DRAFT bill created with receipt attached & emailed to ${FINANCE_REIMBURSEMENT_EMAIL} to process.${unbookedNote}`;
  }
  return `SecureWorks Reimbursement: ${input.tradeName} claimed $${amt} (${input.vendorName}) for ${input.destinationLabel}. Emailed to ${FINANCE_REIMBURSEMENT_EMAIL} — Xero draft needs manual check in SecureSuite.${unbookedNote}`;
}

export async function sendFinanceReimbursementEmail(input: {
  resendApiKey: string;
  to?: string;
  tradeName: string;
  vendorName: string;
  receiptDate: string;
  totalAmount: number;
  gstAmount: number | null;
  category: string;
  destinationLabel: string;
  divisionOption: string | null;
  xeroBillId: string | null;
  receiptAttachedToXero: boolean;
  receiptPhotoUrl: string | null;
  unbooked?: boolean;
  receiptBytes?: Uint8Array | null;
  receiptFilename?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  if (!input.resendApiKey) return false;
  const toEmail = input.to || FINANCE_REIMBURSEMENT_EMAIL;
  const totalStr = Number(input.totalAmount || 0).toFixed(2);
  const gstStr = input.gstAmount != null && Number.isFinite(Number(input.gstAmount))
    ? `$${Number(input.gstAmount).toFixed(2)}`
    : "Included / see receipt";
  const xeroLink = input.xeroBillId
    ? `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${encodeURIComponent(input.xeroBillId)}`
    : null;
  const subject = `Fast Reimbursement: ${input.tradeName} — $${totalStr} (${input.vendorName}) [${input.destinationLabel}]`;
  const unbookedBanner = input.unbooked
    ? `<p style="padding:10px;background:#fff4e5;border-left:4px solid #d97706;"><strong>Heads up:</strong> The trade was not booked on this job — please confirm before paying.</p>`
    : "";
  const xeroHtml = xeroLink
    ? `<p><a href="${escHtml(xeroLink)}" style="display:inline-block;padding:10px 16px;background:#0f766e;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Open Xero DRAFT Bill</a>${input.receiptAttachedToXero ? " &nbsp;(Receipt attached in Xero)" : ""}</p>`
    : `<p><strong>Note:</strong> Xero DRAFT bill could not be created automatically — please review and push from SecureSuite.</p>`;

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;color:#111827;">
      <h2 style="margin:0 0 12px;">Trade Reimbursement Ready to Process</h2>
      <p style="margin:0 0 16px;color:#374151;">Submitted via the Trade App for fast payback.</p>
      ${unbookedBanner}
      <table style="border-collapse:collapse;width:100%;margin-bottom:16px;">
        <tr><td style="padding:6px 0;color:#6b7280;width:160px;">Pay back to</td><td style="padding:6px 0;font-weight:600;">${escHtml(input.tradeName)}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">Shop / Vendor</td><td style="padding:6px 0;">${escHtml(input.vendorName)}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">Receipt Date</td><td style="padding:6px 0;">${escHtml(input.receiptDate)}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">Total (inc GST)</td><td style="padding:6px 0;font-weight:700;font-size:16px;">$${totalStr}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">GST</td><td style="padding:6px 0;">${escHtml(gstStr)}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">Category</td><td style="padding:6px 0;">${escHtml(input.category)}</td></tr>
        <tr><td style="padding:6px 0;color:#6b7280;">Job / Stock</td><td style="padding:6px 0;font-weight:600;">${escHtml(input.destinationLabel)}</td></tr>
        ${input.divisionOption ? `<tr><td style="padding:6px 0;color:#6b7280;">Business Unit</td><td style="padding:6px 0;">${escHtml(input.divisionOption)}</td></tr>` : ""}
      </table>
      ${xeroHtml}
      ${input.receiptPhotoUrl ? `<p style="font-size:13px;color:#6b7280;">Receipt photo link: <a href="${escHtml(input.receiptPhotoUrl)}">View receipt</a></p>` : ""}
    </div>
  `.trim();

  const text = [
    "Trade Reimbursement Ready to Process",
    `Pay back to: ${input.tradeName}`,
    `Shop / Vendor: ${input.vendorName}`,
    `Receipt Date: ${input.receiptDate}`,
    `Total (inc GST): $${totalStr} (GST: ${gstStr})`,
    `Category: ${input.category}`,
    `Job / Stock: ${input.destinationLabel}`,
    input.divisionOption ? `Business Unit: ${input.divisionOption}` : null,
    input.unbooked ? "NOTE: Trade was not booked on this job — please confirm before paying." : null,
    xeroLink ? `Xero DRAFT Bill: ${xeroLink}${input.receiptAttachedToXero ? " (receipt attached)" : ""}` : "Xero DRAFT bill needs manual check in SecureSuite.",
    input.receiptPhotoUrl ? `Receipt photo: ${input.receiptPhotoUrl}` : null,
  ].filter(Boolean).join("\n");

  const payload: Record<string, any> = {
    from: "SecureWorks Group <orders@secureworksgroup.app>",
    to: [toEmail],
    subject,
    html,
    text,
  };
  if (input.receiptBytes && input.receiptBytes.length > 0 && input.receiptBytes.length <= MAX_XERO_PDF_BYTES) {
    payload.attachments = [{
      filename: sanitizeReceiptFilename(input.receiptFilename || "receipt.jpg"),
      content: bytesToBase64(input.receiptBytes),
    }];
  }

  const doFetch = input.fetchImpl ?? fetch;
  const resp = await doFetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.resendApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  void resp.body?.cancel().catch(() => {});
  return resp.ok;
}

export interface FastReimbursementDeps {
  orgId: string;
  expenseId: string;
  preflight: (expense: any) => { ok: boolean; reasons: string[] };
  receiptHasLiveTradeInvoice: (client: any, expenseId: string, excludeInvoiceId: string | null, flagOn: boolean) => Promise<boolean>;
  getToken: (client: any) => Promise<{ accessToken: string; tenantId: string }>;
  xeroPost: (path: string, accessToken: string, tenantId: string, body: any, method?: string, idempotencyKey?: string) => Promise<any>;
  recordDraft: (client: any, args: any) => Promise<any>;
  sendSms: (phone: string, message: string, fromNumber?: string, recipient?: any) => Promise<boolean>;
  logEvent: (client: any, event: any) => void;
  resendApiKey?: string;
  fetchImpl?: typeof fetch;
}

export interface FastReimbursementResult {
  ran: boolean;
  reason?: string;
  xero_bill_id?: string | null;
  receipt_attached?: boolean;
  finance_emailed?: boolean;
  esther_texted?: boolean;
  next_step?: string;
}

export async function processFastPersonalReimbursement(
  client: any,
  deps: FastReimbursementDeps,
): Promise<FastReimbursementResult> {
  if (!(await readSwitch(client, FAST_REIMBURSEMENT_FLAG))) {
    return { ran: false, reason: "switch_off" };
  }

  const { data: expense, error: loadErr } = await client.from("expense_receipts")
    .select("*, jobs:job_id(job_number, type, client_name)")
    .eq("id", deps.expenseId)
    .maybeSingle();
  if (loadErr || !expense) return { ran: false, reason: "not_found" };
  if (expense.payment_method !== "personal_card") return { ran: false, reason: "not_personal_card" };
  if (expense.xero_bill_id || expense.status === "pushed_to_xero") return { ran: false, reason: "already_billed" };
  if (expense.status === "rejected") return { ran: false, reason: "rejected" };

  // Never double-bill if claimed on a live trade invoice.
  const reimbFlagOn = await readSwitch(client, "trade_reimbursement_line_v1");
  if (await deps.receiptHasLiveTradeInvoice(client, deps.expenseId, null, reimbFlagOn)) {
    return { ran: false, reason: "on_trade_invoice" };
  }

  // Ensure gst_status is populated cleanly before preflight.
  const inferredGstStatus = inferReceiptGstStatus(expense);
  const candidate = { ...expense, gst_status: inferredGstStatus };
  const preflight = deps.preflight(candidate);
  if (!preflight.ok) {
    return { ran: false, reason: "preflight_failed:" + preflight.reasons.join("; ") };
  }

  // Resolve trade contact (to pay the trade back directly).
  let tradeName = String(expense.submitter_display_name || "").trim();
  let tradeXeroContactId: string | null = null;
  if (expense.submitted_by) {
    const { data: tradeUser } = await client.from("users")
      .select("name, xero_contact_id")
      .eq("id", expense.submitted_by)
      .maybeSingle();
    if (tradeUser) {
      tradeName = String(tradeUser.name || tradeName || "").trim();
      tradeXeroContactId = tradeUser.xero_contact_id || null;
    }
  }
  if (!tradeName) tradeName = "Trade";

  // Resolve Business Unit division + account code via Xero Draft Standard.
  const standard = await loadDraftStandard(client, deps.orgId);
  const rawDivision = await draftDivisionTrackingOption(client, deps.orgId, {
    job_number: expense.jobs?.job_number || null,
    job_type: expense.jobs?.type || null,
    stock_division: expense.stock_division || null,
  });
  const divisionOption = rawDivision && (!standard.optionsLoaded || standard.activeOptions.has(rawDivision))
    ? rawDivision
    : null;
  const lineKind = expense.job_id ? "receipt_job" : "receipt_stock";
  const accountRule = accountRuleFor(standard.rules, "expense_receipt", lineKind);
  const accountCode = accountRule?.account_code || "400";

  // Download receipt image bytes once (reused for Xero attachment + Finance email attachment).
  let receiptBytes: Uint8Array | null = null;
  let receiptContentType = "image/jpeg";
  let receiptFilename = `receipt-${deps.expenseId.slice(0, 8)}.jpg`;
  if (expense.receipt_storage_path && client.storage) {
    try {
      const bucket = expense.receipt_storage_bucket || "expense-receipts";
      const { data: blob, error: dlErr } = await client.storage.from(bucket).download(expense.receipt_storage_path);
      if (!dlErr && blob) {
        const buf = await blob.arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength <= MAX_XERO_PDF_BYTES) {
          receiptBytes = new Uint8Array(buf);
          receiptContentType = contentTypeForPath(expense.receipt_storage_path, blob.type);
          receiptFilename = sanitizeReceiptFilename(expense.receipt_storage_path, receiptContentType);
        }
      }
    } catch (e) {
      console.error("[fast_reimbursement] receipt storage download failed:", (e as Error).message);
    }
  }

  // 1. Create Xero DRAFT bill + attach receipt photo.
  let xeroBillId: string | null = null;
  let receiptAttached = false;
  try {
    const { accessToken, tenantId } = await deps.getToken(client);
    const billBody = buildFastReimbursementBillBody(candidate, {
      tradeName,
      tradeXeroContactId,
      jobNumber: expense.jobs?.job_number || null,
      divisionOption,
      accountCode,
    });
    const xeroRes = await deps.xeroPost(
      "/Invoices",
      accessToken,
      tenantId,
      { Invoices: [billBody] },
      "POST",
      `expense-reimb-${deps.expenseId}`,
    );
    xeroBillId = xeroRes?.Invoices?.[0]?.InvoiceID || null;

    if (xeroBillId && receiptBytes) {
      try {
        receiptAttached = await attachReceiptBytesToXeroBill({
          invoiceId: xeroBillId,
          bytes: receiptBytes,
          filename: receiptFilename,
          contentType: receiptContentType,
          accessToken,
          tenantId,
          fetchImpl: deps.fetchImpl,
        });
      } catch (e) {
        console.error("[fast_reimbursement] xero receipt attach failed:", (e as Error).message);
      }
    }

    if (xeroBillId) {
      await client.from("expense_receipts").update({
        gst_status: inferredGstStatus,
        xero_bill_id: xeroBillId,
        xero_status: "draft",
        status: "pushed_to_xero",
        preflight_failed_reasons: null,
        updated_at: new Date().toISOString(),
      }).eq("id", deps.expenseId);

      await deps.recordDraft(client, {
        orgId: deps.orgId,
        xeroDocumentId: xeroBillId,
        documentType: "ACCPAY",
        sourceKind: "expense_receipt",
        sourceId: deps.expenseId,
        registerRow: "X7",
        jobIds: expense.job_id ? [expense.job_id] : [],
        payload: billBody,
        returned: xeroRes?.Invoices?.[0],
        hasSourceDocument: receiptAttached,
        raise: false,
      });
    }
  } catch (e) {
    console.error("[fast_reimbursement] Xero draft creation failed:", (e as Error).message);
  }

  const destinationLabel = expense.jobs?.job_number
    ? `${expense.jobs.job_number}${expense.jobs.client_name ? ` (${expense.jobs.client_name})` : ""}`
    : expense.stock_division
    ? `${expense.stock_division} stock`
    : expense.business_category || "General";

  // 2. Email finance@secureworkswa.com.au (non-blocking).
  let financeEmailed = false;
  try {
    const resendKey = deps.resendApiKey ?? (Deno.env.get("RESEND_API_KEY") || "");
    financeEmailed = await sendFinanceReimbursementEmail({
      resendApiKey: resendKey,
      to: FINANCE_REIMBURSEMENT_EMAIL,
      tradeName,
      vendorName: String(expense.vendor_name || "Vendor"),
      receiptDate: String(expense.receipt_date || ""),
      totalAmount: Number(expense.total_amount || 0),
      gstAmount: expense.gst_amount != null ? Number(expense.gst_amount) : null,
      category: String(expense.category || "materials"),
      destinationLabel,
      divisionOption,
      xeroBillId,
      receiptAttachedToXero: receiptAttached,
      receiptPhotoUrl: expense.receipt_photo_url || null,
      unbooked: Boolean(expense.unbooked_job_id),
      receiptBytes,
      receiptFilename,
      fetchImpl: deps.fetchImpl,
    });
  } catch (e) {
    console.error("[fast_reimbursement] finance email failed:", (e as Error).message);
  }

  // 3. Text Esther (phone from users table, fallback 0417976472).
  let estherTexted = false;
  try {
    let estherPhone = ESTHER_FALLBACK_PHONE;
    const { data: esther } = await client.from("users")
      .select("phone")
      .ilike("email", ESTHER_EMAIL)
      .limit(1)
      .maybeSingle();
    if (esther?.phone && String(esther.phone).trim()) {
      estherPhone = String(esther.phone).trim();
    }
    const smsText = buildEstherReimbursementSms({
      tradeName,
      totalAmount: Number(expense.total_amount || 0),
      vendorName: String(expense.vendor_name || "Vendor"),
      destinationLabel,
      xeroBillCreated: Boolean(xeroBillId),
      unbooked: Boolean(expense.unbooked_job_id),
    });
    estherTexted = await deps.sendSms(estherPhone, smsText, undefined, {
      role: "staff",
      aboutJobId: expense.job_id || null,
    });
  } catch (e) {
    console.error("[fast_reimbursement] Esther SMS failed:", (e as Error).message);
  }

  deps.logEvent(client, {
    event_type: "expense.reimbursement_fast_processed",
    entity_type: "expense_receipt",
    entity_id: deps.expenseId,
    job_id: expense.jobs?.job_number || expense.job_id || "",
    payload: {
      xero_bill_id: xeroBillId,
      receipt_attached: receiptAttached,
      finance_emailed: financeEmailed,
      esther_texted: estherTexted,
      division: divisionOption,
      account_code: accountCode,
    },
  });

  return {
    ran: true,
    xero_bill_id: xeroBillId,
    receipt_attached: receiptAttached,
    finance_emailed: financeEmailed,
    esther_texted: estherTexted,
    next_step: xeroBillId ? "reimbursement_draft_sent" : undefined,
  };
}

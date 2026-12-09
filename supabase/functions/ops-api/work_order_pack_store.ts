// Work order pack reads (docs/work-order-pack-v1.md). Reads only: the job,
// the builder reference, the trade's name and the job's approved work orders
// with office amount changes folded in (the figure the invoice cap reads).
// Writes nothing, stores nothing, sends nothing. Every unreadable read fails
// closed (503), never "no work order".
// deno-lint-ignore-file no-explicit-any

import { applyOfficeAmountChanges, TradeInvoiceModeReadError } from "./trade_invoice_mode.ts";
import {
  buildWorkOrderPack,
  perthDay,
  type WorkOrderPack,
  WorkOrderPackError,
  type WorkOrderPackRow,
} from "./work_order_pack.ts";
import { renderWorkOrderPackPdf } from "./work_order_pack_render.ts";
import { appendReportPages, readReportPlacementPages } from "./work_order_pack_report_pages.ts";
import { resolveWorkOrderClassification } from "./work_order_classification.ts";
import { resolveMailerOpsReportAttachment } from "./ses_mailer_ops_send.ts";

/** The report bytes a read found, kept beside the pack (never in its JSON)
 *  so the render can copy the pages without a second download. */
const REPORT_BYTES = new WeakMap<WorkOrderPack, Uint8Array>();

export type WorkOrderPackReportResolver = (
  jobId: string,
) => Promise<{ job_document_id: string; file_name: string; bytes: Uint8Array }>;

/** Feature switch for the trade's own read (feature_flags; missing is off).
 *  The office preview does not need it. */
export const TRADE_WORK_ORDER_PACK_SWITCH = "trade_work_order_pack_v1";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PACK_WORK_ORDER_COLUMNS =
  "id, job_id, kind, status, wo_number, title, agreed_labour_ex, scope_items, special_instructions, scheduled_date, assigned_user_id, approved_at, amount_change_id, classification";

function unreadable(what: string): WorkOrderPackError {
  return new WorkOrderPackError("work_order_pack_unreadable", `Could not read ${what}. Nothing was drawn.`, 503);
}

/** Restoration: the purchase order that approved the works (the approved
 *  quote's decision evidence), which is the one the trade's work is under.
 *  The job's builder_po_number is the first order (the inspection). */
export function approvedWorksPo(metadata: any): string | null {
  const quotes = Array.isArray(metadata?.restoration?.quotes) ? metadata.restoration.quotes : [];
  for (let i = quotes.length - 1; i >= 0; i--) {
    const q = quotes[i];
    if (q?.status !== "approved" || q?.decision?.evidence_kind !== "purchase_order") continue;
    const m = String(q.decision.evidence_ref || "").match(/PO-\d{3,}/i);
    if (m) return m[0].toUpperCase();
  }
  return null;
}

/** Invoices that do not count as billed: a draft, or one the office rejected. */
const NOT_BILLED_STATUSES = new Set(["draft", "ops-reject"]);
const WORK_ORDER_LINE = /^work[ _]order$/i;

/** What this trade has invoiced against this job's work orders (ex GST).
 *  Unreadable is null: the pack then marks nothing as invoiced. */
export async function readTradeWorkOrderInvoicedEx(
  client: any,
  jobId: string,
  tradeId: string,
): Promise<number | null> {
  try {
    const { data, error } = await client.from("trade_invoice_lines")
      .select("line_type, line_total_ex, trade_invoices!inner(user_id, status)")
      .eq("job_id", jobId)
      .eq("trade_invoices.user_id", tradeId);
    if (error || !Array.isArray(data)) return null;
    let cents = 0;
    for (const row of data) {
      const inv = Array.isArray(row?.trade_invoices) ? row.trade_invoices[0] : row?.trade_invoices;
      if (!inv || String(inv.user_id) !== String(tradeId)) continue;
      if (NOT_BILLED_STATUSES.has(String(inv.status || "").toLowerCase())) continue;
      if (!WORK_ORDER_LINE.test(String(row.line_type || "").trim())) continue;
      const n = Number(row.line_total_ex);
      if (Number.isFinite(n)) cents += Math.round(n * 100);
    }
    return cents / 100;
  } catch {
    return null;
  }
}

export async function readWorkOrderPack(
  client: any,
  args: { jobId: string; tradeId: string; orgId?: string | null; resolveReport?: WorkOrderPackReportResolver },
): Promise<WorkOrderPack> {
  const jobId = String(args.jobId || "").trim();
  const tradeId = String(args.tradeId || "").trim();
  if (!UUID_RE.test(jobId)) throw new WorkOrderPackError("job_id_invalid", "job_id must be a job UUID.", 400);
  if (!UUID_RE.test(tradeId)) throw new WorkOrderPackError("user_id_invalid", "user_id must be the trade's user UUID.", 400);

  const { data: job, error: jobError } = await client.from("jobs")
    .select("id, org_id, job_number, site_address, type, metadata")
    .eq("id", jobId).maybeSingle();
  if (jobError) throw unreadable("the job");
  if (!job || (args.orgId && String(job.org_id) !== String(args.orgId))) {
    throw new WorkOrderPackError("job_not_found", "Job not found.", 404);
  }

  const [details, trade, orders] = await Promise.all([
    client.from("makesafe_job_details").select("external_ref").eq("job_id", jobId).maybeSingle(),
    client.from("users").select("id, name, org_id").eq("id", tradeId).maybeSingle(),
    client.from("work_orders").select(PACK_WORK_ORDER_COLUMNS)
      .eq("job_id", jobId)
      .in("kind", ["job", "additional"])
      .eq("status", "approved"),
  ]);
  if (details.error) throw unreadable("the builder reference");
  if (trade.error) throw unreadable("the trade");
  if (!trade.data || String(trade.data.org_id) !== String(job.org_id)) {
    throw new WorkOrderPackError("trade_not_found", "That trade is not in this company.", 404);
  }
  if (orders.error) throw unreadable("the work orders");
  const rows = (orders.data || []) as any[];
  try {
    await applyOfficeAmountChanges(client, rows);
  } catch (error) {
    if (error instanceof TradeInvoiceModeReadError) throw unreadable("the work order changes");
    throw error;
  }

  // Restoration: the report we sent the builder (the one the builder send
  // picks), for its strip-out and equipment placement pages.
  const jobView = { type: job.type ?? null, metadata: job.metadata ?? null };
  let report: Awaited<ReturnType<typeof readReportPlacementPages>> = null;
  if (resolveWorkOrderClassification(null, jobView) === "restoration") {
    report = await readReportPlacementPages(
      jobId,
      args.resolveReport || ((id) => resolveMailerOpsReportAttachment(client, id) as any),
    );
  }

  // Restoration: what this trade has already invoiced on the job's work
  // orders, so earlier work (the inspection) shows apart from the new work.
  let invoicedEx: number | null = null;
  if (resolveWorkOrderClassification(null, jobView) === "restoration") {
    invoicedEx = await readTradeWorkOrderInvoicedEx(client, jobId, tradeId);
  }

  const pack = await buildWorkOrderPack({
    job: {
      id: String(job.id),
      job_number: String(job.job_number || ""),
      site_address: job.site_address ?? null,
      type: job.type ?? null,
      metadata: job.metadata ?? null,
    },
    builder_reference: details.data?.external_ref ?? null,
    builder_po: approvedWorksPo(job.metadata) ||
      (typeof job.metadata?.builder_po_number === "string" ? job.metadata.builder_po_number : null),
    trade: { id: tradeId, name: trade.data.name ?? null },
    rows: rows as WorkOrderPackRow[],
    report: report?.meta ?? null,
    invoiced_ex: invoicedEx,
  });
  if (report && pack.report_pages) REPORT_BYTES.set(pack, report.bytes);
  return pack;
}

export async function renderWorkOrderPack(
  pack: WorkOrderPack,
  now: Date = new Date(),
): Promise<{ bytes: Uint8Array; fileName: string; issuedOn: string }> {
  const issuedOn = perthDay(now);
  const reportBytes = REPORT_BYTES.get(pack) ?? null;
  const out = await renderWorkOrderPackPdf(pack, { issuedOn, reportAttached: !!reportBytes });
  if (!reportBytes || !pack.report_pages) return { ...out, issuedOn };
  try {
    const bytes = await appendReportPages(out.bytes, reportBytes, pack.report_pages.pages, {
      jobNumber: pack.job_number,
      tradeName: pack.trade_name,
      pageCount: pack.report_pages.page_count,
    });
    return { ...out, bytes, issuedOn };
  } catch (error: any) {
    // Never block the work order on the report: draw it saying the pages are
    // in the report in the app.
    console.warn("[ops-api] work order pack: report pages not attached", pack.job_id, String(error?.message || error).slice(0, 200));
    const plain = await renderWorkOrderPackPdf(pack, { issuedOn, reportAttached: false });
    return { ...plain, issuedOn };
  }
}

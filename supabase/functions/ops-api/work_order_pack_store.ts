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

/** Feature switch for the trade's own read (feature_flags; missing is off).
 *  The office preview does not need it. */
export const TRADE_WORK_ORDER_PACK_SWITCH = "trade_work_order_pack_v1";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PACK_WORK_ORDER_COLUMNS =
  "id, job_id, kind, status, wo_number, title, agreed_labour_ex, scope_items, special_instructions, scheduled_date, assigned_user_id, approved_at, amount_change_id, classification";

function unreadable(what: string): WorkOrderPackError {
  return new WorkOrderPackError("work_order_pack_unreadable", `Could not read ${what}. Nothing was drawn.`, 503);
}

export async function readWorkOrderPack(
  client: any,
  args: { jobId: string; tradeId: string; orgId?: string | null },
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

  return await buildWorkOrderPack({
    job: {
      id: String(job.id),
      job_number: String(job.job_number || ""),
      site_address: job.site_address ?? null,
      type: job.type ?? null,
      metadata: job.metadata ?? null,
    },
    builder_reference: details.data?.external_ref ?? null,
    builder_po: typeof job.metadata?.builder_po_number === "string" ? job.metadata.builder_po_number : null,
    trade: { id: tradeId, name: trade.data.name ?? null },
    rows: rows as WorkOrderPackRow[],
  });
}

export async function renderWorkOrderPack(
  pack: WorkOrderPack,
  now: Date = new Date(),
): Promise<{ bytes: Uint8Array; fileName: string; issuedOn: string }> {
  const issuedOn = perthDay(now);
  const out = await renderWorkOrderPackPdf(pack, { issuedOn });
  return { ...out, issuedOn };
}

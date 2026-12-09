// Work order pack (owner, 4 Dec 2026; docs/work-order-pack-v1.md).
//
// One trade's work on one job as a document: the job, the scope of every
// approved work order this trade may bill, the hours, and the agreed amount
// of each with the total. It is what the trade is being paid, how much and
// why, in one place, even when the work sits on a main work order and one or
// more additional ones.
//
// Pure: no reads, no writes, no network. work_order_pack_store.ts reads the
// rows and work_order_pack_render.ts draws the PDF.
//
// The rules that keep it safe:
//
// - The work orders are exactly the ones the invoice screen offers this
//   trade (pickTradeWorkOrder's rule): named for this trade, the main one,
//   and additional ones named for nobody. Another trade's named work order is
//   never in it, nor its amount.
// - Approved only. A draft counts for nothing and is never shown.
// - The only figures are the sealed agreed_labour_ex (with office amount
//   changes folded in, the figure the invoice cap reads). The work order
//   words still carry no money: a text with an amount or a rate refuses the
//   pack (money_in_text) rather than print it, so a typed figure can never
//   disagree with the sealed one.
// - Nothing is stored. The pack is built from the records each time it is
//   asked for, so it always matches them; content_hash names that version.

import { MONEY_IN_TEXT, namedWorkOrderTrade } from "./job_additional_work_orders.ts";
import {
  BUILDER_CLASSIFICATIONS,
  normaliseScopeLine,
  resolveWorkOrderClassification,
  type WorkOrderClassification,
  workOrderClassificationLabel,
} from "./work_order_classification.ts";
import type { ReportPlacementPages } from "./work_order_pack_report_pages.ts";

export const WORK_ORDER_PACK_SCHEMA = "work-order-pack.v1" as const;

export class WorkOrderPackError extends Error {
  constructor(public code: string, message: string, public status = 422) {
    super(message);
    this.name = "WorkOrderPackError";
  }
}

export type WorkOrderPackRow = {
  id: string;
  kind: string;
  status: string;
  wo_number?: string | null;
  title?: string | null;
  agreed_labour_ex: unknown;
  scope_items?: unknown;
  special_instructions?: string | null;
  scheduled_date?: string | null;
  assigned_user_id?: string | null;
  approved_at?: string | null;
  classification?: string | null;
};

export type WorkOrderPackInput = {
  job: {
    id: string;
    job_number: string;
    site_address: string | null;
    type?: string | null;
    metadata?: unknown;
  };
  builder_reference: string | null;
  builder_po?: string | null;
  trade: { id: string; name: string | null };
  rows: readonly WorkOrderPackRow[];
  /** Restoration: the report pages that show the works (strip-out and
   *  equipment placement), attached at the back of the PDF. */
  report?: ReportPlacementPages | null;
  /** Restoration: what this trade has already invoiced on the job's work
   *  orders (ex GST, live invoices only). Work orders are billed in order,
   *  so the earliest ones this covers read as already invoiced. */
  invoiced_ex?: number | null;
};

export type WorkOrderPackLine = {
  description: string;
  hours: number | null;
  qty: number | null;
  unit: string | null;
  /** Restoration: the part of the work order this line belongs to (a visit,
   *  "Works visit" / "Return visit"). Absent when the line names none. */
  part?: string;
};

export type WorkOrderPackOrder = {
  id: string;
  wo_number: string | null;
  label: string;
  main: boolean;
  approved_at: string | null;
  scheduled_date: string | null;
  classification: WorkOrderClassification;
  lines: WorkOrderPackLine[];
  instructions: string | null;
  hours: number | null;
  agreed_ex: number;
  /** Restoration: this trade has already invoiced it (earlier work). */
  already_invoiced?: true;
};

export type WorkOrderPack = {
  schema: typeof WORK_ORDER_PACK_SCHEMA;
  job_id: string;
  job_number: string;
  site_address: string | null;
  classification: WorkOrderClassification;
  classification_label: string;
  builder_reference: string | null;
  builder_po: string | null;
  trade_id: string;
  trade_name: string | null;
  work_orders: WorkOrderPackOrder[];
  total_hours: number | null;
  total_ex: number;
  amount_basis: "ex_gst_super_included";
  /** Restoration only: the pages of the report we sent the builder that are
   *  attached to this work order (work_order_pack_report_pages.ts). */
  report_pages: ReportPlacementPages | null;
  /** Restoration: the work not yet invoiced, which is what this work order
   *  now allocates (null when nothing is already invoiced). */
  new_hours?: number | null;
  new_ex?: number;
  content_hash: string;
};

function money(n: number): number {
  return Math.round(n * 100) / 100;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const HOUR_UNIT = /^(h|hr|hrs|hour|hours)$/i;

/** Pure. A scope line's hours: its own `hours`, else its quantity when the
 *  unit is hours. Null when the line names none. */
export function lineHours(item: Record<string, unknown>): number | null {
  const hours = num(item.hours);
  if (hours !== null && hours >= 0) return hours;
  const qty = num(item.quantity ?? item.qty);
  const unit = text(item.unit);
  if (qty !== null && qty >= 0 && HOUR_UNIT.test(unit)) return qty;
  return null;
}

function refuseMoney(value: string, where: string): void {
  if (MONEY_IN_TEXT.test(value)) {
    throw new WorkOrderPackError(
      "money_in_text",
      `${where} carries an amount or a rate, so the pack is not drawn. Take the figure out of the words; the amount comes from the work order's agreed amount.`,
    );
  }
}

function packLines(value: unknown, where: string): WorkOrderPackLine[] {
  if (!Array.isArray(value)) return [];
  const out: WorkOrderPackLine[] = [];
  for (const raw of value) {
    // One scope line shape for every door (work_order_classification.ts).
    const line = normaliseScopeLine(raw);
    if (!line) continue;
    refuseMoney(line.description, `A scope line on ${where}`);
    if (line.unit) refuseMoney(line.unit, `A scope line's unit on ${where}`);
    const part = raw && typeof raw === "object" ? text((raw as Record<string, unknown>).part) : "";
    if (part) refuseMoney(part, `A scope line's part on ${where}`);
    out.push({
      description: line.description,
      hours: line.hours,
      qty: line.quantity,
      unit: line.unit,
      ...(part ? { part } : {}),
    });
  }
  return out;
}

function sumHours(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null);
  if (known.length === 0) return null;
  return Math.round(known.reduce((a, b) => a + b, 0) * 100) / 100;
}

/** Pure. The work orders in this trade's pack, in approval order (main first
 *  on a tie), by the invoice screen's ownership rule. */
export function packWorkOrders(
  rows: readonly WorkOrderPackRow[],
  tradeId: string,
): WorkOrderPackRow[] {
  return rows
    .filter((r) => r && (r.kind === "job" || r.kind === "additional"))
    .filter((r) => r.status === "approved")
    .filter((r) => {
      const named = namedWorkOrderTrade(r);
      return named === null || named === String(tradeId);
    })
    .sort((a, b) => {
      const at = String(a.approved_at || "").localeCompare(String(b.approved_at || ""));
      if (at !== 0) return at;
      if (a.kind !== b.kind) return a.kind === "job" ? -1 : 1;
      return String(a.id).localeCompare(String(b.id));
    });
}

/** Canonical JSON: keys sorted, so the hash names the content, not the order
 *  a reader happened to build it in. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${
    Object.keys(obj).sort().filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")
  }}`;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Builds the pack. Refuses (WorkOrderPackError) when there is nothing to
 *  show, an amount cannot be read, or the words carry money. */
export async function buildWorkOrderPack(input: WorkOrderPackInput): Promise<WorkOrderPack> {
  const tradeId = text(input.trade?.id);
  if (!tradeId) throw new WorkOrderPackError("trade_required", "Name the trade the pack is for.", 400);
  const jobNumber = text(input.job?.job_number);
  if (!input.job?.id || !jobNumber) throw new WorkOrderPackError("job_not_found", "Job not found.", 404);

  // A work order the office set to nothing (an amount change to $0) is
  // withdrawn: it is not printed, so nobody reads it as work to bill.
  const chosen = packWorkOrders(input.rows || [], tradeId)
    .filter((r) => num(r.agreed_labour_ex) !== 0);
  if (chosen.length === 0) {
    throw new WorkOrderPackError(
      "no_approved_work_order",
      "This trade has no approved work order on this job yet.",
      409,
    );
  }

  const jobClassification = resolveWorkOrderClassification(null, input.job);
  const orders: WorkOrderPackOrder[] = chosen.map((r) => {
    const where = r.wo_number || "the work order";
    const agreed = num(r.agreed_labour_ex);
    if (agreed === null || agreed < 0) {
      throw new WorkOrderPackError(
        "work_order_amount_missing",
        `${where} has no agreed amount, so the pack is not drawn.`,
        409,
      );
    }
    const title = text(r.title);
    if (title) refuseMoney(title, `The title of ${where}`);
    const instructions = text(r.special_instructions) || null;
    if (instructions) refuseMoney(instructions, `The instructions on ${where}`);
    const lines = packLines(r.scope_items, where);
    const main = r.kind === "job";
    return {
      id: String(r.id),
      wo_number: r.wo_number ?? null,
      label: title || (main ? "Main work order" : "Additional work order"),
      main,
      classification: resolveWorkOrderClassification(r.classification, input.job),
      approved_at: r.approved_at ?? null,
      scheduled_date: r.scheduled_date ?? null,
      lines,
      instructions,
      hours: sumHours(lines.map((l) => l.hours)),
      agreed_ex: money(agreed),
    };
  });

  // The pack's classification is its main work order's, else the first's.
  const classification = (orders.find((o) => o.main) || orders[0])?.classification || jobClassification;

  // Work already invoiced (every job type): invoiced to date and balance to
  // bill. Trades bill work orders in order, so the invoiced
  // amount covers the earliest ones; a part is marked only when wholly covered.
  const invoicedEx = num(input.invoiced_ex);
  const anyInvoiced = invoicedEx !== null && invoicedEx > 0;
  const totalCents = orders.reduce((sum, o) => sum + Math.round(o.agreed_ex * 100), 0);
  const invoicedCents = anyInvoiced ? Math.min(Math.round((invoicedEx as number) * 100), totalCents) : 0;
  if (anyInvoiced) {
    let left = Math.round(invoicedEx * 100);
    for (const o of orders) {
      const cents = Math.round(o.agreed_ex * 100);
      if (cents > left) break;
      left -= cents;
      o.already_invoiced = true;
    }
  }
  const fresh = orders.filter((o) => !o.already_invoiced);
  const builderWork = BUILDER_CLASSIFICATIONS.has(classification);
  const body = {
    schema: WORK_ORDER_PACK_SCHEMA,
    job_id: String(input.job.id),
    job_number: jobNumber,
    site_address: text(input.job.site_address) || null,
    classification,
    classification_label: workOrderClassificationLabel(classification),
    builder_reference: text(input.builder_reference) || null,
    builder_po: builderWork ? text(input.builder_po) || null : null,
    trade_id: tradeId,
    trade_name: text(input.trade.name) || null,
    work_orders: orders,
    total_hours: orders.some((o) => o.hours === null) ? null : sumHours(orders.map((o) => o.hours)),
    total_ex: money(orders.reduce((sum, o) => sum + Math.round(o.agreed_ex * 100), 0) / 100),
    amount_basis: "ex_gst_super_included" as const,
    ...(anyInvoiced
      ? {
        new_hours: fresh.some((o) => o.hours === null) ? null : sumHours(fresh.map((o) => o.hours)),
        // Balance to bill: the whole order less what the trade has invoiced
        // (a part-billed work order still counts what was billed).
        new_ex: money((totalCents - invoicedCents) / 100),
      }
      : {}),
    report_pages: classification === "restoration" && input.report?.pages?.length
      ? {
        document_id: String(input.report.document_id),
        file_name: text(input.report.file_name) || "report.pdf",
        page_count: Number(input.report.page_count) || 0,
        pages: input.report.pages.map((p) => ({ page: Number(p.page), heading: text(p.heading) })),
      }
      : null,
  };
  return { ...body, content_hash: `sha256:${await sha256Hex(canonicalJson(body))}` };
}

/** "2026-12-04" in Perth. */
export function perthDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

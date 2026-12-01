// deno-lint-ignore-file no-explicit-any
// Weekly trade invoicing: automatic $100 Pre-Order Site Check credit.
//
// Mirrors `ownMoneyReimbursementItems` in `trade_invoice_reimbursement.ts`:
//   - Server-resolved ($100.00 ex GST from `job_pre_order_site_checks.fee_amount_ex`)
//   - Exactly-once via `trade_invoice_lines.site_check_id` partial unique index
//   - Subject to 12% inclusive super + GST (it is payment for services, not a receipt)
//   - Excluded from Work Order caps & Patio Group fences so the operator gets paid
//     cleanly on their weekly invoice without eating into the installers' WO budget.

export const PRE_ORDER_SITE_CHECK_LINE_TYPE = "pre_order_site_check";

export type UnbilledSiteCheckLine = {
  site_check_id: string;
  job_id: string;
  job_number: string;
  address: string;
  completed_at: string;
  work_date: string;
  line_type: typeof PRE_ORDER_SITE_CHECK_LINE_TYPE;
  description: string;
  quantity: number;
  unit: string;
  unit_rate: number;
  line_total_ex: number;
  rate_source: "server_resolved";
};

function perthDateOf(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso || "").slice(0, 10);
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

/**
 * Returns every passed, invoice-eligible Pre-Order Site Check completed by
 * `userId` on or before `weekEnd` (Perth YYYY-MM-DD) that has NOT yet been
 * billed on any non-rejected trade invoice line.
 */
export async function unbilledSiteCheckCredits(
  client: any,
  userId: string,
  weekEnd?: string | null,
): Promise<{ lines: UnbilledSiteCheckLine[]; total_ex: number }> {
  if (!userId) return { lines: [], total_ex: 0 };

  const checksRes = await client
    .from("job_pre_order_site_checks")
    .select("id, job_id, completed_at, fee_amount_ex, status, invoice_eligible")
    .eq("completed_by_user_id", userId)
    .eq("status", "passed")
    .eq("invoice_eligible", true)
    .order("completed_at", { ascending: true });

  if (checksRes.error || !Array.isArray(checksRes.data) || checksRes.data.length === 0) {
    return { lines: [], total_ex: 0 };
  }

  const cutoff = typeof weekEnd === "string" && /^\d{4}-\d{2}-\d{2}$/.test(weekEnd) ? weekEnd : null;
  const eligible = checksRes.data.filter((c: any) => {
    const fee = Number(c?.fee_amount_ex ?? 0);
    if (!c?.id || !c?.completed_at || !Number.isFinite(fee) || fee <= 0) return false;
    if (cutoff && perthDateOf(c.completed_at) > cutoff) return false;
    return true;
  });
  if (!eligible.length) return { lines: [], total_ex: 0 };

  const checkIds = eligible.map((c: any) => c.id);
  const billedRes = await client
    .from("trade_invoice_lines")
    .select("site_check_id, trade_invoice_id")
    .in("site_check_id", checkIds);

  const alreadyBilled = new Set<string>();
  if (!billedRes.error && Array.isArray(billedRes.data)) {
    for (const row of billedRes.data) {
      if (row?.site_check_id) alreadyBilled.add(String(row.site_check_id));
    }
  }

  const remaining = eligible.filter((c: any) => !alreadyBilled.has(String(c.id)));
  if (!remaining.length) return { lines: [], total_ex: 0 };

  const jobIds = [...new Set(remaining.map((c: any) => c.job_id).filter(Boolean))];
  const jobsById = new Map<string, { job_number: string; address: string }>();
  if (jobIds.length) {
    const jobsRes = await client
      .from("jobs")
      .select("id, job_number, site_address, address")
      .in("id", jobIds);
    for (const j of jobsRes.data || []) {
      jobsById.set(String(j.id), {
        job_number: String(j.job_number || ""),
        address: String(j.site_address || j.address || ""),
      });
    }
  }

  const lines: UnbilledSiteCheckLine[] = remaining.map((c: any) => {
    const meta = jobsById.get(String(c.job_id)) || { job_number: "", address: "" };
    const fee = Math.round(Number(c.fee_amount_ex) * 100) / 100;
    const tag = [meta.job_number, meta.address].filter(Boolean).join(" · ");
    return {
      site_check_id: String(c.id),
      job_id: String(c.job_id),
      job_number: meta.job_number,
      address: meta.address,
      completed_at: String(c.completed_at),
      work_date: perthDateOf(String(c.completed_at)),
      line_type: PRE_ORDER_SITE_CHECK_LINE_TYPE,
      description: tag ? `Pre-order site check · ${tag}` : "Pre-order site check",
      quantity: 1,
      unit: "each",
      unit_rate: fee,
      line_total_ex: fee,
      rate_source: "server_resolved",
    };
  });

  const total_ex = Math.round(lines.reduce((s, l) => s + l.line_total_ex, 0) * 100) / 100;
  return { lines, total_ex };
}

export function isSiteCheckLine(line: { line_type?: unknown; site_check_id?: unknown } | null | undefined): boolean {
  if (!line) return false;
  return String(line.line_type || "").toLowerCase() === PRE_ORDER_SITE_CHECK_LINE_TYPE ||
    Boolean(line.site_check_id);
}

// Stage money for the Ops Jobs board (Shaun, 30 Dec 2026): under each stage
// header the board shows three figures, all including GST:
//
//   total            the quoted price of every job in the stage
//   received         money paid in against those jobs' Xero invoices
//   left to invoice  quoted price less everything invoiced so far, paid or not
//
// It is an opt-in block on `ops-api?action=pipeline&stage_money=1`. Without the
// flag the pipeline answer is exactly what it was. Contract:
// docs/pipeline-stage-money-v1.md.
//
// Every figure is worked out here, never on the page. The rules, in one place:
//
// - A job's price is `pricing_json.totalIncGST` only. The unlabelled
//   `pricing_json.total` fallback the card's `value` uses may or may not hold
//   GST, so it is never added to a figure that says "inc GST". A job with no
//   price counts in `jobs` but not in `priced_jobs`, so the page can say how
//   many jobs the total leaves out. It is never treated as $0.
// - An invoice counts once it is issued: a customer invoice (ACCREC) that Xero
//   shows AUTHORISED or PAID. A draft is not an invoice yet; voided and deleted
//   ones never count.
// - Received is Xero's `amount_paid` on those invoices, so a part payment
//   counts for what was paid.
// - Left to invoice is worked out job by job and never goes below zero: a job
//   invoiced above its quoted price (a variation) does not take money off
//   another job's figure. A job with no price has no known amount left, so it
//   adds nothing.
// - Sums are done in whole cents so many jobs never drift by a fraction.

// deno-lint-ignore-file no-explicit-any

/** Extra `xero_invoices` columns the board's invoice read needs for this block. */
export const STAGE_MONEY_INVOICE_COLUMNS = 'total, amount_paid'

/** The Xero statuses that make a customer invoice count as invoiced. */
export const STAGE_MONEY_ISSUED_STATUSES = ['AUTHORISED', 'PAID']

export type StageMoneyColumn = {
  /** Every job in the stage. */
  jobs: number
  /** Jobs in the stage that have a price including GST. */
  priced_jobs: number
  /** Quoted price of the priced jobs, inc GST. */
  value_inc: number
  /** Issued customer invoices, inc GST. Null when the invoices were not read. */
  invoiced_inc: number | null
  /** Money paid against those invoices. Null when the invoices were not read. */
  paid_inc: number | null
  /** Quoted price not yet invoiced. Null when the invoices were not read. */
  left_to_invoice_inc: number | null
}

export type StageMoneyBlock = {
  /** `failed`: the invoices could not be read, so only `value_inc` is known. */
  status: 'ok' | 'failed'
  gst: 'inc'
  /** False when the board read stopped at its row limit, so jobs may be missing. */
  complete: boolean
  columns: Record<string, StageMoneyColumn>
}

export function isStageMoneyRequested(params: URLSearchParams): boolean {
  return params.get('stage_money') === '1'
}

function toCents(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100
}

/**
 * A job's quoted price including GST, in cents, from the raw pipeline row
 * (before its pricing aliases are stripped). Null when the job has none.
 */
export function stageMoneyJobValueCents(row: any): number | null {
  const raw = row?.pj_total_inc
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.round(n * 100)
}

/** Invoiced and paid cents per job, from the board's customer invoice rows. */
export function stageMoneyInvoiceCents(
  invoices: any[],
): Map<string, { invoiced: number; paid: number }> {
  const byJob = new Map<string, { invoiced: number; paid: number }>()
  for (const inv of invoices || []) {
    if (!inv || inv.job_id == null) continue
    if (inv.invoice_type !== 'ACCREC') continue
    if (!STAGE_MONEY_ISSUED_STATUSES.includes(String(inv.status || '').toUpperCase())) continue
    const key = String(inv.job_id)
    const sums = byJob.get(key) || { invoiced: 0, paid: 0 }
    sums.invoiced += toCents(inv.total)
    sums.paid += toCents(inv.amount_paid)
    byJob.set(key, sums)
  }
  return byJob
}

/**
 * The block for the answer. `columns` is the pipeline's own finished column
 * map, so a stage's figures are for exactly the cards in that stage.
 * `invoices` is null when the invoice read failed.
 */
export function buildStageMoney(
  columns: Record<string, any[]>,
  valueCentsByJob: Map<string, number | null>,
  invoices: any[] | null,
  opts: { complete: boolean },
): StageMoneyBlock {
  const invoiceCents = invoices ? stageMoneyInvoiceCents(invoices) : null
  const out: Record<string, StageMoneyColumn> = {}
  for (const [status, rows] of Object.entries(columns || {})) {
    let priced = 0
    let value = 0
    let invoiced = 0
    let paid = 0
    let left = 0
    for (const row of rows || []) {
      const id = String(row?.id)
      const jobValue = valueCentsByJob.get(id) ?? null
      const sums = invoiceCents?.get(id) || { invoiced: 0, paid: 0 }
      invoiced += sums.invoiced
      paid += sums.paid
      if (jobValue == null) continue
      priced += 1
      value += jobValue
      left += Math.max(0, jobValue - sums.invoiced)
    }
    out[status] = {
      jobs: (rows || []).length,
      priced_jobs: priced,
      value_inc: fromCents(value),
      invoiced_inc: invoiceCents ? fromCents(invoiced) : null,
      paid_inc: invoiceCents ? fromCents(paid) : null,
      left_to_invoice_inc: invoiceCents ? fromCents(left) : null,
    }
  }
  return {
    status: invoiceCents ? 'ok' : 'failed',
    gst: 'inc',
    complete: opts.complete,
    columns: out,
  }
}

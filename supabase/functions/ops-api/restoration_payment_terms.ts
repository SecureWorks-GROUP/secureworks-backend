// Restoration invoices are due 7 days from the invoice date (owner, 14 Dec
// 2026: "for all resto work I want a 7 day payment term"). Every other job
// keeps the 14-day default. A due date the caller names still wins.

export const DEFAULT_INVOICE_DUE_DAYS = 14;
export const RESTORATION_INVOICE_DUE_DAYS = 7;
export const RESTORATION_PAYMENT_TERMS_TEXT =
  "Net 7 days from invoice date. Bank transfer.";

export function invoiceDueDays(isRestoration: boolean): number {
  return isRestoration ? RESTORATION_INVOICE_DUE_DAYS : DEFAULT_INVOICE_DUE_DAYS;
}

/** The default due date (YYYY-MM-DD, UTC day) for an invoice raised at `now`. */
export function defaultInvoiceDueDate(
  isRestoration: boolean,
  now: number = Date.now(),
): string {
  return new Date(now + invoiceDueDays(isRestoration) * 86400000)
    .toISOString().slice(0, 10);
}

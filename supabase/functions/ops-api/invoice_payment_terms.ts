// Every sales invoice is due on the day it is made (owner, 18 Dec 2026: "anytime
// you make an invoice, the invoice due date is that day", for every job type
// across the company). This replaces the 14-day default and restoration's
// 7-day terms (14 Dec 2026). A due date the caller names still wins.
//
// The day is read in the Xero organisation's time zone, because Xero dates an
// invoice sent without a Date by that zone's today. Reading it anywhere else
// would date the invoice one day and make it due another near midnight.

export const XERO_ORG_TIME_ZONE = "Australia/Sydney";
export const INVOICE_PAYMENT_TERMS_TEXT =
  "Due on the invoice date. Bank transfer.";

/** Today's date (YYYY-MM-DD) in the Xero organisation's time zone. */
export function xeroOrgToday(now: number = Date.now()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: XERO_ORG_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

/** The default due date for an invoice raised at `now`: that same day. */
export function defaultInvoiceDueDate(now: number = Date.now()): string {
  return xeroOrgToday(now);
}

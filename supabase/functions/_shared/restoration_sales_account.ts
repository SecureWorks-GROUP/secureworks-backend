// Restoration's own sales account (owner, 11 Dec 2026).
//
// A restoration job is stored as `jobs.type` makesafe (or the older insurance
// shape), so every invoice path gives its lines the insurance / make-safe
// account 210. With this switch on, a restoration job's sales invoice lines
// that carry only that default go to the restoration sales account instead.
// The tracking option (SW - RESTORATION) is set elsewhere and is unchanged.
//
// The switch exists because Xero refuses an invoice naming an account it does
// not have: turn it on only once the account exists in Xero. Missing or
// unreadable is off, which keeps today's 210.
//
// Only a defaulted code moves ('' / '200' / '210'). A line someone coded to
// another account on purpose keeps it. The SES invoice obligation (hashed) still
// records 210; the code is changed only at the Xero boundary.

export const RESTORATION_SALES_ACCOUNT_CODE = "212";
export const RESTORATION_SALES_ACCOUNT_SWITCH = "restoration_sales_account_v1";

const DEFAULTED_SALES_CODES = new Set(["", "200", "210"]);

export function salesAccountCodeForLine(
  code: unknown,
  opts: { isRestoration: boolean; switchOn: boolean; fallback: string },
): string {
  const given = String(code ?? "").trim();
  if (opts.isRestoration && opts.switchOn && DEFAULTED_SALES_CODES.has(given)) {
    return RESTORATION_SALES_ACCOUNT_CODE;
  }
  return given || opts.fallback;
}

-- Each trade invoice line's division (owner, 11 Dec 2026): the crew pick which
-- part of the business a line is charged to, and the pick is the Xero Business
-- Unit tracking option on that bill line. One nullable column: null means no
-- pick, and the line is tracked by its job as before. Written by ops-api
-- (generate_trade_invoice), read by push_trade_invoice_to_xero on a re-push.
-- No existing row, writer, trigger or view changes. Contract:
-- docs/trade-line-business-unit-v1.md

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.trade_invoice_lines
  ADD COLUMN IF NOT EXISTS business_unit text;

ALTER TABLE public.trade_invoice_lines
  DROP CONSTRAINT IF EXISTS trade_invoice_lines_business_unit_check;
ALTER TABLE public.trade_invoice_lines
  ADD CONSTRAINT trade_invoice_lines_business_unit_check
  CHECK (business_unit IS NULL OR (length(business_unit) BETWEEN 1 AND 80)) NOT VALID;
ALTER TABLE public.trade_invoice_lines
  VALIDATE CONSTRAINT trade_invoice_lines_business_unit_check;

COMMENT ON COLUMN public.trade_invoice_lines.business_unit IS
  'Xero Business Unit option the trade picked for this line (owner, 11 Dec 2026). Null: tracked by the job.';

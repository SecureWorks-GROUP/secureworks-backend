-- Rollback of 20261211130000_trade_invoice_line_business_unit.sql. Refuses
-- while any line holds a pick, so no division a trade chose is lost.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.trade_invoice_lines WHERE business_unit IS NOT NULL) THEN
    RAISE EXCEPTION 'trade_invoice_lines.business_unit holds picks; not rolled back';
  END IF;
END $$;

ALTER TABLE public.trade_invoice_lines
  DROP CONSTRAINT IF EXISTS trade_invoice_lines_business_unit_check;
ALTER TABLE public.trade_invoice_lines
  DROP COLUMN IF EXISTS business_unit;

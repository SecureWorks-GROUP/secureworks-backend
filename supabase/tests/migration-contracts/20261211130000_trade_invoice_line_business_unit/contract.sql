-- The column exists, is nullable, and takes a Business Unit option name.
DO $contract$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'trade_invoice_lines'
      AND column_name = 'business_unit' AND data_type = 'text' AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'trade_invoice_lines.business_unit must be a nullable text column';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'trade_invoice_lines_business_unit_check' AND convalidated
  ) THEN
    RAISE EXCEPTION 'trade_invoice_lines_business_unit_check must exist and be validated';
  END IF;
END;
$contract$;

BEGIN;
INSERT INTO public.trade_invoice_lines (trade_invoice_id, line_position)
VALUES ('00000000-0000-0000-0000-0000000000a1', 0);
-- A line with no pick stays null (tracked by its job).
DO $contract$
BEGIN
  IF (SELECT business_unit FROM public.trade_invoice_lines
      WHERE trade_invoice_id = '00000000-0000-0000-0000-0000000000a1') IS NOT NULL THEN
    RAISE EXCEPTION 'a new line must start with no pick';
  END IF;
END;
$contract$;
UPDATE public.trade_invoice_lines SET business_unit = 'SW - RESTORATION'
WHERE trade_invoice_id = '00000000-0000-0000-0000-0000000000a1';
-- An empty pick is refused.
DO $contract$
BEGIN
  BEGIN
    UPDATE public.trade_invoice_lines SET business_unit = ''
    WHERE trade_invoice_id = '00000000-0000-0000-0000-0000000000a1';
    RAISE EXCEPTION 'an empty business_unit must be refused';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$contract$;
ROLLBACK;

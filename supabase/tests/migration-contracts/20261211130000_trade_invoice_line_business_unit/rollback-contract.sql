-- After the down migration the column and its check are gone.
DO $contract$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'trade_invoice_lines'
      AND column_name = 'business_unit'
  ) THEN
    RAISE EXCEPTION 'rollback must drop trade_invoice_lines.business_unit';
  END IF;
END;
$contract$;

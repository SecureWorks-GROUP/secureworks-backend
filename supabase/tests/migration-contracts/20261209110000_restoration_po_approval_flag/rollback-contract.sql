-- After the down migration the switch is gone, which reads as off.
DO $contract$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.feature_flags
    WHERE flag_name = 'restoration_po_approval_auto_v1'
  ) THEN
    RAISE EXCEPTION 'rollback left restoration_po_approval_auto_v1 behind';
  END IF;
END;
$contract$;

DO $contract$
BEGIN
  IF to_regclass('public.shed_enquiries') IS NOT NULL
     OR to_regprocedure('public.submit_shed_enquiry(jsonb,text)') IS NOT NULL
     OR to_regprocedure('public.claim_shed_enquiry_delivery(uuid)') IS NOT NULL
     OR to_regprocedure('public.trigger_shed_enquiry_retry()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.feature_flags WHERE flag_name LIKE 'sheds\_enquiry%') THEN
    RAISE EXCEPTION 'rollback left something behind';
  END IF;
END $contract$;

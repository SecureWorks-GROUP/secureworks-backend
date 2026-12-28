DO $contract$
BEGIN
  IF to_regprocedure('public.remember_shed_enquiry_target(uuid,integer,text,text)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'shed_enquiries' AND column_name = 'ghl_is_repeat')
     OR to_regprocedure('public.claim_shed_enquiry_delivery(uuid)') IS NULL
     OR to_regprocedure('public.finish_shed_enquiry_delivery(uuid,integer,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'rollback did not restore the previous Sheds delivery contract';
  END IF;
END $contract$;

BEGIN;
DO $contract$
DECLARE
  fn text := 'public.submit_shed_enquiry(jsonb,text)';
  e public.shed_enquiries;
  answer jsonb;
  bad jsonb;
  form jsonb := jsonb_build_object(
    'submission_id', gen_random_uuid(), 'name', 'Untrusted combined name',
    'first_name', '  Mary Jane ', 'last_name', ' de la Cruz  ',
    'phone', '+61491570007', 'street_address', '1 Test Street', 'suburb', 'Perth');
BEGIN
  IF has_function_privilege('anon', fn, 'EXECUTE')
     OR has_function_privilege('authenticated', fn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'only the service role may submit a Sheds enquiry';
  END IF;
  SELECT * INTO STRICT e FROM public.shed_enquiries
    WHERE submission_id = 'db92abeb-051e-4cfb-abac-839db0e4b481';
  IF e.name <> 'Old Compound Name' OR e.first_name IS NOT NULL OR e.last_name IS NOT NULL THEN
    RAISE EXCEPTION 'legacy names changed during migration';
  END IF;

  UPDATE public.feature_flags SET enabled = true
    WHERE flag_name IN ('sheds_enquiry_v1', 'sheds_enquiry_maxlead_v1');
  FOREACH bad IN ARRAY ARRAY[
    form - 'first_name', form - 'last_name', form - 'first_name' - 'last_name',
    form || '{"first_name":" "}'::jsonb, form || '{"last_name":"\t"}'::jsonb,
    form || '{"first_name":123}'::jsonb, form || '{"last_name":null}'::jsonb,
    form || jsonb_build_object('first_name', repeat('a', 91)),
    form || jsonb_build_object('first_name', repeat('a', 60), 'last_name', repeat('b', 60))
  ] LOOP
    BEGIN
      PERFORM public.submit_shed_enquiry(bad, NULL);
      RAISE EXCEPTION 'invalid name reached storage';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  answer := public.submit_shed_enquiry(form, NULL);
  IF answer->>'status' IS DISTINCT FROM 'saved' OR
     public.submit_shed_enquiry(form, NULL)->>'status' IS DISTINCT FROM 'duplicate' THEN
    RAISE EXCEPTION 'save or duplicate handling changed';
  END IF;
  FOR attempt IN 1..2 LOOP
    SELECT * INTO STRICT e FROM public.claim_shed_enquiry_delivery((answer->>'id')::uuid);
    IF e.first_name IS DISTINCT FROM 'Mary Jane' OR e.last_name IS DISTINCT FROM 'de la Cruz'
       OR e.name IS DISTINCT FROM 'Mary Jane de la Cruz' THEN
      RAISE EXCEPTION 'name boundary lost on claim or retry';
    END IF;
    PERFORM public.finish_shed_enquiry_delivery(e.id, attempt, NULL, NULL, 'maxlead_no_answer');
    UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = e.id;
  END LOOP;
END $contract$;
ROLLBACK;

BEGIN;
DO $contract$
DECLARE
  fn text := 'public.remember_shed_enquiry_target(uuid,integer,text,text)';
  e public.shed_enquiries;
  id_to_test uuid;
  existing text;
BEGIN
  IF has_function_privilege('anon', fn, 'EXECUTE')
     OR has_function_privilege('authenticated', fn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'only the service role may record a Sheds target';
  END IF;

  UPDATE public.feature_flags SET enabled = true
    WHERE flag_name IN ('sheds_enquiry_v1', 'sheds_enquiry_maxlead_v1');
  FOREACH existing IN ARRAY ARRAY[NULL, 'already-open']::text[] LOOP
    id_to_test := (public.submit_shed_enquiry(jsonb_build_object(
      'submission_id', gen_random_uuid(), 'name', 'Test Person', 'first_name', 'Test', 'last_name', 'Person',
      'phone', '+61400000001',
      'street_address', '1 Test Street', 'suburb', 'Joondalup'), NULL)->>'id')::uuid;
    SELECT * INTO STRICT e FROM public.claim_shed_enquiry_delivery(id_to_test);
    IF e.ghl_is_repeat IS NOT NULL THEN RAISE EXCEPTION 'decided before lookup'; END IF;

    IF public.remember_shed_enquiry_target(e.id, 0, 'contact', existing)
       OR public.remember_shed_enquiry_target(e.id, 1, '', existing)
       OR public.remember_shed_enquiry_target(e.id, 1, 'contact', '') THEN
      RAISE EXCEPTION 'accepted a stale attempt or an empty CRM ID';
    END IF;
    UPDATE public.feature_flags SET enabled = false WHERE flag_name = 'sheds_enquiry_maxlead_v1';
    IF public.remember_shed_enquiry_target(e.id, 1, 'contact', existing) THEN
      RAISE EXCEPTION 'recorded a target after delivery was paused';
    END IF;
    UPDATE public.feature_flags SET enabled = true WHERE flag_name = 'sheds_enquiry_maxlead_v1';

    IF NOT public.remember_shed_enquiry_target(e.id, 1, 'contact', existing) THEN
      RAISE EXCEPTION 'could not record the first lookup';
    END IF;
    IF public.remember_shed_enquiry_target(e.id, 1, 'contact', NULL) THEN
      RAISE EXCEPTION 'the same attempt rewrote its decision';
    END IF;

    -- Lose the first worker before finish. Reclaiming still sees its decision.
    UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = id_to_test;
    SELECT * INTO STRICT e FROM public.claim_shed_enquiry_delivery(id_to_test);
    IF e.ghl_is_repeat IS DISTINCT FROM (existing IS NOT NULL)
       OR e.ghl_opportunity_id IS DISTINCT FROM existing OR e.ghl_contact_id IS DISTINCT FROM 'contact'
       OR public.remember_shed_enquiry_target(e.id, 1, 'contact', 'late') THEN
      RAISE EXCEPTION 'retry lost or changed the original target';
    END IF;

    IF existing IS NULL AND NOT public.remember_shed_enquiry_target(e.id, 2, 'contact', 'new') THEN
      RAISE EXCEPTION 'could not record the new opportunity before the note';
    END IF;
    IF public.remember_shed_enquiry_target(e.id, 2, 'contact', 'different') THEN
      RAISE EXCEPTION 'overwrote an opportunity ID';
    END IF;

    -- Even losing the finish call cannot lose the ID once a note can be sent.
    UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = id_to_test;
    SELECT * INTO STRICT e FROM public.claim_shed_enquiry_delivery(id_to_test);
    IF e.ghl_is_repeat IS DISTINCT FROM (existing IS NOT NULL)
       OR e.ghl_opportunity_id IS DISTINCT FROM coalesce(existing, 'new') THEN
      RAISE EXCEPTION 'unrecorded completion lost the opportunity ID';
    END IF;

    -- An opportunity now exists on both paths. Its ID alone cannot tell them apart.
    PERFORM public.finish_shed_enquiry_delivery(e.id, 3, 'contact', coalesce(existing, 'new'), 'maxlead_http_503');
    UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = id_to_test;
    SELECT * INTO STRICT e FROM public.claim_shed_enquiry_delivery(id_to_test);
    IF e.ghl_is_repeat IS DISTINCT FROM (existing IS NOT NULL)
       OR e.ghl_opportunity_id IS DISTINCT FROM coalesce(existing, 'new') THEN
      RAISE EXCEPTION 'failed note changed the alert decision';
    END IF;
    PERFORM public.finish_shed_enquiry_delivery(e.id, 4, 'contact', e.ghl_opportunity_id, NULL);
  END LOOP;
END $contract$;
ROLLBACK;

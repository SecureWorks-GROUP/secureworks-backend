-- Switches seeded off; browser roles locked out of the table and functions.
DO $contract$
DECLARE r text; f text;
BEGIN
  IF (SELECT count(*) FROM public.feature_flags
       WHERE flag_name IN ('sheds_enquiry_v1','sheds_enquiry_maxlead_v1') AND NOT enabled) <> 2 THEN
    RAISE EXCEPTION 'both sheds switches must be seeded off';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF has_table_privilege(r, 'public.shed_enquiries', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION '% can reach shed_enquiries', r;
    END IF;
    FOREACH f IN ARRAY ARRAY['submit_shed_enquiry(jsonb,text)','claim_shed_enquiry_delivery(uuid)',
      'finish_shed_enquiry_delivery(uuid,integer,text,text,text)','trigger_shed_enquiry_retry()','shed_enquiry_switch_on(text)'] LOOP
      IF has_function_privilege(r, 'public.' || f, 'EXECUTE') THEN RAISE EXCEPTION '% can call %', r, f; END IF;
    END LOOP;
  END LOOP;
END $contract$;

BEGIN;
CREATE FUNCTION pg_temp.enq(p_sub int, p_phone text DEFAULT '+61400000001') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('submission_id', lpad(p_sub::text, 8, '0') || '-0000-4000-8000-000000000000',
    'name', 'Test Person', 'first_name', 'Test', 'last_name', 'Person',
    'phone', p_phone, 'email', NULL, 'street_address', '1 Test St', 'suburb', 'Joondalup',
    'design', jsonb_build_object('Style', 'Gable'), 'attribution', jsonb_build_object('gclid', 'abc'))
$$;
DO $contract$
DECLARE a jsonb; b jsonb; e public.shed_enquiries; n int;
BEGIN
  -- Switched off: nothing is saved.
  SELECT count(*) INTO n FROM public.shed_enquiries;
  IF public.submit_shed_enquiry(pg_temp.enq(1), 'ip1')->>'status' <> 'closed'
     OR (SELECT count(*) FROM public.shed_enquiries) <> n THEN RAISE EXCEPTION 'saved while closed'; END IF;

  UPDATE public.feature_flags SET enabled = true WHERE flag_name = 'sheds_enquiry_v1';
  a := public.submit_shed_enquiry(pg_temp.enq(1), 'ip1');
  b := public.submit_shed_enquiry(pg_temp.enq(1), 'ip1');
  IF a->>'status' <> 'saved' OR b->>'status' <> 'duplicate' OR a->>'id' <> b->>'id' THEN
    RAISE EXCEPTION 'a resend must be the same enquiry: % %', a, b;
  END IF;

  -- MaxLead switched off: the row waits, and the cron caller is a no-op.
  SELECT count(*) INTO n FROM public.claim_shed_enquiry_delivery((a->>'id')::uuid);
  IF n <> 0 THEN RAISE EXCEPTION 'claimed while MaxLead is off'; END IF;
  PERFORM public.trigger_shed_enquiry_retry();

  -- Claim once; a second claim gets nothing while the first runs.
  UPDATE public.feature_flags SET enabled = true WHERE flag_name = 'sheds_enquiry_maxlead_v1';
  SELECT * INTO e FROM public.claim_shed_enquiry_delivery((a->>'id')::uuid);
  IF e.delivery_attempts IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'claim failed'; END IF;
  SELECT count(*) INTO n FROM public.claim_shed_enquiry_delivery(NULL);
  IF n <> 0 THEN RAISE EXCEPTION 'claimed twice'; END IF;

  -- Failure keeps the contact id and backs off; a stale run cannot write.
  IF NOT public.finish_shed_enquiry_delivery(e.id, 1, 'c1', NULL, 'maxlead_http_503') THEN RAISE EXCEPTION 'not recorded'; END IF;
  IF public.finish_shed_enquiry_delivery(e.id, 1, NULL, 'late', NULL) THEN RAISE EXCEPTION 'stale run recorded'; END IF;
  SELECT * INTO e FROM public.shed_enquiries WHERE id = e.id;
  IF e.delivery_status <> 'failed' OR e.ghl_contact_id <> 'c1' OR e.next_attempt_at <= now() THEN RAISE EXCEPTION 'bad failure row'; END IF;

  -- A run that died is claimable after its lease, under a new number.
  UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = e.id;
  PERFORM public.claim_shed_enquiry_delivery(NULL);
  UPDATE public.shed_enquiries SET next_attempt_at = now() WHERE id = e.id;
  SELECT * INTO e FROM public.claim_shed_enquiry_delivery(NULL);
  IF e.delivery_attempts IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'dead run not picked up'; END IF;
  PERFORM public.finish_shed_enquiry_delivery(e.id, 3, NULL, 'o1', NULL);
  SELECT * INTO e FROM public.shed_enquiries WHERE id = e.id;
  IF e.delivery_status <> 'delivered' OR e.delivered_at IS NULL OR e.ghl_contact_id <> 'c1' THEN RAISE EXCEPTION 'not delivered'; END IF;

  -- The twelfth failure asks for a person; so does a twelfth run that died.
  a := public.submit_shed_enquiry(pg_temp.enq(2), 'ip1');
  UPDATE public.shed_enquiries SET delivery_status = 'sending', delivery_attempts = 12 WHERE id = (a->>'id')::uuid;
  PERFORM public.finish_shed_enquiry_delivery((a->>'id')::uuid, 12, NULL, NULL, 'maxlead_timeout');
  a := public.submit_shed_enquiry(pg_temp.enq(3), 'ip1');
  UPDATE public.shed_enquiries SET delivery_status = 'sending', delivery_attempts = 12, next_attempt_at = now() WHERE id = (a->>'id')::uuid;
  PERFORM public.claim_shed_enquiry_delivery(NULL);
  IF (SELECT count(*) FROM public.shed_enquiries WHERE delivery_status = 'needs_attention') <> 2 THEN RAISE EXCEPTION 'gave up silently'; END IF;

  -- Limits: 5 per address in 10 minutes, 5 per phone in a day.
  PERFORM public.submit_shed_enquiry(pg_temp.enq(4), 'ip1');
  PERFORM public.submit_shed_enquiry(pg_temp.enq(5), 'ip1');
  IF public.submit_shed_enquiry(pg_temp.enq(6, '+61400000002'), 'ip1')->>'status' <> 'rate_limited' THEN RAISE EXCEPTION 'no address limit'; END IF;
  IF public.submit_shed_enquiry(pg_temp.enq(7), 'ip2')->>'status' <> 'rate_limited' THEN RAISE EXCEPTION 'no phone limit'; END IF;
  IF public.submit_shed_enquiry(pg_temp.enq(8, '+61400000002'), 'ip2')->>'status' <> 'saved' THEN RAISE EXCEPTION 'someone else was limited'; END IF;
END $contract$;
ROLLBACK;

-- Restore the previous save function. Every row retains its full display name.
-- Preserve any recorded name boundaries for a later roll-forward.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.submit_shed_enquiry(p_enquiry jsonb, p_ip_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_submission uuid := (p_enquiry->>'submission_id')::uuid;
  v_id uuid;
BEGIN
  IF NOT public.shed_enquiry_switch_on('sheds_enquiry_v1') THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  -- One save at a time, so the duplicate check and the limits are exact.
  PERFORM pg_advisory_xact_lock(hashtextextended('shed_enquiries.submit', 0));

  SELECT id INTO v_id FROM public.shed_enquiries WHERE submission_id = v_submission;
  IF FOUND THEN RETURN jsonb_build_object('status', 'duplicate', 'id', v_id); END IF;

  UPDATE public.shed_enquiries SET ip_key = NULL
   WHERE ip_key IS NOT NULL AND created_at < now() - interval '1 day';
  IF (SELECT count(*) FROM public.shed_enquiries
       WHERE ip_key = p_ip_key AND created_at > now() - interval '10 minutes') >= 5
     OR (SELECT count(*) FROM public.shed_enquiries
       WHERE phone = p_enquiry->>'phone' AND created_at > now() - interval '1 day') >= 5 THEN
    RETURN jsonb_build_object('status', 'rate_limited');
  END IF;

  INSERT INTO public.shed_enquiries
    (submission_id, name, phone, email, street_address, suburb, design, attribution, ip_key)
  VALUES
    (v_submission, p_enquiry->>'name', p_enquiry->>'phone', p_enquiry->>'email',
     p_enquiry->>'street_address', p_enquiry->>'suburb',
     coalesce(p_enquiry->'design', '{}'::jsonb), coalesce(p_enquiry->'attribution', '{}'::jsonb), p_ip_key)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('status', 'saved', 'id', v_id);
END $$;

REVOKE ALL ON FUNCTION public.submit_shed_enquiry(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_shed_enquiry(jsonb, text) TO service_role;

DO $rollback$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.shed_enquiries WHERE first_name IS NOT NULL OR last_name IS NOT NULL) THEN
    ALTER TABLE public.shed_enquiries DROP CONSTRAINT IF EXISTS shed_enquiries_name_parts_check,
      DROP COLUMN IF EXISTS first_name, DROP COLUMN IF EXISTS last_name;
  END IF;
END $rollback$;

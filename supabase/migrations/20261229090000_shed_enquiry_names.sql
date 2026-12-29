-- Preserve exactly which words the customer entered in each field. Do not
-- guess the boundary for existing enquiries or change either feature flag.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.shed_enquiries
  ADD COLUMN IF NOT EXISTS first_name text,
  ADD COLUMN IF NOT EXISTS last_name text;

ALTER TABLE public.shed_enquiries DROP CONSTRAINT IF EXISTS shed_enquiries_name_parts_check;
ALTER TABLE public.shed_enquiries ADD CONSTRAINT shed_enquiries_name_parts_check CHECK (
  (first_name IS NULL AND last_name IS NULL)
  OR (first_name IS NOT NULL AND last_name IS NOT NULL
      AND length(first_name) BETWEEN 1 AND 90 AND length(last_name) BETWEEN 1 AND 90
      AND first_name ~ '[^[:space:]]' AND last_name ~ '[^[:space:]]'
      AND name = first_name || ' ' || last_name)
);

-- Keep the existing duplicate and rate-limit logic. The delivery claim returns
-- the whole row, including both names on every retry.
CREATE OR REPLACE FUNCTION public.submit_shed_enquiry(p_enquiry jsonb, p_ip_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_submission uuid := (p_enquiry->>'submission_id')::uuid;
  v_id uuid;
  v_first text := btrim(p_enquiry->>'first_name');
  v_last text := btrim(p_enquiry->>'last_name');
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

  -- Old rows have only a display name. New submissions must supply both parts.
  IF jsonb_typeof(p_enquiry->'first_name') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_enquiry->'last_name') IS DISTINCT FROM 'string'
     OR v_first !~ '[^[:space:]]' OR v_last !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'Both Sheds names are required' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.shed_enquiries
    (submission_id, first_name, last_name, name, phone, email,
     street_address, suburb, design, attribution, ip_key)
  VALUES
    (v_submission, v_first, v_last, v_first || ' ' || v_last, p_enquiry->>'phone', p_enquiry->>'email',
     p_enquiry->>'street_address', p_enquiry->>'suburb',
     coalesce(p_enquiry->'design', '{}'::jsonb), coalesce(p_enquiry->'attribution', '{}'::jsonb), p_ip_key)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('status', 'saved', 'id', v_id);
END $$;

REVOKE ALL ON FUNCTION public.submit_shed_enquiry(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_shed_enquiry(jsonb, text) TO service_role;

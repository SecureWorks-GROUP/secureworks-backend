-- Sheds website enquiries. One row per enquiry sent from the Sheds site.
-- The customer is told "received" only after their row is saved here; MaxLead
-- is told afterwards and retried until it answers. Guide: docs/sheds-enquiry/README.md
--
--   1. Two switches, both seeded OFF, so merging this changes nothing live:
--        sheds_enquiry_v1           the site may save enquiries
--        sheds_enquiry_maxlead_v1   saved enquiries are sent to MaxLead
--   2. shed_enquiries: contact details, the 3D design as chosen, ad click ids,
--      and where the MaxLead delivery is up to.
--   3. submit / claim / finish: the only writers. service_role only.
--   4. pg_cron sheds-enquiry-retry: a no-op unless the MaxLead switch is on and
--      a delivery is due.
--
-- An enquiry is NOT a job: no jobs, job_events or contact_matches row is
-- written, so fencing and patio lead counts and ad reporting are unaffected.
-- Rollback: supabase/rollbacks/20261228090000_shed_enquiries_down.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1. Switches.
INSERT INTO public.feature_flags (flag_name, enabled, description)
SELECT v.flag_name, false, v.description
FROM (VALUES
  ('sheds_enquiry_v1',
   'Sheds website: when on, the Sheds enquiry form can save enquiries. Off or missing: the form is refused and the customer is asked to call.'),
  ('sheds_enquiry_maxlead_v1',
   'Sheds website: when on, saved Sheds enquiries are created in the MaxLead Sheds pipeline. Off or missing: they wait here, unsent.')
) AS v(flag_name, description)
WHERE NOT EXISTS (SELECT 1 FROM public.feature_flags f WHERE f.flag_name = v.flag_name);

-- 2. The enquiry.
CREATE TABLE IF NOT EXISTS public.shed_enquiries (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
  submission_id      uuid NOT NULL UNIQUE,
  created_at         timestamptz NOT NULL DEFAULT now(),

  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  phone              text NOT NULL CHECK (phone ~ '^\+61[2-478][0-9]{8}$'),
  email              text CHECK (length(email) <= 254),
  street_address     text NOT NULL CHECK (length(street_address) BETWEEN 1 AND 200),
  suburb             text NOT NULL CHECK (length(suburb) BETWEEN 1 AND 80),
  design             jsonb NOT NULL DEFAULT '{}'::jsonb
                     CHECK (jsonb_typeof(design) = 'object' AND pg_column_size(design) <= 16384),

  attribution        jsonb NOT NULL DEFAULT '{}'::jsonb
                     CHECK (jsonb_typeof(attribution) = 'object' AND pg_column_size(attribution) <= 16384),
  ip_key             text,

  delivery_status    text NOT NULL DEFAULT 'pending'
                     CHECK (delivery_status IN ('pending','sending','delivered','failed','needs_attention')),
  delivery_attempts  integer NOT NULL DEFAULT 0,
  next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  delivery_error     text CHECK (delivery_error ~ '^[a-z0-9_]{1,64}$'),
  delivered_at       timestamptz,
  ghl_contact_id     text,
  ghl_opportunity_id text
);
COMMENT ON TABLE public.shed_enquiries IS
  'Sheds website enquiries (20261228090000, edge function sheds-enquiry). delivery_status: pending (not sent yet), sending (claimed until next_attempt_at), delivered, failed (will retry), needs_attention (gave up after 12 tries: enter it in MaxLead by hand). ip_key is a keyed daily hash used only for the rate limit and cleared after a day. Holds customer details: service_role only.';
CREATE INDEX IF NOT EXISTS shed_enquiries_created_idx ON public.shed_enquiries (created_at DESC);
CREATE INDEX IF NOT EXISTS shed_enquiries_due_idx ON public.shed_enquiries (next_attempt_at)
  WHERE delivery_status IN ('pending','sending','failed');

ALTER TABLE public.shed_enquiries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shed_enquiries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shed_enquiries TO service_role;

CREATE OR REPLACE FUNCTION public.shed_enquiry_switch_on(p_flag text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT f.enabled FROM public.feature_flags f WHERE f.flag_name = p_flag), false)
$$;

-- 3a. Save. Answers {status: saved|duplicate|closed|rate_limited, id}.
-- The same submission_id is one enquiry however many times it is sent.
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

-- 3b. Claim one due delivery (p_id, or the oldest due). No row: nothing to do.
-- A claim lasts 2 minutes; a run that dies is picked up again after that.
CREATE OR REPLACE FUNCTION public.claim_shed_enquiry_delivery(p_id uuid DEFAULT NULL)
RETURNS SETOF public.shed_enquiries
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.shed_enquiry_switch_on('sheds_enquiry_maxlead_v1') THEN RETURN; END IF;
  -- A twelfth run that died mid-way must not stay "sending" for ever.
  UPDATE public.shed_enquiries SET delivery_status = 'needs_attention', delivery_error = coalesce(delivery_error, 'run_died')
   WHERE delivery_status = 'sending' AND next_attempt_at <= now() AND delivery_attempts >= 12;
  RETURN QUERY
  UPDATE public.shed_enquiries e
     SET delivery_status = 'sending',
         delivery_attempts = e.delivery_attempts + 1,
         next_attempt_at = now() + interval '2 minutes'
   WHERE e.id = (
     SELECT d.id FROM public.shed_enquiries d
      WHERE d.delivery_status IN ('pending','sending','failed')
        AND d.next_attempt_at <= now()
        AND (p_id IS NULL OR d.id = p_id)
      ORDER BY d.next_attempt_at
      LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING e.*;
END $$;

-- 3c. Record how a claimed delivery went. p_attempt must be the claim's own
-- number, so a slow old run can never overwrite a newer one. Answers whether
-- it was recorded. Ids found before a failure are kept, so a retry reuses them.
CREATE OR REPLACE FUNCTION public.finish_shed_enquiry_delivery(
  p_id uuid, p_attempt integer, p_contact_id text, p_opportunity_id text, p_error text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.shed_enquiries SET
    ghl_contact_id = coalesce(p_contact_id, ghl_contact_id),
    ghl_opportunity_id = coalesce(p_opportunity_id, ghl_opportunity_id),
    delivery_error = p_error,
    delivered_at = CASE WHEN p_error IS NULL THEN now() END,
    delivery_status = CASE
      WHEN p_error IS NULL THEN 'delivered'
      WHEN delivery_attempts >= 12 THEN 'needs_attention'
      ELSE 'failed' END,
    -- 1, 4, 9 ... minutes, at most an hour apart: about 6 hours in all.
    next_attempt_at = now() + least(delivery_attempts * delivery_attempts, 60) * interval '1 minute'
  WHERE id = p_id AND delivery_status = 'sending' AND delivery_attempts = p_attempt;
  RETURN FOUND;
END $$;

-- 4. The retry caller.
CREATE OR REPLACE FUNCTION public.trigger_shed_enquiry_retry() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.shed_enquiry_switch_on('sheds_enquiry_maxlead_v1') OR NOT EXISTS (
    SELECT 1 FROM public.shed_enquiries
     WHERE delivery_status IN ('pending','sending','failed') AND next_attempt_at <= now()
  ) THEN RETURN; END IF;
  PERFORM net.http_post(
    url := 'https://kevgrhcjxspbxgovpmfl.supabase.co/functions/v1/sheds-enquiry?action=retry',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || public.sw_service_key(),
      'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000);
END $$;

REVOKE ALL ON FUNCTION public.shed_enquiry_switch_on(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_shed_enquiry(jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_shed_enquiry_delivery(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_shed_enquiry_delivery(uuid, integer, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trigger_shed_enquiry_retry() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_shed_enquiry(jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_shed_enquiry_delivery(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_shed_enquiry_delivery(uuid, integer, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.trigger_shed_enquiry_retry() TO service_role, postgres;

-- Skipped where pg_cron is absent (contract runner).
DO $cron$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'sheds enquiry retry: pg_cron absent, not scheduled';
  ELSIF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sheds-enquiry-retry') THEN
    PERFORM cron.schedule('sheds-enquiry-retry', '*/2 * * * *', $cmd$SELECT public.trigger_shed_enquiry_retry()$cmd$);
  END IF;
END $cron$;

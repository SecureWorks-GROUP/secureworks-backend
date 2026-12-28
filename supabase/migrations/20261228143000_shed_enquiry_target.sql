-- Remember which MaxLead workflow should alert Henry for this saved enquiry.
-- No backfill. A previous delivery with an opportunity ID but no recorded
-- decision is ambiguous, so its repair note must not trigger a repeat alert.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.shed_enquiries ADD COLUMN IF NOT EXISTS ghl_is_repeat boolean;
COMMENT ON COLUMN public.shed_enquiries.ghl_is_repeat IS
  'Null until first lookup, false if this enquiry needs a new opportunity, true if the customer already had one open. Never recalculate on retry.';

-- claim_shed_enquiry_delivery returns SETOF shed_enquiries, so the worker
-- receives the saved decision with its next claim. Only the active attempt
-- may decide. An existing opportunity fixes both fields in one call. For a
-- new lead, save false before creation, then fill its ID once before the note.
-- A later worker can never flip the decision or overwrite a recorded ID.
CREATE OR REPLACE FUNCTION public.remember_shed_enquiry_target(
  p_id uuid, p_attempt integer, p_contact_id text, p_opportunity_id text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.shed_enquiries
     SET ghl_contact_id = p_contact_id,
         ghl_opportunity_id = p_opportunity_id,
         ghl_is_repeat = coalesce(ghl_is_repeat, p_opportunity_id IS NOT NULL)
   WHERE id = p_id AND delivery_status = 'sending' AND delivery_attempts = p_attempt
     AND next_attempt_at > now()
     AND ghl_opportunity_id IS NULL
     AND (ghl_is_repeat IS NULL OR (ghl_is_repeat IS FALSE AND p_opportunity_id IS NOT NULL))
     AND (ghl_contact_id IS NULL OR ghl_contact_id = p_contact_id)
     AND nullif(trim(p_contact_id), '') IS NOT NULL
     AND (p_opportunity_id IS NULL OR trim(p_opportunity_id) <> '')
     AND public.shed_enquiry_switch_on('sheds_enquiry_maxlead_v1');
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION public.remember_shed_enquiry_target(uuid, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remember_shed_enquiry_target(uuid, integer, text, text)
  TO service_role;

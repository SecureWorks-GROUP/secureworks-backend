-- Rollback of 20261211090000_job_waiver_links.sql. Refuses while any waiver
-- was signed on the new form or by link, so no signed record loses a column.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.job_waivers
    WHERE waiver_type = 'authority_to_proceed' OR signer_role = 'insured'
       OR signed_via <> 'in_person' OR technician_signature_media_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'job waivers signed on the new form or by link exist; rollback refused';
  END IF;
END $$;

ALTER TABLE public.job_waivers
  DROP CONSTRAINT IF EXISTS job_waivers_signed_via_check,
  DROP COLUMN IF EXISTS signer_user_agent,
  DROP COLUMN IF EXISTS signer_ip,
  DROP COLUMN IF EXISTS link_id,
  DROP COLUMN IF EXISTS signed_via,
  DROP COLUMN IF EXISTS technician_signature_media_id,
  DROP COLUMN IF EXISTS technician_signature_storage_path,
  DROP COLUMN IF EXISTS technician_name;

DROP TABLE IF EXISTS public.job_waiver_links;

ALTER TABLE public.job_waivers DROP CONSTRAINT IF EXISTS job_waivers_signer_role_check;
ALTER TABLE public.job_waivers ADD CONSTRAINT job_waivers_signer_role_check CHECK (
  signer_role IN ('client', 'homeowner', 'tenant', 'authorised_representative', 'site_contact')
);
ALTER TABLE public.job_waivers DROP CONSTRAINT IF EXISTS job_waivers_waiver_type_check;
ALTER TABLE public.job_waivers ADD CONSTRAINT job_waivers_waiver_type_check CHECK (
  waiver_type IN ('restoration_equipment', 'invasive_access', 'refusal_of_works', 'general_waiver')
);

-- Job waivers, round two (owner, 11 Dec 2026): the authority form ML Builders
-- asked for (Amber Rollo, 4 Dec), signed by the insured AND the technician, and
-- a link the client can sign from their own phone.
--
--   - waiver_type gains 'authority_to_proceed'
--   - signer_role gains 'insured' (tenant and site_contact stay in the check
--     for history; ops-api refuses them: a tenant can never give authority)
--   - job_waivers records the technician's signature, how it was signed
--     (in person or by link) and, for a link, where it was signed from
--   - job_waiver_links: one row per link sent to a client. The token is the
--     credential; the table is service-role only.
-- Sends nothing.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.job_waivers DROP CONSTRAINT IF EXISTS job_waivers_waiver_type_check;
ALTER TABLE public.job_waivers ADD CONSTRAINT job_waivers_waiver_type_check CHECK (
  waiver_type IN (
    'authority_to_proceed',
    'restoration_equipment',
    'invasive_access',
    'refusal_of_works',
    'general_waiver'
  )
);

ALTER TABLE public.job_waivers DROP CONSTRAINT IF EXISTS job_waivers_signer_role_check;
ALTER TABLE public.job_waivers ADD CONSTRAINT job_waivers_signer_role_check CHECK (
  signer_role IN (
    'insured',
    'client',
    'homeowner',
    'tenant',
    'authorised_representative',
    'site_contact'
  )
);

CREATE TABLE IF NOT EXISTS public.job_waiver_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  waiver_type text NOT NULL CHECK (
    waiver_type IN (
      'authority_to_proceed',
      'restoration_equipment',
      'invasive_access',
      'refusal_of_works',
      'general_waiver'
    )
  ),
  custom_notes text NULL,
  token text NOT NULL UNIQUE CHECK (length(token) >= 32),
  create_request_id uuid NOT NULL UNIQUE,
  technician_name text NULL,
  technician_signature_png text NULL,
  created_by uuid NULL,
  created_by_name text NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'signing', 'signed', 'cancelled')),
  claim_request_id uuid NULL,
  waiver_id uuid NULL,
  expires_at timestamptz NOT NULL,
  signed_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_job_waiver_links_job
  ON public.job_waiver_links (job_id, created_at DESC);

ALTER TABLE public.job_waiver_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.job_waiver_links FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.job_waiver_links TO service_role;

ALTER TABLE public.job_waivers
  ADD COLUMN IF NOT EXISTS technician_name text NULL,
  ADD COLUMN IF NOT EXISTS technician_signature_storage_path text NULL,
  ADD COLUMN IF NOT EXISTS technician_signature_media_id uuid NULL
    REFERENCES public.job_media(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS signed_via text NOT NULL DEFAULT 'in_person',
  ADD COLUMN IF NOT EXISTS link_id uuid NULL REFERENCES public.job_waiver_links(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS signer_ip text NULL,
  ADD COLUMN IF NOT EXISTS signer_user_agent text NULL;

ALTER TABLE public.job_waivers DROP CONSTRAINT IF EXISTS job_waivers_signed_via_check;
ALTER TABLE public.job_waivers ADD CONSTRAINT job_waivers_signed_via_check
  CHECK (signed_via IN ('in_person', 'link'));

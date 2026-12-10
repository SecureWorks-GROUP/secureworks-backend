-- On-site job waivers (Trade/Crew App + Ops)
-- Captures client-signed on-site waivers linked directly to a job, with:
--   - protected signature PNG in job_media (phase = 'signature', ON DELETE RESTRICT)
--   - signed A4 PDF stored in job-documents / job_documents (visible_to_trades = true)
--   - immutable content SHA-256 and idempotent capture_request_id
--   - zero automatic email or SMS sends

CREATE TABLE IF NOT EXISTS public.job_waivers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  waiver_type text NOT NULL CHECK (
    waiver_type IN (
      'restoration_equipment',
      'invasive_access',
      'refusal_of_works',
      'general_waiver'
    )
  ),
  title text NOT NULL,
  clauses_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  custom_notes text NULL,
  signer_name text NOT NULL,
  signer_role text NOT NULL DEFAULT 'client' CHECK (
    signer_role IN (
      'client',
      'homeowner',
      'tenant',
      'authorised_representative',
      'site_contact'
    )
  ),
  acknowledged boolean NOT NULL DEFAULT true CHECK (acknowledged = true),
  signature_storage_path text NOT NULL,
  signature_media_id uuid NOT NULL REFERENCES public.job_media(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL REFERENCES public.job_documents(id) ON DELETE RESTRICT,
  pdf_url text NOT NULL,
  content_sha256 text NOT NULL,
  capture_request_id uuid NOT NULL UNIQUE,
  captured_by uuid NULL,
  captured_by_name text NULL,
  signed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_job_waivers_org_job_signed
  ON public.job_waivers (org_id, job_id, signed_at DESC);

CREATE INDEX IF NOT EXISTS idx_job_waivers_signature_media_id
  ON public.job_waivers (signature_media_id);

ALTER TABLE public.job_waivers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.job_waivers FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.job_waivers TO service_role;

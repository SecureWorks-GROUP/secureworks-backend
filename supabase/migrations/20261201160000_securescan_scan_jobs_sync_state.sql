-- Commit live public.scan_jobs & scan-files schema parity (previously applied
-- out-of-band as 20261115130635_securescan_scan_jobs) and add explicit
-- submission lifecycle columns so SecureScan visits can trigger downstream
-- review/packaging pipelines cleanly without firing on every autosave.

CREATE TABLE IF NOT EXISTS public.scan_jobs (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL DEFAULT public.auth_org_id(),
  job_id uuid REFERENCES public.jobs(id) ON DELETE SET NULL,
  title text,
  site_address text,
  plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  files jsonb NOT NULL DEFAULT '[]'::jsonb,
  revision integer NOT NULL DEFAULT 1,
  created_by uuid DEFAULT auth.uid(),
  updated_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

ALTER TABLE public.scan_jobs
  ADD COLUMN IF NOT EXISTS submission_state text NOT NULL DEFAULT 'capturing',
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS submitted_revision integer,
  ADD COLUMN IF NOT EXISTS submitted_by uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scan_jobs_submission_state_check'
  ) THEN
    ALTER TABLE public.scan_jobs
      ADD CONSTRAINT scan_jobs_submission_state_check
      CHECK (submission_state IN ('capturing', 'submitted', 'processing', 'drafted', 'reviewed', 'failed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS scan_jobs_org_updated ON public.scan_jobs (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS scan_jobs_job ON public.scan_jobs (job_id);
CREATE INDEX IF NOT EXISTS scan_jobs_submission_state ON public.scan_jobs (org_id, submission_state, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION public.scan_jobs_touch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.revision := COALESCE(OLD.revision, 1) + 1;
    NEW.org_id := OLD.org_id;
    NEW.created_by := OLD.created_by;
    NEW.created_at := OLD.created_at;
  END IF;
  NEW.updated_at := now();
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  -- If plan.submittedAt was newly stamped by the iOS app, promote submission_state automatically.
  IF (NEW.plan ->> 'submittedAt') IS NOT NULL
     AND (TG_OP = 'INSERT' OR (OLD.plan ->> 'submittedAt') IS DISTINCT FROM (NEW.plan ->> 'submittedAt')) THEN
    NEW.submission_state := 'submitted';
    NEW.submitted_at := COALESCE(NEW.submitted_at, now());
    NEW.submitted_revision := NEW.revision;
    NEW.submitted_by := COALESCE(auth.uid(), NEW.updated_by);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS scan_jobs_touch ON public.scan_jobs;
CREATE TRIGGER scan_jobs_touch
  BEFORE INSERT OR UPDATE ON public.scan_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.scan_jobs_touch();

ALTER TABLE public.scan_jobs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_jobs' AND policyname = 'scan_jobs_select_org') THEN
    CREATE POLICY scan_jobs_select_org ON public.scan_jobs FOR SELECT TO authenticated
      USING (org_id = public.auth_org_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_jobs' AND policyname = 'scan_jobs_insert_org') THEN
    CREATE POLICY scan_jobs_insert_org ON public.scan_jobs FOR INSERT TO authenticated
      WITH CHECK (org_id = public.auth_org_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_jobs' AND policyname = 'scan_jobs_update_org') THEN
    CREATE POLICY scan_jobs_update_org ON public.scan_jobs FOR UPDATE TO authenticated
      USING (org_id = public.auth_org_id())
      WITH CHECK (org_id = public.auth_org_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_jobs' AND policyname = 'scan_jobs_delete_admin') THEN
    CREATE POLICY scan_jobs_delete_admin ON public.scan_jobs FOR DELETE TO authenticated
      USING (org_id = public.auth_org_id() AND public.auth_role() = 'admin');
  END IF;
END $$;

INSERT INTO storage.buckets (id, name, public)
VALUES ('scan-files', 'scan-files', false)
ON CONFLICT (id) DO NOTHING;

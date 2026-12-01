-- Pack B: 3-Gate Job Closeout Loop
-- Gate 1: Crew Done (photos + hours/group work order)
-- Gate 2: Client Happy (zero-login token link -> final invoice ready + Google Review, OR rectification hold)
-- Gate 3: Operator Quality Sign-Off (photo/site QA -> releases trade/group pay)
-- Plus an index for fast 14-day unmatched supplier email reconciliation (Pack A).

CREATE TABLE IF NOT EXISTS public.job_closeouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  job_id uuid NOT NULL UNIQUE REFERENCES public.jobs(id) ON DELETE CASCADE,

  -- Gate 1: Crew Done
  crew_completed_at timestamptz NULL,
  crew_completed_by uuid NULL,
  crew_completed_by_name text NULL,
  crew_notes text NULL,
  completion_photo_count integer NOT NULL DEFAULT 0,

  -- Gate 2: Client Happy (zero-login public token link)
  client_token text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(24), 'hex'),
  client_token_expires_at timestamptz NULL DEFAULT (now() + interval '45 days'),
  client_notice_sent_at timestamptz NULL,
  client_notice_channel text NULL,
  client_response_kind text NULL CHECK (client_response_kind IN ('happy', 'needs_fix')),
  client_rating smallint NULL CHECK (client_rating IS NULL OR (client_rating >= 1 AND client_rating <= 5)),
  client_responded_at timestamptz NULL,
  client_responder_name text NULL,
  client_response_note text NULL,
  google_review_prompted_at timestamptz NULL,

  -- Gate 3: Operator Quality Sign-Off
  operator_qa_status text NOT NULL DEFAULT 'pending'
    CHECK (operator_qa_status IN ('pending', 'approved', 'rectification_needed')),
  operator_qa_by uuid NULL,
  operator_qa_by_name text NULL,
  operator_qa_at timestamptz NULL,
  operator_qa_note text NULL,

  -- Money release & final invoice hooks
  final_invoice_status text NOT NULL DEFAULT 'pending'
    CHECK (final_invoice_status IN ('pending', 'ready', 'sent', 'held_rectification')),
  final_invoice_triggered_at timestamptz NULL,
  trade_pay_released_at timestamptz NULL,
  trade_pay_released_by text NULL,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_job_closeouts_org_qa
  ON public.job_closeouts (org_id, operator_qa_status, crew_completed_at DESC)
  WHERE crew_completed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_job_closeouts_job_id
  ON public.job_closeouts (job_id);

ALTER TABLE public.job_closeouts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.job_closeouts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.job_closeouts TO service_role;

-- Pack A helper index: fast 14-day unmatched supplier email reconciliation
CREATE INDEX IF NOT EXISTS idx_dispatch_v2_supplier_emails_unmatched_recent
  ON public.dispatch_v2_supplier_emails (org_id, received_at DESC)
  WHERE state = 'unmatched';

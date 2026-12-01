-- Dispatch v2: Pre-Order Site Check ($100 auto-invoice credit), Job Delivery Plan,
-- Supplier Follow-Ups, On-Site Proof, and Group Mailbox Supplier PDF capture.
--
-- All new tables are accessed exclusively via ops-api / send-quote (service_role).
-- Row level security is enabled with no browser policies and privileges revoked
-- from PUBLIC, anon, and authenticated.

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

-- 1. Shared Delivery Plan (1 per job: seeded from Scope Engine, confirmed on Pre-Order Site Check,
--    used by Dispatch supplier emails, Client Delivery Notice, and Crew Materials tab).
CREATE TABLE IF NOT EXISTS public.job_delivery_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  client_type text NOT NULL DEFAULT 'homeowner' CHECK (
    client_type IN ('homeowner', 'rental', 'insurance', 'strata', 'commercial', 'vacant')
  ),
  drop_zone text NULL,
  drop_zone_note text NULL,
  access_notes text NULL,
  authority_to_leave boolean NOT NULL DEFAULT false,
  site_contact_name text NULL,
  site_contact_phone text NULL,
  site_contact_email text NULL,
  pm_name text NULL,
  pm_email text NULL,
  pm_phone text NULL,
  drop_photo_path text NULL,
  drop_photo_pin_x numeric(5, 2) NULL CHECK (drop_photo_pin_x IS NULL OR (drop_photo_pin_x >= 0 AND drop_photo_pin_x <= 100)),
  drop_photo_pin_y numeric(5, 2) NULL CHECK (drop_photo_pin_y IS NULL OR (drop_photo_pin_y >= 0 AND drop_photo_pin_y <= 100)),
  confirm_token text NULL,
  confirm_token_expires_at timestamptz NULL,
  notice_sent_at timestamptz NULL,
  notice_channel text NULL,
  notice_sent_by uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  notice_sent_by_email text NULL,
  client_response_kind text NULL CHECK (
    client_response_kind IS NULL OR client_response_kind IN ('approved', 'change_requested')
  ),
  client_confirmed_at timestamptz NULL,
  client_confirmed_name text NULL,
  client_response_note text NULL,
  client_response_photo_path text NULL,
  arrival_check_sent_at timestamptz NULL,
  arrival_confirmed_at timestamptz NULL,
  arrival_response_kind text NULL CHECK (
    arrival_response_kind IS NULL OR arrival_response_kind IN ('arrived_ok', 'arrived_issue')
  ),
  arrival_response_note text NULL,
  arrival_response_photo_path text NULL,
  updated_by uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by_email text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_delivery_plans_job_unique UNIQUE (job_id)
);

CREATE INDEX IF NOT EXISTS job_delivery_plans_org_job_idx
  ON public.job_delivery_plans (org_id, job_id);
CREATE UNIQUE INDEX IF NOT EXISTS job_delivery_plans_confirm_token_idx
  ON public.job_delivery_plans (confirm_token)
  WHERE confirm_token IS NOT NULL;

ALTER TABLE public.job_delivery_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.job_delivery_plans FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.job_delivery_plans TO service_role;

-- 2. Pre-Order Site Check (required after deposit before ordering, with office waive option;
--    completed on-site checks automatically credit $100 ex GST to the operator's weekly invoice).
CREATE TABLE IF NOT EXISTS public.job_pre_order_site_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'booked', 'passed', 'variation_needed', 'waived')
  ),
  assigned_to_user_id uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  scheduled_for date NULL,
  completed_by_user_id uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  completed_at timestamptz NULL,
  waived_by_user_id uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  waived_at timestamptz NULL,
  waive_reason text NULL,
  materials_verified boolean NOT NULL DEFAULT false,
  materials_notes text NULL,
  drop_zone_verified boolean NOT NULL DEFAULT false,
  measurements_notes text NULL,
  photo_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  fee_amount_ex numeric(10, 2) NOT NULL DEFAULT 100.00 CHECK (fee_amount_ex >= 0),
  invoice_eligible boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_pre_order_site_checks_job_unique UNIQUE (job_id)
);

CREATE INDEX IF NOT EXISTS job_pre_order_site_checks_org_status_idx
  ON public.job_pre_order_site_checks (org_id, status);
CREATE INDEX IF NOT EXISTS job_pre_order_site_checks_operator_credit_idx
  ON public.job_pre_order_site_checks (completed_by_user_id, completed_at)
  WHERE status = 'passed' AND invoice_eligible = true;

ALTER TABLE public.job_pre_order_site_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.job_pre_order_site_checks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.job_pre_order_site_checks TO service_role;

-- 3. Supplier Follow-Up / Remittance / 48h Check Thread Replies Log.
CREATE TABLE IF NOT EXISTS public.dispatch_supplier_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  box_id uuid NULL REFERENCES public.job_material_suppliers(id) ON DELETE SET NULL,
  order_id uuid NULL REFERENCES public.dispatch_supplier_order_emails(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (
    kind IN ('chase_receipt', 'remittance_sent', 'pre_delivery_48h', 'overdue_check', 'custom_reply')
  ),
  to_emails text[] NOT NULL DEFAULT '{}',
  cc_emails text[] NOT NULL DEFAULT '{}',
  subject text NOT NULL,
  body_text text NOT NULL,
  attachment_names text[] NOT NULL DEFAULT '{}',
  sent_by_user_id uuid NULL REFERENCES public.users(id) ON DELETE SET NULL,
  sent_by_email text NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  graph_message_id text NULL,
  internet_message_id text NULL,
  conversation_id text NULL
);

CREATE INDEX IF NOT EXISTS dispatch_supplier_followups_box_sent_idx
  ON public.dispatch_supplier_followups (box_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS dispatch_supplier_followups_job_idx
  ON public.dispatch_supplier_followups (job_id, sent_at DESC);

ALTER TABLE public.dispatch_supplier_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dispatch_supplier_followups FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.dispatch_supplier_followups TO service_role;

-- 4. Supplier box chase & on-site confirmation tracking columns.
ALTER TABLE public.job_material_suppliers
  ADD COLUMN IF NOT EXISTS last_followup_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_followup_kind text NULL,
  ADD COLUMN IF NOT EXISTS remittance_sent_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS pre_delivery_checked_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS on_site_confirmed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS on_site_confirmed_by text NULL,
  ADD COLUMN IF NOT EXISTS on_site_source text NULL CHECK (
    on_site_source IS NULL OR on_site_source IN ('client', 'supplier_pod', 'crew', 'office')
  ),
  ADD COLUMN IF NOT EXISTS on_site_note text NULL,
  ADD COLUMN IF NOT EXISTS on_site_photo_path text NULL,
  ADD COLUMN IF NOT EXISTS on_site_issue_flag boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS on_site_issue_note text NULL;

-- 5. Exactly-once link from trade_invoice_lines to job_pre_order_site_checks ($100 auto-credit).
ALTER TABLE public.trade_invoice_lines
  ADD COLUMN IF NOT EXISTS site_check_id uuid NULL REFERENCES public.job_pre_order_site_checks(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS trade_invoice_lines_site_check_once_idx
  ON public.trade_invoice_lines (site_check_id)
  WHERE site_check_id IS NOT NULL;

-- 6. Enable supplier PDF capture on all active shared group mailboxes so supplier quotes,
--    invoices, and delivery dockets sent to fencing@, patios@, ses@, finance@, approvals@
--    are indexed and matched by Dispatch just like admin@.
--    First relax monitored_mailboxes_user_rules so owner_privacy remains user-only while
--    shared group mailboxes are allowed to file supplier PDFs.
ALTER TABLE public.monitored_mailboxes
  DROP CONSTRAINT IF EXISTS monitored_mailboxes_user_rules;

ALTER TABLE public.monitored_mailboxes
  ADD CONSTRAINT monitored_mailboxes_user_rules
  CHECK (kind = 'user' OR NOT owner_privacy);

UPDATE public.monitored_mailboxes
SET files_supplier_pdfs = true,
    updated_at = now(),
    updated_by = 'migration:20261201110000'
WHERE source_key IN ('fencing', 'patios', 'ses', 'finance', 'approvals')
  AND enabled = true
  AND coalesce(files_supplier_pdfs, false) = false;

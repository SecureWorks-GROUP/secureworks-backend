-- AI receptionist call follow-up (fencing line, Voice AI agent "Kian").
--
-- One row per GHL call that the ai-call-followup edge function was told about
-- by the GHL workflow (trigger: Transcript Generated, action: webhook). The
-- unique call id is the "never text twice" guard: a second delivery for the
-- same call finds the row and does nothing.
--
-- The row holds what the function drafted (summary, two scope times, the
-- booking text) and the hash of a one-time review link. Only the review link
-- sends the booking text, and only once (status moves pending_review ->
-- sending under a compare-and-set). The transcript itself is not copied here:
-- it is already stored by ghl-call-transcript-fetch.
--
-- Service role only: RLS on, no policy, revoked from the browser roles.

CREATE TABLE IF NOT EXISTS public.ai_call_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL,
  ghl_contact_id text NOT NULL,
  call_message_id text NOT NULL,
  agent text,
  phone_kind text,
  status text NOT NULL DEFAULT 'received',
  skip_reason text,
  caller_first_name text,
  suburb text,
  summary text,
  calendar_read text,
  slots jsonb NOT NULL DEFAULT '[]'::jsonb,
  booking_text text,
  booking_text_source text,
  thankyou_status text NOT NULL DEFAULT 'not_sent',
  thankyou_reason text,
  thankyou_message_id text,
  review_token_hash text,
  review_expires_at timestamptz,
  sent_text text,
  sent_at timestamptz,
  sent_message_id text,
  send_error text,
  CONSTRAINT ai_call_followups_call_unique UNIQUE (call_message_id),
  CONSTRAINT ai_call_followups_review_token_unique UNIQUE (review_token_hash),
  CONSTRAINT ai_call_followups_mode_check CHECK (mode IN ('draft', 'live')),
  CONSTRAINT ai_call_followups_phone_kind_check
    CHECK (phone_kind IS NULL OR phone_kind IN ('mobile', 'landline', 'unknown')),
  CONSTRAINT ai_call_followups_status_check CHECK (status IN (
    'received', 'skipped', 'pending_review', 'sending', 'sent',
    'skipped_by_staff', 'send_failed', 'send_unknown', 'call_only'
  )),
  CONSTRAINT ai_call_followups_thankyou_check CHECK (thankyou_status IN (
    'not_sent', 'sent', 'held', 'failed', 'unknown'
  ))
);

CREATE INDEX IF NOT EXISTS ai_call_followups_contact
  ON public.ai_call_followups (ghl_contact_id, created_at DESC);

ALTER TABLE public.ai_call_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_call_followups FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ai_call_followups TO service_role;

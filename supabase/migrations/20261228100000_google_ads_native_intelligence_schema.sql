-- Google Ads intelligence tables, as made in production by hand on 26 Dec 2026.
-- The live ledger holds that run as 20261226100550, which stays reserved: a new
-- file must be numbered after main's latest. Running this there changes nothing,
-- because each statement skips what stands. 20261228110000 then tightens access.
--
-- One statement of the live version is left out on purpose: the row that seeded
-- an ingest token's hash. This repository is public. A token is made by the
-- owner, never by a migration.

-- Expand existing google_ads_keywords with Quality Score & status diagnostics
ALTER TABLE public.google_ads_keywords
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS quality_score integer,
  ADD COLUMN IF NOT EXISTS expected_ctr text,
  ADD COLUMN IF NOT EXISTS ad_relevance text,
  ADD COLUMN IF NOT EXISTS landing_page_experience text,
  ADD COLUMN IF NOT EXISTS conversion_value numeric DEFAULT 0;

-- 1. Campaign daily performance + Auction / Impression Share diagnostics
CREATE TABLE IF NOT EXISTS public.google_ads_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  customer_id text NOT NULL DEFAULT '',
  report_date date NOT NULL,
  campaign_id text NOT NULL,
  campaign_name text,
  status text,
  channel_type text,
  bidding_strategy_type text,
  daily_budget_micros bigint DEFAULT 0,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  cost_micros bigint NOT NULL DEFAULT 0,
  conversions numeric NOT NULL DEFAULT 0,
  conversion_value numeric NOT NULL DEFAULT 0,
  all_conversions numeric NOT NULL DEFAULT 0,
  search_impression_share numeric,
  search_budget_lost_impression_share numeric,
  search_rank_lost_impression_share numeric,
  search_top_impression_percentage numeric,
  search_abs_top_impression_percentage numeric,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_campaigns_unique UNIQUE (org_id, report_date, campaign_id)
);

CREATE INDEX IF NOT EXISTS idx_google_ads_campaigns_org_date
  ON public.google_ads_campaigns (org_id, report_date DESC);

-- 2. Actual Search Terms (what people typed vs what was targeted)
CREATE TABLE IF NOT EXISTS public.google_ads_search_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  report_date date NOT NULL,
  campaign_id text NOT NULL DEFAULT '',
  campaign_name text,
  ad_group_id text NOT NULL DEFAULT '',
  ad_group_name text,
  search_term text NOT NULL,
  match_type text,
  status text,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  cost_micros bigint NOT NULL DEFAULT 0,
  conversions numeric NOT NULL DEFAULT 0,
  conversion_value numeric NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_search_terms_unique UNIQUE (org_id, report_date, campaign_id, ad_group_id, search_term)
);

CREATE INDEX IF NOT EXISTS idx_google_ads_search_terms_org_date
  ON public.google_ads_search_terms (org_id, report_date DESC);
CREATE INDEX IF NOT EXISTS idx_google_ads_search_terms_cost
  ON public.google_ads_search_terms (org_id, cost_micros DESC);

-- 3. Ads & Copy performance (RSA headlines, descriptions, Ad Strength)
CREATE TABLE IF NOT EXISTS public.google_ads_ads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  report_date date NOT NULL,
  campaign_id text NOT NULL DEFAULT '',
  campaign_name text,
  ad_group_id text NOT NULL DEFAULT '',
  ad_group_name text,
  ad_id text NOT NULL,
  ad_type text,
  status text,
  approval_status text,
  ad_strength text,
  headlines jsonb DEFAULT '[]'::jsonb,
  descriptions jsonb DEFAULT '[]'::jsonb,
  final_urls jsonb DEFAULT '[]'::jsonb,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  cost_micros bigint NOT NULL DEFAULT 0,
  conversions numeric NOT NULL DEFAULT 0,
  conversion_value numeric NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_ads_unique UNIQUE (org_id, report_date, campaign_id, ad_group_id, ad_id)
);

CREATE INDEX IF NOT EXISTS idx_google_ads_ads_org_date
  ON public.google_ads_ads (org_id, report_date DESC);

-- 4. Conversion Actions (audit Primary vs Secondary bidding goals)
CREATE TABLE IF NOT EXISTS public.google_ads_conversions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  customer_id text NOT NULL DEFAULT '',
  conversion_action_id text NOT NULL,
  name text NOT NULL,
  category text,
  type text,
  status text,
  primary_for_goal boolean,
  include_in_conversions_metric boolean,
  counting_type text,
  conversions_30d numeric NOT NULL DEFAULT 0,
  all_conversions_30d numeric NOT NULL DEFAULT 0,
  value_30d numeric NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_conversions_unique UNIQUE (org_id, customer_id, conversion_action_id)
);

-- 5. Current Negative Keywords (campaign, ad group, shared lists)
CREATE TABLE IF NOT EXISTS public.google_ads_negatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  scope text NOT NULL DEFAULT 'CAMPAIGN',
  scope_id text NOT NULL DEFAULT '',
  scope_name text,
  keyword_text text NOT NULL,
  match_type text NOT NULL DEFAULT '',
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_negatives_unique UNIQUE (org_id, scope, scope_id, keyword_text, match_type)
);

-- 6. Sync health & audit log
CREATE TABLE IF NOT EXISTS public.google_ads_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  customer_id text,
  account_name text,
  currency_code text,
  time_zone text,
  script_version text,
  date_from date,
  date_to date,
  status text NOT NULL DEFAULT 'ok',
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_google_ads_sync_runs_synced_at
  ON public.google_ads_sync_runs (synced_at DESC);

-- 7. Service-only hashed ingest token registry (no anon/authenticated access)
CREATE TABLE IF NOT EXISTS public.google_ads_ingest_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

-- Enable RLS on all new tables
ALTER TABLE public.google_ads_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_search_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_ads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_conversions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_negatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_ingest_tokens ENABLE ROW LEVEL SECURITY;

-- Lock down ingest tokens completely from public/anon/authenticated
REVOKE ALL ON TABLE public.google_ads_ingest_tokens FROM PUBLIC, anon, authenticated;

-- Authenticated org-scoped read policies for SecureSuite
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'google_ads_campaigns',
    'google_ads_search_terms',
    'google_ads_ads',
    'google_ads_conversions',
    'google_ads_negatives',
    'google_ads_sync_runs'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Users view own org %s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "Users view own org %s" ON public.%I FOR SELECT TO authenticated USING (org_id = (SELECT u.org_id FROM public.users u WHERE u.id = (SELECT auth.uid())))',
      t, t
    );
  END LOOP;
END $$;

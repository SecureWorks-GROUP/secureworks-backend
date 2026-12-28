-- Contract fixture for 20261228100000: what stood before it. Roles, the
-- signed-in user, and the ads tables of 20250301000003 and 20250302000007 as
-- those files make them. Test infrastructure, not the production schema.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
END $roles$;
CREATE SCHEMA IF NOT EXISTS auth;
-- Earlier cases may have made this. Every case shares it, so it is never replaced.
DO $uid$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL THEN
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  END IF;
END $uid$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.organisations (id uuid PRIMARY KEY, name text);
CREATE TABLE IF NOT EXISTS public.users (id uuid PRIMARY KEY);
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS org_id uuid, ADD COLUMN IF NOT EXISTS role text, ADD COLUMN IF NOT EXISTS name text;

CREATE TABLE IF NOT EXISTS public.google_ads_daily (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  report_date date NOT NULL,
  campaign_id text NOT NULL,
  campaign_name text,
  impressions integer DEFAULT 0,
  clicks integer DEFAULT 0,
  cost_micros bigint DEFAULT 0,
  conversions numeric(10,2) DEFAULT 0,
  conversion_value numeric(12,2) DEFAULT 0,
  interactions integer DEFAULT 0,
  synced_at timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now(),
  ad_group_id text DEFAULT '',
  ad_group_name text,
  CONSTRAINT google_ads_daily_unique_key UNIQUE (org_id, report_date, campaign_id, ad_group_id)
);
CREATE TABLE IF NOT EXISTS public.google_ads_keywords (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  report_date date NOT NULL,
  campaign_id text NOT NULL,
  campaign_name text,
  ad_group_id text NOT NULL,
  ad_group_name text,
  keyword_text text NOT NULL,
  match_type text,
  impressions integer DEFAULT 0,
  clicks integer DEFAULT 0,
  cost_micros bigint DEFAULT 0,
  conversions numeric(10,2) DEFAULT 0,
  synced_at timestamptz DEFAULT now(),
  UNIQUE (org_id, report_date, campaign_id, ad_group_id, keyword_text, match_type)
);
CREATE TABLE IF NOT EXISTS public.google_ads_landing_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organisations(id),
  report_date date NOT NULL,
  campaign_id text,
  landing_page_url text NOT NULL,
  impressions integer DEFAULT 0,
  clicks integer DEFAULT 0,
  cost_micros bigint DEFAULT 0,
  conversions numeric(10,2) DEFAULT 0,
  synced_at timestamptz DEFAULT now(),
  UNIQUE (org_id, report_date, landing_page_url)
);
ALTER TABLE public.google_ads_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_ads_landing_pages ENABLE ROW LEVEL SECURITY;
DO $policies$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('google_ads_daily', 'Users view own org ads data'),
    ('google_ads_keywords', 'Users view own keywords'),
    ('google_ads_landing_pages', 'Users view own landing pages')) v(t, p) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.p, r.t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT USING (org_id = (SELECT org_id FROM public.users WHERE id = auth.uid()))', r.p, r.t);
  END LOOP;
END $policies$;
CREATE OR REPLACE VIEW public.google_ads_monthly AS
SELECT org_id, date_trunc('month', report_date)::date AS month, campaign_id, campaign_name, ad_group_id, ad_group_name,
  sum(impressions) AS impressions, sum(clicks) AS clicks, sum(cost_micros) / 1000000.0 AS spend,
  sum(conversions) AS conversions, sum(conversion_value) AS conversion_value
FROM public.google_ads_daily
GROUP BY org_id, date_trunc('month', report_date), campaign_id, campaign_name, ad_group_id, ad_group_name;

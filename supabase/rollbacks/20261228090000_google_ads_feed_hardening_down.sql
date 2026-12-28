-- Rollback for 20261228090000_google_ads_feed_hardening.sql.
-- Deploy the previous google-ads-ingest and reporting-api with it: the new ones
-- need what this removes.
--
-- It refuses when one page now holds several campaigns on one day, because the
-- old key can keep only one of them. Nothing is deleted to make it fit.
-- It does not hand back the unused right to write or empty these tables.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.google_ads_landing_pages
             GROUP BY org_id, report_date, landing_page_url HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'google_ads_rollback_would_lose_landing_pages';
  END IF;
END $$;

DROP FUNCTION public.google_ads_report(uuid, text, date, date, text, text, integer, date);
DROP FUNCTION public.google_ads_spend_rows(uuid, date, date);
DROP FUNCTION public.google_ads_metrics(numeric, numeric, numeric, numeric, numeric);
DROP FUNCTION public.google_ads_drop_double_totals(uuid, date, date, boolean);

ALTER TABLE public.google_ads_landing_pages
  DROP CONSTRAINT google_ads_landing_pages_campaign_unique,
  ADD CONSTRAINT google_ads_landing_pages_org_id_report_date_landing_page_ur_key
    UNIQUE (org_id, report_date, landing_page_url),
  ALTER COLUMN campaign_id DROP NOT NULL,
  ALTER COLUMN campaign_id DROP DEFAULT;
ALTER TABLE public.google_ads_daily ALTER COLUMN ad_group_id DROP NOT NULL;
ALTER TABLE public.google_ads_keywords
  ALTER COLUMN match_type DROP NOT NULL, ALTER COLUMN match_type DROP DEFAULT;
ALTER TABLE public.google_ads_sync_runs DROP COLUMN account_check;

ALTER VIEW public.google_ads_monthly RESET (security_invoker);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['google_ads_daily', 'google_ads_campaigns', 'google_ads_search_terms',
    'google_ads_keywords', 'google_ads_ads', 'google_ads_landing_pages', 'google_ads_conversions',
    'google_ads_negatives', 'google_ads_sync_runs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Office staff read ads" ON public.%I', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (org_id = (SELECT u.org_id FROM public.users u WHERE u.id = (SELECT auth.uid())))',
      CASE t WHEN 'google_ads_daily' THEN 'Users view own org ads data'
             WHEN 'google_ads_keywords' THEN 'Users view own keywords'
             WHEN 'google_ads_landing_pages' THEN 'Users view own landing pages'
             ELSE 'Users view own org ' || t END, t);
  END LOOP;
END $$;

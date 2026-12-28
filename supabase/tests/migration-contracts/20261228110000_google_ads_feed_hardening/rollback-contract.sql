BEGIN;
DO $$
BEGIN
  IF to_regprocedure('public.google_ads_report(uuid,text,date,date,text,text,integer,date)') IS NOT NULL
    OR has_table_privilege('authenticated', 'public.google_ads_daily', 'DELETE')
    OR (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'google\_ads\_%' AND policyname LIKE 'Users view own%') <> 9 THEN
    RAISE EXCEPTION 'rollback left the wrong surface';
  END IF;
END $$;
-- The older receiver's way of saving a landing page works again.
INSERT INTO public.google_ads_landing_pages (org_id, report_date, landing_page_url)
  VALUES ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'https://example.test/old')
  ON CONFLICT (org_id, report_date, landing_page_url) DO UPDATE SET clicks = 1;
ROLLBACK;

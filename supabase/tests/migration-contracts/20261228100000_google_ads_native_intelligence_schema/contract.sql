-- The recorded copy of the 26 Dec 2026 change: its tables stand, the token
-- list is closed to browsers, and no token came with it.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['google_ads_campaigns', 'google_ads_search_terms', 'google_ads_ads',
    'google_ads_conversions', 'google_ads_negatives', 'google_ads_sync_runs', 'google_ads_ingest_tokens'] LOOP
    IF NOT coalesce((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.' || t)), false) THEN
      RAISE EXCEPTION 'ads table % is missing or open', t;
    END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'public.google_ads_ingest_tokens', 'SELECT')
    OR has_table_privilege('anon', 'public.google_ads_ingest_tokens', 'SELECT') THEN
    RAISE EXCEPTION 'the token list is readable from a browser';
  END IF;
  IF EXISTS (SELECT 1 FROM public.google_ads_ingest_tokens) THEN
    RAISE EXCEPTION 'a migration made an ingest token';
  END IF;
END $$;

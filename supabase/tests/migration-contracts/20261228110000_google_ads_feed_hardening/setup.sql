-- Contract fixture for 20261228110000. Everything it needs was made by the
-- 20261228100000 case. The rows below are the older shapes it must carry over:
-- empty key columns, and the open rights Supabase gives a new table.
GRANT ALL ON public.google_ads_daily, public.google_ads_campaigns, public.google_ads_search_terms,
  public.google_ads_keywords, public.google_ads_ads, public.google_ads_landing_pages,
  public.google_ads_conversions, public.google_ads_negatives, public.google_ads_sync_runs TO anon, authenticated;
GRANT ALL ON public.google_ads_monthly TO authenticated;
INSERT INTO public.organisations (id, name) VALUES ('ad500000-0000-4000-8000-00000000000a', 'Old rows') ON CONFLICT DO NOTHING;
INSERT INTO public.google_ads_landing_pages (org_id, report_date, campaign_id, landing_page_url, cost_micros)
  VALUES ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', NULL, 'https://example.test/old', 7) ON CONFLICT DO NOTHING;
INSERT INTO public.google_ads_daily (org_id, report_date, campaign_id, ad_group_id, cost_micros)
  VALUES ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'old', NULL, 7);
-- The older receiver sent an empty match type, and empty never matches itself, so
-- a re-sent keyword or day could be held twice.
INSERT INTO public.google_ads_daily (org_id, report_date, campaign_id, ad_group_id, cost_micros, synced_at)
  VALUES ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'old', NULL, 3, '2026-01-06');
INSERT INTO public.google_ads_campaigns (org_id, report_date, campaign_id, search_impression_share, search_rank_lost_impression_share)
  VALUES ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'old', 45.2, 0.8), ('ad500000-0000-4000-8000-00000000000a', '2026-01-06', 'old', 0.452, NULL);
INSERT INTO public.google_ads_keywords (org_id, report_date, campaign_id, ad_group_id, keyword_text, match_type, cost_micros, synced_at) VALUES
  ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'old', 'a', 'fence', NULL, 3, '2026-01-06'), ('ad500000-0000-4000-8000-00000000000a', '2026-01-05', 'old', 'a', 'fence', NULL, 7, '2026-01-07');

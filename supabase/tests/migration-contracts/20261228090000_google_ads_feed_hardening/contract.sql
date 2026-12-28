-- Fictional accounts, people and figures throughout.
BEGIN;
SET LOCAL TIME ZONE 'UTC';
CREATE FUNCTION pg_temp.is(got anyelement, want anyelement, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM want THEN RAISE EXCEPTION '%: got %, wanted %', what, got, want; END IF;
END $$;

-- Rows from before the change are kept, with their empty keys filled.
SELECT pg_temp.is((SELECT campaign_id || '|' || cost_micros FROM public.google_ads_landing_pages WHERE landing_page_url = 'https://example.test/old'), '|7', 'old landing page');
SELECT pg_temp.is((SELECT ad_group_id || '|' || cost_micros FROM public.google_ads_daily WHERE campaign_id = 'old'), '|7', 'old daily row, newest of two');
SELECT pg_temp.is((SELECT string_agg(match_type || '|' || cost_micros, ',') FROM public.google_ads_keywords WHERE campaign_id = 'old'), '|7', 'the newest of two old keyword rows');

INSERT INTO public.organisations (id, name) VALUES
  ('ad500000-0000-4000-8000-000000000001', 'Ours'), ('ad500000-0000-4000-8000-000000000002', 'Another company');

-- Two campaigns, one page, one day: both are kept.
INSERT INTO public.google_ads_landing_pages (org_id, report_date, campaign_id, landing_page_url, clicks) VALUES
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'https://example.test/fences', 3),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '2', 'https://example.test/fences', 4);
SELECT pg_temp.is((SELECT sum(clicks) FROM public.google_ads_landing_pages WHERE landing_page_url = 'https://example.test/fences'), 7::bigint, 'shared landing page clicks');

-- Spend: 18 Dec old whole-campaign row; 19 Dec ad groups with a stale whole row
-- beside them; 20 Dec a campaign row and ad groups; 21 Dec nothing.
INSERT INTO public.google_ads_daily (org_id, report_date, campaign_id, campaign_name, ad_group_id, impressions, clicks, cost_micros, conversions, conversion_value) VALUES
  ('ad500000-0000-4000-8000-000000000001', '2026-12-18', '1', 'Fences', '', 100, 10, 50000000, 1, 0),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-19', '1', 'Fences', '', 200, 20, 60000000, 2, 0),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-19', '1', 'Fences', 'a', 120, 12, 40000000, 1, 0),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-19', '1', 'Fences', 'b', 80, 8, 20000000, 1, 0),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'Fences', 'a', 90, 9, 30000000, 0, 0),
  ('ad500000-0000-4000-8000-000000000002', '2026-12-20', '1', 'Theirs', '', 999, 999, 999000000, 9, 0);
INSERT INTO public.google_ads_campaigns (org_id, report_date, campaign_id, campaign_name, status, daily_budget_micros, impressions, clicks, cost_micros, conversions) VALUES
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'Fences new name', 'ENABLED', 80000000, 100, 10, 35000000, 0),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '2', 'Patios', 'PAUSED', 0, 0, 0, 0, 0);

CREATE TEMP TABLE r AS SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-21', p_today => '2026-12-22') AS j;
SELECT pg_temp.is((SELECT (j->'totals'->>'spend')::numeric FROM r), 145.00, 'spend is counted once and only ours');
SELECT pg_temp.is((SELECT j->'totals'->>'clicks' FROM r), '40', 'clicks counted once');
SELECT pg_temp.is((SELECT jsonb_array_length(j->'rows') FROM r), 3, 'a day with no data is not a row of zero');
SELECT pg_temp.is((SELECT j->'freshness'->>'days_missing' FROM r), '1', 'missing day is said');
SELECT pg_temp.is((SELECT j->'freshness'->>'latest_day' FROM r), '2026-12-20', 'latest day');
SELECT pg_temp.is((SELECT j->'freshness'->>'current' FROM r), 'true', 'current');
SELECT pg_temp.is((SELECT j->>'summary' LIKE '%1 of 4 days%may be short%' FROM r), true, 'summary says it may be short');
SELECT pg_temp.is((SELECT j->'rows'->0->'cost_per_conversion' FROM r), 'null'::jsonb, 'nothing to divide by is unknown, not 0');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-21', p_today => '2026-12-30')->'freshness'->>'current'), 'false', 'a stopped feed is said');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-21', p_group => 'month', p_today => '2026-12-22')->'rows'->0->>'starts'), '2026-12-01', 'by month');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-21', p_campaign_id => '2', p_today => '2026-12-22')->'totals'->>'clicks'), '0', 'one campaign only');

SELECT pg_temp.is((SELECT string_agg(x->>'campaign', ',') FROM jsonb_array_elements(public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'campaigns', '2026-12-18', '2026-12-21')->'rows') x), 'Fences new name,Patios', 'campaigns, dearest first, newest name');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'campaigns', '2026-12-18', '2026-12-21', p_limit => 1)->>'rows_left_out'), '1', 'left-out rows are counted');
SELECT pg_temp.is((SELECT (public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'campaigns', '2026-12-18', '2026-12-21', p_limit => 1)->'totals'->>'spend')::numeric), 145.00, 'totals cover the rows left out');

-- More rows than the API's 1,000-row limit still add up.
INSERT INTO public.google_ads_search_terms (org_id, report_date, campaign_id, ad_group_id, search_term, clicks, cost_micros)
  SELECT 'ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'a', 'made up search ' || n, 1, 1000000 FROM generate_series(1, 1500) n;
SELECT pg_temp.is((SELECT (public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'search_terms', '2026-12-20', '2026-12-20')->'totals'->>'spend')::numeric), 1500.00, 'no 1,000-row cut');
SELECT pg_temp.is((SELECT jsonb_array_length(public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'search_terms', '2026-12-20', '2026-12-20')->'rows')), 25, 'default page');

INSERT INTO public.google_ads_keywords (org_id, report_date, campaign_id, ad_group_id, keyword_text, match_type, quality_score, clicks, cost_micros) VALUES
  ('ad500000-0000-4000-8000-000000000001', '2026-12-19', '1', 'a', 'fence perth', 'EXACT', 6, 1, 2000000),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'a', 'fence perth', 'EXACT', NULL, 2, 3000000);
SELECT pg_temp.is((SELECT x->>'quality_score' || '|' || (x->>'spend') FROM jsonb_array_elements(public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'keywords', '2026-12-18', '2026-12-21')->'rows') x), '6|5.00', 'keyword');
INSERT INTO public.google_ads_ads (org_id, report_date, campaign_id, ad_group_id, ad_id, headlines, cost_micros) VALUES
  ('ad500000-0000-4000-8000-000000000001', '2026-12-19', '1', 'a', '77', '["Old words"]', 1000000),
  ('ad500000-0000-4000-8000-000000000001', '2026-12-20', '1', 'a', '77', '["New words"]', 1000000);
SELECT pg_temp.is((SELECT x->'headlines'->>0 || '|' || (x->>'spend') FROM jsonb_array_elements(public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'ads', '2026-12-18', '2026-12-21')->'rows') x), 'New words|2.00', 'ad wording is the newest');

-- Feed health: raw error text kept by the older receiver never comes out, nor
-- does the full account number.
INSERT INTO public.google_ads_sync_runs (org_id, customer_id, status, counts, error_message, account_check, date_from, date_to) VALUES
  ('ad500000-0000-4000-8000-000000000001', '111-222-3333', 'partial', '{"keywords": {"upserted": 5, "errors": 2, "lastError": "SECRETERRORTEXT"}}', 'SECRETERRORTEXT', 'matched', '2026-12-20', '2026-12-20');
CREATE TEMP TABLE h AS SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'feed_health', '2026-12-18', '2026-12-21', p_today => '2026-12-22') AS j;
SELECT pg_temp.is((SELECT j::text LIKE '%SECRETERRORTEXT%' OR j::text LIKE '%111-222%' OR j::text LIKE '%1112223333%' FROM h), false, 'feed health keeps secrets in');
SELECT pg_temp.is((SELECT (j->'totals'->'recent_deliveries'->0->>'rows_saved') || '|' || (j->'totals'->'recent_deliveries'->0->>'rows_failed') || '|' || (j->'last_delivery'->>'account_ending') FROM h), '5|2|3333', 'feed health counts');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000003', 'spend', '2026-12-18', '2026-12-21')->>'summary' LIKE 'No Google Ads data%not the same as no spend.'), true, 'nothing received is said');

SELECT pg_temp.is((SELECT string_agg(trim_scale(search_impression_share) || '|' || coalesce(trim_scale(search_rank_lost_impression_share)::text, '-'), ',' ORDER BY report_date) FROM public.google_ads_campaigns WHERE org_id = 'ad500000-0000-4000-8000-00000000000a'), '0.452|0.008,0.452|-', 'old shares kept as a part of 1');
-- Nothing held is unknown, never $0.
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-11-01', '2026-11-05')->'totals'->'spend'), 'null'::jsonb, 'an empty period has no spend figure');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-20', p_campaign_id => '404')->'totals'->'spend'), 'null'::jsonb, 'an unknown campaign has no spend figure');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-18', '2026-12-20', p_campaign_id => '404')->>'summary' LIKE '%unknown, not zero%'), true, 'and says so');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-20', '2026-12-20', p_campaign_id => '2')->'totals'->>'spend'), '0.00', 'a paused campaign Google reported at nought is nought');
-- Today's rows do not hide yesterday's gap.
SAVEPOINT today;
INSERT INTO public.google_ads_daily (org_id, report_date, campaign_id, ad_group_id, cost_micros) VALUES ('ad500000-0000-4000-8000-000000000001', '2026-12-22', '1', 'a', 1000000);
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-20', '2026-12-22', p_today => '2026-12-22')->'freshness'->>'days_missing'), '1', 'yesterday is still missing');
SELECT pg_temp.is((SELECT public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-20', '2026-12-22', p_today => '2026-12-22')->>'summary' LIKE '%Today is not finished%not saved in full%'), true, 'part of today, and a part delivery, are said');
-- The newest delivery stands: a part-day campaign row gives way to a later daily one.
UPDATE public.google_ads_daily SET ad_group_id = '' WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND report_date = '2026-12-22';
INSERT INTO public.google_ads_campaigns (org_id, report_date, campaign_id, cost_micros, synced_at) VALUES ('ad500000-0000-4000-8000-000000000001', '2026-12-22', '1', 500000, now() - interval '1 day');
SELECT pg_temp.is((SELECT (public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-22', '2026-12-22')->'totals'->>'spend')::numeric), 1.00, 'newest delivery stands');
UPDATE public.google_ads_daily SET ad_group_id = 'a' WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND report_date = '2026-12-22';
-- But ad groups that came later, perhaps not all of them, never undercut a campaign row.
UPDATE public.google_ads_campaigns SET cost_micros = 5000000 WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND report_date = '2026-12-22';
SELECT pg_temp.is((SELECT (public.google_ads_report('ad500000-0000-4000-8000-000000000001', 'spend', '2026-12-22', '2026-12-22')->'totals'->>'spend')::numeric), 5.00, 'a campaign row stands over ad groups');
ROLLBACK TO today;

-- Bad requests are refused.
DO $$
DECLARE c text;
BEGIN
  FOREACH c IN ARRAY ARRAY[
    $q$'nonsense', '2026-12-18', '2026-12-21'$q$, $q$'spend', '2026-12-21', '2026-12-18'$q$,
    $q$'spend', '2024-01-01', '2026-12-18'$q$, $q$'spend', '2026-12-18', '2026-12-21', NULL, 'hour'$q$,
    $q$'spend', '2026-12-18', '2026-12-21', NULL, 'day', 101$q$, $q$NULL, '2026-12-18', '2026-12-21'$q$] LOOP
    BEGIN
      EXECUTE 'SELECT public.google_ads_report(''ad500000-0000-4000-8000-000000000001'', ' || c || ')';
      RAISE EXCEPTION 'accepted a bad request: %', c;
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;
  END LOOP;
END $$;

-- Part of a day's ad groups never replaces the whole; a newer whole row replaces older ad groups.
SAVEPOINT tidy;
SELECT pg_temp.is(public.google_ads_drop_double_totals('ad500000-0000-4000-8000-000000000001', '2026-12-18', '2026-12-20', (SELECT array_agg(DISTINCT report_date || '|' || campaign_id) FROM public.google_ads_daily)), 2, 'part saved: the ad groups go');
ROLLBACK TO tidy;
UPDATE public.google_ads_daily SET synced_at = now() + interval '1 hour' WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND ad_group_id = '';
SELECT pg_temp.is(public.google_ads_drop_double_totals('ad500000-0000-4000-8000-000000000001', '2026-12-18', '2026-12-20', '{}'), 2, 'newer whole row: the ad groups go');
ROLLBACK TO tidy;
SELECT pg_temp.is(public.google_ads_drop_double_totals('ad500000-0000-4000-8000-000000000001', '2026-12-18', '2026-12-20', ARRAY['2026-12-18|some-other-campaign']), 1, 'a bad row for one campaign leaves the others alone');
ROLLBACK TO tidy;
UPDATE public.google_ads_daily SET synced_at = NULL WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND ad_group_id = '';
SELECT pg_temp.is(public.google_ads_drop_double_totals('ad500000-0000-4000-8000-000000000001', '2026-12-18', '2026-12-20', NULL), 1, 'a total with no time gives way');
ROLLBACK TO tidy;
-- The usual tidy-up removes only the whole-campaign row that has ad groups beside it.
SELECT pg_temp.is(public.google_ads_drop_double_totals('ad500000-0000-4000-8000-000000000001', '2026-12-18', '2026-12-20', '{}'), 1, 'one double total dropped');
SELECT pg_temp.is((SELECT sum(cost_micros) FROM public.google_ads_daily WHERE org_id = 'ad500000-0000-4000-8000-000000000001' AND report_date < '2026-12-20'), 110000000::numeric, 'plain sums are right after it');

-- Who may read.
INSERT INTO public.users (id, org_id, role, name)
SELECT v.*, 'Fixture' FROM (VALUES
  ('ad500000-0000-4000-8000-0000000000e1'::uuid, 'ad500000-0000-4000-8000-000000000001'::uuid, 'ops_manager'),
  ('ad500000-0000-4000-8000-0000000000e2'::uuid, 'ad500000-0000-4000-8000-000000000001'::uuid, 'crew'),
  ('ad500000-0000-4000-8000-0000000000e3'::uuid, 'ad500000-0000-4000-8000-000000000002'::uuid, 'admin')) v;
GRANT SELECT ON public.users TO authenticated;
CREATE FUNCTION pg_temp.seen(who text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a bigint; b bigint;
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', 'ad500000-0000-4000-8000-0000000000' || who)::text, true);
  SET LOCAL ROLE authenticated;
  EXECUTE 'SELECT count(*) FROM public.google_ads_campaigns' INTO a;
  EXECUTE 'SELECT count(*) FROM public.google_ads_monthly' INTO b;
  RESET ROLE;
  RETURN (a > 0) || '|' || (b > 0);
END $$;
SELECT pg_temp.is(pg_temp.seen('e1'), 'true|true', 'office staff read our ads');
SELECT pg_temp.is(pg_temp.seen('e2'), 'false|false', 'a trade reads nothing');
SELECT pg_temp.is(pg_temp.seen('e3'), 'false|true', 'another company reads only its own');
DO $$
DECLARE t text; p text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname LIKE 'google\_ads\_%' AND c.relkind IN ('r', 'v') LOOP
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF has_table_privilege('authenticated', 'public.' || t, p) OR has_table_privilege('anon', 'public.' || t, p) THEN
        RAISE EXCEPTION 'a browser may % on %', p, t;
      END IF;
    END LOOP;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT') THEN RAISE EXCEPTION 'anon reads %', t; END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'public.google_ads_sync_runs', 'SELECT') THEN RAISE EXCEPTION 'the delivery log is readable'; END IF;
  IF has_function_privilege('authenticated', 'public.google_ads_report(uuid,text,date,date,text,text,integer,date)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.google_ads_drop_double_totals(uuid,date,date,text[])', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.google_ads_report(uuid,text,date,date,text,text,integer,date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'the report must be the server''s alone';
  END IF;
END $$;
ROLLBACK;

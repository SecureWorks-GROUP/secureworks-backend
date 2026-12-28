-- Put back the key that let one campaign's visits replace another's.
ALTER TABLE public.google_ads_landing_pages
  ADD CONSTRAINT google_ads_break UNIQUE (org_id, report_date, landing_page_url);

-- One work order system for every job type (owner, 7 Dec 2026: "all work
-- orders fall inside ... tagged slightly differently but same mechanism and
-- database, all created the same way and all look the same, except different
-- things on them such as patios, fencing, restoration, insurance repair").
-- Contract: docs/work-orders-unified-v1.md.
--
--   1. work_orders.classification: what kind of work the order is for
--      (fencing, patio, restoration, makesafe, insurance_repair, roof_report,
--      temporary_fencing, labour_hire, general). Every door that writes a
--      work order (the blank opener, the quote fill, the restoration intake,
--      the additional work order door, the quote builder's crew order) goes
--      through the one BEFORE INSERT trigger here, which stamps it from the job
--      when the writer did not name one. public.work_order_classification_for_job
--      is the one rule; ops-api work_order_classification.ts is its twin and
--      the two share one example table (work_order_classification_test.ts).
--      A sealed (approved) row is never rewritten: the seal guards allow only
--      viewed_at and updated_at to move, and older rows are not rewritten:
--      readers use public.work_order_classification(row), which falls back
--      to the job.
--   2. work_order_pack_issues: one row each time a job or additional work
--      order is approved (any door: office, agent, automatic issue, intake),
--      queued by an AFTER trigger. ops-api work_order_pack_drain draws the
--      work order PDF for each trade the order is for and files it on the
--      job's documents (type 'other', never trade-visible: the trade opens
--      their own through my_work_order_pack). Nothing here sends anything.
--   3. pg_cron work-order-pack-drain, every five minutes, posts the drain
--      while feature_flags.work_order_pack_on_issue_v1 is on (seeded on).
--
-- Rollback: supabase/rollbacks/20261207150000_work_order_classification_down.sql.

-- ── 1. Classification ───────────────────────────────────────────────────────
ALTER TABLE public.work_orders ADD COLUMN IF NOT EXISTS classification text;

DO $c$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'work_orders_classification_check'
      AND conrelid = 'public.work_orders'::regclass
  ) THEN
    ALTER TABLE public.work_orders ADD CONSTRAINT work_orders_classification_check
      CHECK (classification IS NULL OR classification IN (
        'fencing', 'patio', 'restoration', 'makesafe', 'insurance_repair',
        'roof_report', 'temporary_fencing', 'labour_hire', 'general'));
  END IF;
END $c$;

COMMENT ON COLUMN public.work_orders.classification IS
  'What kind of work this order is for (20261207150000). Stamped from the job on insert by work_orders_classification_stamp when the writer names none; may be changed on a draft. NULL only on rows written before the column existed: read public.work_order_classification(row) there.';

-- The one rule. A converted restoration card is jobs.type insurance with
-- metadata.insurance_job_type restoration, and that outranks a stale
-- makesafe_job_family (AGENTS.md "Repair And Restoration Are Typed SES
-- Families"); a family-tagged repair on a makesafe card is insurance repair
-- whatever jobs.type says (calendar_events.job_family reads ses_family first).
CREATE OR REPLACE FUNCTION public.work_order_classification_for(
  p_type text,
  p_metadata jsonb
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN lower(coalesce(p_metadata->>'insurance_job_type', '')) = 'restoration' THEN 'restoration'
    WHEN lower(coalesce(p_type, '')) = 'fencing'
      AND lower(coalesce(p_metadata->>'ses_family', p_metadata->>'makesafe_job_family', '')) <> 'repair'
      THEN 'fencing'
    WHEN lower(coalesce(p_type, '')) = 'patio' THEN 'patio'
    WHEN lower(coalesce(p_type, '')) = 'labour_hire' THEN 'labour_hire'
    WHEN lower(coalesce(p_type, '')) = 'repair' THEN 'insurance_repair'
    WHEN lower(coalesce(p_metadata->>'ses_family', p_metadata->>'makesafe_job_family', '')) = 'repair'
      THEN 'insurance_repair'
    WHEN lower(coalesce(p_type, '')) IN ('makesafe', 'insurance') THEN
      CASE lower(coalesce(p_metadata->>'ses_family', p_metadata->>'makesafe_job_family', ''))
        WHEN 'restoration' THEN 'restoration'
        WHEN 'roof_report' THEN 'roof_report'
        WHEN 'temp_fence_makesafe' THEN 'temporary_fencing'
        WHEN 'temporary_fencing' THEN 'temporary_fencing'
        ELSE CASE WHEN lower(p_type) = 'insurance' THEN 'insurance_repair' ELSE 'makesafe' END
      END
    ELSE 'general'
  END
$$;

CREATE OR REPLACE FUNCTION public.work_order_classification_for_job(p_job_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT public.work_order_classification_for(j.type::text, coalesce(j.metadata, '{}'::jsonb))
  FROM public.jobs j WHERE j.id = p_job_id
$$;

-- A row's classification: its own, else its job's.
CREATE OR REPLACE FUNCTION public.work_order_classification(p_row public.work_orders)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(p_row.classification, public.work_order_classification_for_job(p_row.job_id), 'general')
$$;

REVOKE ALL ON FUNCTION public.work_order_classification_for_job(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.work_order_classification(public.work_orders) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.work_order_classification_for_job(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.work_order_classification(public.work_orders) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.work_orders_classification_stamp()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.classification IS NULL AND NEW.job_id IS NOT NULL THEN
    NEW.classification := public.work_order_classification_for_job(NEW.job_id);
  END IF;
  IF NEW.classification IS NULL THEN
    NEW.classification := 'general';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_work_orders_classification_stamp ON public.work_orders;
CREATE TRIGGER trg_work_orders_classification_stamp
  BEFORE INSERT ON public.work_orders
  FOR EACH ROW EXECUTE FUNCTION public.work_orders_classification_stamp();

-- No backfill UPDATE on purpose: an update to a work order row wakes the job
-- change marker and Job Profit for every job, and the draft guard reads a
-- content change as a hand edit. Rows written before this migration keep NULL
-- and every reader goes through public.work_order_classification(row).

-- ── 2. The PDF on issue ─────────────────────────────────────────────────────
INSERT INTO public.feature_flags (flag_name, enabled, description)
VALUES
  ('work_order_pack_on_issue_v1', true,
   'Owner 7 Dec 2026: every time a job or additional work order is approved, draw the work order PDF for each trade it is for and file it on the job (never trade-visible; the trade opens their own in the app). ops-api work_order_pack_drain, pg_cron work-order-pack-drain. Off: approvals still queue, nothing is drawn.')
ON CONFLICT (flag_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.work_order_pack_issues (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid,
  job_id          uuid NOT NULL,
  work_order_id   uuid NOT NULL,
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'claimed', 'filed', 'skipped', 'failed')),
  attempts        integer NOT NULL DEFAULT 0,
  claimed_at      timestamptz,
  done_at         timestamptz,
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS work_order_pack_issues_open_idx
  ON public.work_order_pack_issues (created_at) WHERE status IN ('queued', 'claimed');
CREATE INDEX IF NOT EXISTS work_order_pack_issues_job_idx
  ON public.work_order_pack_issues (job_id, created_at DESC);

COMMENT ON TABLE public.work_order_pack_issues IS
  'The work order PDF on issue (20261207150000): one row per approval of a job or additional work order, queued by trg_work_orders_pack_issue_queue. ops-api work_order_pack_drain claims queued rows, draws one PDF per trade the order is for and files it on job_documents (metadata.work_order_pack). detail lists the trades filed and any skipped with its reason. Written only by the trigger and ops-api.';

ALTER TABLE public.work_order_pack_issues ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.work_order_pack_issues FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.work_order_pack_issues TO service_role;
DROP POLICY IF EXISTS work_order_pack_issues_service_role_all ON public.work_order_pack_issues;
CREATE POLICY work_order_pack_issues_service_role_all ON public.work_order_pack_issues
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.work_orders_pack_issue_queue()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind NOT IN ('job', 'additional') OR NEW.status IS DISTINCT FROM 'approved' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.work_order_pack_issues (org_id, job_id, work_order_id)
  VALUES (NEW.org_id, NEW.job_id, NEW.id);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_work_orders_pack_issue_queue ON public.work_orders;
CREATE TRIGGER trg_work_orders_pack_issue_queue
  AFTER INSERT OR UPDATE OF status ON public.work_orders
  FOR EACH ROW EXECUTE FUNCTION public.work_orders_pack_issue_queue();

-- An office amount change moves the figure the PDF prints, so it re-issues.
DO $amt$
BEGIN
  IF to_regclass('public.work_order_amount_changes') IS NOT NULL THEN
    EXECUTE $f$
      CREATE OR REPLACE FUNCTION public.work_order_amount_changes_pack_issue_queue()
      RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $b$
      DECLARE w record;
      BEGIN
        SELECT id, org_id, job_id INTO w FROM public.work_orders WHERE id = NEW.work_order_id;
        IF FOUND THEN
          INSERT INTO public.work_order_pack_issues (org_id, job_id, work_order_id, detail)
          VALUES (w.org_id, w.job_id, w.id, jsonb_build_object('reason', 'amount_changed'));
        END IF;
        RETURN NULL;
      END $b$
    $f$;
    EXECUTE 'DROP TRIGGER IF EXISTS trg_work_order_amount_changes_pack_issue_queue ON public.work_order_amount_changes';
    EXECUTE 'CREATE TRIGGER trg_work_order_amount_changes_pack_issue_queue
      AFTER INSERT ON public.work_order_amount_changes
      FOR EACH ROW EXECUTE FUNCTION public.work_order_amount_changes_pack_issue_queue()';
  END IF;
END $amt$;

-- Work orders approved in the last two weeks on jobs still open get their PDF
-- once, so live jobs do not wait for their next approval.
INSERT INTO public.work_order_pack_issues (org_id, job_id, work_order_id, detail)
SELECT w.org_id, w.job_id, w.id, jsonb_build_object('reason', 'catch_up')
  FROM public.work_orders w
  JOIN public.jobs j ON j.id = w.job_id
 WHERE w.kind IN ('job', 'additional')
   AND w.status = 'approved'
   AND w.approved_at >= now() - interval '14 days'
   AND coalesce(j.status::text, '') NOT IN ('complete', 'completed', 'cancelled', 'lost', 'archived', 'invoiced', 'paid')
   AND NOT EXISTS (SELECT 1 FROM public.work_order_pack_issues i WHERE i.work_order_id = w.id);

-- ── 3. The caller and its pg_cron job ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.trigger_work_order_pack_drain()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT COALESCE((SELECT f.enabled FROM public.feature_flags f
                   WHERE f.flag_name = 'work_order_pack_on_issue_v1' LIMIT 1), false) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.work_order_pack_issues WHERE status = 'queued') THEN
    RETURN;
  END IF;
  PERFORM net.http_post(
    url := 'https://kevgrhcjxspbxgovpmfl.supabase.co/functions/v1/ops-api?action=work_order_pack_drain',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || public.sw_service_key(),
      'Content-Type', 'application/json',
      'x-sw-actor', 'work-order-pack-drain-cron'
    ),
    body := jsonb_build_object('actor', 'work-order-pack-drain-cron'),
    timeout_milliseconds := 60000
  );
END $$;
COMMENT ON FUNCTION public.trigger_work_order_pack_drain() IS
  'pg_cron work-order-pack-drain (every 5 minutes): posts ops-api work_order_pack_drain with the service key while feature flag work_order_pack_on_issue_v1 is on and a work order PDF is queued. Otherwise a no-op.';
REVOKE ALL ON FUNCTION public.trigger_work_order_pack_drain() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_work_order_pack_drain() TO service_role, postgres;

DO $cron$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'work order pack drain: pg_cron absent, not scheduled';
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'work-order-pack-drain') THEN
    PERFORM cron.schedule('work-order-pack-drain', '*/5 * * * *',
      $cmd$SELECT public.trigger_work_order_pack_drain()$cmd$);
  END IF;
END $cron$;

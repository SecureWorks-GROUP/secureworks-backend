-- Restoration visit notices, the day-5 return visit and its reminder (owner,
-- 11 Dec 2026). The rules are ops-api restoration_visit_stages.ts (the stage
-- list) and restoration_visit_store.ts; contract:
-- docs/restoration-visit-notify-v1.md.
--
--   1. feature_flags.restoration_visit_notify_v1, seeded OFF. Missing or
--      unreadable is off. The owner switches it on:
--        UPDATE public.feature_flags SET enabled = true, updated_at = now()
--        WHERE flag_name = 'restoration_visit_notify_v1';
--   2. restoration_visit_notices: one row per finished visit the watcher saw
--      (job, stage, visit ref), claimed by insert before the owner is texted
--      and emailed (the unique key is the once-only guard), then the outcome.
--   3. restoration_visit_marks: the office ran (or skipped) a stage, or the
--      AI drafted it for the owner's yes. The newest mark wins; rows are
--      never updated.
--   4. restoration_visit_reminders: one row per setup visit whose trade was
--      reminded of the day-5 return visit (unique: once only).
--   5. pg_cron restoration-visit-watch every 2 minutes, posting ops-api
--      restoration_visit_watch while the switch is on. Otherwise a no-op.
-- Price-free throughout: counts, names and times, never an amount.
-- Rollback: supabase/rollbacks/20261211140000_restoration_visit_notify_down.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ── 1. The switch ────────────────────────────────────────────────────────────
INSERT INTO public.feature_flags (flag_name, enabled, description)
SELECT
  'restoration_visit_notify_v1',
  false,
  'Restoration visit notices: when on, a visit the trade finishes in SecureScan on a restoration job (assess submit, setup Finish, check-up submit, pick-up Done) texts and emails the owner once with the job, the stage and a one-line summary; a setup books the trade''s day-5 return visit (confirmed, no work order, no text) and the trade is texted the day before. Off, missing or unreadable: nothing is read or sent. Turn on only on the owner''s word.'
WHERE NOT EXISTS (
  SELECT 1 FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1'
);

-- ── 2. Finished visits seen ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.restoration_visit_notices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  scan_job_id   uuid,
  stage         text NOT NULL,
  visit_ref     text NOT NULL,
  finished_at   timestamptz NOT NULL,
  summary       text,
  status        text NOT NULL DEFAULT 'claimed'
    CHECK (status IN ('claimed', 'sent', 'partial', 'failed')),
  message       text,
  sms_status    text,
  email_status  text,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  notified_at   timestamptz,
  CONSTRAINT restoration_visit_notices_once UNIQUE (job_id, stage, visit_ref)
);
CREATE INDEX IF NOT EXISTS restoration_visit_notices_stage_finished_idx
  ON public.restoration_visit_notices (stage, finished_at DESC);

COMMENT ON TABLE public.restoration_visit_notices IS
  'Restoration visit notices (20261211140000, ops-api restoration_visit_store.ts): one row per visit the trade finished in SecureScan, per job, stage (restoration_visit_stages.ts) and visit ref, inserted as claimed before the owner is texted and emailed (restoration_visit_notices_once: a second run sends nothing), then sent, partial (one of text or email went) or failed. claimed means the run stopped before the outcome was written: never retried. detail.return_visit_booking records the day-5 booking made after a setup. Price-free. Written only by ops-api.';

-- ── 3. The office marks a stage ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.restoration_visit_marks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  stage       text NOT NULL,
  visit_ref   text,
  status      text NOT NULL CHECK (status IN ('done', 'skipped', 'drafted')),
  note        text,
  marked_by   text NOT NULL,
  marked_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS restoration_visit_marks_job_idx
  ON public.restoration_visit_marks (job_id, stage, marked_at DESC);

COMMENT ON TABLE public.restoration_visit_marks IS
  'Restoration visit tracker (20261211140000): the office ran (done) or chose not to run (skipped) a stage, or the AI drafted its documents for the owner''s yes (drafted; the stage stays owed), for one visit (visit_ref) or the stage as a whole (null). The newest covering mark wins; rows are never updated. Written only by ops-api restoration_visit_mark.';

-- ── 4. The day-before reminder ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.restoration_visit_reminders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  setup_ref   text NOT NULL,
  return_day  date NOT NULL,
  status      text NOT NULL DEFAULT 'claimed'
    CHECK (status IN ('claimed', 'sent', 'failed', 'no_trade', 'skipped_visit_in')),
  message     text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT restoration_visit_reminders_once UNIQUE (job_id, setup_ref)
);

COMMENT ON TABLE public.restoration_visit_reminders IS
  'Restoration day-5 return visit reminders (20261211140000): one row per setup visit, inserted as claimed before the trade who did the setup is texted the day before the return visit (restoration_visit_reminders_once: once only), then sent, failed, no_trade (the owner was told instead) or skipped_visit_in (the check-up or pick-up was already in). Never an amount. Written only by ops-api.';

ALTER TABLE public.restoration_visit_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.restoration_visit_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.restoration_visit_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.restoration_visit_notices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.restoration_visit_marks FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.restoration_visit_reminders FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.restoration_visit_notices TO service_role;
GRANT ALL ON TABLE public.restoration_visit_marks TO service_role;
GRANT ALL ON TABLE public.restoration_visit_reminders TO service_role;
DROP POLICY IF EXISTS restoration_visit_notices_service_role_all ON public.restoration_visit_notices;
CREATE POLICY restoration_visit_notices_service_role_all ON public.restoration_visit_notices
  FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS restoration_visit_marks_service_role_all ON public.restoration_visit_marks;
CREATE POLICY restoration_visit_marks_service_role_all ON public.restoration_visit_marks
  FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS restoration_visit_reminders_service_role_all ON public.restoration_visit_reminders;
CREATE POLICY restoration_visit_reminders_service_role_all ON public.restoration_visit_reminders
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ── 5. The caller and its pg_cron job ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.trigger_restoration_visit_watch()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF COALESCE((SELECT f.enabled FROM public.feature_flags f
               WHERE f.flag_name = 'restoration_visit_notify_v1' LIMIT 1), false) IS NOT TRUE THEN
    RETURN;
  END IF;
  PERFORM net.http_post(
    url := 'https://kevgrhcjxspbxgovpmfl.supabase.co/functions/v1/ops-api?action=restoration_visit_watch',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || public.sw_service_key(),
      'Content-Type', 'application/json',
      'x-sw-actor', 'restoration-visit-watch-cron'
    ),
    body := jsonb_build_object('actor', 'restoration-visit-watch-cron', 'dry_run', false),
    timeout_milliseconds := 60000
  );
END $$;
COMMENT ON FUNCTION public.trigger_restoration_visit_watch() IS
  'pg_cron restoration-visit-watch (every 2 minutes): posts ops-api restoration_visit_watch with the service key while feature_flags.restoration_visit_notify_v1 is on. Otherwise a no-op. ops-api re-checks the switch before texting anyone.';
REVOKE ALL ON FUNCTION public.trigger_restoration_visit_watch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_restoration_visit_watch() TO service_role, postgres;

-- Skipped where pg_cron is absent (contract runner).
DO $cron$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'restoration visit watch: pg_cron absent, not scheduled';
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'restoration-visit-watch') THEN
    PERFORM cron.schedule('restoration-visit-watch', '*/2 * * * *',
      $cmd$SELECT public.trigger_restoration_visit_watch()$cmd$);
  END IF;
END $cron$;

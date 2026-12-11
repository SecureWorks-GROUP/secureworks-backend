-- The switch exists once and is OFF; the three tables exist with their
-- once-only guards; browser roles cannot read them; the cron caller is a
-- no-op while the switch is off.
DO $contract$
BEGIN
  IF (SELECT count(*) FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1') <> 1 THEN
    RAISE EXCEPTION 'restoration_visit_notify_v1 must exist exactly once';
  END IF;
  IF (SELECT enabled FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'restoration_visit_notify_v1 must be seeded off';
  END IF;
  IF has_table_privilege('anon', 'public.restoration_visit_notices', 'SELECT')
     OR has_table_privilege('authenticated', 'public.restoration_visit_reminders', 'SELECT')
     OR has_table_privilege('authenticated', 'public.restoration_visit_marks', 'SELECT') THEN
    RAISE EXCEPTION 'browser roles must not read the restoration visit tables';
  END IF;
END;
$contract$;

-- One notice per job, stage and visit; one reminder per setup visit.
BEGIN;
INSERT INTO public.jobs (id, org_id, status, type)
VALUES ('9e110000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000001', 'in_progress', 'makesafe');
INSERT INTO public.restoration_visit_notices (job_id, stage, visit_ref, finished_at)
VALUES ('9e110000-0000-4000-8000-000000000001', 'setup', 'scan:v2@2026-12-08T01:30:00Z', '2026-12-08T01:30:00Z');
DO $contract$
BEGIN
  BEGIN
    INSERT INTO public.restoration_visit_notices (job_id, stage, visit_ref, finished_at)
    VALUES ('9e110000-0000-4000-8000-000000000001', 'setup', 'scan:v2@2026-12-08T01:30:00Z', '2026-12-08T01:30:00Z');
    RAISE EXCEPTION 'a second notice for the same visit was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO public.restoration_visit_reminders (job_id, setup_ref, return_day)
  VALUES ('9e110000-0000-4000-8000-000000000001', 'scan:v2@2026-12-08T01:30:00Z', '2026-12-13');
  BEGIN
    INSERT INTO public.restoration_visit_reminders (job_id, setup_ref, return_day)
    VALUES ('9e110000-0000-4000-8000-000000000001', 'scan:v2@2026-12-08T01:30:00Z', '2026-12-13');
    RAISE EXCEPTION 'a second reminder for the same setup was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.restoration_visit_marks (job_id, stage, status, marked_by)
    VALUES ('9e110000-0000-4000-8000-000000000001', 'setup', 'maybe', 'contract');
    RAISE EXCEPTION 'a mark other than done, skipped or drafted was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$contract$;
ROLLBACK;

-- Switch off: the cron caller returns before it reaches net.http_post (which
-- the contract runner does not have).
SELECT public.trigger_restoration_visit_watch();

-- A re-apply of the seed never flips the owner's setting or adds a row.
BEGIN;
UPDATE public.feature_flags SET enabled = true WHERE flag_name = 'restoration_visit_notify_v1';
INSERT INTO public.feature_flags (flag_name, enabled, description)
SELECT 'restoration_visit_notify_v1', false, 're-apply'
WHERE NOT EXISTS (SELECT 1 FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1');
DO $contract$
BEGIN
  IF (SELECT count(*) FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1') <> 1
     OR (SELECT enabled FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 're-apply changed the restoration_visit_notify_v1 switch';
  END IF;
END;
$contract$;
ROLLBACK;

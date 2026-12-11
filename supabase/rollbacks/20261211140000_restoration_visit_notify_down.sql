-- Rollback of 20261211140000_restoration_visit_notify.sql: unschedules the
-- watch, drops its caller and tables, and removes the switch (which reads as
-- off). No text or email is sent and no booking is undone: bookings the watch
-- made stay on their jobs as ordinary confirmed bookings.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $cron$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'restoration-visit-watch') THEN
    PERFORM cron.unschedule('restoration-visit-watch');
  END IF;
END $cron$;

DROP FUNCTION IF EXISTS public.trigger_restoration_visit_watch();
DROP TABLE IF EXISTS public.restoration_visit_reminders;
DROP TABLE IF EXISTS public.restoration_visit_marks;
DROP TABLE IF EXISTS public.restoration_visit_notices;
DELETE FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1';

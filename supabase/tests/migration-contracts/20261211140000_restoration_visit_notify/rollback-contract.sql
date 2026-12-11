-- After the down migration the switch, the tables and the caller are gone.
DO $contract$
BEGIN
  IF EXISTS (SELECT 1 FROM public.feature_flags WHERE flag_name = 'restoration_visit_notify_v1') THEN
    RAISE EXCEPTION 'rollback left restoration_visit_notify_v1 behind';
  END IF;
  IF to_regclass('public.restoration_visit_notices') IS NOT NULL
     OR to_regclass('public.restoration_visit_marks') IS NOT NULL
     OR to_regclass('public.restoration_visit_reminders') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left a restoration visit table behind';
  END IF;
  IF to_regprocedure('public.trigger_restoration_visit_watch()') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback left the watch caller behind';
  END IF;
END;
$contract$;

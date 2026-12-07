-- Rollback of 20261207150000_work_order_classification.sql. Unschedules the
-- drain, drops the triggers and functions, and turns the switch off. The
-- classification column and the issue log are kept: the column holds what was
-- stamped, the log is the only record of which PDFs were filed. Drop them by
-- hand only if that record is no longer wanted.
DO $cron$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'work-order-pack-drain') THEN
    PERFORM cron.unschedule('work-order-pack-drain');
  END IF;
END $cron$;

DROP FUNCTION IF EXISTS public.trigger_work_order_pack_drain();

DROP TRIGGER IF EXISTS trg_work_orders_pack_issue_queue ON public.work_orders;
DROP FUNCTION IF EXISTS public.work_orders_pack_issue_queue();

DO $amt$
BEGIN
  IF to_regclass('public.work_order_amount_changes') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_work_order_amount_changes_pack_issue_queue ON public.work_order_amount_changes';
  END IF;
END $amt$;
DROP FUNCTION IF EXISTS public.work_order_amount_changes_pack_issue_queue();

DROP TRIGGER IF EXISTS trg_work_orders_classification_stamp ON public.work_orders;
DROP FUNCTION IF EXISTS public.work_orders_classification_stamp();

UPDATE public.feature_flags SET enabled = false, updated_at = now()
  WHERE flag_name = 'work_order_pack_on_issue_v1';

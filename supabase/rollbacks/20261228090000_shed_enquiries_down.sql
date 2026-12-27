-- Rollback of 20261228090000_shed_enquiries.sql. Refuses while any enquiry is
-- stored, so a customer's details are never dropped by accident: turn the two
-- switches off instead, or export and delete the rows first.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.shed_enquiries) THEN
    RAISE EXCEPTION 'shed enquiries are stored; rollback refused';
  END IF;
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sheds-enquiry-retry') THEN
      PERFORM cron.unschedule('sheds-enquiry-retry');
    END IF;
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.trigger_shed_enquiry_retry();
DROP FUNCTION IF EXISTS public.finish_shed_enquiry_delivery(uuid, integer, text, text, text);
DROP FUNCTION IF EXISTS public.claim_shed_enquiry_delivery(uuid);
DROP FUNCTION IF EXISTS public.submit_shed_enquiry(jsonb, text);
DROP FUNCTION IF EXISTS public.shed_enquiry_switch_on(text);
DROP TABLE IF EXISTS public.shed_enquiries;
DELETE FROM public.feature_flags WHERE flag_name IN ('sheds_enquiry_v1', 'sheds_enquiry_maxlead_v1');

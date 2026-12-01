-- Rollback of 20261201120000_job_schedule_reminder_weekly_switch.sql: drops the weekly
-- text's switch. Roll ops-api back first: the matching code reads the column, and a
-- missing column reads as off (no weekly text) rather than failing.
ALTER TABLE public.job_closeout_settings
  DROP COLUMN IF EXISTS schedule_reminder_weekly_mode;

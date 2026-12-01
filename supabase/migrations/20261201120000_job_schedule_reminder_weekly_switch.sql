-- The weekly scheduled-job reminder text gets its own switch (captain, 1 Dec 2026:
-- pause the 7-day text, keep the day-before text, until switched on again).
--   job_closeout_settings.schedule_reminder_weekly_mode, 'off' or 'live', shipped 'off'.
--   Missing or unreadable is off. ops-api job_schedule_reminders.ts reads it: while it
--   is not live a job whose first work day is 7, 14, 21 ... days away is not texted and
--   is recorded in the run as weekly_text_paused. schedule_reminder_mode
--   (20261113120000) stays the master: off means nothing sends.
--   The captain switches the weekly text back on:
--     UPDATE public.job_closeout_settings SET schedule_reminder_weekly_mode = 'live',
--       updated_by = '<who>', updated_at = now() WHERE id = 1;
--   ADD COLUMN IF NOT EXISTS, so a re-apply never changes the captain's setting.
-- Rollback: supabase/rollbacks/20261201120000_job_schedule_reminder_weekly_switch_down.sql.

ALTER TABLE public.job_closeout_settings
  ADD COLUMN IF NOT EXISTS schedule_reminder_weekly_mode text NOT NULL DEFAULT 'off'
    CONSTRAINT job_closeout_settings_schedule_reminder_weekly_mode_check
    CHECK (schedule_reminder_weekly_mode IN ('off', 'live'));

COMMENT ON COLUMN public.job_closeout_settings.schedule_reminder_weekly_mode IS
  'Weekly scheduled-job reminder text (20261201120000, ops-api job_schedule_reminders.ts): off | live, shipped off. off: the weekly text (first work day 7, 14, 21 ... days away) is not sent; the day-before text still goes while schedule_reminder_mode is live. schedule_reminder_mode stays the master. Turn the weekly text back on: UPDATE public.job_closeout_settings SET schedule_reminder_weekly_mode = ''live'', updated_by = ''<who>'', updated_at = now() WHERE id = 1;';

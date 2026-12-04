-- Rollback of 20261204100000_ai_call_followups.sql. Remove the ai-call-followup
-- edge function (or set AI_CALL_FOLLOWUP_MODE=off) first: it writes this table.
DROP TABLE IF EXISTS public.ai_call_followups;

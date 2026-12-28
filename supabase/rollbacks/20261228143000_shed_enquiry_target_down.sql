-- Restore the previous sheds-enquiry code and pause MaxLead delivery before
-- rollback. This removes the routing decision, never the enquiry or CRM IDs.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP FUNCTION IF EXISTS public.remember_shed_enquiry_target(uuid, integer, text, text);
ALTER TABLE public.shed_enquiries DROP COLUMN IF EXISTS ghl_is_repeat;

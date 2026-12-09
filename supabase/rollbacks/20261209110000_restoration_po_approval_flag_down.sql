-- Rollback of 20261209110000_restoration_po_approval_flag.sql: removes the
-- switch, which reads as off, so intake and the restoration quote actions
-- behave as they did before it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DELETE FROM public.feature_flags
WHERE flag_name = 'restoration_po_approval_auto_v1';

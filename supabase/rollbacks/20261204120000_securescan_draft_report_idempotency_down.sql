-- Rollback: remove partial unique index for SecureScan private draft report revision idempotency.

DROP INDEX IF EXISTS public.job_documents_securescan_draft_revision_uidx;

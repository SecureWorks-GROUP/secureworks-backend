-- Rollback of 20261209150000_job_waivers.sql: drops the waiver ledger.
-- The signed PDFs (job_documents) and signature images (job_media) stay on
-- their jobs; only the index of which waiver they belong to is removed.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP TABLE IF EXISTS public.job_waivers;

-- Revision-level idempotency for private SecureScan draft assessment reports.
-- Ensures concurrent or duplicate SecureScan submissions for the same
-- (job_id, scan_job_id, scan_revision) converge on a single private
-- job_documents row (type = 'other', visible_to_trades = false) and never
-- create duplicate draft PDFs or touch live makesafe_report documents.

CREATE UNIQUE INDEX IF NOT EXISTS job_documents_securescan_draft_revision_uidx
  ON public.job_documents (
    job_id,
    (metadata ->> 'scan_job_id'),
    ((metadata ->> 'scan_revision')::integer)
  )
  WHERE type = 'other'
    AND (metadata ->> 'restoration_document') = 'securescan_draft_report'
    AND (metadata ->> 'scan_job_id') IS NOT NULL
    AND (metadata ->> 'scan_revision') ~ '^[0-9]+$';

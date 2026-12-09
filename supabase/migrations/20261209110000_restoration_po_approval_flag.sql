-- The switch for the builder-approval automation on restoration jobs (owner,
-- 9 Dec 2026). The rules live in
-- supabase/functions/ops-api/restoration_po_approval.ts; contract:
-- docs/restoration-po-approval-v1.md. This migration adds only the switch.
--
-- When on:
--   * saving a restoration quote drafts the works trade's ONE work order for
--     the job (works visit plus one return visit, as parts), unapproved;
--   * a builder's new purchase order on the claim of an open restoration job
--     lands on that job (never a second job or draft). When it matches the
--     current sent quote to the cent, the approval is recorded, the job moves
--     to Works, the drafted work order is approved and the trade is texted;
--     the owner is texted either way;
--   * an approval recorded by hand approves the drafted work order and texts
--     the trade, and texts the owner when there is none to approve.
-- Off, missing or unreadable: intake and the quote actions behave exactly as
-- before. Nothing is written here: no job, case, draft or work order.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

INSERT INTO public.feature_flags (flag_name, enabled, description)
SELECT
  'restoration_po_approval_auto_v1',
  false,
  'Restoration builder approval: when on, saving a restoration quote drafts the works trade''s one work order (works visit plus return visit), and a builder''s new purchase order on an open restoration job''s claim lands on that job; when it matches the current sent quote to the cent the approval is recorded, the job moves to Works, the work order is approved and the trade texted, and the owner is texted either way. Off, missing or unreadable: everything behaves as before. Turn on only on the owner''s word.'
WHERE NOT EXISTS (
  SELECT 1 FROM public.feature_flags
  WHERE flag_name = 'restoration_po_approval_auto_v1'
);

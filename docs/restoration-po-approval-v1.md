# Restoration builder approval runs on its own (v1)

Owner, 9 Dec 2026. ML Builders approved the Gwelup restoration quote with a new
purchase order (PO-66388) and nothing happened: the intake scan saw a work order
on a claim that already had a job, opened a review draft for a SECOND job, and
the open job got no approval record, no work order and no text. Lynwood's
PO-65154 (18 Nov) went the same way. This is the fix.

Switch: `feature_flags.restoration_po_approval_auto_v1` (seeded off; missing or
unreadable is off). Code: `supabase/functions/ops-api/restoration_po_approval.ts`.

## At quote time

`restoration_save_quote` (live, switch on) drafts the works trade's ONE work
order for the job: a `kind = 'additional'` row, unapproved, assigned to Jean,
classification `restoration`, title "Restoration works", in two parts:

- Works visit: set-up, strip-out and drying equipment. FIXED hours, all
  inclusive (owner, 10 and 11 Dec 2026): drying equipment only 3 hours; with any
  demo (a strip-out line on the quote) 5 hours; with demo and a tip run (a
  disposal or tip line) 6 hours. It never grows with the quoted strip-out
  hours; a bigger job is the owner's call.
- Return visit: final readings and equipment pick-up. 2 hours.

Pay is hours x $40 plus 12% super. The words never carry money (`assertNoMoneyInText`;
a quote line priced in its words is dropped, not copied). A later save redrafts
the same draft; an approved one is left alone.

## When the builder's order arrives

In both deterministic scan lanes, a work order that reads as restoration, for an
MLB-family claim with exactly one open restoration job, whose purchase order the
job does not already hold, LANDS on that job instead of opening a draft:

- the order goes on `metadata.builder_additional_work_orders` (the job's own
  `builder_po_number` is never written over), its PDF is filed, and one
  price-free `restoration_po_landed_on_job` job event is written;
- the case is accounted `accounted_non_wo` with
  `deterministic landed_on_existing_restoration_job` and never takes `job_id`
  (same as the repair landing);
- then the follow-up runs once per order (`restoration_po_follow_up` claim):
  - the order's subtotal ex GST must equal the CURRENT quote's, to the cent, and
    that quote must be marked sent. Then the approval is recorded
    (`evidence_kind: purchase_order`, decided by the order's Admin Name), the job
    moves to Works, the drafted work order is approved (as the owner, via the
    standing rule) and the trade is texted with the hours and a Trade App link;
  - anything else (no quote, not sent, declined, value differs or unread,
    already approved) records nothing;
  - the owner is texted either way, saying what was done or what needs him.

The auto-file brakes hold the landing too: with `advanceDrafts` off the order
waits as a draft as before. A follow-up failure never undoes the landing.

## When an approval is recorded by hand

`restoration_record_quote_decision` with `approved` (switch on) approves the
drafted work order and texts the trade. When there is no draft to approve, the
owner is texted instead; when it was already approved by hand, nothing is sent.

## Not covered

- An order on a claim with no open restoration job, or with two, opens a draft
  as before.
- Builders other than the MLB family are untouched (Ambrose has no restoration).
- The two stale review drafts left by Gwelup and Lynwood are not cleaned up.

Tests: `restoration_po_approval_test.ts` and the `restoration po:` cases in
`makesafe_deterministic_intake_runtime_test.ts`.

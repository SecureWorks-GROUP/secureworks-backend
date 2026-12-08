# Restoration setup visit and progress claim (v1)

Owner's word, 7 Dec 2026: after the builder approves a restoration quote, the
trade goes back to the job he scoped and records a **setup visit** in
SecureScan, and the office can send the builder a **progress claim** that
shows the work done and the hire running, without billing the hire yet.

## What the trade records (SecureScan, editor v1.8)

On the same job, the visit sheet offers **Setup visit** first when the quoted
equipment is still only planned. The setup checklist has four steps:

1. **Arrival photos**: the site as he found it.
2. **Site sign-off**: the person on site agrees to the equipment staying on
   and running (signed on the phone, agreed by phone, or nobody there with a
   note). The wording is fixed in the editor (`SETUP_WORDING`).
3. **Equipment in place**: each unit the quote placed on the plan is shown
   faint where it was meant to go; he taps it, puts it in, takes a photo, or
   marks it not needed with a reason.
4. **Strip-out**: done, left for later, or none on this job.

Then **Finish setup visit**. The plan stores it in `markup.setup` and on each
equipment row (`placed`, `wasPlanned`, `plannedPos`, `photos`). The editor
makes the **Setup Report and Progress Claim** (`SecureScan.reportHTML('setup')`);
on a crew phone (prices hidden) it shows the works done and no money.

## The claim

`restoration_setup_visit.ts` (`setupClaimGroup`, the same rule as the editor's,
change both together) sorts each line of the **approved** quote:

| Group | Lines | On this claim |
|---|---|---|
| now | set-up attendance; strip-out and disposal once the strip-out is done | billed |
| hire | equipment day hire | listed, $0 now |
| later | check-ups, equipment retrieval and final readings, strip-out not done yet | listed, $0 now |

A person can move a line (`markup.setup.claimOverride[line_id]`).

## The action

`POST ops-api?action=restoration_progress_claim` (staff session or the ops key
naming the operator; not the routine), body `{ job_id | job_number,
scan_job_id?, dry_run? }`.

- `dry_run` (default true) writes nothing and returns `setup_visit` (counts,
  states, what is missing), `ready`, `not_ready_because`, and
  `progress_claim` (the lines with their group, the totals, `invoice_lines`
  and `reference` for a Xero DRAFT).
- A live call (`dry_run: false`) needs the visit finished with nothing
  missing (else 409 `setup_visit_incomplete`) and writes only
  `jobs.metadata.restoration_setup` (price-free), one
  `restoration_setup_visit_recorded` job event (counts only), and moves the
  board forward to Works (`setup_visit_done`).
- Refusals: `quote_not_approved`, `setup_visit_not_found`, plus the
  restoration loader's own (`not_a_restoration_job`, `job_not_found`).

It never touches Xero, never sends anything and never writes a price where a
trade can read it. The invoice is raised as a Xero DRAFT from
`progress_claim.invoice_lines` by the office; the report and the invoice go to
the builder only on the owner's yes.

Tests: `restoration_setup_visit_test.ts`, and the setup visit case in
`restoration_workflow_store_test.ts`.

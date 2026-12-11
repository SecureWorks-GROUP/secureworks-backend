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

Claim 1 is frozen once the visit is finished: the editor stores the strip-out
state in `markup.setup.counts.stripOut` and both sides read that, so a
strip-out finished later does not move lines into claim 1. A unit collected
after the setup visit still counts as in place at it.

## Completion visit and the final claim (owner, 11 Dec 2026)

The hire period is not over at claim 1, so the job is invoiced in two claims
against the same approved quote, as on Lynwood (SWRESTO-261719: INV-1928, then
INV-1937 "Final invoice against work order ... Balance of the approved quote
after part payment invoice INV-1928").

The trade records the completion visit in SecureScan ("Complete the job",
`markup.completion`), kept simple on purpose (owner, 11 Dec 2026): moisture
readings (every point re-measured, or some plus `completion.readingsNote`
saying why not; a return visit always takes readings), five
questions he answers out loud (what he did, is it dry, did he pick up the
gear, anything left for others, anything the builder or client should know;
each spoken answer is a voice note, tied to its question by
`completion.asked` or `note.question`), then before and after photos (taken
or uploaded, `completion.photos[].stage`), then Done. The office builds the
report from that. Gear still on site counts as collected at this visit unless
he says it stays (`completion.leftOnSite`). The completion report carries no
prices; the final claim goes on its own invoice.

The final claim (rule: `restoration_completion_claim.ts`, the editor's
`completionClaim`; change both together):

| Group | What | Billed |
|---|---|---|
| before | the lines on claim 1 | shown, not billed again |
| now | hire: unit-days actually on hire (placed to collected), up to the quoted quantity; a hire line whose type is not on the plan (RCD box) bills "N units x D days" with D cut to setup-to-completion days | qty x day rate |
| now | check-ups, equipment removal and final readings | as quoted; a check-up quoted but not recorded is flagged in `checks` |
| now / none | strip-out not on claim 1 | billed once done; $0 when left for others |
| none | a line the office left off (`markup.completion.claimOverride[line_id] = "none"`) | $0 |

Hire over the quote is never billed: it needs a variation.

`POST ops-api?action=restoration_progress_claim` with `claim: "final"` and
optional `claim1_invoice` (e.g. `INV-1928`, used in the invoice wording).
`dry_run` (default) returns `completion_visit`, `ready`, `not_ready_because`
and `final_claim` (lines, totals, `invoice_lines`, `invoice_note`,
`reference`, `checks`). A live call needs the visit finished with nothing
missing: the readings, at least one answer and one after photo (else 409
`completion_visit_incomplete`) and writes only
`jobs.metadata.restoration_completion` (price-free) and one
`restoration_completion_visit_recorded` job event (counts only). It moves no
stage, never touches Xero and never sends. Refusals:
`completion_visit_not_found`, `quote_not_approved`, `claim1_invoice_invalid`.
Tests: `restoration_completion_claim_test.ts`.

# Restoration visit notices, tracker and day-5 return visit (v1)

Owner, 11 Dec 2026. When the trade finishes a restoration visit in SecureScan,
the owner gets a text and an email naming the job, the stage and a one-line
summary. The owner (or the AI's scheduled run) then runs that stage. A per-job
tracker says which stages are done, which visit is in and owed by the office,
and what comes next, so nothing is skipped.

Code: `supabase/functions/ops-api/restoration_visit_stages.ts` (the stage list
and every rule, pure) and `restoration_visit_store.ts` (reads and writes).
Migration: `20261211140000_restoration_visit_notify.sql`.

## The stages

`RESTORATION_VISIT_STAGES` is the one list. Change a stage there and nowhere
else.

| key | visit | how SecureScan shows it finished | what the office makes | invoice |
| --- | --- | --- | --- | --- |
| `assess` | Assess and quote | `plan.submittedAt` while the newest visit is `initial` | report and quote | no |
| `setup` | Setup and demo | `markup.setup.completedAt` | setup report, progress claim 1, variation invoice, photos email (the Gwelup 11 Dec pack) | yes |
| `checkup` | Check-up (optional, repeats) | `plan.submittedAt` while the newest visit is `monitoring` | short check-up report; hire extended | no |
| `final` | Pick-up and final | `markup.completion.completedAt` (or a submit on a `final` visit) | final report and final claim | yes |

There is no routine day-3 check-up (owner, 11 Dec 2026). The trade goes back
about day 5 (`RESTORATION_RETURN_VISIT_DAYS`). Dry: that visit is the pick-up
and final. Still wet: the gear stays, the hire is extended and that visit is a
check-up; a later pick-up follows. Quotes keep their check-up line for that
case.

A stage reads **done** when the office marked it (`restoration_visit_mark`) or
its fact holds: assess when the quote has gone to the builder (phase
`awaiting_approval`, `approved_works` or `declined`), setup when
`jobs.metadata.restoration_setup` is recorded, final when
`jobs.metadata.restoration_completion` is recorded. The check-up has no fact:
it is marked. An optional stage nobody did reads **skipped** once a later visit
is in. A later visit in while an earlier non-optional stage never came in is
listed in `out_of_order`, never silently skipped. A `drafted` mark (the AI
drafted the documents) keeps the stage owed and says it waits on the owner.

## Actions

- `restoration_visit_watch` (POST; server key from pg_cron, or staff). Reads
  scans changed in the last 48 hours (`RESTORATION_VISIT_LOOKBACK_HOURS`) on
  restoration jobs, projecting only the plan keys the stages read
  (`SCAN_PLAN_PROJECTION`). For each finished visit not seen before it claims a
  `restoration_visit_notices` row (the unique key is the once-only guard), then
  texts the owner and emails them, then writes one `restoration_visit_submitted`
  job event. A visit finished before the window is never announced late. A
  re-finish of the same stage says "sent again". After a setup it books the
  trade who did the setup for the day-5 return visit through `book_trade_visit`
  (confirmed, so it is in their app; `work_order:false`, because the quote's
  work order already carries the return visit; `notify:false`). A trade already
  booked after the setup day is left alone. Then it runs the reminders: on day 4
  from 8am Perth (or the return morning if that was missed) the trade who did the
  setup is texted once (`restoration_visit_reminders`); skipped when the
  check-up or pick-up is already in; nobody to text means the owner is told.
  `dry_run` is the default and writes and sends nothing. A live run needs
  `feature_flags.restoration_visit_notify_v1`.
- `restoration_visit_tracker` (GET; staff or routine). One job by `job_id` or
  `job_number`, or every open restoration job with `office_owes` first.
  `restoration_plan` carries the same tracker as `visits`.
- `restoration_visit_mark` (POST; staff or server key with `operator_email`).
  `stage`, `status` done | skipped | drafted, optional `visit_ref` and `note`.

Who hears about it: `RESTORATION_VISIT_NOTIFY_LOGINS`, today Marnin only
(11 Dec 2026, "alerts go to marnin not to jan"): his sign-in's email, and its
phone when one is set. With no phone on his sign-in the alert is emailed only;
it never falls back to anyone else's phone. The purchase order alert
(`RESTORATION_PO_OWNER_EMAILS`) follows the same rule.

## What it never does

It prices nothing, raises no invoice, sends nothing to a builder or client, and
moves no board stage. The texts and emails carry counts and names, never an
amount. The only booking it writes is the day-5 return visit.

## Switch on

```sql
UPDATE public.feature_flags SET enabled = true, updated_at = now()
WHERE flag_name = 'restoration_visit_notify_v1';
```

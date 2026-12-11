# A trade books themselves on any job (v1)

Jan, 11 Dec 2026: "any trade can put themselves on any job. from the app, they
need to assign themselves to it, and assign the booking date. full
functionality. just give it a confirm screen."

The confirm screen is the app's (SecureWorks Crew, `crew/` in secureworks-ux).
These two actions are what it calls. Code:
`supabase/functions/ops-api/trade_self_booking.ts`; tests:
`trade_self_booking_test.ts` and the front-door cases in
`trade_invoice_mode_test.ts`.

## Book: `POST ops-api?action=self_book_job` (trade JWT)

```json
{ "job_id": "<uuid>", "dates": ["YYYY-MM-DD", "..."] }
```

Answers `{ ok: true, booked: [{ date, assignment_id, mode }] }` with `mode`
`created` or `existing`. A write that fails part way answers
`{ ok: false, booked, failed_date, code, error }`, naming the days that were
booked. A refusal answers `{ ok: false, code, error }`:

- Books only the signed-in trade. A `user_id` in the body is never read.
- `dates`: 1 to 31 real days, today (Perth) up to 180 days ahead
  (`self_book_dates_required`, `self_book_too_many_days`,
  `self_book_date_invalid`, `self_book_past_date`, `self_book_too_far_ahead`,
  all 400). Every day is checked before anything is written. A day already
  worked goes through `self_allocate_for_invoice` instead.
- The job must be in the caller's company (`self_book_job_not_found`, 404) and
  live: the same rule as `self_allocate_for_invoice` (not a lead, draft,
  quote, lost, cancelled, deleted, duplicate, void or holding job;
  `self_book_job_not_open`, 409).
- Each day is an ordinary crew row written by `createAssignment`, exactly as
  an office booking is: make-safe cycle binding, the ghost watcher mirror, and
  an accepted job moving to processing all happen as usual. It is written with
  `suppress_notifications` (no text to the trade, the crew or the customer),
  the caller as allocator, `confirmation_status` confirmed and the note
  "Booked themselves from the Crew app", then moved from `scheduled` to
  `confirmed` with `acknowledged_at`, so the app never asks the trade "Can you
  do it?" about a day they chose.
- It is a full booking, not a pending self-add (`added_by` stays `office`, no
  `self_added_status`): the trade gets the allocated Trade App tier on the job
  at once. The flagged P1-16.12 `add_myself_to_job` (office acceptance first)
  is separate and unchanged.
- An existing live row for that job, trade and day is kept
  (`mode: "existing"`); a unique-key race keeps the winner.
- One `trade_self_booked` job event per day records the assignment, day and
  trade, so the office sees who booked themselves.

## Unbook: `POST ops-api?action=self_unbook_job` (trade JWT)

```json
{ "assignment_id": "<uuid>" }
```

Answers `{ ok: true, assignment_id, date }`. Only a day the caller booked
themselves comes off: a `trade_self_booked` or `trade_self_allocated` job
event by the caller must name that assignment. It must be the caller's own,
not a ghost (`self_unbook_not_found`, 404), today or ahead
(`self_unbook_past_day`), not clocked on or started (`self_unbook_started`),
not on an invoice (`self_unbook_invoiced`). A day the office booked answers
`self_unbook_office_booked`: the app offers "Cannot make it" for those. An
already cancelled row answers ok. The row is removed by `deleteAssignment`
(which also keeps the ghost watcher mirror right) and a `trade_self_unbooked`
job event is written.

## Prove it locally

```sh
cd supabase/functions/ops-api
deno test --no-check -A trade_self_booking_test.ts trade_invoice_mode_test.ts
```

The tests use made-up rows and a fake client. They make no production call and
do not prove deployment.

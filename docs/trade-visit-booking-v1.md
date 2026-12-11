# Trade visit booking and visibility (v1, 10 Dec 2026)

Owner, 10 Dec 2026: booking and allocating trades must be easy, and everything a
trade is booked for must be visible to them in the Trade app.

## Why visits disappeared

ops-api `myJobs` (personal lane) drops every `job_assignments` row whose
`confirmation_status` is `tentative`. `createAssignment` defaults to `tentative`,
and restoration intake creates the crew rows undated and tentative on purpose.
Only the trade's own `book_restoration_visit` confirmed them, so a new
restoration job, or one the office dated another way, never reached the trade
(Butler SWRESTO-261800, 11 Dec booking).

## The rule now

`tradeSeesOwnBooking` (`ops-api/trade_booking_visibility.ts`): a tentative row
stays hidden (the office's pencilled fencing and patio plan), except on a
restoration job (`bookingJobIsRestoration`, same rule as `isRestorationCard`),
where every live crew row is the trade's to see. Undated rows show as before.

## One office step: `book_trade_visit` (POST, staff or server key)

Body: `job_id | job_number`, `user_id | trade_name`, `visit`
(`setup | check | pickup | works | other`), `date?`, `start_time?`, `hours?`,
`title?`, `notes?`, `work_order?` (default true), `approve?` (default true),
`notify?` (default true), `hourly_rate_ex?`, and with the server key
`owner_email` + `owner_statement`.

1. Work order: an additional work order named for the trade, through
   `addJobWorkOrderAction` (all its fences hold). A set-up visit is 6 hours, all
   inclusive (drop-off and set-up, scrape and demo, tip run); other visits need
   `hours`. Priced at `RESTORATION_TRADE_HOURLY_INC_SUPER` ($44.80, $40 + 12%
   super) unless `hourly_rate_ex` is given. A refusal here books nothing.
   On a restoration job where the trade already holds the quoted works work
   order (title "Restoration works", drafted with the quote, draft or
   approved), a `setup`, `works` or `pickup` visit adds no second work order:
   the quoted one pays for the works visit and the return visit. The answer
   names it in `covered_by_work_order`. A `check` visit is extra and still gets
   its own; `work_order: true` forces one. An unreadable work order list books
   nothing.
2. Booking: always `confirmed`. Reuses the trade's row for that day, else dates
   their undated row (and the intake's undated rows on a restoration job, as
   `book_restoration_visit` does), else creates one with no job status change
   and no createAssignment text. No date gives an undated confirmed row.
3. One text to the trade: job, site, day, visit and hours. Never an amount.
   On a restoration job it names the SecureWorks Crew app and links the job
   there (`crew_job_link.ts`); every other job keeps the old Trade app link.

A `trade_visit_booked` job event records ids and words only.

## The check: `trade_visibility_check` (GET) and the daily digest

`findTradeVisibilityGaps` lists, per job and trade, an approved work order named
for a trade on an open job where the trade has no live booking (`no_booking`),
only bookings the app hides (`hidden_booking`), or, on a restoration job, no
visit date more than 2 days after the work order (`needs_date`). The daily
digest writes each as an `ai_annotations` card (`trade_cannot_see_work`, job
overview) and resolves it once fixed. Not `ai_alerts`.

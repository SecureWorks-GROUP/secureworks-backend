# Trade invoice lines: the division each line is charged to (v1)

Owner, 11 Dec 2026: "in the trade app the boys should be sorting each line item
they charge against the division of the company they are charging against".
His units: Fencing, Temp fencing, Patios, Sheds, Insurance (insurance
carpentry, make-safes and roof reports included) and Restoration. Temp fencing
is its own unit (approved 11 Dec 2026), Xero option `SW - TEMP FENCING`.

Rules: `supabase/functions/ops-api/trade_line_business_unit.ts`.
Tests: `trade_line_business_unit_test.ts`.

## The list

| Key | Crew see | Xero Business Unit option |
|---|---|---|
| `fencing` | Fencing | SW - FENCING |
| `temp_fencing` | Temp fencing | SW - TEMP FENCING |
| `patios` | Patios | SW - PATIOS |
| `sheds` | Sheds | SW- Sheds |
| `insurance` | Insurance | SW - MAKESAFE on a job whose own unit is SW - MAKESAFE (make-safe, repair, roof report), else SW - INSURANCE WORK |
| `restoration` | Restoration | SW - RESTORATION |

A unit is offered only while every option it can land on is ACTIVE in
`xero_tracking_options` (the stored copy xero-sync keeps of Xero's list). So
Temp fencing appears once Xero has the option and the next sync has read it.
A failed read offers nothing: no picker, every line tracked by its job.

Insurance lands where the job's own income goes, so a job's costs and income
sit on the same unit without merging options in Xero.

## Reads

- `my_hours`: `business_units` (`[{key, label}]`) and, on each assignment,
  `business_unit_default` (a key, or null when the job's own unit is not one of
  the six, such as decking or labour hire).
- `trade_invoice_job_modes`: the same, on each job and at the top level.

The starting pick comes from the job's family first (restoration, temporary
fencing), then `divisionTrackingOption` (type and number). Only three job
fields are read (`job_number`, `type`, two metadata keys); no metadata reaches
the trade.

## generate_trade_invoice

Any `manual_assignments` or `extra_items` row may carry `business_unit` (a
key). One pick per job: two different picks on one job's lines are refused
422 `business_unit_conflict` in words; a key not offered now is refused 422
`business_unit_unknown`. A line with no job keeps its own pick. When the
stored list cannot be read at send time the picks are set aside (logged) and
every line is tracked by its job: a tracking read never holds up pay. A pick
never changes money.

The bill line's tracking is the pick, else the job's own rule, as before. The
pick is stored on `trade_invoice_lines.business_unit` (the Xero option name,
`20261211130000`): directly on the plain insert path, and stamped by line
position after the week persist functions (`stampTradeInvoiceLineBusinessUnits`),
whose column lists are fixed. `push_trade_invoice_to_xero` (retry and pay run)
reads the stored pick first.

Not covered: the weekly work-order-blocks shape (`work_order_blocks`, old Trade
App), held lines (`trade_line_hold_v1`, off) and office-made invoices keep the
job's rule.

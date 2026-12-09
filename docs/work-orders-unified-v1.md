# One work order system for every job type (v1)

Owner's word, 7 Dec 2026: every work order falls inside one mechanism and one
table, created the same way and looking the same, tagged by the kind of work
(patios, fencing, restoration, insurance repair and so on), with the things
that differ (scope of works, references) on it.

## The record

Every work order is a row in `work_orders`. A job has one main work order
(`kind = 'job'`) and any number of additional ones (`kind = 'additional'`).
Group work orders are a crew pay layer on top of the main one, not a second
kind of work order.

`work_orders.classification` says what kind of work the order is for:

| Classification | Jobs it comes from |
| --- | --- |
| `fencing` | `jobs.type` fencing (not a repair-family card) |
| `patio` | `jobs.type` patio |
| `restoration` | `metadata.insurance_job_type` restoration, or a make-safe card with family restoration |
| `makesafe` | make-safe cards of any other family |
| `insurance_repair` | `jobs.type` repair, a repair-family card, or an insurance job |
| `roof_report` | make-safe family roof_report |
| `temporary_fencing` | make-safe family temp_fence_makesafe or temporary_fencing |
| `labour_hire` | `jobs.type` labour_hire |
| `general` | everything else |

The rule is `public.work_order_classification_for(type, metadata)` in SQL and
`workOrderClassificationFor` in `ops-api/work_order_classification.ts`. They
share the example table in `work_order_classification_test.ts`: change both
together.

## Created the same way

Every door (the blank opener `ensure_job_work_order_draft`, the quote fill,
the restoration intake, `add_job_work_order`, the quote builder's crew order)
inserts into `work_orders`, and the BEFORE INSERT trigger
`trg_work_orders_classification_stamp` stamps the classification from the job
when the writer names none. Rows written before 7 Dec 2026 keep NULL; read
them through `public.work_order_classification(row)`, which falls back to the
job. The seal guards are not touched: an approved row is never rewritten.

Scope lines keep the shape each door wrote, and every reader goes through
`normaliseScopeLine`: description (from `description`, `task` or `item`, plus
`details`), quantity, unit, hours. Days are never turned into hours.

## Looks the same: the PDF on issue

Every approval of a job or additional work order (any door) queues a row in
`work_order_pack_issues`, and so does an office amount change. pg_cron
`work-order-pack-drain` (every five minutes, while
`feature_flags.work_order_pack_on_issue_v1` is on) posts ops-api
`work_order_pack_drain`, which draws the work order pack
(`docs/work-order-pack-v1.md`) for each trade the order is for and files it on
`job_documents`: type `other`, `metadata.work_order_pack = 'v1'`, the trade's
id and the content hash, never visible to trades. One document per job and
trade; a changed pack replaces the file on the same row (version + 1), an
unchanged one writes nothing. It sends nothing.

Which trades: a named additional work order is that trade's only. A main work
order, or an additional one named for nobody, goes to every trade allocated
to the job (role crew or lead_installer; not cancelled, ghost or observer
rows). Office people on the job get none.

The PDF is the same for every type. What differs by classification: the
"Work type" line, the builder's reference and purchase order on builder and
insurance work, a work order of another kind than the main one named in its
heading, and the scope lines themselves. A work order the office set to $0
(an amount change) is withdrawn and not printed.

## Every type, not only fencing and patio

While `job_work_order_all_types_v1` is on (it is), office edits of a job work
order and trade variations work for every job type
(`jobWorkOrderTypeEligible`). Quote fill and automatic issue stay fencing and
patio: only those quotes have the shape the fill reads.

## Restoration intake

The inspection work order (2 hours, $88) is filled and approved at intake only
when the builder's scope asks for an inspection and quote
(`readRestorationScope` mode `assess_and_quote`). A do-and-charge order (a fire
strip-out, say) leaves the main work order as the blank draft for the office to
fill with the real scope and amount, and the trade's text says so with no
amount.

Code: `work_order_classification.ts`, `work_order_pack_issue.ts`,
`work_order_pack.ts`, `restoration_intake_inspection.ts`,
`job_work_orders.ts`. Migration: `20261207150000_work_order_classification.sql`
(rollback in `supabase/rollbacks/`).

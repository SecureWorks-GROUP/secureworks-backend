# Work order pack v1

Owner's word, 4 Dec 2026: every work order should be a PDF the trade can open,
like a job pack: the job, the scope of works, and the price allocated to it,
so it is clear what is being paid, how much and why. The trade sees it in the
app and invoices against it, and it must always line up with the records.

Code: `supabase/functions/ops-api/work_order_pack.ts` (rules, pure),
`work_order_pack_render.ts` (PDF, on `report_design.ts`),
`work_order_pack_store.ts` (reads). Tests: `work_order_pack_test.ts`,
`work_order_pack_store_test.ts`.

## What is in it

One trade, one job. Every approved job work order this trade may bill, by the
invoice screen's ownership rule (`pickTradeWorkOrder`): the work orders named
for this trade, the job's main work order, and additional work orders named
for nobody. For each: its number and title, scope lines with hours, the
instructions, and its agreed amount. Then a total and how to invoice.

Butler, SWRESTO-261800, Jean Crous: main work order $88.00 (2 hours) plus
WO-SWRESTO-261800-2 $46.40 (1 hour) = 3 hours, $134.40 ex GST, super included.

## How it stays in sync

Nothing is stored. The pack is read and drawn from the live records each time
it is asked for, so it cannot go stale and needs no "regenerate on change"
hook: approve a new work order or change an amount and the next open shows it.
`content_hash` (sha256 of the canonical pack) names the version and is printed
on the PDF as "Version" (first 12 characters). Same records, same version.

The amounts are `work_orders.agreed_labour_ex` with office amount changes
folded in by `applyOfficeAmountChanges` (`trade_invoice_mode.ts`), the one
figure the invoice cap and the invoice screen read.

## The money rule and why the pack does not break it

Work order words carry no money (`400 money_in_text` on every write). That
rule stays. It protects two things:

1. Trades never see what we charge the builder or the customer. Work order
   words are often filled from a quote.
2. The amount lives in one sealed, audited field that invoices are capped
   against. A figure typed into the words could disagree with it.

The pack prints only the sealed figure. If any title, scope line or
instruction on a work order in the pack carries an amount or a rate, the pack
refuses (`money_in_text`) instead of printing a second figure.

A trade already sees these amounts on the invoice screen
(`trade_invoice_job_modes`: `work_order_agreed_ex`, `work_orders[].agreed_ex`)
when they are allocated to the job. The pack uses the same tier rule (office,
division manager of the job's vertical, or allocated) and the same work order
set, so it shows a trade nothing new, only laid out as a document. It never
shows a customer price, a quote line, a variation's customer price or another
trade's named work order.

## Doors

| Action | Method | Who | In | Out |
|---|---|---|---|---|
| `work_order_pack` | GET | staff operator or ops key | `job_id`, `user_id` (the trade), optional `format=pdf` | JSON `{schema:"work-order-pack-response.v1", pack, issued_on, file_name, byte_length, pdf_base64}`, or the PDF itself with `format=pdf` |
| `my_work_order_pack` | GET | the trade (JWT), behind `feature_flags.trade_work_order_pack_v1` (missing is off: 403 `work_order_pack_off`) | `job_id`, optional `format=pdf` | the caller's own pack, same shapes |

Refusals: 400 `job_id_invalid` / `user_id_invalid`, 403 `not_allocated`,
404 `job_not_found` / `trade_not_found`, 409 `no_approved_work_order` /
`work_order_amount_missing`, 422 `money_in_text`, 503
`work_order_pack_unreadable` (any read failed; never "no work order").

Both are reads: they write, store and send nothing.

## Not built yet

- The Trade app button (secureworks-ux `trade.html`) that opens
  `my_work_order_pack?format=pdf` on the job and the invoice screen.
- An office button beside the job's work orders.
- Restoration intake opens the main inspection work order with no
  `assigned_user_id`, so it reads as the job's shared work order (any trade on
  the job may bill it). Naming it for the inspection trade is a separate change.

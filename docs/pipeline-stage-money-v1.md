# Stage money on the Jobs board (v1)

Shaun, 30 Dec 2026: under each stage header on the Ops Jobs board, show the
dollar value of the jobs in that stage, the money received against them, and
what is left to invoice. All three include GST.

Code: `supabase/functions/ops-api/pipeline_stage_money.ts`. Tests:
`pipeline_stage_money_test.ts`. Screen: `ops.html` in secureworks-ux
(`// <stage-money>`).

## The read

`GET ops-api?action=pipeline&stage_money=1` (with the board's usual `type` and
`search`). The flag adds one block to the answer and two columns (`total`,
`amount_paid`) to the invoice read the pipeline already makes. Without the flag
the answer and every read are exactly what they were.

```json
"stage_money": {
  "status": "ok",
  "gst": "inc",
  "complete": true,
  "columns": {
    "awaiting_supplier": {
      "jobs": 3,
      "priced_jobs": 3,
      "value_inc": 8700,
      "invoiced_inc": 3750,
      "paid_inc": 2500,
      "left_to_invoice_inc": 4950
    }
  }
}
```

`columns` has the same keys as the pipeline's own `columns`, and each stage's
figures are for exactly the cards in that stage (a `deposit` card is drawn in
Accepted, so its money is in Accepted).

## The rules

| Figure | What it is |
|---|---|
| `value_inc` | The quoted price, `pricing_json.totalIncGST`, of every priced job in the stage. |
| `paid_inc` | Xero `amount_paid` on the stage's issued customer invoices. A part payment counts for what was paid. |
| `invoiced_inc` | Xero `total` of the stage's issued customer invoices, paid or not. |
| `left_to_invoice_inc` | Per job, quoted price less invoiced, never below zero, added up. |

- An invoice is issued when it is a customer invoice (`ACCREC`) that Xero shows
  `AUTHORISED` or `PAID`. A draft is not counted. Voided and deleted invoices
  are not counted. Supplier bills are not counted.
- A job with no `totalIncGST` has no price. It counts in `jobs` and not in
  `priced_jobs`, so the screen can say how many jobs the total leaves out. It
  adds nothing to `value_inc` or `left_to_invoice_inc`. Money received on it
  still counts in `paid_inc`. The unlabelled `pricing_json.total` that the
  card's `value` falls back to is never used: it may or may not hold GST.
- A job invoiced above its quoted price (a variation) leaves $0 to invoice and
  takes nothing off another job.
- Sums are done in whole cents.

## What the screen must not assume

- `status: "failed"` means the invoices could not be read. `value_inc` is still
  right; `invoiced_inc`, `paid_inc` and `left_to_invoice_inc` are `null`. Say
  the money was not read. Never show $0.
- `complete: false` means the board read stopped at its row limit (1,000 rows,
  see "The Plain `pipeline` Read Is Cut At 1,000 Rows" in `AGENTS.md`), so jobs
  may be missing from the figures. A board filtered to one job type is well
  under the limit today; the unfiltered read is not.
- With a search typed, the figures are for the jobs the search found.

## Who gets it

Staff callers only (`_opsApiCallerIsStaffOperator`, the same rule as the paid
close-out block). Anyone else gets the plain answer, flag or not. It is never
added to the Dispatch list (`dispatch=1`) or the Repairs board (`type=repair`):
a repair card's money is the quote builder's and the builder's order, not a
quoted price with a deposit.

## Known limits

- The quoted price is the scope tool's total. A variation approved after the
  quote raises what is invoiced, not `value_inc`.
- Money received that Xero holds as an overpayment or prepayment, not against
  an invoice on the job, is not counted.
- Credit notes are not subtracted.
- Money comes from our copy of Xero (`xero_invoices`), so it is as fresh as the
  last Xero sync.

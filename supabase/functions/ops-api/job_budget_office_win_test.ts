import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { patioOfficeWinRecordsBudget } from './job_budget_office_win.ts'
import { JOB_WORK_ORDER_OPEN_STATUSES } from './job_work_order_quote_fill.ts'

Deno.test('office win: a patio card moved to an open status past acceptance records its budget', () => {
  let checked = 0
  for (const s of JOB_WORK_ORDER_OPEN_STATUSES) {
    if (s === 'partially_accepted') continue
    assertEquals(patioOfficeWinRecordsBudget('patio', s, JOB_WORK_ORDER_OPEN_STATUSES), true, s)
    checked++
  }
  assertEquals(checked > 0, true)
})

Deno.test('office win: not for fencing, other types, quoted, draft or partial acceptance', () => {
  assertEquals(patioOfficeWinRecordsBudget('fencing', 'awaiting_deposit', JOB_WORK_ORDER_OPEN_STATUSES), false)
  assertEquals(patioOfficeWinRecordsBudget(undefined, 'awaiting_deposit', JOB_WORK_ORDER_OPEN_STATUSES), false)
  for (const s of ['draft', 'quoted', 'partially_accepted']) {
    assertEquals(patioOfficeWinRecordsBudget('patio', s, JOB_WORK_ORDER_OPEN_STATUSES), false, s)
  }
})

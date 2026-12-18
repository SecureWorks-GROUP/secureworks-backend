import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  defaultInvoiceDueDate,
  INVOICE_PAYMENT_TERMS_TEXT,
} from "./invoice_payment_terms.ts";

Deno.test("invoice terms: an invoice is due the day it is made", () => {
  // 10:00 in Perth, 13:00 in Sydney, 18 Dec.
  assertEquals(defaultInvoiceDueDate(Date.parse("2026-12-18T02:00:00Z")), "2026-12-18");
});

Deno.test("invoice terms: the day is Xero's (Sydney), not UTC's", () => {
  // 07:30 in Perth and 10:30 in Sydney on 18 Dec is still 17 Dec in UTC.
  assertEquals(defaultInvoiceDueDate(Date.parse("2026-12-17T23:30:00Z")), "2026-12-18");
  // 23:30 in Perth on 18 Dec is already 19 Dec in Sydney, Xero's today.
  assertEquals(defaultInvoiceDueDate(Date.parse("2026-12-18T15:30:00Z")), "2026-12-19");
});

Deno.test("invoice terms: the terms line names no number of days", () => {
  assertEquals(/\d+\s*days?/i.test(INVOICE_PAYMENT_TERMS_TEXT), false);
  assertEquals(INVOICE_PAYMENT_TERMS_TEXT.includes("invoice date"), true);
});

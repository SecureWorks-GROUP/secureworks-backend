import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  defaultInvoiceDueDate,
  invoiceDueDays,
  RESTORATION_PAYMENT_TERMS_TEXT,
} from "./restoration_payment_terms.ts";

const NOW = Date.parse("2026-12-14T02:00:00Z");

Deno.test("restoration terms: a restoration invoice is due 7 days out", () => {
  assertEquals(invoiceDueDays(true), 7);
  assertEquals(defaultInvoiceDueDate(true, NOW), "2026-12-21");
});

Deno.test("restoration terms: every other job keeps 14 days", () => {
  assertEquals(invoiceDueDays(false), 14);
  assertEquals(defaultInvoiceDueDate(false, NOW), "2026-12-28");
});

Deno.test("restoration terms: the terms line says 7 days", () => {
  assertEquals(RESTORATION_PAYMENT_TERMS_TEXT.includes("7 days"), true);
});

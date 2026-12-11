import { assertEquals } from "jsr:@std/assert@1";
import {
  RESTORATION_SALES_ACCOUNT_CODE,
  salesAccountCodeForLine,
} from "./restoration_sales_account.ts";

const on = { isRestoration: true, switchOn: true, fallback: "200" };

Deno.test("restoration sales account: defaulted codes move to the restoration account", () => {
  for (const code of [undefined, null, "", "200", "210", " 210 "]) {
    assertEquals(salesAccountCodeForLine(code, on), RESTORATION_SALES_ACCOUNT_CODE);
  }
});

Deno.test("restoration sales account: a deliberate other code is kept", () => {
  assertEquals(salesAccountCodeForLine("211", on), "211");
  assertEquals(salesAccountCodeForLine("207", on), "207");
});

Deno.test("restoration sales account: switch off keeps today's code", () => {
  const off = { ...on, switchOn: false };
  assertEquals(salesAccountCodeForLine("210", off), "210");
  assertEquals(salesAccountCodeForLine("", off), "200");
  assertEquals(salesAccountCodeForLine(undefined, { ...off, fallback: "210" }), "210");
});

Deno.test("restoration sales account: other jobs never move", () => {
  const notResto = { ...on, isRestoration: false };
  assertEquals(salesAccountCodeForLine("210", notResto), "210");
  assertEquals(salesAccountCodeForLine(undefined, notResto), "200");
});

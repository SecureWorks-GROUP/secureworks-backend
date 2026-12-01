// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { WA_LOCALITIES } from "./wa_localities.ts";

Deno.test("the locality list is upper case, sorted and has no repeats", () => {
  assertEquals(
    WA_LOCALITIES.every((name) => /^[A-Z][A-Z '-]*$/.test(name)),
    true,
  );
  assertEquals([...WA_LOCALITIES], [...new Set(WA_LOCALITIES)].sort());
});

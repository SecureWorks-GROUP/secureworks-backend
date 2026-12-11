import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { composeSiteAddress } from "./site_address.ts";
import { composeSesSiteAddress } from "./ses_prepare_docket_revision.ts";

Deno.test("site address: the suburb once, whichever field carries it", () => {
  const cases: Array<[unknown, unknown, string]> = [
    ["1 Test Street, Testville", "Testville", "1 Test Street, Testville"],
    ["1 Test Street", "Testville", "1 Test Street, Testville"],
    ["1 Test Street, testville, WA 6000", "Testville", "1 Test Street, testville, WA 6000"],
    ["12 Testville Road", "Testville", "12 Testville Road, Testville"],
    ["", "Testville", "Testville"],
    ["1 Test Street", null, "1 Test Street"],
    [null, null, ""],
  ];
  for (const [address, suburb, want] of cases) {
    assertEquals(composeSiteAddress(address, suburb), want);
    assertEquals(composeSesSiteAddress(address, suburb), want);
  }
});

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { CREW_APP_NAME, crewJobLink, openInCrewLine } from "./crew_job_link.ts";

Deno.test("crew link: the job's address in SecureWorks Crew", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assertEquals(crewJobLink(id), "https://secureworks-group.github.io/secureworks-ux/crew/#/job/" + id);
  assertEquals(openInCrewLine(id), "Open in Crew: https://secureworks-group.github.io/secureworks-ux/crew/#/job/" + id);
  assertEquals(CREW_APP_NAME, "SecureWorks Crew app");
});

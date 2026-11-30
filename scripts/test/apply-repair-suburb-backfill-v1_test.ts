// deno-lint-ignore-file no-import-prefix
import {
  assert,
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  type CardStage,
  evaluateCard,
  FIXTURE,
  type FixtureRow,
  type LiveCard,
  parseMode,
  stageUnchanged,
  UsageError,
} from "../apply-repair-suburb-backfill-v1.ts";

const STAGE: CardStage = { job_status: "accepted", repair_stage: null };

function liveFor(
  row: FixtureRow,
  overrides: Partial<LiveCard> = {},
): LiveCard {
  return {
    card: row.card,
    jobId: row.jobId,
    jobType: "repair",
    jobFamily: null,
    siteAddress: `10 Example Street ${row.sourceTail}`,
    siteSuburb: null,
    stage: { ...STAGE },
    ...overrides,
  };
}

const BURNS_BEACH = FIXTURE.find((r) => r.card === "SWR-261775")!;

Deno.test("the fixture is the closed 2026-11-30 blank-suburb repair set", () => {
  assertEquals(FIXTURE.map((row) => row.card), ["SWR-261775", "SWR-261776"]);
  assertEquals(new Set(FIXTURE.map((row) => row.jobId)).size, 2);
  // The committed source quote is suburb and state only: no street data.
  for (const row of FIXTURE) {
    assertEquals(row.sourceTail, `${row.suburb} WA`, row.card);
  }
});

Deno.test("every fixture card fills with the suburb intake derives", () => {
  for (const row of FIXTURE) {
    const decision = evaluateCard(row, liveFor(row));
    assert(decision.action === "fill", row.card);
    assertEquals(decision.suburb, row.suburb, row.card);
    assertEquals(decision.sourceTail, row.sourceTail, row.card);
  }
});

Deno.test("a family-tagged repair card is in scope; anything else is refused", () => {
  const tagged = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { jobType: "makesafe", jobFamily: "repair" }),
  );
  assertEquals(tagged.action, "fill");

  const makesafe = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { jobType: "makesafe" }),
  );
  assert(makesafe.action === "refuse");
  assertEquals(makesafe.reason, "not_a_repair_card");
});

Deno.test("a populated suburb is never overwritten", () => {
  const decision = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { siteSuburb: "Somewhere Else" }),
  );
  assert(decision.action === "skip");
  assert(decision.reason.startsWith("already_populated"));
});

Deno.test("production is the data source; the fixture only authorises", () => {
  // The live address now names another listed suburb.
  const drifted = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { siteAddress: "2 Third Avenue Inglewood WA" }),
  );
  assert(drifted.action === "refuse");
  assert(drifted.reason.includes("Inglewood"));

  // The address lost its suburb.
  const lost = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { siteAddress: "2 Third Avenue WA" }),
  );
  assert(lost.action === "refuse");
  assertEquals(lost.reason, "fixture_expected_a_suburb");

  // Same suburb, but the tail is no longer the quoted one.
  const requoted = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { siteAddress: "2 Third Avenue Burns Beach WA 6028" }),
  );
  assert(requoted.action === "refuse");
  assertEquals(requoted.reason, "source_quote_drift");
});

Deno.test("an unreadable or re-pointed card is refused", () => {
  assertEquals(evaluateCard(BURNS_BEACH, null).action, "refuse");
  const moved = evaluateCard(
    BURNS_BEACH,
    liveFor(BURNS_BEACH, { jobId: "00000000-0000-4000-8000-000000000000" }),
  );
  assert(moved.action === "refuse");
  assertEquals(moved.reason, "job_id_drift");
});

Deno.test("the stage guard notices any board-shape movement", () => {
  assertEquals(stageUnchanged(STAGE, { ...STAGE }), true);
  for (const key of ["job_status", "repair_stage"] as const) {
    assertEquals(stageUnchanged(STAGE, { ...STAGE, [key]: "moved" }), false);
  }
});

Deno.test("--mode accepts only the three modes", () => {
  assertEquals(parseMode("dry-run"), "dry-run");
  assertEquals(parseMode("apply"), "apply");
  assertEquals(parseMode("verify"), "verify");
  assertThrows(() => parseMode(null), UsageError);
  assertThrows(() => parseMode("measure"), UsageError);
});

// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  bookingJobIsRestoration,
  findTradeVisibilityGaps,
  tradeSeesOwnBooking,
} from "./trade_booking_visibility.ts";

const RESTO = { id: "j-resto", job_number: "SWRESTO-261800", type: "makesafe", status: "processing", metadata: { makesafe_job_family: "restoration" } };
const RESTO_INS = { id: "j-ins", job_number: "SWRESTO-261900", type: "insurance", status: "processing", metadata: { insurance_job_type: "restoration" } };
const FENCE = { id: "j-fence", job_number: "SWF-1001", type: "fencing", status: "accepted", metadata: {} };
const MAKESAFE = { id: "j-ms", job_number: "SWMS-261200", type: "makesafe", status: "accepted", metadata: { makesafe_job_family: "general_makesafe" } };

Deno.test("restoration is read the same way as isRestorationCard", () => {
  assert(bookingJobIsRestoration(RESTO));
  assert(bookingJobIsRestoration(RESTO_INS));
  assert(!bookingJobIsRestoration(FENCE));
  assert(!bookingJobIsRestoration(MAKESAFE));
  assert(!bookingJobIsRestoration({ type: "fencing", metadata: { makesafe_job_family: "restoration" } }));
});

Deno.test("a tentative booking is hidden, except on a restoration job", () => {
  assert(tradeSeesOwnBooking({ confirmation_status: "confirmed", jobs: FENCE }));
  assert(tradeSeesOwnBooking({ confirmation_status: null, jobs: FENCE }));
  assert(!tradeSeesOwnBooking({ confirmation_status: "tentative", jobs: FENCE }));
  assert(!tradeSeesOwnBooking({ confirmation_status: "Tentative", jobs: MAKESAFE }));
  // Jean's Butler booking, dated 11 Dec but left tentative.
  assert(tradeSeesOwnBooking({ confirmation_status: "tentative", scheduled_date: "2026-12-11", jobs: RESTO }));
  // The intake's undated tentative row on a new restoration job.
  assert(tradeSeesOwnBooking({ confirmation_status: "tentative", scheduled_date: null, jobs: RESTO_INS }));
});

const JEAN = "u-jean";
const RUAN = "u-ruan";
const users = [{ id: JEAN, name: "Jean Crous" }, { id: RUAN, name: "Ruan De Waal" }];

function wo(job: any, user: string, extra: any = {}) {
  return { id: `wo-${job.id}-${user}-${extra.wo_number || "x"}`, job_id: job.id, assigned_user_id: user, status: "approved", wo_number: `WO-${job.job_number}-2`, created_at: "2026-12-01T00:00:00Z", ...extra };
}
function row(job: any, user: string, extra: any = {}) {
  return { id: `a-${job.id}-${user}-${extra.scheduled_date || "u"}`, job_id: job.id, user_id: user, status: "scheduled", role: "lead_installer", is_ghost: false, confirmation_status: "confirmed", scheduled_date: "2026-12-11", ...extra };
}

Deno.test("gaps: no booking, a hidden booking, and a restoration job still waiting for a date", () => {
  const gaps = findTradeVisibilityGaps({
    today: "2026-12-10",
    users,
    jobs: [RESTO, FENCE, MAKESAFE, RESTO_INS],
    workOrders: [
      wo(RESTO, JEAN),
      wo(FENCE, RUAN),
      wo(MAKESAFE, JEAN),
      wo(RESTO_INS, RUAN),
    ],
    assignments: [
      // RESTO: Jean's only row is undated: needs a date (work order 9 days old).
      row(RESTO, JEAN, { scheduled_date: null, confirmation_status: "tentative" }),
      // FENCE: Ruan only pencilled in.
      row(FENCE, RUAN, { confirmation_status: "tentative" }),
      // MAKESAFE: Jean has a cancelled row and an observer row only: no booking.
      row(MAKESAFE, JEAN, { status: "cancelled" }),
      row(MAKESAFE, JEAN, { role: "observer", scheduled_date: "2026-12-12" }),
      // RESTO_INS: Ruan dated and tentative: visible, no gap.
      row(RESTO_INS, RUAN, { confirmation_status: "tentative" }),
    ],
  });
  assertEquals(gaps.map((g) => [g.job_number, g.trade_name, g.problem]), [
    ["SWMS-261200", "Jean Crous", "no_booking"],
    ["SWF-1001", "Ruan De Waal", "hidden_booking"],
    ["SWRESTO-261800", "Jean Crous", "needs_date"],
  ]);
  for (const gap of gaps) assert(!/\$/.test(gap.line), gap.line);
});

Deno.test("gaps: closed jobs, drafts, unnamed and unapproved work orders are not checked", () => {
  const done = { ...FENCE, id: "j-done", status: "complete" };
  const archived = { ...FENCE, id: "j-arch", archived: true };
  const gaps = findTradeVisibilityGaps({
    today: "2026-12-10",
    users,
    jobs: [done, archived, FENCE],
    workOrders: [
      wo(done, JEAN),
      wo(archived, JEAN),
      wo(FENCE, JEAN, { status: "draft" }),
      { ...wo(FENCE, JEAN), assigned_user_id: null },
    ],
    assignments: [],
  });
  assertEquals(gaps, []);
});

Deno.test("gaps: a new restoration work order gets its grace days before needs_date", () => {
  const gaps = findTradeVisibilityGaps({
    today: "2026-12-10",
    users,
    jobs: [RESTO],
    workOrders: [wo(RESTO, JEAN, { created_at: "2026-12-09T03:00:00Z" })],
    assignments: [row(RESTO, JEAN, { scheduled_date: null })],
  });
  assertEquals(gaps, []);
});

Deno.test("gaps: two work orders for one trade on one job are one line", () => {
  const gaps = findTradeVisibilityGaps({
    today: "2026-12-10",
    users,
    jobs: [FENCE],
    workOrders: [wo(FENCE, JEAN, { wo_number: "WO-3" }), wo(FENCE, JEAN, { wo_number: "WO-2" })],
    assignments: [],
  });
  assertEquals(gaps.length, 1);
  assertEquals(gaps[0].wo_numbers, ["WO-2", "WO-3"]);
});

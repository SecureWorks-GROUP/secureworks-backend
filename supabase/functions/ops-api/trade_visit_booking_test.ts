// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  bookTradeVisit,
  planTradeVisit,
  tradeVisitText,
  TradeVisitRefusal,
  visitDayWords,
  visitEndTime,
} from "./trade_visit_booking.ts";
import { RESTORATION_INTAKE_ASSIGNMENT_NOTE } from "./restoration_intake_inspection.ts";

const TODAY = "2026-12-10";
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const JEAN = "33333333-3333-4333-8333-333333333333";
const MARNIN = "44444444-4444-4444-8444-444444444444";

const RESTO_JOB = {
  id: JOB_ID,
  org_id: "org",
  job_number: "SWRESTO-261800",
  type: "makesafe",
  status: "processing",
  archived: false,
  metadata: { makesafe_job_family: "restoration" },
  client_name: "Butler client",
  site_address: "1 Test St",
  site_suburb: "Butler",
};

function fakeClient(
  job: any,
  rows: any[],
  users: any[] = [{ id: JEAN, org_id: "org", name: "Jean Crous", phone: "+61400000000" }],
  workOrders: any[] | Error = [],
) {
  const events: any[] = [];
  const client = {
    events,
    from(table: string) {
      const filters: Array<[string, any]> = [];
      const q: any = {
        select() { return q; },
        eq(col: string, val: any) { filters.push([col, val]); return q; },
        ilike(col: string, val: any) { filters.push([col, String(val).toLowerCase()]); return q; },
        limit() { return q; },
        maybeSingle() {
          if (table === "jobs") {
            const ok = filters.every(([c, v]) => job[c] === v);
            return Promise.resolve({ data: ok ? job : null, error: null });
          }
          if (table === "users") {
            const u = users.find((x) => filters.every(([c, v]) => c === "name" ? x.name.toLowerCase() === v : x[c] === v));
            return Promise.resolve({ data: u || null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve: any) {
          if (table === "job_assignments") return resolve({ data: rows, error: null });
          if (table === "work_orders") {
            if (workOrders instanceof Error) return resolve({ data: null, error: { message: workOrders.message } });
            return resolve({ data: workOrders.filter((x) => filters.every(([c, v]) => x[c] === v)), error: null });
          }
          if (table === "users") {
            return resolve({ data: users.filter((x) => filters.every(([c, v]) => c === "name" ? x.name.toLowerCase() === v : x[c] === v)), error: null });
          }
          return resolve({ data: [], error: null });
        },
        insert(row: any) { if (table === "job_events") events.push(row); return Promise.resolve({ error: null }); },
      };
      return q;
    },
  };
  return client;
}

function fakeDeps(over: Partial<any> = {}) {
  const calls: any = { wo: [], create: [], update: [], texts: [] };
  const deps = {
    today: TODAY,
    addWorkOrder: async (body: any) => {
      calls.wo.push(body);
      return { work_order: { id: "wo-new", wo_number: "WO-SWRESTO-261800-6", status: body.approve === false ? "draft" : "approved" } };
    },
    createAssignment: async (body: any, options: any) => {
      calls.create.push({ body, options });
      return { assignment: { id: "a-new" } };
    },
    updateAssignment: async (body: any) => { calls.update.push(body); return { assignment: { id: body.assignmentId } }; },
    sendText: async (phone: string, message: string, jobId: string) => { calls.texts.push({ phone, message, jobId }); return true; },
    ...over,
  };
  return { deps, calls };
}

Deno.test("plan: a set-up visit is 6 hours, all inclusive, at the restoration rate", () => {
  const plan = planTradeVisit({ visit: "setup", date: "2026-12-11" }, TODAY);
  assertEquals(plan.hours, 6);
  assertEquals(plan.workOrder?.agreed, 268.8);
  assertEquals(plan.workOrder?.title, "Set-up visit (6 hours, all inclusive)");
  assert(plan.workOrder?.instructions.includes("tip run"));
  assert(plan.workOrder?.instructions.includes("does not add hours"));
  assertEquals(plan.workOrder?.approve, true);
});

Deno.test("plan: other visits need hours unless there is no work order", () => {
  assertThrows(() => planTradeVisit({ visit: "pickup" }, TODAY), TradeVisitRefusal, "hours");
  const plan = planTradeVisit({ visit: "pickup", hours: 2 }, TODAY);
  assertEquals(plan.workOrder?.agreed, 89.6);
  const noWo = planTradeVisit({ visit: "check", work_order: false, date: "2026-12-12" }, TODAY);
  assertEquals(noWo.workOrder, null);
});

Deno.test("plan: refusals", () => {
  assertThrows(() => planTradeVisit({ visit: "party" }, TODAY), TradeVisitRefusal, "visit must be");
  assertThrows(() => planTradeVisit({ visit: "setup", date: "2026-13-01" }, TODAY), TradeVisitRefusal, "YYYY-MM-DD");
  assertThrows(() => planTradeVisit({ visit: "setup", date: "2026-10-01" }, TODAY), TradeVisitRefusal, "last 30 days");
  assertThrows(() => planTradeVisit({ visit: "setup", date: "2027-12-01" }, TODAY), TradeVisitRefusal, "within 120");
  assertThrows(() => planTradeVisit({ visit: "setup", hours: 0 }, TODAY), TradeVisitRefusal, "hours");
  assertThrows(() => planTradeVisit({ visit: "setup", start_time: "07:00" }, TODAY), TradeVisitRefusal, "needs a date");
  assertThrows(() => planTradeVisit({ visit: "setup", notes: "Paid $300" }, TODAY), TradeVisitRefusal);
});

Deno.test("text: job, site, day, visit and hours, never an amount", () => {
  const message = tradeVisitText({
    jobNumber: "SWRESTO-261800",
    clientName: "Butler client",
    site: "1 Test St, Butler",
    date: "2026-12-11",
    start: "07:00",
    label: "Set-up visit",
    hours: 6,
    jobId: JOB_ID,
    hasWorkOrder: true,
    crew: true,
  });
  assert(message.includes("Date: Fri 11 Dec, 07:00"));
  assert(message.includes("Visit: Set-up visit, 6 hours all inclusive"));
  assert(message.includes("Your work order is on the job in the SecureWorks Crew app."));
  assert(message.includes("Open in Crew: https://secureworks-group.github.io/secureworks-ux/crew/#/job/" + JOB_ID));
  assert(!message.includes("trade.html"));
  assert(!message.includes("$"));
  assertEquals(visitDayWords("2026-12-11"), "Fri 11 Dec");
  assertEquals(visitEndTime("07:00", 6), "13:00");
  assertEquals(visitEndTime("20:00", 6), "23:59");
});

Deno.test("book: Jean's undated intake row is dated and confirmed, Marnin's moves with it, one work order, one text", async () => {
  const rows = [
    { id: "a-jean", job_id: JOB_ID, user_id: JEAN, status: "scheduled", role: "lead_installer", is_ghost: false, scheduled_date: null, confirmation_status: "tentative", notes: RESTORATION_INTAKE_ASSIGNMENT_NOTE },
    { id: "a-marnin", job_id: JOB_ID, user_id: MARNIN, status: "scheduled", role: "lead_installer", is_ghost: false, scheduled_date: null, confirmation_status: "tentative", notes: RESTORATION_INTAKE_ASSIGNMENT_NOTE },
    { id: "a-shaun", job_id: JOB_ID, user_id: "shaun", status: "scheduled", role: "observer", is_ghost: false, scheduled_date: null, confirmation_status: "tentative", notes: null },
  ];
  const client = fakeClient(RESTO_JOB, rows);
  const { deps, calls } = fakeDeps();
  const out: any = await bookTradeVisit(client, {
    job_number: "SWRESTO-261800",
    trade_name: "jean crous",
    visit: "setup",
    date: "2026-12-11",
    start_time: "07:00",
    owner_email: "owner@example.com",
    owner_statement: "book Jean",
  }, deps);
  assertEquals(out.booking, "dated");
  assertEquals(calls.wo.length, 1);
  assertEquals(calls.wo[0].assigned_user_id, JEAN);
  assertEquals(calls.wo[0].agreed_labour_ex, 268.8);
  assertEquals(calls.wo[0].owner_email, "owner@example.com");
  assertEquals(calls.update.map((u: any) => [u.assignmentId, u.scheduledDate, u.confirmation_status, u.startTime, u.endTime]), [
    ["a-jean", "2026-12-11", "confirmed", "07:00", "13:00"],
    ["a-marnin", "2026-12-11", "confirmed", "07:00", "13:00"],
  ]);
  assertEquals(calls.create.length, 0);
  assertEquals(calls.texts.length, 1);
  assert(!calls.texts[0].message.includes("$"));
  assert(calls.texts[0].message.includes("crew/#/job/" + JOB_ID), "a restoration job's text opens Crew");
  assertEquals(client.events.length, 1);
  assertEquals(client.events[0].event_type, "trade_visit_booked");
  assert(!JSON.stringify(client.events[0]).includes("268"));
  assert(String(out.note).includes("Jean Crous is booked on SWRESTO-261800 for Fri 11 Dec"));
});

Deno.test("text: other job types keep the old Trade app link", () => {
  const message = tradeVisitText({
    jobNumber: "SWF-261800",
    clientName: null,
    site: "1 Test St",
    date: null,
    start: null,
    label: "Install",
    hours: 8,
    jobId: JOB_ID,
    hasWorkOrder: true,
  });
  assert(message.includes("Your work order is on the job in the Trade app."));
  assert(message.includes("Open in Trade: https://secureworks-group.github.io/secureworks-ux/trade.html#job/" + JOB_ID));
  assert(!message.includes("crew/"));
});

Deno.test("book: his row for that day is reused and confirmed, not doubled", async () => {
  const rows = [
    { id: "a-butler", job_id: JOB_ID, user_id: JEAN, status: "scheduled", role: "lead_installer", is_ghost: false, scheduled_date: "2026-12-11", confirmation_status: "tentative", notes: null },
  ];
  const { deps, calls } = fakeDeps();
  const out: any = await bookTradeVisit(fakeClient(RESTO_JOB, rows), { job_id: JOB_ID, user_id: JEAN, visit: "check", work_order: false, date: "2026-12-11", notify: false }, deps);
  assertEquals(out.booking, "reused");
  assertEquals(calls.update, [{ assignmentId: "a-butler", confirmation_status: "confirmed" }]);
  assertEquals(calls.wo.length, 0);
  assertEquals(calls.texts.length, 0);
  assertEquals(out.text_skipped, "notify_false");
});

Deno.test("book: a second visit on another day is a new confirmed row, with no job status change and no second text from createAssignment", async () => {
  const rows = [
    { id: "a-setup", job_id: JOB_ID, user_id: JEAN, status: "complete", role: "lead_installer", is_ghost: false, scheduled_date: "2026-12-04", confirmation_status: "confirmed", notes: null },
  ];
  const { deps, calls } = fakeDeps();
  const out: any = await bookTradeVisit(fakeClient(RESTO_JOB, rows), { job_id: JOB_ID, user_id: JEAN, visit: "pickup", hours: 1, date: "2026-12-15" }, deps);
  assertEquals(out.booking, "created");
  assertEquals(calls.create.length, 1);
  const body = calls.create[0].body;
  assertEquals(body.confirmation_status, "confirmed");
  assertEquals(body.suppress_notifications, true);
  assertEquals(body.keep_job_status, true);
  assertEquals(body.scheduledDate, "2026-12-15");
  assertEquals(calls.create[0].options, { allowUndated: false });
  assertEquals(calls.wo[0].agreed_labour_ex, 44.8);
});

Deno.test("book: no date makes an undated confirmed row (Needs a date)", async () => {
  const { deps, calls } = fakeDeps();
  const out: any = await bookTradeVisit(fakeClient(RESTO_JOB, []), { job_id: JOB_ID, user_id: JEAN, visit: "setup" }, deps);
  assertEquals(out.booking, "created");
  assertEquals(calls.create[0].options, { allowUndated: true });
  assertEquals(calls.create[0].body.scheduledDate, undefined);
  assert(calls.texts[0].message.includes("Date to be arranged"));
  assertEquals(calls.wo[0].scheduled_date, undefined);
});

Deno.test("book: a refused work order books nothing and texts nobody", async () => {
  const { deps, calls } = fakeDeps({
    addWorkOrder: async () => { throw new Error("main_work_order_not_approved"); },
  });
  await assertRejects(
    () => bookTradeVisit(fakeClient(RESTO_JOB, []), { job_id: JOB_ID, user_id: JEAN, visit: "setup", date: "2026-12-11" }, deps),
    Error,
    "main_work_order_not_approved",
  );
  assertEquals(calls.create.length + calls.update.length + calls.texts.length, 0);
});

Deno.test("book: refusals for a closed job and an unknown trade", async () => {
  const { deps } = fakeDeps();
  await assertRejects(
    () => bookTradeVisit(fakeClient({ ...RESTO_JOB, status: "cancelled" }, []), { job_id: JOB_ID, user_id: JEAN, visit: "setup" }, deps),
    TradeVisitRefusal,
    "cancelled",
  );
  await assertRejects(
    () => bookTradeVisit(fakeClient(RESTO_JOB, []), { job_id: JOB_ID, trade_name: "Nobody", visit: "setup" }, deps),
    TradeVisitRefusal,
    "No one called",
  );
});

const QUOTED_WORKS = {
  id: "wo-quoted",
  wo_number: "WO-SWRESTO-261800-2",
  status: "approved",
  title: "Restoration works",
  assigned_user_id: JEAN,
  kind: "additional",
  job_id: JOB_ID,
};

Deno.test("book: the quoted works work order covers the set-up and pick-up, so no second work order", async () => {
  for (const visit of ["setup", "pickup"]) {
    const { deps, calls } = fakeDeps();
    const client = fakeClient(RESTO_JOB, [], undefined, [QUOTED_WORKS]);
    const out: any = await bookTradeVisit(client, { job_id: JOB_ID, user_id: JEAN, visit, hours: visit === "pickup" ? 2 : undefined, date: "2026-12-11" }, deps);
    assertEquals(calls.wo.length, 0, visit);
    assertEquals(out.work_order, null);
    assertEquals(out.covered_by_work_order, { id: "wo-quoted", wo_number: "WO-SWRESTO-261800-2", status: "approved" });
    assert(String(out.note).includes("No new work order: WO-SWRESTO-261800-2 (approved) already covers this visit."));
    assert(calls.texts[0].message.includes("Your work order is on the job"));
    assertEquals(client.events[0].detail_json.covered_by_work_order_id, "wo-quoted");
    assertEquals(calls.create.length, 1);
  }
});

Deno.test("book: a draft quoted works order also covers it, but the text does not promise a work order yet", async () => {
  const { deps, calls } = fakeDeps();
  const out: any = await bookTradeVisit(
    fakeClient(RESTO_JOB, [], undefined, [{ ...QUOTED_WORKS, status: "draft" }]),
    { job_id: JOB_ID, user_id: JEAN, visit: "setup", date: "2026-12-11" },
    deps,
  );
  assertEquals(calls.wo.length, 0);
  assertEquals(out.covered_by_work_order.status, "draft");
  assert(!calls.texts[0].message.includes("Your work order"));
});

Deno.test("book: still adds one when the quoted order is someone else's, cancelled, a check-up, or work_order:true", async () => {
  const cases: Array<[any, any[]]> = [
    [{ visit: "setup" }, [{ ...QUOTED_WORKS, assigned_user_id: MARNIN }]],
    [{ visit: "setup" }, [{ ...QUOTED_WORKS, status: "cancelled" }]],
    [{ visit: "setup" }, [{ ...QUOTED_WORKS, title: "Set-up visit (6 hours, all inclusive)" }]],
    [{ visit: "check", hours: 1 }, [QUOTED_WORKS]],
    [{ visit: "setup", work_order: true }, [QUOTED_WORKS]],
  ];
  for (const [extra, wos] of cases) {
    const { deps, calls } = fakeDeps();
    const out: any = await bookTradeVisit(fakeClient(RESTO_JOB, [], undefined, wos), { job_id: JOB_ID, user_id: JEAN, date: "2026-12-11", ...extra }, deps);
    assertEquals(calls.wo.length, 1, JSON.stringify(extra));
    assertEquals(out.covered_by_work_order, null);
  }
});

Deno.test("book: not a restoration job, the quoted works rule does not apply", async () => {
  const { deps, calls } = fakeDeps();
  await bookTradeVisit(
    fakeClient({ ...RESTO_JOB, job_number: "SWF-261900", type: "fencing", metadata: {} }, [], undefined, [QUOTED_WORKS]),
    { job_id: JOB_ID, user_id: JEAN, visit: "setup", date: "2026-12-11" },
    deps,
  );
  assertEquals(calls.wo.length, 1);
});

Deno.test("book: an unreadable work order list books nothing", async () => {
  const { deps, calls } = fakeDeps();
  await assertRejects(
    () => bookTradeVisit(fakeClient(RESTO_JOB, [], undefined, new Error("boom")), { job_id: JOB_ID, user_id: JEAN, visit: "setup", date: "2026-12-11" }, deps),
    TradeVisitRefusal,
    "could not be read",
  );
  assertEquals(calls.wo.length + calls.create.length + calls.update.length + calls.texts.length, 0);
});

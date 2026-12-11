// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  SELF_BOOK_MAX_DAYS_AHEAD,
  SelfBookingRefusal,
  selfBookDates,
  selfBookJob,
  selfUnbookJob,
} from "./trade_self_booking.ts";

const TODAY = "2026-12-11";
const TRADE = { id: "trade-1", orgId: "org-1", name: "Sam Trade" };
const LIVE_JOB = { id: "job-1", org_id: "org-1", job_number: "SWF-1001", status: "accepted", type: "fencing", metadata: {} };

// A small stand-in for the database client. `rows` answers job_assignments
// reads by id; `events` answers the self-booked job event check.
function fakeClient(opts: { job?: any; row?: any; events?: any[] } = {}) {
  const calls: any[] = [];
  const client = {
    calls,
    from(table: string) {
      const q: any = { table, filters: [] as any[], op: "select", payload: null };
      const chain: any = {
        select() { return chain; },
        eq(col: string, val: unknown) { q.filters.push([col, val]); return chain; },
        in(col: string, val: unknown) { q.filters.push([col, val]); return chain; },
        update(payload: any) { q.op = "update"; q.payload = payload; return chain; },
        insert(payload: any) {
          calls.push({ table, op: "insert", payload });
          return Promise.resolve({ error: null });
        },
        limit() {
          calls.push({ ...q });
          if (table === "job_events") return Promise.resolve({ data: opts.events ?? [], error: null });
          return Promise.resolve({ data: [], error: null });
        },
        maybeSingle() {
          calls.push({ ...q });
          if (table === "jobs") {
            const job = opts.job;
            const orgOk = q.filters.some(([c, v]: any) => c === "org_id" && v === job?.org_id);
            return Promise.resolve({ data: job && orgOk ? job : null, error: null });
          }
          if (table === "job_assignments" && q.op === "update") {
            const id = q.filters.find(([c]: any) => c === "id")?.[1];
            return Promise.resolve({ data: { id, status: q.payload.status, user_id: TRADE.id }, error: null });
          }
          if (table === "job_assignments") return Promise.resolve({ data: opts.row ?? null, error: null });
          return Promise.resolve({ data: null, error: null });
        },
      };
      return chain;
    },
  };
  return client;
}

function bookDeps(over: Partial<any> = {}) {
  const created: any[] = [];
  let n = 0;
  return {
    created,
    value: {
      today: TODAY,
      findExisting: () => Promise.resolve(null),
      createAssignment: (body: any) => {
        created.push(body);
        return Promise.resolve({ assignment: { id: `asn-${++n}`, status: "scheduled", user_id: body.userId } });
      },
      isUserDateConflict: (e: any) => e?.code === "23505",
      ...over,
    },
  };
}

Deno.test("dates: today and ahead pass, sorted and de-duplicated; past, far ahead and bad dates refuse", () => {
  assertEquals(selfBookDates(["2026-12-14", TODAY, "2026-12-14"], TODAY), [TODAY, "2026-12-14"]);
  assertEquals(selfBookDates("2026-12-20", TODAY), ["2026-12-20"]);
  const code = (raw: unknown) => {
    try { selfBookDates(raw, TODAY); return null; } catch (e) { return (e as SelfBookingRefusal).code; }
  };
  assertEquals(code([]), "self_book_dates_required");
  assertEquals(code(["2026-12-10"]), "self_book_past_date");
  assertEquals(code(["2027-02-30"]), "self_book_date_invalid");
  assertEquals(code(["2027-12-31"]), "self_book_too_far_ahead");
  assert(SELF_BOOK_MAX_DAYS_AHEAD >= 120, "at least as far as a restoration visit can be booked");
});

Deno.test("books only the caller, every day asked, accepted, no text, one job event a day", async () => {
  const client = fakeClient({ job: LIVE_JOB });
  const d = bookDeps();
  const res = await selfBookJob(client, {
    body: { job_id: "job-1", dates: ["2026-12-15", "2026-12-16"], user_id: "someone-else", userId: "someone-else" },
    trade: TRADE,
  }, d.value);
  assertEquals(res.ok, true);
  assertEquals(res.booked.map((b) => [b.date, b.mode]), [["2026-12-15", "created"], ["2026-12-16", "created"]]);
  assertEquals(d.created.length, 2);
  for (const body of d.created) {
    assertEquals(body.userId, TRADE.id, "a body user id is never used");
    assertEquals(body.suppress_notifications, true);
    assertEquals(body.confirmation_status, "confirmed");
    assertEquals(body.allocated_by_user_id, TRADE.id);
    assertEquals(body.self_added, undefined, "a full booking, not one waiting on the office");
  }
  const accepts = client.calls.filter((c: any) => c.table === "job_assignments" && c.op === "update");
  assertEquals(accepts.length, 2);
  assertEquals(accepts[0].payload.status, "confirmed");
  const events = client.calls.filter((c: any) => c.op === "insert" && c.table === "job_events");
  assertEquals(events.map((e: any) => e.payload.event_type), ["trade_self_booked", "trade_self_booked"]);
  assertEquals(events[0].payload.detail_json.assignment_id, "asn-1");
  assertEquals(events[1].payload.detail_json.date, "2026-12-16");
});

Deno.test("a day already booked is kept as it is and nothing new is written for it", async () => {
  const client = fakeClient({ job: LIVE_JOB });
  const d = bookDeps({
    findExisting: (_j: string, _u: string, day: string) => Promise.resolve(day === "2026-12-15" ? { id: "asn-old" } : null),
  });
  const res = await selfBookJob(client, { body: { job_id: "job-1", dates: ["2026-12-15", "2026-12-16"] }, trade: TRADE }, d.value);
  assertEquals(res.booked, [
    { date: "2026-12-15", assignment_id: "asn-old", mode: "existing" },
    { date: "2026-12-16", assignment_id: "asn-1", mode: "created" },
  ]);
  assertEquals(d.created.length, 1);
});

Deno.test("another company's job, a cancelled job or a quote refuses before any write", async () => {
  for (const [job, code] of [
    [{ ...LIVE_JOB, org_id: "org-2" }, "self_book_job_not_found"],
    [{ ...LIVE_JOB, status: "cancelled" }, "self_book_job_not_open"],
    [{ ...LIVE_JOB, status: "quoted" }, "self_book_job_not_open"],
    [{ ...LIVE_JOB, metadata: { do_not_schedule: "true" } }, "self_book_job_not_open"],
  ] as const) {
    const d = bookDeps();
    const err = await assertRejects(
      () => selfBookJob(fakeClient({ job }), { body: { job_id: "job-1", dates: [TODAY] }, trade: TRADE }, d.value),
      SelfBookingRefusal,
    );
    assertEquals((err as SelfBookingRefusal).code, code);
    assertEquals(d.created.length, 0);
  }
});

Deno.test("a past day refuses before the job is even read", async () => {
  const client = fakeClient({ job: LIVE_JOB });
  const d = bookDeps();
  await assertRejects(
    () => selfBookJob(client, { body: { job_id: "job-1", dates: [TODAY, "2026-12-01"] }, trade: TRADE }, d.value),
    SelfBookingRefusal,
  );
  assertEquals(d.created.length, 0);
  assertEquals(client.calls.length, 0);
});

Deno.test("a write that fails part way says which days were booked", async () => {
  let n = 0;
  const d = bookDeps({
    createAssignment: (body: any) => {
      if (++n === 2) return Promise.reject(new Error("boom"));
      return Promise.resolve({ assignment: { id: "asn-a", status: "scheduled", user_id: body.userId } });
    },
  });
  const res = await selfBookJob(fakeClient({ job: LIVE_JOB }), {
    body: { job_id: "job-1", dates: ["2026-12-15", "2026-12-16", "2026-12-17"] },
    trade: TRADE,
  }, d.value);
  assertEquals(res.ok, false);
  assertEquals(res.booked.map((b) => b.date), ["2026-12-15"]);
  assertEquals(res.failed_date, "2026-12-16");
  assert(String(res.error).includes("booked for 1 day"));
});

Deno.test("a unique-key race keeps the row that won", async () => {
  let reads = 0;
  const d = bookDeps({
    findExisting: () => Promise.resolve(reads++ === 0 ? null : { id: "asn-raced" }),
    createAssignment: () => Promise.reject(Object.assign(new Error("dup"), { code: "23505" })),
  });
  const res = await selfBookJob(fakeClient({ job: LIVE_JOB }), { body: { job_id: "job-1", dates: [TODAY] }, trade: TRADE }, d.value);
  assertEquals(res.booked, [{ date: TODAY, assignment_id: "asn-raced", mode: "existing" }]);
});

// ---------------------------------------------------------------- unbook ----

const OWN_ROW = {
  id: "asn-9", job_id: "job-1", user_id: TRADE.id, scheduled_date: "2026-12-15", status: "confirmed",
  invoiced_in: null, is_ghost: false, clocked_on_at: null, started_at: null,
};
const SELF_EVENT = [{ id: "ev-1" }];

function unbookDeps() {
  const deleted: any[] = [];
  return { deleted, value: { today: TODAY, deleteAssignment: (b: any) => { deleted.push(b); return Promise.resolve({ success: true }); } } };
}

Deno.test("unbook: a day the trade booked themselves comes off, with a job event", async () => {
  const client = fakeClient({ row: OWN_ROW, events: SELF_EVENT });
  const d = unbookDeps();
  const res = await selfUnbookJob(client, { body: { assignment_id: "asn-9" }, trade: TRADE }, d.value);
  assertEquals(res, { ok: true, assignment_id: "asn-9", date: "2026-12-15" });
  assertEquals(d.deleted, [{ assignmentId: "asn-9" }]);
  const ev = client.calls.find((c: any) => c.op === "insert" && c.table === "job_events");
  assertEquals(ev.payload.event_type, "trade_self_unbooked");
  const check = client.calls.find((c: any) => c.table === "job_events" && c.op === "select");
  assert(check.filters.some(([c, v]: any) => c === "detail_json->>assignment_id" && v === "asn-9"));
});

Deno.test("unbook: someone else's, an office booking, a past, started or invoiced day refuses and deletes nothing", async () => {
  const cases: Array<[any, any[], string]> = [
    [{ ...OWN_ROW, user_id: "other" }, SELF_EVENT, "self_unbook_not_found"],
    [{ ...OWN_ROW, is_ghost: true }, SELF_EVENT, "self_unbook_not_found"],
    [OWN_ROW, [], "self_unbook_office_booked"],
    [{ ...OWN_ROW, scheduled_date: "2026-12-10" }, SELF_EVENT, "self_unbook_past_day"],
    [{ ...OWN_ROW, scheduled_date: TODAY, clocked_on_at: "2026-12-11T00:00:00Z" }, SELF_EVENT, "self_unbook_started"],
    [{ ...OWN_ROW, status: "in_progress" }, SELF_EVENT, "self_unbook_started"],
    [{ ...OWN_ROW, invoiced_in: "inv-1" }, SELF_EVENT, "self_unbook_invoiced"],
  ];
  for (const [row, events, code] of cases) {
    const d = unbookDeps();
    const err = await assertRejects(
      () => selfUnbookJob(fakeClient({ row, events }), { body: { assignment_id: "asn-9" }, trade: TRADE }, d.value),
      SelfBookingRefusal,
    );
    assertEquals((err as SelfBookingRefusal).code, code, code);
    assertEquals(d.deleted.length, 0, code);
  }
});

Deno.test("unbook: a day already cancelled answers ok without deleting", async () => {
  const d = unbookDeps();
  const res = await selfUnbookJob(
    fakeClient({ row: { ...OWN_ROW, status: "cancelled" }, events: SELF_EVENT }),
    { body: { assignment_id: "asn-9" }, trade: TRADE },
    d.value,
  );
  assertEquals(res.ok, true);
  assertEquals(d.deleted.length, 0);
});

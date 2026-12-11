// deno-lint-ignore-file no-explicit-any
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  buildVisitNotice,
  finishedVisits,
  RESTORATION_VISIT_STAGES,
  type RestorationVisitJobFacts,
  restorationVisitTracker,
  returnReminderDue,
  returnVisitDays,
  returnVisitReminderText,
  type SeenVisit,
  setupTrades,
} from "./restoration_visit_stages.ts";
import {
  newVisitsToAnnounce,
  planFromProjection,
  RESTORATION_VISIT_NOTIFY_FLAG,
  restorationVisitWatchAction,
} from "./restoration_visit_store.ts";

// Made-up job: DEMO-0001, 1 Example St, Sampleton. No real client.
const SETUP_AT = "2026-12-08T01:30:00.000Z";

function plan(extra: Record<string, any> = {}): Record<string, any> {
  return {
    submittedAt: "2026-12-04T02:00:00.000Z",
    markup: {
      visits: [{ id: "v1", n: 1, type: "initial" }],
      readings: [{ kind: "reading", value: 40, visit: "v1" }, {
        kind: "reading",
        value: 35,
        visit: "v1",
      }, { kind: "photo" }],
      affected: [{ id: "a1" }],
      equipment: [{ id: "e1" }, { id: "e2" }],
      ...extra,
    },
  };
}

const FACTS_NONE: RestorationVisitJobFacts = {
  phase: "assess",
  setup_recorded: false,
  completion_recorded: false,
};

function seen(stage: string, at: string, ref = `${stage}@${at}`): SeenVisit {
  return {
    stage,
    ref,
    finished_at: at,
    summary: `${stage} summary`,
    notified: true,
  };
}

Deno.test("restoration visits: the stage list is assess, setup, check-up, final", () => {
  assertEquals(RESTORATION_VISIT_STAGES.map((s) => s.key), [
    "assess",
    "setup",
    "checkup",
    "final",
  ]);
  assertEquals(
    RESTORATION_VISIT_STAGES.filter((s) => s.invoice).map((s) => s.key),
    ["setup", "final"],
  );
  assertEquals(
    RESTORATION_VISIT_STAGES.filter((s) => s.optional).map((s) => s.key),
    ["checkup"],
  );
});

Deno.test("restoration visits: a submitted assess capture is the assess visit", () => {
  const v = finishedVisits(plan());
  assertEquals(v.map((x) => x.stage), ["assess"]);
  assertEquals(
    v[0].summary,
    "Scoped: 2 readings, 1 photo, 1 wet area, 2 units planned.",
  );
});

Deno.test("restoration visits: setup Finish is the setup visit, and a later submit does not re-fire assess", () => {
  const p = plan({
    visits: [{ id: "v1", type: "initial" }, { id: "v2", type: "setup" }],
    setup: {
      visit: "v2",
      completedAt: SETUP_AT,
      signoff: { method: "signed" },
      counts: { installed: 4, notNeeded: 1, stripOut: "done" },
    },
  });
  p.submittedAt = SETUP_AT; // the newest visit is setup, so this is not an assess submit
  const v = finishedVisits(p);
  assertEquals(v.map((x) => x.stage), ["setup"]);
  assertEquals(
    v[0].summary,
    "4 units placed, 1 not needed, strip-out done, client signed.",
  );
  assertEquals(v[0].marker.visit_id, "v2");
});

Deno.test("restoration visits: a submitted monitoring visit is a check-up; completion Done is the final", () => {
  const p = plan({
    visits: [{ id: "v1", type: "initial" }, { id: "v2", type: "setup" }, {
      id: "v3",
      type: "monitoring",
    }],
    readings: [{ kind: "reading", visit: "v3" }, {
      kind: "reading",
      visit: "v3",
    }, { kind: "reading", visit: "v1" }],
    setup: { visit: "v2", completedAt: SETUP_AT },
  });
  p.submittedAt = "2026-12-13T02:00:00.000Z";
  assertEquals(finishedVisits(p).map((x) => [x.stage, x.summary]), [
    ["setup", "Setup finished."],
    ["checkup", "2 readings taken."],
  ]);
  p.markup.completion = {
    visit: "v4",
    completedAt: "2026-12-15T03:00:00.000Z",
    counts: { answered: 5, questions: 5, before: 3, after: 4 },
  };
  const fin = finishedVisits(p).find((x) => x.stage === "final")!;
  assertEquals(
    fin.summary,
    "5 of 5 questions answered, 3 before and 4 after photos.",
  );
});

Deno.test("restoration visits: setup in while the quote is with the builder: office owes the Gwelup pack", () => {
  const t = restorationVisitTracker(
    [seen("assess", "2026-12-04T02:00:00.000Z"), seen("setup", SETUP_AT)],
    [],
    {
      phase: "approved_works",
      setup_recorded: false,
      completion_recorded: false,
    },
  );
  assertEquals(t.stages.map((s) => [s.key, s.status]), [
    ["assess", "done"],
    ["setup", "visit_in"],
    ["checkup", "not_started"],
    ["final", "not_started"],
  ]);
  assertEquals(t.office_owes.map((o) => o.stage), ["setup"]);
  assertEquals(t.next.who, "office");
  assertStringIncludes(t.next.line, "Gwelup 11 Dec pack");
  assertEquals(t.out_of_order, []);
});

Deno.test("restoration visits: after the setup claim, the trade goes back about day 5", () => {
  const t = restorationVisitTracker(
    [seen("assess", "2026-12-04T02:00:00.000Z"), seen("setup", SETUP_AT)],
    [],
    {
      phase: "approved_works",
      setup_recorded: true,
      completion_recorded: false,
    },
  );
  assertEquals(t.office_owes, []);
  assertEquals(t.next.who, "trade");
  assertEquals(t.next.stage, "final");
  assertStringIncludes(t.next.line, "about 2026-12-13");
  assertStringIncludes(t.next.line, "still wet, leave it and extend");
});

Deno.test("restoration visits: a wet return visit is a check-up the office reports, then the pick-up", () => {
  const visits = [
    seen("assess", "2026-12-04T02:00:00.000Z"),
    seen("setup", SETUP_AT),
    seen("checkup", "2026-12-13T02:00:00.000Z", "v3"),
  ];
  const facts = {
    phase: "approved_works",
    setup_recorded: true,
    completion_recorded: false,
  };
  const before = restorationVisitTracker(visits, [], facts);
  assertEquals(before.office_owes.map((o) => o.stage), ["checkup"]);
  assertStringIncludes(before.next.line, "no invoice");
  const after = restorationVisitTracker(visits, [
    {
      stage: "checkup",
      ref: "v3",
      status: "done",
      at: "2026-12-13T05:00:00.000Z",
      by: "office",
      note: null,
    },
  ], facts);
  assertEquals(after.stages.find((s) => s.key === "checkup")!.status, "done");
  assertEquals(
    after.next.line,
    "Trade: pick-up visit once dry (the hire was extended at the check-up).",
  );
  // A second check-up after the extension is owed again.
  const again = restorationVisitTracker([
    ...visits,
    seen("checkup", "2026-12-16T02:00:00.000Z", "v4"),
  ], [
    {
      stage: "checkup",
      ref: "v3",
      status: "done",
      at: "2026-12-13T05:00:00.000Z",
      by: "office",
      note: null,
    },
  ], facts);
  assertEquals(again.office_owes.map((o) => o.stage), ["checkup"]);
});

Deno.test("restoration visits: dry on day 5 means no check-up; it reads skipped, final owed", () => {
  const t = restorationVisitTracker(
    [
      seen("assess", "2026-12-04T02:00:00.000Z"),
      seen("setup", SETUP_AT),
      seen("final", "2026-12-13T02:00:00.000Z"),
    ],
    [],
    {
      phase: "approved_works",
      setup_recorded: true,
      completion_recorded: false,
    },
  );
  assertEquals(t.stages.find((s) => s.key === "checkup")!.status, "skipped");
  assertEquals(t.office_owes.map((o) => o.stage), ["final"]);
  const done = restorationVisitTracker(
    [
      seen("assess", "2026-12-04T02:00:00.000Z"),
      seen("setup", SETUP_AT),
      seen("final", "2026-12-13T02:00:00.000Z"),
    ],
    [],
    {
      phase: "approved_works",
      setup_recorded: true,
      completion_recorded: true,
    },
  );
  assertEquals(done.next, {
    stage: null,
    who: "nobody",
    line: "Every visit is done.",
  });
});

Deno.test("restoration visits: a setup with no assess on record is flagged, not skipped", () => {
  const t = restorationVisitTracker([seen("setup", SETUP_AT)], [], FACTS_NONE);
  assertEquals(t.out_of_order, [
    "Setup and demo is in but Assess and quote never came in or was marked done.",
  ]);
  const marked = restorationVisitTracker([seen("setup", SETUP_AT)], [
    {
      stage: "assess",
      ref: null,
      status: "done",
      at: SETUP_AT,
      by: "owner",
      note: "quoted by hand",
    },
  ], FACTS_NONE);
  assertEquals(marked.out_of_order, []);
  assertEquals(
    marked.stages[0].done_because,
    "marked done by owner: quoted by hand",
  );
});

Deno.test("restoration visits: the owner's text names the job, stage and summary, never money", () => {
  const n = buildVisitNotice(
    {
      job_number: "DEMO-0001",
      client_name: "Sample Client",
      site_address: "1 Example St",
      site_suburb: "Sampleton",
    },
    {
      stage: "setup",
      finished_at: SETUP_AT,
      summary: "4 units placed, strip-out done, client signed.",
      repeat: false,
    },
    null,
  );
  assertEquals(
    n.sms,
    'Restoration: Setup and demo visit submitted on DEMO-0001 Sampleton. 4 units placed, strip-out done, client signed. Next: Setup report and progress claim 1 (plus a variation invoice only when the builder sent a variation order), then the photos email (the Gwelup 11 Dec pack). Tell Claude in RESTO: "setup DEMO-0001".',
  );
  assertEquals(
    n.subject,
    "DEMO-0001 Sampleton: setup and demo visit submitted",
  );
  assertStringIncludes(n.text, "at 9:30am 2026-12-08 Perth");
  assert(!/\$/.test(n.sms + n.text));
});

Deno.test("restoration visits: only new visits inside the window are announced; a re-finish says so", () => {
  const job = { id: "job-1", job_number: "DEMO-0001" };
  const jobs = new Map([["job-1", job]]);
  const p = plan({
    visits: [{ id: "v1", type: "initial" }, { id: "v2", type: "setup" }],
    setup: { visit: "v2", completedAt: SETUP_AT },
  });
  const now = "2026-12-08T02:00:00.000Z";
  const first = newVisitsToAnnounce(
    [{ id: "scan-1", job_id: "job-1", plan: p }],
    jobs,
    [],
    now,
  );
  // The assess submit (4 Dec) is outside the 48 h window: never announced late.
  assertEquals(first.map((c) => [c.stage, c.visit_ref, c.repeat]), [[
    "setup",
    "scan-1:v2@2026-12-08T01:30:00.000Z",
    false,
  ]]);
  const none = newVisitsToAnnounce(
    [{ id: "scan-1", job_id: "job-1", plan: p }],
    jobs,
    [
      { job_id: "job-1", stage: "setup", visit_ref: first[0].visit_ref },
    ],
    now,
  );
  assertEquals(none, []);
  p.markup.setup.completedAt = "2026-12-08T01:50:00.000Z";
  const again = newVisitsToAnnounce(
    [{ id: "scan-1", job_id: "job-1", plan: p }],
    jobs,
    [
      { job_id: "job-1", stage: "setup", visit_ref: first[0].visit_ref },
    ],
    now,
  );
  assertEquals(again.map((c) => c.repeat), [true]);
  assertEquals(
    newVisitsToAnnounce(
      [{ id: "scan-2", job_id: "not-restoration", plan: p }],
      jobs,
      [],
      now,
    ),
    [],
  );
});

Deno.test("restoration visits: the projected plan columns rebuild what the stages read", () => {
  const p = planFromProjection({
    p_submitted: "x",
    p_visits: [{ id: "v1" }],
    p_setup: null,
    p_readings: [],
  });
  assertEquals(p, {
    submittedAt: "x",
    markup: { visits: [{ id: "v1" }], readings: [] },
  });
});

// ── The watch action against a fake database ───────────────────────────────

function fakeClient(tables: Record<string, any[]>) {
  const calls: string[] = [];
  function from(table: string) {
    let rows = [...(tables[table] || [])];
    let pending: { kind: "insert" | "update"; value: any } | null = null;
    const filters: Array<(r: any) => boolean> = [];
    const q: any = {
      select() {
        return q;
      },
      eq(col: string, v: any) {
        filters.push((r) => r[col] === v);
        return q;
      },
      in(col: string, vs: any[]) {
        filters.push((r) => vs.includes(r[col]));
        return q;
      },
      is(col: string, v: any) {
        filters.push((r) => (r[col] ?? null) === v);
        return q;
      },
      not(col: string) {
        filters.push((r) => r[col] != null);
        return q;
      },
      gte(col: string, v: any) {
        filters.push((r) => String(r[col]) >= v);
        return q;
      },
      order() {
        return q;
      },
      limit() {
        return q;
      },
      insert(value: any) {
        pending = { kind: "insert", value };
        return q;
      },
      update(value: any) {
        pending = { kind: "update", value };
        return q;
      },
      maybeSingle() {
        return Promise.resolve({
          data: rows.filter((r) => filters.every((f) => f(r)))[0] || null,
          error: null,
        });
      },
      then(resolve: any) {
        if (pending?.kind === "insert") {
          calls.push(`insert ${table}`);
          const v = pending.value;
          if (
            table === "restoration_visit_notices" &&
            (tables[table] || []).some((r) =>
              r.job_id === v.job_id && r.stage === v.stage &&
              r.visit_ref === v.visit_ref
            )
          ) {
            return resolve({
              data: null,
              error: { code: "23505", message: "duplicate" },
            });
          }
          (tables[table] ||= []).push(v);
          return resolve({ data: null, error: null });
        }
        if (pending?.kind === "update") {
          calls.push(`update ${table}`);
          for (const r of tables[table] || []) {
            if (filters.every((f) => f(r))) Object.assign(r, pending.value);
          }
          return resolve({ data: null, error: null });
        }
        rows = rows.filter((r) => filters.every((f) => f(r)));
        // The scan read projects plan columns.
        if (table === "scan_jobs") {
          rows = rows.map((r) => ({
            ...r,
            p_submitted: r.plan?.submittedAt ?? null,
            p_visits: r.plan?.markup?.visits ?? null,
            p_setup: r.plan?.markup?.setup ?? null,
            p_completion: r.plan?.markup?.completion ?? null,
            p_readings: r.plan?.markup?.readings ?? null,
            p_affected: r.plan?.markup?.affected ?? null,
            p_equipment: r.plan?.markup?.equipment ?? null,
          }));
        }
        return resolve({ data: rows, error: null });
      },
    };
    return q;
  }
  return { from, calls, tables };
}

function demoTables(flagOn: boolean) {
  return {
    feature_flags: [{
      flag_name: RESTORATION_VISIT_NOTIFY_FLAG,
      enabled: flagOn,
    }],
    users: [
      {
        id: "owner-1",
        email: "marnin@secureworkswa.com.au",
        phone: "+61400000000",
      },
      {
        id: "trade-1",
        email: "trade@example.com",
        name: "Sample Trade",
        phone: "+61400000111",
      },
    ],
    jobs: [{
      id: "job-1",
      org_id: "org",
      job_number: "DEMO-0001",
      type: "makesafe",
      status: "in_progress",
      client_name: "Sample Client",
      site_address: "1 Example St",
      site_suburb: "Sampleton",
      metadata: { makesafe_job_family: "restoration" },
    }],
    scan_jobs: [{
      id: "scan-1",
      job_id: "job-1",
      deleted_at: null,
      updated_at: "2026-12-08T01:31:00.000Z",
      plan: plan({
        visits: [{ id: "v1", type: "initial" }, { id: "v2", type: "setup" }],
        setup: {
          visit: "v2",
          completedAt: SETUP_AT,
          counts: { installed: 4, stripOut: "done" },
          signoff: { method: "signed" },
        },
      }),
    }],
    restoration_visit_notices: [] as any[],
    restoration_visit_marks: [] as any[],
    restoration_visit_reminders: [] as any[],
    job_events: [] as any[],
    job_assignments: [
      {
        id: "a1",
        job_id: "job-1",
        user_id: "trade-1",
        status: "scheduled",
        role: "crew",
        scheduled_date: "2026-12-08",
      },
      {
        id: "a2",
        job_id: "job-1",
        user_id: "office-1",
        status: "cancelled",
        role: "crew",
        scheduled_date: "2026-12-08",
      },
    ],
  };
}

Deno.test("restoration visits: a dry run lists the text and sends nothing", async () => {
  const db = fakeClient(demoTables(false));
  const sent: string[] = [];
  const out: any = await restorationVisitWatchAction(db, {}, {
    now: () => "2026-12-08T02:00:00.000Z",
    sendSms: (
      _p,
      m,
    ) => (sent.push(m), Promise.resolve({ accepted: true, detail: null })),
    sendEmail: (
      _t,
      s,
    ) => (sent.push(s), Promise.resolve({ accepted: true, detail: null })),
  });
  assertEquals(out.dry_run, true);
  assertEquals(out.visits.map((v: any) => [v.stage, v.outcome]), [[
    "setup",
    "would_send",
  ]]);
  assertEquals(sent, []);
  assertEquals(db.calls, []);
});

Deno.test("restoration visits: live with the switch off reads and sends nothing", async () => {
  const db = fakeClient(demoTables(false));
  const out: any = await restorationVisitWatchAction(db, { dry_run: false }, {
    now: () => "2026-12-08T02:00:00.000Z",
    sendSms: () => Promise.reject(new Error("must not send")),
    sendEmail: () => Promise.reject(new Error("must not send")),
  });
  assertEquals(out.skipped, "switch_off");
});

Deno.test("restoration visits: live sends one text and one email, once", async () => {
  const db = fakeClient(demoTables(true));
  const texts: string[] = [];
  const emails: string[] = [];
  const deps = {
    now: () => "2026-12-08T02:00:00.000Z",
    sendSms: (
      phone: string,
      m: string,
    ) => (texts.push(`${phone} ${m}`),
      Promise.resolve({ accepted: true, detail: null })),
    sendEmail: (
      to: string,
      s: string,
    ) => (emails.push(`${to} ${s}`),
      Promise.resolve({ accepted: true, detail: null })),
  };
  const out: any = await restorationVisitWatchAction(
    db,
    { dry_run: false },
    deps,
  );
  assertEquals(out.visits.map((v: any) => v.outcome), ["sent"]);
  assertEquals(texts.length, 1);
  assertMatch(
    texts[0],
    /^\+61400000000 Restoration: Setup and demo visit submitted on DEMO-0001 Sampleton\./,
  );
  assertEquals(emails, [
    "marnin@secureworkswa.com.au DEMO-0001 Sampleton: setup and demo visit submitted",
  ]);
  assertEquals(db.tables.restoration_visit_notices[0].status, "sent");
  assertEquals(
    db.tables.job_events[0].event_type,
    "restoration_visit_submitted",
  );
  const second: any = await restorationVisitWatchAction(
    db,
    { dry_run: false },
    deps,
  );
  assertEquals(second.visits, []);
  assertEquals(texts.length, 1);
});

Deno.test("restoration visits: return visit is day 5 (Perth), reminder day 4 from 8am", () => {
  // 8 Dec 9:30am Perth.
  assertEquals(returnVisitDays(SETUP_AT), {
    return_day: "2026-12-13",
    remind_day: "2026-12-12",
  });
  assertEquals(returnReminderDue(SETUP_AT, "2026-12-11T23:00:00.000Z"), false); // 12 Dec 7am Perth
  assertEquals(returnReminderDue(SETUP_AT, "2026-12-12T00:30:00.000Z"), true); // 12 Dec 8:30am
  assertEquals(returnReminderDue(SETUP_AT, "2026-12-13T02:00:00.000Z"), true); // missed: return morning
  assertEquals(returnReminderDue(SETUP_AT, "2026-12-13T05:00:00.000Z"), false); // 1pm on the day: too late
  assertEquals(returnReminderDue(SETUP_AT, "2026-12-10T02:00:00.000Z"), false);
});

Deno.test("restoration visits: the setup trade is whoever was booked that day, else the only one", () => {
  assertEquals(
    setupTrades([{ user_id: "a", scheduled_date: "2026-12-08" }, {
      user_id: "b",
      scheduled_date: "2026-12-01",
    }], "2026-12-08"),
    ["a"],
  );
  assertEquals(
    setupTrades([{ user_id: "a", scheduled_date: null }], "2026-12-08"),
    ["a"],
  );
  assertEquals(
    setupTrades([{ user_id: "a", scheduled_date: null }, {
      user_id: "b",
      scheduled_date: null,
    }], "2026-12-08"),
    [],
  );
  const t = returnVisitReminderText(
    {
      job_number: "DEMO-0001",
      client_name: null,
      site_address: "1 Example St",
      site_suburb: "Sampleton",
    },
    "2026-12-13",
    "2026-12-12",
  );
  assertEquals(
    t,
    "SecureWorks reminder: DEMO-0001, 1 Example St, Sampleton. Day-5 readings and equipment pick-up is tomorrow (Sun 13 Dec). If it's dry, collect all the gear and do the pick-up in SecureScan. If it's still wet, leave the gear and submit a check-up visit instead.",
  );
  assert(!/\$/.test(t));
  // The suburb is often inside site_address already: say it once (e2e test, 11 Dec).
  const once = returnVisitReminderText(
    { job_number: "DEMO-0001", client_name: null, site_address: "1 Example St, Sampleton", site_suburb: "Sampleton" },
    "2026-12-13",
    "2026-12-12",
  );
  assert(once.startsWith("SecureWorks reminder: DEMO-0001, 1 Example St, Sampleton. Day-5"), once);
});

Deno.test("restoration visits: setup books the day-5 visit, then the trade is reminded once on day 4", async () => {
  const db = fakeClient(demoTables(true));
  const bookings: any[] = [];
  const texts: string[] = [];
  const deps = {
    sendSms: (
      phone: string,
      m: string,
    ) => (texts.push(`${phone} ${m}`),
      Promise.resolve({ accepted: true, detail: null })),
    sendEmail: () => Promise.resolve({ accepted: true, detail: null }),
    bookVisit: (
      body: Record<string, unknown>,
    ) => (bookings.push(body), Promise.resolve({ ok: true })),
  };
  const first: any = await restorationVisitWatchAction(db, { dry_run: false }, {
    ...deps,
    now: () => "2026-12-08T02:00:00.000Z",
  });
  assertEquals(bookings, [{
    job_id: "job-1",
    user_id: "trade-1",
    visit: "pickup",
    date: "2026-12-13",
    work_order: false,
    notify: false,
    notes: bookings[0].notes,
  }]);
  assertEquals(first.visits[0].return_visit_booking.outcome, "done");
  assertEquals(first.reminders, []);
  assertEquals(texts.length, 1); // the owner's
  // Day 4, 9am Perth.
  const day4: any = await restorationVisitWatchAction(db, { dry_run: false }, {
    ...deps,
    now: () => "2026-12-12T01:00:00.000Z",
  });
  assertEquals(day4.reminders.map((r: any) => r.outcome), ["sent"]);
  assertMatch(texts[1], /^\+61400000111 SecureWorks reminder: DEMO-0001/);
  const again: any = await restorationVisitWatchAction(db, { dry_run: false }, {
    ...deps,
    now: () => "2026-12-12T01:05:00.000Z",
  });
  assertEquals(again.reminders, []);
  assertEquals(texts.length, 2);
});

Deno.test("restoration visits: no reminder when the pick-up is already in", async () => {
  const tables = demoTables(true);
  const db = fakeClient(tables);
  const texts: string[] = [];
  const deps = {
    sendSms: (
      phone: string,
      m: string,
    ) => (texts.push(`${phone} ${m}`),
      Promise.resolve({ accepted: true, detail: null })),
    sendEmail: () => Promise.resolve({ accepted: true, detail: null }),
  };
  await restorationVisitWatchAction(db, { dry_run: false }, {
    ...deps,
    now: () => "2026-12-08T02:00:00.000Z",
  });
  tables.scan_jobs[0].plan.markup.completion = {
    visit: "v3",
    completedAt: "2026-12-11T03:00:00.000Z",
    counts: { answered: 5 },
  };
  const day4: any = await restorationVisitWatchAction(db, { dry_run: false }, {
    ...deps,
    now: () => "2026-12-12T01:00:00.000Z",
  });
  assertEquals(day4.reminders.map((r: any) => r.outcome), ["skipped_visit_in"]);
  assert(!texts.some((t) => t.startsWith("+61400000111")));
});

Deno.test("restoration visits: a drafted stage is still owed, and says it waits on the owner", () => {
  const visits = [
    seen("assess", "2026-12-04T02:00:00.000Z"),
    seen("setup", SETUP_AT),
  ];
  const facts = {
    phase: "approved_works",
    setup_recorded: false,
    completion_recorded: false,
  };
  const t = restorationVisitTracker(visits, [
    {
      stage: "setup",
      ref: null,
      status: "drafted",
      at: "2026-12-08T02:30:00.000Z",
      by: "claude",
      note: "INV draft 2001",
    },
  ], facts);
  assertEquals(t.office_owes.map((o) => [o.stage, o.drafted?.by]), [[
    "setup",
    "claude",
  ]]);
  assertStringIncludes(t.next.line, "drafted, waiting on the owner's yes");
  // A draft made before a newer visit came in does not cover it.
  const stale = restorationVisitTracker(visits, [
    {
      stage: "setup",
      ref: null,
      status: "drafted",
      at: "2026-12-08T01:00:00.000Z",
      by: "claude",
      note: null,
    },
  ], facts);
  assertEquals(stale.office_owes[0].drafted, null);
});

// A trade books themselves on any job, on the days they choose (Jan, 11 Dec
// 2026): "any trade can put themselves on any job. from the app, they need to
// assign themselves to it, and assign the booking date. full functionality.
// just give it a confirm screen."
//
// Two trade actions, both for the signed-in caller only:
//
// - `self_book_job` { job_id, dates: [YYYY-MM-DD, ...] } books the caller on a
//   job in their company for today or days ahead. Each day is an ordinary,
//   accepted job_assignments crew row written through createAssignment (so the
//   make-safe cycle binding, the ghost watcher mirror and the job status step
//   run exactly as for an office booking). Nobody is texted, the customer
//   included. One `trade_self_booked` job event per day tells the office.
// - `self_unbook_job` { assignment_id } takes the caller off a day they booked
//   themselves, while that day is today or ahead, not started and not
//   invoiced. A day the office booked stays the office's to move: the app
//   offers "Cannot make it" for those.
//
// Days already worked are booked through `self_allocate_for_invoice`
// (trade_self_allocation.ts), which these rules reuse for the job check.
// The rules are the owner's to change: edit them here, with a test.
// deno-lint-ignore-file no-explicit-any

import { perthToday } from "./trade_invoice_time_entry.ts";
import { selfAllocationJobRefusal } from "./trade_self_allocation.ts";

/** How far ahead a trade may book themselves. */
export const SELF_BOOK_MAX_DAYS_AHEAD = 180;
/** How many days one press may book. */
export const SELF_BOOK_MAX_DAYS_PER_CALL = 31;

/** Job events that mark a row the trade booked themselves. */
export const SELF_BOOKED_EVENT_TYPES = ["trade_self_booked", "trade_self_allocated"] as const;

export class SelfBookingRefusal extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function isIsoDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (Date.parse(toIso + "T00:00:00Z") - Date.parse(fromIso + "T00:00:00Z")) / 86400000,
  );
}

/** The days asked for, de-duplicated and sorted, or a refusal. */
export function selfBookDates(raw: unknown, today: string): string[] {
  const list = Array.isArray(raw) ? raw : raw == null || raw === "" ? [] : [raw];
  const days = [...new Set(list.map((d) => String(d ?? "").trim()))].sort();
  if (!days.length) {
    throw new SelfBookingRefusal("self_book_dates_required", "Pick the day or days you will be on this job.", 400);
  }
  if (days.length > SELF_BOOK_MAX_DAYS_PER_CALL) {
    throw new SelfBookingRefusal(
      "self_book_too_many_days",
      `Pick up to ${SELF_BOOK_MAX_DAYS_PER_CALL} days at a time.`,
      400,
    );
  }
  for (const day of days) {
    if (!isIsoDay(day)) {
      throw new SelfBookingRefusal("self_book_date_invalid", "One of the days is not a real date.", 400);
    }
    if (day < today) {
      throw new SelfBookingRefusal(
        "self_book_past_date",
        "That day has passed. Add a day you already worked from your invoice.",
        400,
      );
    }
    if (daysBetween(today, day) > SELF_BOOK_MAX_DAYS_AHEAD) {
      throw new SelfBookingRefusal(
        "self_book_too_far_ahead",
        `You can book up to ${SELF_BOOK_MAX_DAYS_AHEAD} days ahead. Ask the office for a later day.`,
        400,
      );
    }
  }
  return days;
}

export type SelfBookingDeps = {
  /** Existing live (not cancelled, not ghost) row for this job/user/day, or null. */
  findExisting: (jobId: string, userId: string, day: string) => Promise<any | null>;
  /** createAssignment, already bound to the client. */
  createAssignment: (body: any) => Promise<{ assignment: any; deduped?: boolean }>;
  isUserDateConflict: (error: any) => boolean;
  today?: string;
};

export type SelfBookedDay = { date: string; assignment_id: string; mode: "created" | "existing" };

/**
 * Books the caller on the job for each day asked. Idempotent per day: a live
 * row already there for that job, caller and day is kept as it is (mode
 * `existing`). Every day is checked before anything is written; a write that
 * fails part way answers ok false with the days that were booked.
 */
export async function selfBookJob(
  client: any,
  input: { body: any; trade: { id: string; orgId: string; name?: string | null } },
  deps: SelfBookingDeps,
): Promise<{ ok: boolean; booked: SelfBookedDay[]; error?: string; code?: string; failed_date?: string }> {
  const jobId = String(input.body?.job_id || input.body?.jobId || "").trim();
  if (!jobId) throw new SelfBookingRefusal("self_book_job_required", "Pick the job first.", 400);
  const today = deps.today || perthToday();
  const days = selfBookDates(input.body?.dates ?? input.body?.date, today);

  const { data: job, error: jobErr } = await client.from("jobs")
    .select("id, job_number, status, type, metadata")
    .eq("id", jobId)
    .eq("org_id", input.trade.orgId)
    .maybeSingle();
  if (jobErr) throw new Error("Could not read the job: " + (jobErr.message || jobErr));
  if (!job) {
    throw new SelfBookingRefusal("self_book_job_not_found", "We could not find that job in your company.", 404);
  }
  const jobRefusal = selfAllocationJobRefusal(job);
  if (jobRefusal) throw new SelfBookingRefusal("self_book_job_not_open", jobRefusal.message);

  const booked: SelfBookedDay[] = [];
  for (const day of days) {
    try {
      booked.push(await bookOneDay(client, jobId, day, input.trade, deps));
    } catch (error) {
      const message = error instanceof SelfBookingRefusal ? error.message : "Could not book you for this day.";
      console.error("[ops-api] self_book_job: day not booked:", day, (error as Error)?.message);
      return {
        ok: false,
        booked,
        error: booked.length
          ? `You are booked for ${booked.length} ${booked.length === 1 ? "day" : "days"}, but not ${day}. ${message}`
          : message,
        code: error instanceof SelfBookingRefusal ? error.code : "self_book_write_failed",
        failed_date: day,
      };
    }
  }
  return { ok: true, booked };
}

async function bookOneDay(
  client: any,
  jobId: string,
  day: string,
  trade: { id: string; name?: string | null },
  deps: SelfBookingDeps,
): Promise<SelfBookedDay> {
  const existing = await deps.findExisting(jobId, trade.id, day);
  if (existing) return { date: day, assignment_id: String(existing.id), mode: "existing" };

  let created: any;
  try {
    const res = await deps.createAssignment({
      jobId,
      userId: trade.id,
      scheduledDate: day,
      confirmation_status: "confirmed",
      suppress_notifications: true,
      allocated_by_user_id: trade.id,
      notes: "Booked themselves from the Crew app",
    });
    created = res?.assignment;
  } catch (error) {
    if (!deps.isUserDateConflict(error)) throw error;
    const raced = await deps.findExisting(jobId, trade.id, day);
    if (raced) return { date: day, assignment_id: String(raced.id), mode: "existing" };
    throw new SelfBookingRefusal(
      "self_book_conflict",
      "There is already a record for you on this job that day. Ask the office to check it.",
    );
  }
  if (!created?.id) throw new Error("Could not add you to the job");

  // The trade chose the day, so it is accepted, not waiting on "Can you do it?".
  let assignmentId = String(created.id);
  const { data: accepted, error: accErr } = await client.from("job_assignments")
    .update({ status: "confirmed", acknowledged_at: new Date().toISOString() })
    .eq("id", created.id)
    .eq("user_id", trade.id)
    .eq("status", "scheduled")
    .select()
    .maybeSingle();
  if (accErr) console.error("[ops-api] self_book_job: accept not saved:", accErr.message);
  else if (accepted?.id) assignmentId = String(accepted.id);

  const { error: evErr } = await client.from("job_events").insert({
    job_id: jobId,
    user_id: trade.id,
    event_type: "trade_self_booked",
    detail_json: {
      assignment_id: assignmentId,
      date: day,
      source: "crew_app",
      trade_name: trade.name || null,
    },
  });
  if (evErr) console.error("[ops-api] self_book_job: event not saved:", evErr.message);

  return { date: day, assignment_id: assignmentId, mode: "created" };
}

export type SelfUnbookDeps = {
  /** deleteAssignment, already bound to the client. */
  deleteAssignment: (body: any) => Promise<unknown>;
  today?: string;
};

const STARTED_STATUSES = new Set(["in_progress", "completed", "complete", "done"]);

/** Takes the caller off one day they booked themselves. */
export async function selfUnbookJob(
  client: any,
  input: { body: any; trade: { id: string; orgId: string; name?: string | null } },
  deps: SelfUnbookDeps,
): Promise<{ ok: true; assignment_id: string; date: string }> {
  const id = String(input.body?.assignment_id || input.body?.assignmentId || "").trim();
  if (!id) throw new SelfBookingRefusal("self_unbook_assignment_required", "Pick the day first.", 400);
  const today = deps.today || perthToday();

  const { data: row, error } = await client.from("job_assignments")
    .select("id, job_id, user_id, scheduled_date, status, invoiced_in, is_ghost, clocked_on_at, started_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error("Could not read the booking: " + (error.message || error));
  if (!row || row.is_ghost === true || String(row.user_id || "") !== input.trade.id) {
    throw new SelfBookingRefusal("self_unbook_not_found", "We could not find that booking of yours.", 404);
  }
  const day = String(row.scheduled_date || "");
  if (String(row.status || "").toLowerCase() === "cancelled") {
    return { ok: true, assignment_id: id, date: day };
  }
  if (!day || day < today) {
    throw new SelfBookingRefusal("self_unbook_past_day", "That day has passed. Ask the office to change it.");
  }
  if (row.clocked_on_at || row.started_at || STARTED_STATUSES.has(String(row.status || "").toLowerCase())) {
    throw new SelfBookingRefusal("self_unbook_started", "You have already started this day. Ask the office to change it.");
  }
  if (row.invoiced_in) {
    throw new SelfBookingRefusal("self_unbook_invoiced", "This day is on an invoice. Ask the office to change it.");
  }

  const { data: events, error: evReadErr } = await client.from("job_events")
    .select("id")
    .eq("job_id", row.job_id)
    .eq("user_id", input.trade.id)
    .in("event_type", [...SELF_BOOKED_EVENT_TYPES])
    .eq("detail_json->>assignment_id", id)
    .limit(1);
  if (evReadErr) throw new Error("Could not check who booked this day: " + (evReadErr.message || evReadErr));
  if (!events?.length) {
    throw new SelfBookingRefusal(
      "self_unbook_office_booked",
      "The office booked you for this day. Tap Cannot make it, or ask the office.",
    );
  }

  await deps.deleteAssignment({ assignmentId: id });

  const { error: evErr } = await client.from("job_events").insert({
    job_id: row.job_id,
    user_id: input.trade.id,
    event_type: "trade_self_unbooked",
    detail_json: { assignment_id: id, date: day, source: "crew_app", trade_name: input.trade.name || null },
  });
  if (evErr) console.error("[ops-api] self_unbook_job: event not saved:", evErr.message);

  return { ok: true, assignment_id: id, date: day };
}

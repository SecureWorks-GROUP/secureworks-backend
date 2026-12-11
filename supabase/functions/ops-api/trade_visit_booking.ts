// deno-lint-ignore-file no-explicit-any
// One office step to book a trade for a visit (owner, 10 Dec 2026: "make the
// ease of booking and allocations easier so it's all visible").
//
// `book_trade_visit` { job_id | job_number, user_id | trade_name, visit,
// date?, start_time?, hours?, title?, notes?, work_order?, approve?, notify?,
// owner_email + owner_statement (server key) } does, in this order:
//   1. the work order: an additional work order named for the trade, priced
//      at the standard hours for the visit (a set-up visit is 6 hours, all
//      inclusive: drop-off and set-up, scrape and demo, tip run) at the
//      restoration trade rate, approved unless approve:false. It goes
//      through addJobWorkOrderAction, so every fence there holds (owner
//      directed approval, an approved main work order, no money in words).
//      A refusal here stops before any booking is written.
//      On a restoration job whose trade already holds the quoted works work
//      order ("Restoration works", drafted with the quote: works visit plus
//      return visit), a set-up, works or pick-up visit adds NO second work
//      order (end-to-end test, 11 Dec 2026: the quote's hours were paid
//      twice). work_order:true still forces one.
//   2. the booking: a CONFIRMED job_assignments row for the trade, so it is
//      in their app (a tentative row is hidden from My Jobs, see
//      trade_booking_visibility.ts). It reuses their row for that day, else
//      dates their undated row (and the intake's undated rows on a restoration
//      job, as book_restoration_visit does), else makes a new row. No date
//      means an undated, confirmed row: "Needs a date" in the app.
//   3. one text to the trade (notify:false to skip): job, site, date, visit
//      and hours. Never an amount.
// It never moves the job status and never touches Xero.

import { bookingJobIsRestoration, isLiveCrewBooking } from "./trade_booking_visibility.ts";
import { assertNoMoneyInText } from "./job_additional_work_orders.ts";
import { RESTORATION_INTAKE_ASSIGNMENT_NOTE } from "./restoration_intake_inspection.ts";
import { CREW_APP_NAME, openInCrewLine } from "./crew_job_link.ts";
import { RESTORATION_QUOTE_WORK_ORDER_TITLE } from "./restoration_po_approval.ts";
import { composeSiteAddress } from "./site_address.ts";

/** Jean's restoration rate, $40 an hour plus 12% super, as every restoration work order is priced. */
export const RESTORATION_TRADE_HOURLY_INC_SUPER = 44.8;
export const TRADE_VISIT_EVENT = "trade_visit_booked";
export const TRADE_VISIT_MAX_DAYS_AHEAD = 120;
export const TRADE_VISIT_MAX_DAYS_BACK = 30;
export const TRADE_VISIT_MAX_HOURS = 24;

export type TradeVisitKind = "setup" | "check" | "pickup" | "works" | "other";

/**
 * The visits the quoted restoration works work order already pays for: its
 * two parts are the works visit (set-up, strip-out, drying equipment) and the
 * return visit (final readings and pick-up). A check-up is an extra visit.
 */
export const QUOTE_WORK_ORDER_COVERS: ReadonlySet<TradeVisitKind> = new Set(["setup", "works", "pickup"]);

export const TRADE_VISITS: Record<TradeVisitKind, { label: string; hours: number | null; words: string }> = {
  setup: {
    label: "Set-up visit",
    hours: 6,
    words:
      "Drop-off and set-up of the drying equipment, scrape and demo, and the tip run. " +
      "Fixed at 6 hours, all inclusive: extra work found and done on the day does not add hours.",
  },
  check: {
    label: "Check-up visit",
    hours: null,
    words: "Moisture readings and equipment check.",
  },
  pickup: {
    label: "Final readings and equipment pick-up",
    hours: null,
    words: "Final moisture readings and pick-up of all equipment.",
  },
  works: {
    label: "Works visit",
    hours: null,
    words: "The works on the work order.",
  },
  other: {
    label: "Visit",
    hours: null,
    words: "",
  },
};

export class TradeVisitRefusal extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function isIsoDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function addDays(day: string, n: number): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function money(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Pure. "07:00" plus hours -> "13:00"; null when unreadable. Caps at 23:59. */
export function visitEndTime(start: string, hours: number): string | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(start);
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]) + Math.round(hours * 60);
  if (total >= 24 * 60) return "23:59";
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Pure. "6" -> "6 hours", "1" -> "1 hour", "1.5" -> "1.5 hours". */
export function hoursWords(hours: number): string {
  const n = Number.isInteger(hours) ? String(hours) : String(Math.round(hours * 100) / 100);
  return `${n} hour${hours === 1 ? "" : "s"}`;
}

/** Pure. "2026-12-11" -> "Thu 11 Dec". */
export function visitDayWords(day: string): string {
  const d = new Date(day + "T00:00:00Z");
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
  const mo = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  return `${wd} ${d.getUTCDate()} ${mo}`;
}

export interface TradeVisitPlan {
  visit: TradeVisitKind;
  label: string;
  hours: number | null;
  date: string | null;
  start: string | null;
  end: string | null;
  workOrder: null | {
    title: string;
    instructions: string;
    agreed: number;
    approve: boolean;
  };
  notify: boolean;
}

/** Pure. Read and check the request. Throws TradeVisitRefusal with the reason. */
export function planTradeVisit(body: any, today: string): TradeVisitPlan {
  const visitRaw = text(body?.visit || body?.visit_type || "other").toLowerCase().replace(/[^a-z]/g, "");
  const aliases: Record<string, TradeVisitKind> = {
    setup: "setup", setupvisit: "setup", set: "setup",
    check: "check", checkup: "check", checkupvisit: "check", monitoring: "check",
    pickup: "pickup", finalreadings: "pickup", retrieval: "pickup", collect: "pickup",
    works: "works", work: "works", stripout: "works",
    other: "other", visit: "other",
  };
  const visit = aliases[visitRaw];
  if (!visit) {
    throw new TradeVisitRefusal(
      "visit_invalid",
      "visit must be one of setup, check, pickup, works or other.",
      400,
    );
  }
  const spec = TRADE_VISITS[visit];

  const rawHours = body?.hours;
  let hours: number | null = spec.hours;
  if (rawHours !== undefined && rawHours !== null && text(rawHours) !== "") {
    const n = Number(rawHours);
    if (!Number.isFinite(n) || n <= 0 || n > TRADE_VISIT_MAX_HOURS) {
      throw new TradeVisitRefusal("hours_invalid", `hours must be more than 0 and at most ${TRADE_VISIT_MAX_HOURS}.`, 400);
    }
    hours = Math.round(n * 100) / 100;
  }

  const date = text(body?.date || body?.scheduled_date) || null;
  if (date) {
    if (!isIsoDay(date)) throw new TradeVisitRefusal("date_invalid", "Give the visit date as YYYY-MM-DD.", 400);
    if (date < addDays(today, -TRADE_VISIT_MAX_DAYS_BACK)) {
      throw new TradeVisitRefusal("date_too_old", `The visit date must be within the last ${TRADE_VISIT_MAX_DAYS_BACK} days.`, 400);
    }
    if (date > addDays(today, TRADE_VISIT_MAX_DAYS_AHEAD)) {
      throw new TradeVisitRefusal("date_too_far", `The visit date must be within ${TRADE_VISIT_MAX_DAYS_AHEAD} days.`, 400);
    }
  }
  const start = text(body?.start_time || body?.startTime) || null;
  let end: string | null = null;
  if (start) {
    end = visitEndTime(start, hours || 2);
    if (!end) throw new TradeVisitRefusal("start_time_invalid", "Give the start time as HH:MM.", 400);
    if (!date) throw new TradeVisitRefusal("start_time_without_date", "A start time needs a date.", 400);
  }

  const wantWorkOrder = body?.work_order !== false;
  let workOrder: TradeVisitPlan["workOrder"] = null;
  if (wantWorkOrder) {
    if (hours == null) {
      throw new TradeVisitRefusal(
        "hours_required",
        `Say how many hours the ${spec.label.toLowerCase()} is (hours), or pass work_order:false to book without a work order.`,
        400,
      );
    }
    const rate = body?.hourly_rate_ex == null || text(body.hourly_rate_ex) === ""
      ? RESTORATION_TRADE_HOURLY_INC_SUPER
      : Number(body.hourly_rate_ex);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 500) {
      throw new TradeVisitRefusal("hourly_rate_invalid", "hourly_rate_ex must be dollars an hour ex GST including super.", 400);
    }
    const title = text(body?.title) || `${spec.label} (${hoursWords(hours)}, all inclusive)`;
    if (title.length > 120) throw new TradeVisitRefusal("title_too_long", "The title must be at most 120 characters.", 400);
    const notes = text(body?.notes || body?.special_instructions);
    const instructions = [spec.words, notes].filter(Boolean).join("\n\n") || spec.label;
    try {
      assertNoMoneyInText(title, "The title");
      assertNoMoneyInText(instructions, "The notes");
    } catch (error: any) {
      throw new TradeVisitRefusal("money_in_text", error?.message || "The trade reads every word: no amount or rate.", 400);
    }
    workOrder = { title, instructions, agreed: money(hours * rate), approve: body?.approve !== false };
  }

  return {
    visit,
    label: spec.label,
    hours,
    date,
    start,
    end,
    workOrder,
    notify: body?.notify !== false,
  };
}

/** Pure. The trade's one text. No amount, ever. */
export function tradeVisitText(input: {
  jobNumber: string | null;
  clientName: string | null;
  site: string;
  date: string | null;
  start: string | null;
  label: string;
  hours: number | null;
  jobId: string;
  hasWorkOrder: boolean;
  /** Restoration: the trade uses SecureWorks Crew (crew_job_link.ts). */
  crew?: boolean;
}): string {
  const when = input.date
    ? `${visitDayWords(input.date)}${input.start ? `, ${input.start}` : ""}`
    : "Date to be arranged with the client. Book it in the app once agreed.";
  const app = input.crew ? CREW_APP_NAME : "Trade app";
  return [
    `Booked: ${[input.jobNumber, input.clientName].filter(Boolean).join(" - ") || "Job"}`,
    input.site ? `Site: ${input.site}` : "",
    `Date: ${when}`,
    `Visit: ${input.label}${input.hours ? `, ${hoursWords(input.hours)} all inclusive` : ""}`,
    input.hasWorkOrder ? `Your work order is on the job in the ${app}.` : "",
    input.crew
      ? openInCrewLine(input.jobId)
      : `Open in Trade: https://secureworks-group.github.io/secureworks-ux/trade.html#job/${input.jobId}`,
  ].filter(Boolean).join("\n");
}

export interface TradeVisitDeps {
  addWorkOrder: (body: Record<string, unknown>) => Promise<any>;
  createAssignment: (body: Record<string, unknown>, options: { allowUndated?: boolean }) => Promise<any>;
  updateAssignment: (body: Record<string, unknown>) => Promise<any>;
  sendText: (phone: string, message: string, jobId: string) => Promise<boolean>;
  today: string;
}

async function readJob(client: any, body: any): Promise<any> {
  const jobId = text(body?.job_id || body?.jobId);
  const jobNumber = text(body?.job_number || body?.jobNumber);
  if (!jobId && !jobNumber) throw new TradeVisitRefusal("job_required", "Give job_id or job_number.", 400);
  if (jobId && !UUID_RE.test(jobId)) throw new TradeVisitRefusal("job_id_invalid", "job_id must be a job id.", 400);
  let query = client.from("jobs")
    .select("id, org_id, job_number, type, status, archived, metadata, client_name, site_address, site_suburb");
  query = jobId ? query.eq("id", jobId) : query.eq("job_number", jobNumber);
  const { data, error } = await query.maybeSingle();
  if (error) throw new TradeVisitRefusal("job_unreadable", "The job could not be read.", 503);
  if (!data) throw new TradeVisitRefusal("job_not_found", "No job matched.", 404);
  return data;
}

async function readTrade(client: any, body: any, orgId: string | null): Promise<any> {
  const userId = text(body?.user_id || body?.userId || body?.trade_id);
  const tradeName = text(body?.trade_name || body?.trade);
  if (!userId && !tradeName) throw new TradeVisitRefusal("trade_required", "Give user_id or trade_name.", 400);
  if (userId) {
    if (!UUID_RE.test(userId)) throw new TradeVisitRefusal("user_id_invalid", "user_id must be a user id.", 400);
    const { data, error } = await client.from("users").select("id, org_id, name, phone").eq("id", userId).maybeSingle();
    if (error) throw new TradeVisitRefusal("trade_unreadable", "The trade could not be read.", 503);
    if (!data || (orgId && data.org_id && data.org_id !== orgId)) {
      throw new TradeVisitRefusal("trade_not_found", "That trade is not in this company.", 404);
    }
    return data;
  }
  let query = client.from("users").select("id, org_id, name, phone").ilike("name", tradeName);
  if (orgId) query = query.eq("org_id", orgId);
  const { data, error } = await query.limit(3);
  if (error) throw new TradeVisitRefusal("trade_unreadable", "The trade could not be read.", 503);
  const rows = data || [];
  if (rows.length === 0) throw new TradeVisitRefusal("trade_not_found", `No one called ${tradeName} in this company.`, 404);
  if (rows.length > 1) {
    throw new TradeVisitRefusal("trade_ambiguous", `More than one person is called ${tradeName}. Give user_id.`, 409);
  }
  return rows[0];
}

/**
 * The trade's quoted works work order on this job (draft or approved), or
 * null. An unreadable read refuses: guessing "none" would pay the visit twice.
 */
async function readQuotedWorksWorkOrder(client: any, jobId: string, tradeId: string): Promise<any | null> {
  const { data, error } = await client.from("work_orders")
    .select("id, wo_number, status, title, assigned_user_id, kind")
    .eq("job_id", jobId).eq("kind", "additional").eq("assigned_user_id", tradeId);
  if (error) {
    throw new TradeVisitRefusal("work_orders_unreadable", "The job's work orders could not be read, so nothing was booked.", 503);
  }
  const rows = (data || []).filter((row: any) =>
    row.title === RESTORATION_QUOTE_WORK_ORDER_TITLE && text(row.assigned_user_id) === tradeId &&
    ["draft", "approved"].includes(text(row.status))
  );
  return rows.find((row: any) => row.status === "approved") || rows[0] || null;
}

/** WRITE. Book a trade for a visit: work order, confirmed booking, one text. */
export async function bookTradeVisit(
  client: any,
  body: any,
  deps: TradeVisitDeps,
): Promise<Record<string, unknown>> {
  const plan = planTradeVisit(body, deps.today);
  const job = await readJob(client, body);
  if (job.archived === true || ["cancelled", "lost"].includes(text(job.status).toLowerCase())) {
    throw new TradeVisitRefusal("job_closed", `${job.job_number || "This job"} is ${text(job.status) || "archived"}.`, 409);
  }
  const trade = await readTrade(client, body, job.org_id || null);

  const { data: rows, error: rowsError } = await client.from("job_assignments")
    .select("id, job_id, user_id, status, role, is_ghost, scheduled_date, confirmation_status, notes")
    .eq("job_id", job.id);
  if (rowsError) throw new TradeVisitRefusal("bookings_unreadable", "The job's bookings could not be read.", 503);
  const live = (rows || []).filter(isLiveCrewBooking);
  const mine = live.filter((row: any) => text(row.user_id) === trade.id);

  // 1. The work order. Refused here means nothing was booked.
  let workOrder: any = null;
  const coveredBy = plan.workOrder && body?.work_order !== true && bookingJobIsRestoration(job) &&
      QUOTE_WORK_ORDER_COVERS.has(plan.visit)
    ? await readQuotedWorksWorkOrder(client, job.id, trade.id)
    : null;
  if (plan.workOrder && !coveredBy) {
    const result = await deps.addWorkOrder({
      job_id: job.id,
      title: plan.workOrder.title,
      agreed_labour_ex: plan.workOrder.agreed,
      special_instructions: plan.workOrder.instructions,
      ...(plan.date ? { scheduled_date: plan.date } : {}),
      assigned_user_id: trade.id,
      approve: plan.workOrder.approve,
      owner_email: body?.owner_email,
      owner_statement: body?.owner_statement,
    });
    workOrder = result?.work_order || null;
  }

  // 2. The booking, always confirmed so it is in the trade's app.
  const timing = plan.start ? { startTime: plan.start, endTime: plan.end } : {};
  const booked: any[] = [];
  let mode: "reused" | "dated" | "created";
  const sameDay = plan.date ? mine.find((row: any) => text(row.scheduled_date) === plan.date) : null;
  const undated = mine.find((row: any) => !text(row.scheduled_date));
  if (sameDay) {
    mode = "reused";
    await deps.updateAssignment({ assignmentId: sameDay.id, confirmation_status: "confirmed", ...timing });
    booked.push({ id: sameDay.id, user_id: trade.id, scheduled_date: plan.date });
  } else if (undated) {
    mode = plan.date ? "dated" : "reused";
    await deps.updateAssignment({
      assignmentId: undated.id,
      ...(plan.date ? { scheduledDate: plan.date } : {}),
      confirmation_status: "confirmed",
      ...timing,
    });
    booked.push({ id: undated.id, user_id: trade.id, scheduled_date: plan.date });
    // A restoration visit moves the intake's other undated rows with it,
    // as book_restoration_visit does (Marnin's row moves with Jean's).
    if (plan.date && bookingJobIsRestoration(job)) {
      for (const row of live) {
        if (row.id === undated.id || text(row.scheduled_date)) continue;
        if (text(row.notes) !== RESTORATION_INTAKE_ASSIGNMENT_NOTE) continue;
        await deps.updateAssignment({ assignmentId: row.id, scheduledDate: plan.date, confirmation_status: "confirmed", ...timing });
        booked.push({ id: row.id, user_id: row.user_id, scheduled_date: plan.date });
      }
    }
  } else {
    mode = "created";
    const created = await deps.createAssignment({
      jobId: job.id,
      userId: trade.id,
      crewName: trade.name || null,
      ...(plan.date ? { scheduledDate: plan.date } : {}),
      ...timing,
      assignmentType: "install",
      role: "lead_installer",
      notes: plan.label,
      confirmation_status: "confirmed",
      suppress_notifications: true,
      keep_job_status: true,
      operator_email: body?.owner_email || null,
    }, { allowUndated: !plan.date });
    const row = created?.assignment || created?.data || created;
    booked.push({ id: row?.id || null, user_id: trade.id, scheduled_date: plan.date });
  }

  // 3. One text to the trade.
  let textSent = false;
  let textSkipped: string | null = null;
  if (!plan.notify) textSkipped = "notify_false";
  else if (!text(trade.phone)) textSkipped = "trade_has_no_phone";
  else {
    textSent = await deps.sendText(trade.phone, tradeVisitText({
      jobNumber: job.job_number || null,
      clientName: job.client_name || null,
      site: composeSiteAddress(job.site_address, job.site_suburb),
      date: plan.date,
      start: plan.start,
      label: plan.label,
      hours: plan.hours,
      jobId: job.id,
      hasWorkOrder: Boolean(workOrder) || coveredBy?.status === "approved",
      crew: bookingJobIsRestoration(job),
    }), job.id);
  }

  const { error: eventError } = await client.from("job_events").insert({
    job_id: job.id,
    user_id: null,
    event_type: TRADE_VISIT_EVENT,
    // Ids and words only: trades read job events.
    detail_json: {
      visit: plan.visit,
      label: plan.label,
      hours: plan.hours,
      date: plan.date,
      start_time: plan.start,
      trade_user_id: trade.id,
      assignment_ids: booked.map((b) => b.id).filter(Boolean),
      booking: mode,
      work_order_id: workOrder?.id || null,
      wo_number: workOrder?.wo_number || null,
      covered_by_work_order_id: coveredBy?.id || null,
      text_sent: textSent,
    },
  });
  if (eventError) console.error("[ops-api] book_trade_visit: event not saved:", eventError.message);

  const who = trade.name || "The trade";
  const when = plan.date ? visitDayWords(plan.date) : "no date yet (shows as Needs a date)";
  return {
    ok: true,
    job_number: job.job_number || null,
    trade: { id: trade.id, name: trade.name || null },
    visit: plan.visit,
    hours: plan.hours,
    date: plan.date,
    start_time: plan.start,
    end_time: plan.end,
    booking: mode,
    bookings: booked,
    work_order: workOrder,
    covered_by_work_order: coveredBy
      ? { id: coveredBy.id, wo_number: coveredBy.wo_number || null, status: coveredBy.status || null }
      : null,
    text_sent: textSent,
    text_skipped: textSkipped,
    note: `${who} is booked on ${job.job_number || "the job"} for ${when}: ${plan.label}` +
      (plan.hours ? `, ${hoursWords(plan.hours)}` : "") + "." +
      (workOrder
        ? ` ${workOrder.wo_number} is ${workOrder.status}.`
        : coveredBy
        ? ` No new work order: ${coveredBy.wo_number || "the quoted works work order"} (${coveredBy.status}) already covers this visit.`
        : " No work order was added.") +
      (textSent ? " Texted." : textSkipped ? ` Not texted (${textSkipped}).` : " The text did not go."),
  };
}

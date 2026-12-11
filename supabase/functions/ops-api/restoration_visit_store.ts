// deno-lint-ignore-file no-explicit-any
// restoration_visit_store.ts
//
// Reads and writes for the restoration visit notices and tracker (owner,
// 11 Dec 2026). Contract: docs/restoration-visit-notify-v1.md. The stage list
// and every rule are in restoration_visit_stages.ts.
//
//   restoration_visit_watch    POST. Reads SecureScan scans on restoration
//                              jobs changed in the look-back window, finds
//                              visits the trade finished, and texts and emails
//                              the owner once per visit. dry_run (default)
//                              writes and sends nothing. A live run needs
//                              feature_flags.restoration_visit_notify_v1 on.
//   restoration_visit_tracker  GET. Where one job (or every open restoration
//                              job) is in its visits, and what the office owes.
//   restoration_visit_mark     POST. The office marks a stage done or skipped,
//                              or the AI marks it drafted for the owner's yes.
//
// Nothing here prices, invoices, books or moves a board stage.

import { isRestorationCard } from "./restoration_workflow_store.ts";
import {
  readRestorationPlan,
  restorationPhase,
} from "./restoration_workflow.ts";
import { isLiveCrewBooking } from "./trade_booking_visibility.ts";
import { composeSiteAddress } from "./site_address.ts";
import {
  buildVisitNotice,
  finishedVisits,
  perthDayOf,
  type RestorationVisitJobFacts,
  restorationVisitStage,
  type RestorationVisitTracker,
  restorationVisitTracker,
  RETURN_VISIT_NOTES,
  returnReminderDue,
  returnVisitDays,
  returnVisitReminderText,
  type SeenVisit,
  setupTrades,
  type VisitMark,
} from "./restoration_visit_stages.ts";

export const RESTORATION_VISIT_NOTIFY_FLAG = "restoration_visit_notify_v1";
export const RESTORATION_VISIT_NOTICE_EVENT = "restoration_visit_submitted";
export const RESTORATION_VISIT_MARK_EVENT = "restoration_visit_marked";
export const RESTORATION_RETURN_REMINDER_EVENT =
  "restoration_return_visit_reminded";
/** A visit finished longer ago than this is never announced (no backlog burst on switch-on). */
export const RESTORATION_VISIT_LOOKBACK_HOURS = 48;
const SCAN_LIMIT = 100;

/**
 * Who hears about a finished visit: these sign-ins' phone and email, in order.
 * Marnin only (his word, 11 Dec 2026: "alerts go to marnin not to jan"). The
 * text goes to the phone on his users row; with none there, email only. Never
 * the company's own SMS sender number (+61489267771), which is not a person.
 */
export const RESTORATION_VISIT_NOTIFY_LOGINS: readonly string[] = [
  "marnin@secureworkswa.com.au",
];

const JOB_COLUMNS =
  "id, org_id, job_number, type, status, client_name, site_address, site_suburb, metadata";
/**
 * Only the parts of scan_jobs.plan the stage markers and summaries read, so a
 * read never hauls a whole capture. A stage that reads another key adds it here.
 */
export const SCAN_PLAN_PROJECTION =
  "p_submitted:plan->submittedAt, p_visits:plan->markup->visits, p_setup:plan->markup->setup, " +
  "p_completion:plan->markup->completion, p_readings:plan->markup->readings, " +
  "p_affected:plan->markup->affected, p_equipment:plan->markup->equipment";

/** Pure. The projected columns back into the plan shape the stages read. */
export function planFromProjection(
  row: Record<string, any>,
): Record<string, any> {
  const markup: Record<string, any> = {};
  const put = (key: string, value: unknown) => {
    if (value !== null && value !== undefined) markup[key] = value;
  };
  put("visits", row.p_visits);
  put("setup", row.p_setup);
  put("completion", row.p_completion);
  put("readings", row.p_readings);
  put("affected", row.p_affected);
  put("equipment", row.p_equipment);
  return { submittedAt: row.p_submitted ?? null, markup };
}

const DEAD_STATUSES = new Set([
  "cancelled",
  "canceled",
  "lost",
  "archived",
  "void",
  "voided",
]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RestorationVisitError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function fail(code: string, message: string, status = 400): never {
  throw new RestorationVisitError(code, message, status);
}

export interface RestorationVisitCaller {
  label: string | null;
  orgId: string | null;
}

export interface RestorationVisitDeps {
  now?: () => string;
  sendSms: (
    phone: string,
    message: string,
    aboutJobId: string,
  ) => Promise<{ accepted: boolean; detail: string | null }>;
  sendEmail: (
    to: string,
    subject: string,
    textBody: string,
    html: string,
  ) => Promise<{ accepted: boolean; detail: string | null }>;
  /** bookTradeVisit, bound to the server caller: a confirmed booking so the visit is in the trade's app. */
  bookVisit?: (body: Record<string, unknown>) => Promise<any>;
  /** A text to a trade. */
  sendTradeSms?: (
    phone: string,
    message: string,
    aboutJobId: string,
  ) => Promise<{ accepted: boolean; detail: string | null }>;
}

// ── Switch ──────────────────────────────────────────────────────────────────

/** READ. Off when missing, off or unreadable. */
export async function restorationVisitNotifyEnabled(
  client: any,
): Promise<boolean> {
  try {
    const { data, error } = await client.from("feature_flags").select("enabled")
      .eq("flag_name", RESTORATION_VISIT_NOTIFY_FLAG).limit(1);
    if (error) return false;
    return (Array.isArray(data) ? data[0] : data)?.enabled === true;
  } catch {
    return false;
  }
}

// ── Facts ───────────────────────────────────────────────────────────────────

/** Pure. The office-side facts the tracker reads off a job row. */
export function restorationVisitJobFacts(job: any): RestorationVisitJobFacts {
  const metadata = record(job?.metadata);
  let phase: string | null = null;
  try {
    phase = restorationPhase(
      readRestorationPlan(metadata, "", { statusOnly: true }).plan,
    );
  } catch {
    phase = null;
  }
  return {
    phase,
    setup_recorded: Object.keys(record(metadata.restoration_setup)).length > 0,
    completion_recorded:
      Object.keys(record(metadata.restoration_completion)).length > 0,
  };
}

async function readSeen(
  client: any,
  jobIds: string[],
): Promise<Map<string, SeenVisit[]>> {
  const out = new Map<string, SeenVisit[]>();
  if (!jobIds.length) return out;
  const { data, error } = await client.from("restoration_visit_notices")
    .select("job_id, stage, visit_ref, finished_at, summary, status")
    .in("job_id", jobIds);
  if (error) {
    fail(
      "restoration_visit_read_failed",
      `The visit notices could not be read (${text(error.message)}).`,
      503,
    );
  }
  for (const row of data || []) {
    const list = out.get(row.job_id) || [];
    list.push({
      stage: text(row.stage),
      ref: text(row.visit_ref),
      finished_at: text(row.finished_at),
      summary: text(row.summary) || null,
      notified: text(row.status) === "sent",
    });
    out.set(row.job_id, list);
  }
  return out;
}

async function readMarks(
  client: any,
  jobIds: string[],
): Promise<Map<string, VisitMark[]>> {
  const out = new Map<string, VisitMark[]>();
  if (!jobIds.length) return out;
  const { data, error } = await client.from("restoration_visit_marks")
    .select("job_id, stage, visit_ref, status, note, marked_by, marked_at")
    .in("job_id", jobIds);
  if (error) {
    fail(
      "restoration_visit_read_failed",
      `The visit marks could not be read (${text(error.message)}).`,
      503,
    );
  }
  for (const row of data || []) {
    const list = out.get(row.job_id) || [];
    list.push({
      stage: text(row.stage),
      ref: text(row.visit_ref) || null,
      status: row.status === "skipped"
        ? "skipped"
        : row.status === "drafted"
        ? "drafted"
        : "done",
      at: text(row.marked_at),
      by: text(row.marked_by) || null,
      note: text(row.note) || null,
    });
    out.set(row.job_id, list);
  }
  return out;
}

/** Finished visits on the job's live scans (what the plan shows now, announced or not). */
async function readScanVisits(
  client: any,
  jobIds: string[],
): Promise<Map<string, Array<SeenVisit & { scan_job_id: string }>>> {
  const out = new Map<string, Array<SeenVisit & { scan_job_id: string }>>();
  if (!jobIds.length) return out;
  const { data, error } = await client.from("scan_jobs")
    .select(`id, job_id, ${SCAN_PLAN_PROJECTION}`)
    .in("job_id", jobIds).is("deleted_at", null);
  if (error) {
    fail(
      "restoration_visit_read_failed",
      `The SecureScan captures could not be read (${text(error.message)}).`,
      503,
    );
  }
  for (const row of data || []) {
    const list = out.get(row.job_id) || [];
    for (const v of finishedVisits(planFromProjection(row))) {
      list.push({
        stage: v.stage,
        ref: `${row.id}:${v.marker.ref}`,
        finished_at: v.marker.at,
        summary: v.summary,
        notified: false,
        scan_job_id: String(row.id),
      });
    }
    out.set(row.job_id, list);
  }
  return out;
}

function mergeSeen(a: SeenVisit[], b: SeenVisit[]): SeenVisit[] {
  const byRef = new Map<string, SeenVisit>();
  for (const v of [...b, ...a]) byRef.set(`${v.stage}|${v.ref}`, v);
  return [...byRef.values()];
}

/** READ. The tracker for the given jobs. */
export async function loadRestorationVisitTrackers(
  client: any,
  jobs: any[],
): Promise<Map<string, RestorationVisitTracker>> {
  const ids = jobs.map((j) => String(j.id));
  const [seen, marks, scans] = await Promise.all([
    readSeen(client, ids),
    readMarks(client, ids),
    readScanVisits(client, ids),
  ]);
  const out = new Map<string, RestorationVisitTracker>();
  for (const job of jobs) {
    const id = String(job.id);
    out.set(
      id,
      restorationVisitTracker(
        mergeSeen(seen.get(id) || [], scans.get(id) || []),
        marks.get(id) || [],
        restorationVisitJobFacts(job),
      ),
    );
  }
  return out;
}

async function loadJob(
  client: any,
  selector: { job_id?: unknown; job_number?: unknown },
  caller: RestorationVisitCaller,
) {
  const jobId = text(selector.job_id);
  const jobNumber = text(selector.job_number).toUpperCase();
  if (!jobId && !jobNumber) {
    fail("job_required", "job_id or job_number is required.");
  }
  if (jobId && !UUID_RE.test(jobId)) {
    fail("job_id_invalid", "job_id must be a job UUID.");
  }
  let query = client.from("jobs").select(JOB_COLUMNS);
  query = jobId ? query.eq("id", jobId) : query.eq("job_number", jobNumber);
  const { data: job, error } = await query.maybeSingle();
  if (error) {
    fail(
      "restoration_visit_read_failed",
      `The job could not be read (${text(error.message)}).`,
      503,
    );
  }
  if (!job || (caller.orgId && job.org_id && job.org_id !== caller.orgId)) {
    fail("job_not_found", "No job matched.", 404);
  }
  if (!isRestorationCard(job)) {
    fail(
      "not_a_restoration_job",
      `${job.job_number || "This job"} is not a restoration job.`,
      409,
    );
  }
  return job;
}

function jobLine(job: any) {
  return {
    id: job.id,
    job_number: job.job_number || null,
    client_name: job.client_name || null,
    site: composeSiteAddress(job.site_address, job.site_suburb) || null,
    status: job.status || null,
  };
}

// ── Tracker read ────────────────────────────────────────────────────────────

/** READ. One job's tracker, or every open restoration job that has a visit owed or in progress. */
export async function restorationVisitTrackerAction(
  client: any,
  params: { job_id?: unknown; job_number?: unknown },
  caller: RestorationVisitCaller,
): Promise<Record<string, unknown>> {
  if (text(params.job_id) || text(params.job_number)) {
    const job = await loadJob(client, params, caller);
    const trackers = await loadRestorationVisitTrackers(client, [job]);
    return {
      success: true,
      job: jobLine(job),
      visits: trackers.get(String(job.id)),
    };
  }
  let query = client.from("jobs").select(JOB_COLUMNS).in("type", [
    "makesafe",
    "insurance",
  ])
    .order("updated_at", { ascending: false }).limit(300);
  if (caller.orgId) query = query.eq("org_id", caller.orgId);
  const { data, error } = await query;
  if (error) {
    fail(
      "restoration_visit_read_failed",
      `The jobs could not be read (${text(error.message)}).`,
      503,
    );
  }
  const jobs = (data || []).filter((j: any) =>
    isRestorationCard(j) && !DEAD_STATUSES.has(text(j.status).toLowerCase()) &&
    text(record(record(j.metadata).restoration_stage).stage) !== "closed" &&
    text(j.status).toLowerCase() !== "complete"
  );
  const trackers = await loadRestorationVisitTrackers(client, jobs);
  const rows = jobs.map((j: any) => ({
    job: jobLine(j),
    visits: trackers.get(String(j.id))!,
  }));
  return {
    success: true,
    office_owes: rows.filter((r: any) => r.visits.office_owes.length)
      .map((r: any) => ({
        job: r.job,
        owes: r.visits.office_owes,
        out_of_order: r.visits.out_of_order,
      })),
    jobs: rows,
  };
}

// ── Mark ────────────────────────────────────────────────────────────────────

/** WRITE. The office ran (or chose to skip) a stage. One row; the newest mark wins. */
export async function markRestorationVisitAction(
  client: any,
  body: Record<string, unknown>,
  caller: RestorationVisitCaller,
  deps: { now?: () => string } = {},
): Promise<Record<string, unknown>> {
  const job = await loadJob(client, body, caller);
  const stageKey = text(body.stage);
  const stage = restorationVisitStage(stageKey);
  if (!stage) {
    fail(
      "stage_unknown",
      `stage must be one of the restoration visit stages; "${stageKey}" is not one.`,
    );
  }
  const status = text(body.status) || "done";
  if (status !== "done" && status !== "skipped" && status !== "drafted") {
    fail("status_invalid", "status must be done, skipped or drafted.");
  }
  const by = text(caller.label) || text(body.operator_email);
  if (!by) fail("operator_required", "Name who marked it (operator_email).");
  const now = (deps.now || (() => new Date().toISOString()))();
  const row = {
    job_id: job.id,
    stage: stage.key,
    visit_ref: text(body.visit_ref) || null,
    status,
    note: text(body.note).slice(0, 500) || null,
    marked_by: by,
    marked_at: now,
  };
  const { error } = await client.from("restoration_visit_marks").insert(row);
  if (error) {
    fail(
      "restoration_visit_write_failed",
      `The mark could not be saved (${text(error.message)}).`,
      503,
    );
  }
  try {
    await client.from("job_events").insert({
      job_id: job.id,
      event_type: RESTORATION_VISIT_MARK_EVENT,
      detail_json: {
        stage: stage.key,
        status,
        visit_ref: row.visit_ref,
        note: row.note,
        by,
      },
    });
  } catch (e) {
    console.error(
      `[restoration] visit mark event not written for ${job.id}:`,
      e,
    );
  }
  const trackers = await loadRestorationVisitTrackers(client, [job]);
  return {
    success: true,
    job: jobLine(job),
    marked: row,
    visits: trackers.get(String(job.id)),
  };
}

// ── Watch ───────────────────────────────────────────────────────────────────

/** READ. The people a finished visit goes to: phone and email off their sign-ins. */
export async function restorationVisitRecipients(
  client: any,
): Promise<Array<{ login: string; phone: string | null; email: string }>> {
  const { data, error } = await client.from("users").select("email, phone").in(
    "email",
    [...RESTORATION_VISIT_NOTIFY_LOGINS],
  );
  if (error) return [];
  const rows = Array.isArray(data) ? data : [];
  const phone =
    RESTORATION_VISIT_NOTIFY_LOGINS.map((l) =>
      rows.find((r: any) => text(r?.email).toLowerCase() === l)
    )
      .map((r: any) => text(r?.phone)).find(Boolean) || null;
  // One text (the first login with a phone) and one email (the first login).
  return [{
    login: RESTORATION_VISIT_NOTIFY_LOGINS[0],
    phone,
    email: RESTORATION_VISIT_NOTIFY_LOGINS[0],
  }];
}

export interface WatchCandidate {
  job: any;
  scan_job_id: string;
  stage: string;
  visit_ref: string;
  finished_at: string;
  summary: string;
  repeat: boolean;
}

/**
 * Pure. Which finished visits are new: not announced before, finished inside
 * the look-back window. `repeat` is a re-finish of a stage already announced
 * (the trade fixed something and tapped Finish again).
 */
export function newVisitsToAnnounce(
  scans: Array<{ id: string; job_id: string; plan: unknown }>,
  jobsById: Map<string, any>,
  announced: Array<{ job_id: string; stage: string; visit_ref: string }>,
  now: string,
  lookbackHours = RESTORATION_VISIT_LOOKBACK_HOURS,
): WatchCandidate[] {
  const since = Date.parse(now) - lookbackHours * 3600_000;
  const done = new Set(
    announced.map((a) => `${a.job_id}|${a.stage}|${a.visit_ref}`),
  );
  const stagesDone = new Set(announced.map((a) => `${a.job_id}|${a.stage}`));
  const out: WatchCandidate[] = [];
  for (const scan of scans) {
    const job = jobsById.get(scan.job_id);
    if (!job) continue;
    for (const v of finishedVisits(scan.plan)) {
      const at = Date.parse(v.marker.at);
      if (
        !Number.isFinite(at) || at < since || at > Date.parse(now) + 3600_000
      ) continue;
      const ref = `${scan.id}:${v.marker.ref}`;
      if (done.has(`${scan.job_id}|${v.stage}|${ref}`)) continue;
      const stage = restorationVisitStage(v.stage);
      out.push({
        job,
        scan_job_id: scan.id,
        stage: v.stage,
        visit_ref: ref,
        finished_at: v.marker.at,
        summary: v.summary,
        repeat: !stage?.repeats && stagesDone.has(`${scan.job_id}|${v.stage}`),
      });
    }
  }
  return out.sort((a, b) =>
    Date.parse(a.finished_at) - Date.parse(b.finished_at)
  );
}

/** WRITE (live). Find finished visits and tell the owner, once each. */
export async function restorationVisitWatchAction(
  client: any,
  body: Record<string, unknown>,
  deps: RestorationVisitDeps,
): Promise<Record<string, unknown>> {
  const now = (deps.now || (() => new Date().toISOString()))();
  const dryRun = body.dry_run !== false;
  const lookback = Number(body.lookback_hours) > 0
    ? Math.min(Number(body.lookback_hours), 24 * 14)
    : RESTORATION_VISIT_LOOKBACK_HOURS;
  if (!dryRun && !(await restorationVisitNotifyEnabled(client))) {
    return {
      success: true,
      dry_run: false,
      skipped: "switch_off",
      note:
        `${RESTORATION_VISIT_NOTIFY_FLAG} is off; nothing was read or sent.`,
    };
  }
  const since = new Date(Date.parse(now) - lookback * 3600_000).toISOString();
  const { data: scans, error: scanError } = await client.from("scan_jobs")
    .select(`id, job_id, updated_at, ${SCAN_PLAN_PROJECTION}`)
    .not("job_id", "is", null).is("deleted_at", null).gte("updated_at", since)
    .order("updated_at", { ascending: false }).limit(SCAN_LIMIT);
  if (scanError) {
    fail(
      "restoration_visit_read_failed",
      `The SecureScan captures could not be read (${text(scanError.message)}).`,
      503,
    );
  }
  const jobIds = [...new Set((scans || []).map((s: any) => String(s.job_id)))];
  const jobsById = new Map<string, any>();
  if (jobIds.length) {
    const { data: jobs, error } = await client.from("jobs").select(JOB_COLUMNS)
      .in("id", jobIds);
    if (error) {
      fail(
        "restoration_visit_read_failed",
        `The jobs could not be read (${text(error.message)}).`,
        503,
      );
    }
    for (const j of jobs || []) {
      if (
        isRestorationCard(j) && !DEAD_STATUSES.has(text(j.status).toLowerCase())
      ) jobsById.set(String(j.id), j);
    }
  }
  const restorationIds = [...jobsById.keys()];
  let announced: Array<{ job_id: string; stage: string; visit_ref: string }> =
    [];
  if (restorationIds.length) {
    const { data, error } = await client.from("restoration_visit_notices")
      .select("job_id, stage, visit_ref").in("job_id", restorationIds);
    if (error) {
      fail(
        "restoration_visit_read_failed",
        `The visit notices could not be read (${text(error.message)}).`,
        503,
      );
    }
    announced = (data || []).map((r: any) => ({
      job_id: String(r.job_id),
      stage: text(r.stage),
      visit_ref: text(r.visit_ref),
    }));
  }
  const candidates = newVisitsToAnnounce(
    (scans || []).map((s: any) => ({
      id: String(s.id),
      job_id: String(s.job_id),
      plan: planFromProjection(s),
    })),
    jobsById,
    announced,
    now,
    lookback,
  );
  const recipients = candidates.length
    ? await restorationVisitRecipients(client)
    : [];
  const results: Array<Record<string, unknown>> = [];
  for (const c of candidates) {
    const trackers = await loadRestorationVisitTrackers(client, [c.job]).catch(
      () => new Map(),
    );
    const notice = buildVisitNotice(c.job, {
      stage: c.stage,
      finished_at: c.finished_at,
      summary: c.summary,
      repeat: c.repeat,
    }, trackers.get(String(c.job.id)) || null);
    const base = {
      job_number: c.job.job_number || null,
      stage: c.stage,
      visit_ref: c.visit_ref,
      finished_at: c.finished_at,
      sms: notice.sms,
      subject: notice.subject,
    };
    if (dryRun) {
      results.push({ ...base, outcome: "would_send", email_text: notice.text });
      continue;
    }
    // Claim first: the unique key is the once-only guard, so a second run sends nothing.
    const { error: claimError } = await client.from("restoration_visit_notices")
      .insert({
        job_id: c.job.id,
        scan_job_id: c.scan_job_id,
        stage: c.stage,
        visit_ref: c.visit_ref,
        finished_at: c.finished_at,
        summary: c.summary || null,
        status: "claimed",
        message: notice.sms,
      });
    if (claimError) {
      results.push({
        ...base,
        outcome: (claimError as any).code === "23505"
          ? "already_claimed"
          : "claim_failed",
      });
      continue;
    }
    const to = recipients[0];
    const sms = to?.phone
      ? await deps.sendSms(to.phone, notice.sms, String(c.job.id)).catch((
        e,
      ) => ({ accepted: false, detail: String(e) }))
      : { accepted: false, detail: "no phone on the sign-in" };
    const email = to?.email
      ? await deps.sendEmail(to.email, notice.subject, notice.text, notice.html)
        .catch((e) => ({ accepted: false, detail: String(e) }))
      : { accepted: false, detail: "no email" };
    const status = sms.accepted && email.accepted
      ? "sent"
      : sms.accepted || email.accepted
      ? "partial"
      : "failed";
    await client.from("restoration_visit_notices").update({
      status,
      sms_status: sms.accepted
        ? "sent"
        : `failed: ${text(sms.detail).slice(0, 200)}`,
      email_status: email.accepted
        ? "sent"
        : `failed: ${text(email.detail).slice(0, 200)}`,
      notified_at: new Date().toISOString(),
    }).eq("job_id", c.job.id).eq("stage", c.stage).eq("visit_ref", c.visit_ref);
    try {
      await client.from("job_events").insert({
        job_id: c.job.id,
        event_type: RESTORATION_VISIT_NOTICE_EVENT,
        detail_json: {
          stage: c.stage,
          visit_ref: c.visit_ref,
          finished_at: c.finished_at,
          summary: c.summary,
          notice: status,
        },
      });
    } catch (e) {
      console.error(
        `[restoration] visit event not written for ${c.job.id}:`,
        e,
      );
    }
    let booking: Record<string, unknown> | null = null;
    if (c.stage === "setup" && !c.repeat && deps.bookVisit) {
      booking = await bookReturnVisit(
        client,
        c.job,
        c.finished_at,
        deps.bookVisit,
      ).catch((e) => ({
        outcome: "failed",
        detail: e instanceof Error ? e.message : String(e),
      }));
      await client.from("restoration_visit_notices").update({
        detail: { return_visit_booking: booking },
      })
        .eq("job_id", c.job.id).eq("stage", c.stage).eq(
          "visit_ref",
          c.visit_ref,
        );
    }
    results.push({
      ...base,
      outcome: status,
      sms_status: sms.accepted ? "sent" : sms.detail,
      email_status: email.accepted ? "sent" : email.detail,
      ...(booking ? { return_visit_booking: booking } : {}),
    });
  }
  const reminders = await runReturnVisitReminders(client, now, dryRun, deps);
  return {
    success: true,
    dry_run: dryRun,
    since,
    scans_read: (scans || []).length,
    restoration_jobs: restorationIds.length,
    visits: results,
    reminders,
  };
}

// ── The day-5 return visit ──────────────────────────────────────────────────

async function liveBookings(client: any, jobId: string) {
  const { data, error } = await client.from("job_assignments")
    .select(
      "id, job_id, user_id, status, role, is_ghost, scheduled_date, confirmation_status",
    )
    .eq("job_id", jobId);
  if (error) {
    throw new Error(
      `the job's bookings could not be read (${text(error.message)})`,
    );
  }
  return (data || []).filter(isLiveCrewBooking);
}

/**
 * WRITE. Book the trade who did the setup for the return visit on day 5, so it
 * is in their app all week. No work order (the quote's work order already
 * carries the return visit) and no text (the reminder comes the day before).
 * A trade already booked after the setup day is left alone.
 */
export async function bookReturnVisit(
  client: any,
  job: any,
  setupFinishedAt: string,
  bookVisit: NonNullable<RestorationVisitDeps["bookVisit"]>,
): Promise<Record<string, unknown>> {
  const setupDay = perthDayOf(setupFinishedAt);
  const { return_day } = returnVisitDays(setupFinishedAt);
  const bookings = await liveBookings(client, String(job.id));
  const trades = setupTrades(bookings, setupDay);
  if (!trades.length) {
    return {
      outcome: "no_trade",
      detail: "could not tell who did the setup; book the return visit by hand",
      return_day,
    };
  }
  const booked: Array<Record<string, unknown>> = [];
  for (const userId of trades) {
    const later = bookings.find((b: any) =>
      text(b.user_id) === userId &&
      text(b.scheduled_date).slice(0, 10) > setupDay
    );
    if (later) {
      booked.push({
        user_id: userId,
        outcome: "already_booked",
        date: text(later.scheduled_date).slice(0, 10),
      });
      continue;
    }
    const result = await bookVisit({
      job_id: job.id,
      user_id: userId,
      visit: "pickup",
      date: return_day,
      work_order: false,
      notify: false,
      notes: RETURN_VISIT_NOTES,
    });
    booked.push({
      user_id: userId,
      outcome: result?.ok === false ? "refused" : "booked",
      date: return_day,
      detail: result?.error || null,
    });
  }
  return { outcome: "done", return_day, trades: booked };
}

/**
 * WRITE (live). The day before the return visit, text the trade who did the
 * setup. Once per setup visit (restoration_visit_reminders). Skipped when the
 * check-up or pick-up is already in. No trade found: the owner is told.
 */
export async function runReturnVisitReminders(
  client: any,
  now: string,
  dryRun: boolean,
  deps: RestorationVisitDeps,
): Promise<Array<Record<string, unknown>>> {
  const since = new Date(Date.parse(now) - 8 * 86400_000).toISOString();
  const { data: setups, error } = await client.from("restoration_visit_notices")
    .select("job_id, stage, visit_ref, finished_at, status")
    .eq("stage", "setup").gte("finished_at", since);
  if (error) return [{ outcome: "unreadable", detail: text(error.message) }];
  const due = (setups || []).filter((n: any) =>
    text(n.status) !== "claimed" && returnReminderDue(text(n.finished_at), now)
  );
  if (!due.length) return [];
  const jobIds: string[] = [
    ...new Set<string>(due.map((n: any) => String(n.job_id))),
  ];
  const [{ data: jobs }, { data: sent }] = await Promise.all([
    client.from("jobs").select(JOB_COLUMNS).in("id", jobIds),
    client.from("restoration_visit_reminders").select("job_id, setup_ref").in(
      "job_id",
      jobIds,
    ),
  ]);
  const jobsById = new Map<string, any>(
    (jobs || []).map((j: any) => [String(j.id), j]),
  );
  const already = new Set(
    (sent || []).map((r: any) => `${r.job_id}|${r.setup_ref}`),
  );
  const scans = await readScanVisits(client, jobIds).catch(() => new Map());
  const out: Array<Record<string, unknown>> = [];
  const today = perthDayOf(now);
  for (const n of due) {
    const job = jobsById.get(String(n.job_id));
    if (!job || already.has(`${n.job_id}|${n.visit_ref}`)) continue;
    if (DEAD_STATUSES.has(text(job.status).toLowerCase())) continue;
    const setupAt = text(n.finished_at);
    const { return_day } = returnVisitDays(setupAt);
    const base = {
      job_number: job.job_number || null,
      setup_ref: n.visit_ref,
      return_day,
    };
    const laterVisit = (scans.get(String(job.id)) || []).find((v: SeenVisit) =>
      (v.stage === "checkup" || v.stage === "final") &&
      Date.parse(v.finished_at) > Date.parse(setupAt)
    );
    let trades: string[] = [];
    let problem: string | null = null;
    try {
      trades = setupTrades(
        await liveBookings(client, String(job.id)),
        perthDayOf(setupAt),
      );
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    const phones = new Map<string, string>();
    if (trades.length) {
      const { data: users } = await client.from("users").select(
        "id, name, phone",
      ).in("id", trades);
      for (const u of users || []) {
        if (text(u.phone)) phones.set(String(u.id), text(u.phone));
      }
    }
    const message = returnVisitReminderText(job, return_day, today);
    if (dryRun) {
      out.push({
        ...base,
        outcome: laterVisit
          ? "would_skip_visit_in"
          : trades.length
          ? "would_send"
          : "would_tell_owner",
        trades,
        message,
      });
      continue;
    }
    const { error: claimError } = await client.from(
      "restoration_visit_reminders",
    ).insert({
      job_id: job.id,
      setup_ref: n.visit_ref,
      return_day,
      status: "claimed",
      message,
    });
    if (claimError) {
      out.push({
        ...base,
        outcome: (claimError as any).code === "23505"
          ? "already_claimed"
          : "claim_failed",
      });
      continue;
    }
    let status = "sent";
    const sentTo: Array<Record<string, unknown>> = [];
    if (laterVisit) {
      status = "skipped_visit_in";
    } else if (!trades.length || ![...phones.keys()].length) {
      status = "no_trade";
      const owner = (await restorationVisitRecipients(client))[0];
      const ownerText = `Restoration: could not tell who did the setup on ${
        job.job_number || "a job"
      }${
        problem ? ` (${problem})` : ""
      }, or they have no phone. Remind them: day-5 readings and pick-up ${return_day}.`;
      if (owner?.phone) {
        await deps.sendSms(owner.phone, ownerText, String(job.id)).catch(() =>
          null
        );
      }
    } else {
      const send = deps.sendTradeSms || deps.sendSms;
      let any = false;
      for (const [userId, phone] of phones) {
        const r = await send(phone, message, String(job.id)).catch((e) => ({
          accepted: false,
          detail: String(e),
        }));
        any = any || r.accepted;
        sentTo.push({
          user_id: userId,
          accepted: r.accepted,
          detail: r.detail,
        });
      }
      status = any ? "sent" : "failed";
    }
    await client.from("restoration_visit_reminders").update({
      status,
      detail: { sent_to: sentTo, trades },
    })
      .eq("job_id", job.id).eq("setup_ref", n.visit_ref);
    if (status === "sent") {
      try {
        await client.from("job_events").insert({
          job_id: job.id,
          event_type: RESTORATION_RETURN_REMINDER_EVENT,
          detail_json: { return_day, trades, setup_ref: n.visit_ref },
        });
      } catch (e) {
        console.error(
          `[restoration] reminder event not written for ${job.id}:`,
          e,
        );
      }
    }
    out.push({ ...base, outcome: status, sent_to: sentTo });
  }
  return out;
}

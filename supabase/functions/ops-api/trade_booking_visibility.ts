// deno-lint-ignore-file no-explicit-any
// Which bookings a trade sees in the Trade app, and the office check that
// finds a trade who has a work order but cannot see the job (owner,
// 10 Dec 2026: "everything visible to the trade").
//
// The personal My Jobs lane hides a booking whose confirmation_status is
// 'tentative': for fencing and patio that is the office's pencilled plan,
// which the crew must not see yet. Restoration is different. Intake puts the
// crew on a restoration job as an undated tentative row on purpose
// (restoration_intake_inspection, index.ts), and only the trade's own
// book_restoration_visit used to confirm it, so a new restoration job, or one
// dated by the office, never reached the trade. On a restoration job every
// live crew row is the trade's to see, tentative or not.
//
// Pure. Read by ops-api myJobs, the office action trade_visibility_check and
// the daily digest (which imports this file).

import { canonicalSesFamilyFromCard } from "./ses_family_matrix.ts";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

/** Pure. Same rule as isRestorationCard (restoration_workflow_store.ts), without its imports. */
export function bookingJobIsRestoration(job: any): boolean {
  const type = text(job?.type).toLowerCase();
  if (type !== "makesafe" && type !== "insurance") return false;
  const metadata = record(job?.metadata);
  return canonicalSesFamilyFromCard({
    makesafe_job_family: metadata.makesafe_job_family,
    insurance_job_type: metadata.insurance_job_type,
  }) === "restoration";
}

/**
 * Pure. Does the trade see this booking of their own in My Jobs? Everything
 * but a tentative row, and on a restoration job a tentative row too. `job`
 * defaults to the row's embedded `jobs`.
 */
export function tradeSeesOwnBooking(row: any, job: any = row?.jobs): boolean {
  if (text(row?.confirmation_status).toLowerCase() !== "tentative") return true;
  return bookingJobIsRestoration(job);
}

/** Pure. A live, real crew row: not cancelled, not a ghost watcher, not an observer, has a person. */
export function isLiveCrewBooking(row: any): boolean {
  if (!row) return false;
  if (text(row.status).toLowerCase() === "cancelled") return false;
  if (row.is_ghost === true) return false;
  if (text(row.role).toLowerCase() === "observer") return false;
  return Boolean(text(row.user_id));
}

/** Job statuses where nobody needs to see the work any more. */
export const VISIBILITY_CLOSED_JOB_STATUSES = new Set([
  "complete",
  "completed",
  "invoiced",
  "paid",
  "closed",
  "cancelled",
  "lost",
  "archived",
  "void",
  "voided",
  "duplicate",
  "draft",
]);

export type TradeVisibilityProblem = "no_booking" | "hidden_booking" | "needs_date";

export interface TradeVisibilityGap {
  job_id: string;
  job_number: string | null;
  user_id: string;
  trade_name: string | null;
  wo_numbers: string[];
  problem: TradeVisibilityProblem;
  line: string;
}

/** Days a restoration work order may wait for its visit date before the check names it. */
export const NEEDS_DATE_GRACE_DAYS = 2;

function dayOf(value: unknown): string {
  return text(value).slice(0, 10);
}

function daysBetween(fromDay: string, toDay: string): number {
  const a = Date.parse(fromDay + "T00:00:00Z");
  const b = Date.parse(toDay + "T00:00:00Z");
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * Pure. Every approved work order named for a trade on an open job, checked
 * against that trade's bookings on the job:
 *  - no_booking: no live booking at all, so the job is not in their app;
 *  - hidden_booking: only tentative bookings on a job that is not
 *    restoration, so My Jobs hides them;
 *  - needs_date: a restoration job where every booking is still undated
 *    more than NEEDS_DATE_GRACE_DAYS after the work order was made.
 * One gap per job and trade. Words only, never an amount.
 */
export function findTradeVisibilityGaps(input: {
  workOrders: any[];
  assignments: any[];
  jobs: any[];
  users: any[];
  today: string;
}): TradeVisibilityGap[] {
  const jobsById = new Map<string, any>();
  for (const job of input.jobs || []) if (job?.id) jobsById.set(String(job.id), job);
  const namesById = new Map<string, string | null>();
  for (const user of input.users || []) if (user?.id) namesById.set(String(user.id), text(user.name) || null);

  const groups = new Map<string, { jobId: string; userId: string; wos: any[] }>();
  for (const wo of input.workOrders || []) {
    if (text(wo?.status).toLowerCase() !== "approved") continue;
    const userId = text(wo?.assigned_user_id);
    const jobId = text(wo?.job_id);
    if (!userId || !jobId) continue;
    const job = jobsById.get(jobId);
    if (!job || job.archived === true) continue;
    if (VISIBILITY_CLOSED_JOB_STATUSES.has(text(job.status).toLowerCase())) continue;
    const key = `${jobId}:${userId}`;
    const group = groups.get(key) || { jobId, userId, wos: [] };
    group.wos.push(wo);
    groups.set(key, group);
  }

  const gaps: TradeVisibilityGap[] = [];
  for (const group of groups.values()) {
    const job = jobsById.get(group.jobId);
    const restoration = bookingJobIsRestoration(job);
    const rows = (input.assignments || []).filter((row: any) =>
      text(row?.job_id) === group.jobId && text(row?.user_id) === group.userId && isLiveCrewBooking(row)
    );
    const seen = rows.filter((row: any) => tradeSeesOwnBooking(row, job));
    const name = namesById.get(group.userId) ?? null;
    const who = name || "The trade";
    const jobLabel = text(job?.job_number) || "this job";
    const woNumbers = group.wos.map((wo: any) => text(wo.wo_number)).filter(Boolean).sort();
    let problem: TradeVisibilityProblem | null = null;
    let line = "";
    if (!rows.length) {
      problem = "no_booking";
      line = `${who} has a work order on ${jobLabel} but no booking, so the job is not in their app. Book the visit.`;
    } else if (!seen.length) {
      problem = "hidden_booking";
      line = `${who}'s booking on ${jobLabel} is still pencilled in (tentative), so their app hides it. Confirm the booking.`;
    } else if (restoration && seen.every((row: any) => !text(row.scheduled_date))) {
      const oldest = group.wos.map((wo: any) => dayOf(wo.created_at)).filter(Boolean).sort()[0] || input.today;
      if (daysBetween(oldest, input.today) > NEEDS_DATE_GRACE_DAYS) {
        problem = "needs_date";
        line = `${who} has the work order on ${jobLabel} but no visit date yet. Book the date.`;
      }
    }
    if (!problem) continue;
    gaps.push({
      job_id: group.jobId,
      job_number: text(job?.job_number) || null,
      user_id: group.userId,
      trade_name: name,
      wo_numbers: woNumbers,
      problem,
      line,
    });
  }
  const rank: Record<TradeVisibilityProblem, number> = { no_booking: 0, hidden_booking: 1, needs_date: 2 };
  return gaps.sort((a, b) =>
    rank[a.problem] - rank[b.problem] ||
    text(a.job_number).localeCompare(text(b.job_number)) ||
    text(a.trade_name).localeCompare(text(b.trade_name))
  );
}

/**
 * READ. Load what findTradeVisibilityGaps needs: approved work orders named
 * for a trade, their jobs, the bookings on those jobs and the trades' names.
 * A failed read throws: an empty answer must mean nothing is wrong.
 */
export async function readTradeVisibilityGaps(
  client: any,
  opts: { today: string; orgId?: string | null },
): Promise<TradeVisibilityGap[]> {
  const workOrders: any[] = [];
  for (let from = 0;; from += 1000) {
    let query = client.from("work_orders")
      .select("id, job_id, wo_number, status, assigned_user_id, created_at, org_id")
      .eq("status", "approved")
      .not("assigned_user_id", "is", null)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (opts.orgId) query = query.eq("org_id", opts.orgId);
    const { data, error } = await query;
    if (error) throw new Error("Work orders could not be read: " + error.message);
    workOrders.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const jobIds = [...new Set(workOrders.map((wo) => text(wo.job_id)).filter(Boolean))];
  const userIds = [...new Set(workOrders.map((wo) => text(wo.assigned_user_id)).filter(Boolean))];
  const jobs: any[] = [];
  const assignments: any[] = [];
  for (let i = 0; i < jobIds.length; i += 25) {
    const chunk = jobIds.slice(i, i + 25);
    const [jobRes, rowRes] = await Promise.all([
      client.from("jobs").select("id, job_number, type, status, archived, metadata").in("id", chunk),
      client.from("job_assignments")
        .select("id, job_id, user_id, status, role, is_ghost, confirmation_status, scheduled_date")
        .in("job_id", chunk),
    ]);
    if (jobRes.error) throw new Error("Jobs could not be read: " + jobRes.error.message);
    if (rowRes.error) throw new Error("Bookings could not be read: " + rowRes.error.message);
    jobs.push(...(jobRes.data || []));
    assignments.push(...(rowRes.data || []));
  }
  let users: any[] = [];
  if (userIds.length) {
    const { data, error } = await client.from("users").select("id, name").in("id", userIds);
    if (error) throw new Error("Trades could not be read: " + error.message);
    users = data || [];
  }
  return findTradeVisibilityGaps({ workOrders, assignments, jobs, users, today: opts.today });
}

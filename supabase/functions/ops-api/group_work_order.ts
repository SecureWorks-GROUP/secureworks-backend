import { bookingGrantsContactAccess } from './trade_self_add.ts';
// Group work orders (owner, confirmed 21 Oct 2026).
//
// The pot is the sealed agreed_labour_ex on the job's work order. A
// participating trade who has submitted their own hours may see that total
// and their own share, and nothing about anyone else. That read is the one
// exception to "trades cannot read agreed_labour_ex". A non-participant
// still cannot.
//
// A job is paid either as a normal work-order / hours claim or as this
// split, never both. Share lines are quantity 1 at the share, with
// source_work_order_id left null.
//
// Freeze is an explicit step (freeze_group_work_order_split) after every
// participant has hours on a day they are assigned and a counting client
// sign-off exists. A share read never freezes and never calls
// project_group_work_order_split. project_group_work_order_split quotes and
// stores nothing. A non-draft share line freezes in the same statement
// when the marker is still null, so a failed insert rolls the marker back.
// A draft stores the line and does not freeze or hold the share.
// group_work_order_write_split is the only writer and must match
// allocatePotCents and entryPointsMicro. A person who joins after the
// marker is refused. The office unfreeze removes only the share line and
// recalculates that invoice. It refuses while a submit or Xero push is in
// flight, from pending_acknowledgment onward, or when any Xero id or push
// stamp is set. Draft and queried can still be stripped.
//
// DEFAULT, owner to confirm: break minutes come off finish minus start,
// the same formula as trade invoice time entries. This module does not
// invent a second hours rule; it calls resolveTradeInvoiceTimeEntry.
//
// Nothing here sends a text, an email or a review request.

import { recordWorkOrderPeopleChange } from "./work_order_amount_change.ts";
import { clientSignoffForm, hasOfficeClientConfirmation, validSignoffDay, SIGNED_CLIENT_COPY_COLUMNS } from "./client_signoff_form_data.ts";
import { GOOGLE_REVIEW_URL as SEEDED_GOOGLE_REVIEW_URL } from "../_shared/google_review_link.ts";
import { signatureDataUrl } from "../_shared/signature_image.ts";
import { readGroupClaimFlow, confirmGroupWorkOrderHours, readGroupClaim } from "./group_claim.ts";
import { readSwitch } from "../_shared/switch_cache.ts";
import { calculateTradeInvoiceMoney, TRADE_INVOICE_EMPLOYER_SUPER_BASIS, TRADE_INVOICE_INCLUSIVE_SUPER_BASIS, TRADE_INVOICE_WORKER_WITHHOLD_RATE, type TradeInvoiceSuperBasis } from "./trade_invoice_money.ts";
import { readTradePayRule, tradePayBasisFor } from "./trade_pay_rule.ts";
import { resolveTradeInvoiceTimeEntry } from "./trade_invoice_time_entry.ts";

export const GROUP_WORK_ORDER_FLAG = "group_work_order_v1";
export const GROUP_CLAIM_FLOW_FLAG = "group_claim_flow_v1";

export const GROUP_WORK_ORDER_CLIENT_LINK_FLAG =
  "group_work_order_client_link_send_v1";

/** Line type written on a share. Not a time type and not a work-order lock type. */
export const GROUP_SHARE_LINE_TYPE = "group share";

/**
 * Invoice statuses that hold nothing for the never-both fence.
 * draft and ops-reject are that list. failed is not a real
 * trade_invoices status, so it is not here. The database duplicate-share
 * rule releases the same two statuses and stays its own check: a draft
 * does not freeze and does not hold the share. A non-draft line other
 * than ops-reject does.
 */
// Owner, 30 Oct 2026: new groups pay full 12% super inside each share,
// until the one super rule applies (GROUP_PAY_BASIS_INCLUSIVE below).
export const GROUP_PAY_BASIS_EMPLOYER_SUPER = "all_in_12_v2";
// P1-13.4 (owner, 17 Nov 2026, one super rule): a group opened while the pay
// rule applies is written on this basis. Each person's invoice line is their
// share; the fund gets 12/112 of it and the person the rest
// (group_work_order_pay_for_basis, 20261117171901). An existing group keeps
// the basis it was opened with.
export const GROUP_PAY_BASIS_INCLUSIVE = "inclusive_12_112_v1";
const ALL_IN_BASES = ["all_in_12_6_v1", GROUP_PAY_BASIS_EMPLOYER_SUPER, GROUP_PAY_BASIS_INCLUSIVE];
function isAllInBasis(basis: unknown): boolean {
  return ALL_IN_BASES.includes(String(basis || ""));
}

/** The invoice super basis a group's share invoice is priced on; null is the ordinary split. */
function groupShareInvoiceBasis(groupBasis: unknown): TradeInvoiceSuperBasis | null {
  if (groupBasis === GROUP_PAY_BASIS_EMPLOYER_SUPER) return TRADE_INVOICE_EMPLOYER_SUPER_BASIS;
  if (groupBasis === GROUP_PAY_BASIS_INCLUSIVE) return TRADE_INVOICE_INCLUSIVE_SUPER_BASIS;
  return null;
}

/** Today's date in Perth (UTC+8, no daylight saving). */
export function perthToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

export const GROUP_PAY_RULE_UNREADABLE_WORDS =
  "Could not check the pay rule. The group was not opened. Try again in a minute.";

/**
 * The basis a NEW group is written on (P1-13.4): inclusive while the one
 * super rule applies to today in Perth (trade_pay_rule.ts decides), else the
 * full employer-super basis, as before. Read only on the insert path, so a
 * join or a re-open never reads it. Unreadable: 503 pay_rule_unreadable and
 * no group, because a group opened on the wrong basis pays every share wrongly.
 */
export async function groupPayBasisForNewGroup(client: any, now: Date = new Date()): Promise<string> {
  const read = await readTradePayRule(client);
  if (!read.ok) {
    throw new GroupWorkOrderError("pay_rule_unreadable", GROUP_PAY_RULE_UNREADABLE_WORDS, 503);
  }
  return tradePayBasisFor(read, perthToday(now)) === TRADE_INVOICE_INCLUSIVE_SUPER_BASIS
    ? GROUP_PAY_BASIS_INCLUSIVE
    : GROUP_PAY_BASIS_EMPLOYER_SUPER;
}

export const CLIENT_SIGNOFF_SWITCH = "trade_invoice_requires_client_signoff_v1";

/**
 * P1-13.4: whether the group screens wait on a customer signature. The
 * database gate (group_client_signoff_gate_passes, 20261118082253) reads the
 * same switch: off or missing gates nothing. A read that fails keeps main's
 * answer (wait for the signature): the screen is never told less than the
 * database will enforce.
 */
async function groupSignoffSwitchOn(client: any): Promise<boolean> {
  try {
    // feature_flags_flag_name_key
    const { data, error } = await client.from("feature_flags").select("enabled")
      .eq("flag_name", CLIENT_SIGNOFF_SWITCH).limit(1);
    if (error) return true;
    return (Array.isArray(data) ? data[0] : data)?.enabled === true;
  } catch {
    return true;
  }
}

export const GROUP_FENCE_RELEASED_INVOICE_STATUSES = [
  "draft",
  "ops-reject",
] as const;

export const OFFICE_FEEDBACK_NOTICE =
  "These ratings go to the office. They are not viewed by the installers.";

export const FEEDBACK_DIMENSIONS = [
  "sales_process",
  "communication",
  "cleanliness",
  "punctuality",
  "crew",
] as const;

export type FeedbackDimension = typeof FEEDBACK_DIMENSIONS[number];

/** Keys a participating trade's my-share response is allowed to carry. */
export const PARTICIPANT_SHARE_KEYS = [
  "pot_total",
  "my_share",
  "needs_hours",
  "client_signed",
  "group_id",
  "awaiting",
  "group_share_office_review_required",
] as const;

/** What my-share is waiting on. A trade is not told another person's name. */
export type GroupAwaiting =
  | "needs_hours"
  | "awaiting_signoff"
  | "awaiting_others"
  | "awaiting_rate"
  | "awaiting_crew_approval"
  | "ready"
  | "frozen";

const STAFF_ROLES = new Set(["admin", "owner", "ops_manager"]);
// DEFAULT, owner to confirm: on a group job every other line is pay,
// including Other (live Other lines are labour) and a type this list has
// not named. Commission stays in WORK_ORDER_LOCK_LINE_TYPES, a different
// lock, and outside this fence. Keys are lower case with "_" and spaces
// removed, matching group_work_order_line_is_normal_pay.
const NOT_PAY_KEYS = new Set([
  "reimbursement",
  "groupshare",
  "commission",
  "travel",
  "materials",
  "equipment",
  "adjustment",
  "finalpayoutdeduction",
]);

export class GroupWorkOrderError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status = 422) {
    super(message);
    this.name = "GroupWorkOrderError";
    this.code = code;
    this.status = status;
  }
}

export type GroupCaller = {
  userId: string;
  orgId: string | null;
  role: string;
  isStaff: boolean;
};

type SharePerson = { userId: string; pointsMicro: bigint };

export function moneyToCents(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

export function centsToMoney(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/**
 * Floor each share to a cent, then give leftover cents to the largest
 * remainders. Equal remainders go to the smaller user id first.
 * The shares sum to potCents exactly.
 */
export function allocatePotCents(
  potCents: number,
  people: readonly SharePerson[],
): { userId: string; shareCents: number }[] {
  if (!Number.isInteger(potCents) || potCents <= 0) {
    throw new GroupWorkOrderError(
      "group_pot_missing",
      "This job's work order has no agreed labour price to split.",
    );
  }
  const eligible = people.filter((person) => person.pointsMicro > 0n);
  if (eligible.length === 0) {
    throw new GroupWorkOrderError(
      "group_share_hours_missing",
      "Nobody on this group has hours with a rate yet, so there is nothing to split.",
    );
  }
  const total = eligible.reduce((sum, person) => sum + person.pointsMicro, 0n);
  const pot = BigInt(potCents);
  const rows = eligible.map((person) => {
    const raw = pot * person.pointsMicro;
    return {
      userId: person.userId,
      floor: raw / total,
      remainder: raw % total,
    };
  });
  const floored = rows.reduce((sum, row) => sum + Number(row.floor), 0);
  const leftover = potCents - floored;
  if (leftover < 0 || leftover >= rows.length) {
    throw new GroupWorkOrderError(
      "group_share_rounding_failed",
      "The share split could not be rounded to the pot.",
      500,
    );
  }
  rows.sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });
  const extra = new Map<string, number>();
  for (let i = 0; i < leftover; i++) {
    extra.set(rows[i].userId, (extra.get(rows[i].userId) || 0) + 1);
  }
  return rows
    .map((row) => ({
      userId: row.userId,
      shareCents: Number(row.floor) + (extra.get(row.userId) || 0),
    }))
    .sort((a, b) => (a.userId < b.userId ? -1 : 1));
}

export function entryPointsMicro(rateEx: number, hours: number): bigint {
  const rateCents = BigInt(Math.round(rateEx * 100));
  const hourHundredths = BigInt(Math.round(hours * 100));
  if (rateCents <= 0n || hourHundredths <= 0n) return 0n;
  return rateCents * hourHundredths;
}

export function pointsDollars(pointsMicro: bigint): number {
  return Number((Number(pointsMicro) / 10000).toFixed(4));
}

/** Rate in force on a calendar day. Latest effective_from wins. */
export function rateOnDay(
  rates: readonly {
    hourly_rate: unknown;
    effective_from?: string | null;
    effective_to?: string | null;
  }[],
  workDate: string,
): number | null {
  const matching = rates.filter((rate) => {
    const from = String(rate.effective_from || "");
    const to = rate.effective_to ? String(rate.effective_to) : null;
    if (from && from > workDate) return false;
    if (to && to < workDate) return false;
    return Number(rate.hourly_rate) > 0;
  });
  matching.sort((a, b) =>
    String(a.effective_from || "") < String(b.effective_from || "") ? 1 : -1
  );
  if (matching.length === 0) return null;
  return Number(matching[0].hourly_rate);
}

export function callerIsStaff(role: unknown): boolean {
  return STAFF_ROLES.has(String(role || "").toLowerCase());
}

export function participantShareResponse(input: {
  groupId: string;
  clientSigned: boolean;
  ownHours: number;
  potEx: number | null;
  myShareEx: number | null;
  awaiting: GroupAwaiting;
}): Record<string, unknown> {
  const response: Record<string, unknown> = {
    pot_total: input.awaiting === "needs_hours" ? null : input.potEx,
    my_share: input.awaiting === "frozen" ? input.myShareEx : null,
    needs_hours: input.awaiting === "needs_hours",
    client_signed: input.clientSigned,
    group_id: input.groupId,
    awaiting: input.awaiting,
    group_share_office_review_required: true,
  };
  return response;
}

export function participantShareResponseIsClosed(
  response: Record<string, unknown>,
): boolean {
  const keys = Object.keys(response).sort();
  const allowed = [...PARTICIPANT_SHARE_KEYS].sort();
  return keys.length === allowed.length &&
    keys.every((key, index) => key === allowed[index]);
}

/**
 * Rows a trade may see. Staff see every row. A trade sees only their own,
 * so another job's pot and another person's share never leave the server.
 */
export function visibleShareRows<T extends { user_id: string }>(
  callerId: string,
  isStaff: boolean,
  rows: readonly T[],
): T[] {
  if (isStaff) return [...rows];
  return rows.filter((row) => row.user_id === callerId);
}

export type FenceLine = {
  job_id?: string | null;
  line_type?: string | null;
  type?: string | null;
  source_work_order_id?: string | null;
  group_share_id?: string | null;
  total_hours?: number | null;
  hourly_rate?: number | null;
  user_id?: string | null;
  description?: string | null;
};

export function fenceLineType(line: FenceLine): string {
  const named = line.line_type || line.type;
  if (named) {
    return String(named).toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ")
      .trim();
  }
  if (line.hourly_rate != null && line.total_hours != null) return "labour";
  return "";
}

export function isGroupShareLine(line: FenceLine): boolean {
  if (line.group_share_id) return true;
  return fenceLineType(line) === GROUP_SHARE_LINE_TYPE;
}

export function isGroupShareInvoiceItem(
  item: {
    type?: unknown;
    line_type?: unknown;
  } | null,
): boolean {
  if (!item) return false;
  const raw = String(item.type || item.line_type || "").toLowerCase().replace(
    /_/g,
    " ",
  ).replace(/\s+/g, " ").trim();
  return raw === GROUP_SHARE_LINE_TYPE;
}

/**
 * WO-6 (20261102120000): a flat office milestone fee (Nithin's "Council
 * Approval" and "Materials Ordered" lines) billed as labour. It is not install
 * labour and is not paid from the work order's labour, so it never blocks a
 * group and a group never blocks it. Mirror of
 * public.group_work_order_line_is_office_fee.
 */
export function isOfficeFeeLine(line: FenceLine): boolean {
  if (fenceLineType(line) !== "labour") return false;
  return /^\s*(council\s+approval|materials\s+ordered)\b/i.test(
    String(line.description || ""),
  );
}

export function isNormalWorkOrderPayLine(line: FenceLine): boolean {
  if (isGroupShareLine(line)) return false;
  if (isOfficeFeeLine(line)) return false;
  const key = fenceLineType(line).replace(/ /g, "");
  return !NOT_PAY_KEYS.has(key);
}

/**
 * Ordinary hours pay: normal pay that is not a work-order claim. Owner, 6 Nov
 * 2026: it no longer blocks a group; its payee is left out of the split and
 * the pot is reduced by what they were paid. Mirror of
 * public.group_work_order_line_is_paid_hours (20261106160000).
 */
export function isPaidHoursLine(line: FenceLine): boolean {
  if (!isNormalWorkOrderPayLine(line)) return false;
  if (line.source_work_order_id) return false;
  return fenceLineType(line).replace(/ /g, "") !== "workorder";
}

/**
 * The hours reached Xero as a live bill: not ops-reject, a Xero bill id, and
 * our copy of the bill reads AUTHORISED or PAID. A draft, a pending claim, a
 * bill not confirmed yet, or a voided or deleted bill is not paid. Mirror of
 * public.group_work_order_invoice_billed (20261106160000).
 */
export function isBilledHoursInvoice(invoice: Record<string, unknown> | null | undefined): boolean {
  if (!invoice || String(invoice.status || "") === "ops-reject") return false;
  if (!String(invoice.xero_bill_id || "").trim()) return false;
  return ["AUTHORISED", "PAID"].includes(String(invoice.xero_bill_status || "").trim().toUpperCase());
}

/** One hours claim on a job that is not ops-reject and not billed yet. */
export type UnresolvedHoursClaim = {
  userId: string;
  invoiceId: string;
  status: string;
  weekStart: string | null;
};

/** Hours claims on a job: who was paid (billed) and how much gross, and who
 * holds a claim that is not ops-reject and not billed yet. */
export async function readHoursPayOnJob(
  client: any,
  jobId: string,
): Promise<{ paid: Map<string, number>; unresolved: Set<string>; claims: UnresolvedHoursClaim[] }> {
  const lines = (await rowsOf(
    client.from("trade_invoice_lines").select(
      "job_id, line_type, description, group_share_id, source_work_order_id, trade_invoice_id, line_total_ex",
    ).eq("job_id", jobId),
    "load hours already paid on the job",
  )).filter((line) => isPaidHoursLine(line));
  const invoiceIds = [...new Set(lines.map((line) => String(line.trade_invoice_id || "")).filter(Boolean))];
  const invoices = invoiceIds.length === 0 ? [] : await rowsOf(
    client.from("trade_invoices").select("id, status, user_id, week_start, xero_bill_id, xero_bill_status").in("id", invoiceIds),
    "load the invoices paid on the job",
  );
  const paid = new Map<string, number>();
  const unresolved = new Set<string>();
  const claims: UnresolvedHoursClaim[] = [];
  for (const line of lines) {
    const invoice = invoices.find((row) => String(row.id) === String(line.trade_invoice_id));
    if (!invoice || String(invoice.status || "") === "ops-reject") continue;
    const userId = String(invoice.user_id || "");
    if (!isBilledHoursInvoice(invoice)) {
      unresolved.add(userId);
      if (!claims.some((claim) => claim.invoiceId === String(invoice.id))) {
        claims.push({
          userId,
          invoiceId: String(invoice.id),
          status: String(invoice.status || ""),
          weekStart: invoice.week_start ? String(invoice.week_start).slice(0, 10) : null,
        });
      }
      continue;
    }
    if (!userId) continue;
    paid.set(userId, (paid.get(userId) || 0) + Number(line.line_total_ex || 0));
  }
  return { paid, unresolved, claims };
}

/** Who was paid by the hour on a job (billed in Xero), and how much gross. */
export async function readHoursPaidOnJob(client: any, jobId: string): Promise<Map<string, number>> {
  return (await readHoursPayOnJob(client, jobId)).paid;
}

async function namesOf(client: any, ids: readonly string[]): Promise<string[]> {
  const real = ids.filter(Boolean);
  const people = real.length ? await rowsOf(
    client.from("users").select("id, name").in("id", real),
    "load crew names",
  ) : [];
  return [...ids].map((id) =>
    String(people.find((row) => String(row.id) === id)?.name || "").trim() || "A crew member"
  );
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December",
];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Monday 2 November" for a YYYY-MM-DD week start; null when unreadable. */
export function weekStartWords(day: string | null | undefined): string | null {
  const text = String(day || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const at = new Date(text + "T00:00:00Z");
  if (Number.isNaN(at.getTime())) return null;
  return `${WEEKDAYS[at.getUTCDay()]} ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`;
}

function andList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] || "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** "for the week starting Monday 2 November", or "" for an invoice with no week. */
function draftWeeks(claims: readonly UnresolvedHoursClaim[]): string {
  const weeks = [...new Set(claims.map((claim) => claim.weekStart).filter(Boolean) as string[])].sort()
    .map((day) => weekStartWords(day)).filter(Boolean) as string[];
  if (!weeks.length) return "";
  return weeks.length === 1 ? ` for the week starting ${weeks[0]}` : ` for the weeks starting ${andList(weeks)}`;
}

/**
 * A plain refusal naming whose hours claim is not billed yet. A saved draft
 * (never submitted) is named as a draft with its week and how to clear it,
 * and the caller's own draft is spoken to them. A draft still blocks: a
 * submit path writes its invoice as a draft before it goes live, so a draft
 * cannot be told apart from a claim being submitted at that moment.
 */
export async function unresolvedHoursClaimMessage(
  client: any,
  claims: readonly UnresolvedHoursClaim[],
  what: "open" | "freeze",
  callerUserId: string | null = null,
): Promise<string> {
  const outcome = what === "open" ? "be created" : "be finalised";
  const byUser = new Map<string, UnresolvedHoursClaim[]>();
  for (const claim of claims) byUser.set(claim.userId, [...(byUser.get(claim.userId) || []), claim]);
  const submitted: string[] = [];
  const draftOnly: string[] = [];
  for (const [userId, own] of byUser) {
    (own.every((claim) => claim.status === "draft") ? draftOnly : submitted).push(userId);
  }
  const sentences: string[] = [];
  if (submitted.length) {
    const names = (await namesOf(client, submitted)).sort();
    const has = names.length === 1 ? "has an hours invoice" : "have hours invoices";
    const it = names.length === 1 ? "It" : "They";
    sentences.push(`${andList(names)} ${has} on this job that ${names.length === 1 ? "is" : "are"} not billed in Xero yet. ${it} must be withdrawn, or billed in Xero, before the group can ${outcome}.`);
  }
  const mine = callerUserId ? draftOnly.filter((userId) => userId === callerUserId) : [];
  const others = draftOnly.filter((userId) => !mine.includes(userId));
  if (mine.length) {
    sentences.push(`Your saved draft invoice${draftWeeks(byUser.get(mine[0])!)} has hours on this job. Open that invoice and take this job off it, then save it again, or delete the draft. Then the group can ${outcome}.`);
  }
  if (others.length) {
    const names = await namesOf(client, others);
    const people = others.map((userId, index) => ({ name: names[index], weeks: draftWeeks(byUser.get(userId)!) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const person of people) {
      sentences.push(`${person.name} has a saved draft invoice${person.weeks} with hours on this job. They need to take this job off it and save it again, or delete the draft, before the group can ${outcome}.`);
    }
  }
  return sentences.join(" ");
}

export async function readHoursPaidUserIds(client: any, jobId: string): Promise<Set<string>> {
  return new Set((await readHoursPaidOnJob(client, jobId)).keys());
}

const PAID_BY_HOURS_MESSAGE =
  "You were paid by the hour on this job, so its group pay is for the rest of the crew. Your paid days stay paid.";
// No group on the job yet: there is no group pay to speak of.
const PAID_BY_HOURS_NO_GROUP_MESSAGE =
  "You were paid by the hour on this job, so you are not on its crew group. Your paid days stay paid.";

const DID_NOT_WORK_MESSAGE =
  "You marked this job as not worked. No group hours or share for you. Ask the office to put you back if this was a mistake.";

export const REMOVED_BY_OFFICE_MESSAGE =
  "The office removed you from this group work order. Ask the office if you should be back on it.";

/**
 * Office removals of these people from these groups that still stand
 * (20261106170000). Only the office puts a removed person back, through
 * restore_group_work_order_participant, which ends the removal first.
 */
async function standingRemovals(
  client: any,
  groupIds: readonly string[],
  userIds: readonly string[],
  selfExcluded?: Set<string>,
): Promise<Set<string>> {
  const groups = [...new Set(groupIds.filter(Boolean))];
  const users = [...new Set(userIds.filter(Boolean))];
  if (!groups.length || !users.length) return new Set();
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < groups.length; offset += 100) {
    rows.push(...await rowsOf(
      client.from("group_work_order_crew_removals").select("group_id, user_id, removed_by")
        .in("group_id", groups.slice(offset, offset + 100)).in("user_id", users).is("restored_at", null),
      "check office removals from the group",
    ));
  }
  for (const row of rows) {
    if (row.removed_by === row.user_id) selfExcluded?.add(String(row.group_id));
  }
  return new Set(rows.map((row) => `${row.group_id}:${row.user_id}`));
}

async function assertNotRemovedByOffice(client: any, groupId: string, userId: string): Promise<void> {
  if ((await standingRemovals(client, [groupId], [userId])).size > 0) {
    throw new GroupWorkOrderError("group_member_removed_by_office", REMOVED_BY_OFFICE_MESSAGE, 409);
  }
}

export function findFenceProblem(
  submittingUserId: string,
  submitting: readonly FenceLine[],
  live: readonly FenceLine[],
): { code: string; message: string } | null {
  const jobIds = new Set<string>();
  for (const line of [...submitting, ...live]) {
    if (line.job_id) jobIds.add(String(line.job_id));
  }
  for (const jobId of jobIds) {
    const sub = submitting.filter((line) =>
      String(line.job_id || "") === jobId
    );
    const prior = live.filter((line) => String(line.job_id || "") === jobId);
    const subShare = sub.filter(isGroupShareLine);
    const subPay = sub.filter(isNormalWorkOrderPayLine);
    const priorShare = prior.filter(isGroupShareLine);
    const priorPay = prior.filter(isNormalWorkOrderPayLine);
    const priorMine = priorShare.filter((line) =>
      String(line.user_id || "") === submittingUserId
    );
    if (subShare.length > 1) {
      return {
        code: "group_share_duplicate_line",
        message:
          "This invoice has two group shares for the same job. Keep one.",
      };
    }
    if (subShare.length > 0 && subPay.length > 0) {
      return {
        code: "group_share_mixed_with_hours",
        message:
          "This job is on a group work order, so it cannot also be billed as hours or a normal work order on the same invoice.",
      };
    }
    if (subShare.length > 0 && priorPay.length > 0) {
      return {
        code: "group_share_blocked_by_work_order_claim",
        message:
          "This job already has a live work-order or hours claim, so a group share cannot be invoiced.",
      };
    }
    if (subPay.length > 0 && priorShare.length > 0) {
      return {
        code: "work_order_claim_blocked_by_group_share",
        message:
          "This job already has a live group share, so it cannot also be billed as hours or a normal work order.",
      };
    }
    if (subShare.length > 0 && priorMine.length > 0) {
      return {
        code: "group_share_already_invoiced",
        message: "Your share of this job is already on a live invoice.",
      };
    }
  }
  return null;
}

export function feedbackRatings(body: Record<string, unknown>): {
  ratings: Record<FeedbackDimension, number>;
  comments: Record<FeedbackDimension, string | null>;
} {
  const ratings = {} as Record<FeedbackDimension, number>;
  const comments = {} as Record<FeedbackDimension, string | null>;
  for (const dimension of FEEDBACK_DIMENSIONS) {
    const raw = body[dimension];
    const record = raw && typeof raw === "object"
      ? raw as Record<string, unknown>
      : { rating: raw };
    const rating = Number(record.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new GroupWorkOrderError(
        "group_feedback_rating_invalid",
        `Rate ${dimension.replace(/_/g, " ")} from 1 to 5.`,
      );
    }
    ratings[dimension] = rating;
    const comment = record.comment == null ? "" : String(record.comment).trim();
    comments[dimension] = comment ? comment.slice(0, 2000) : null;
  }
  return { ratings, comments };
}

export function promptGoogleReview(
  ratings: readonly number[],
  minimum: number,
): boolean {
  return ratings.length === FEEDBACK_DIMENSIONS.length &&
    ratings.every((rating) => rating >= minimum);
}

/**
 * DEFAULT, owner to confirm: break is subtracted, via the time-entry rule.
 * Start and finish stay required. The server computes the hours.
 */
export function groupHoursFromBody(
  body: Record<string, unknown>,
  today?: string,
) {
  const entry = resolveTradeInvoiceTimeEntry(body, {
    required: true,
    clientHours: body.hours,
    label: "group work order",
    today,
  });
  if (!entry) {
    throw new GroupWorkOrderError(
      "time_entry_required",
      "Enter the date you worked and your start and finish time.",
    );
  }
  return entry;
}

export function draftClientLinkMessage(input: {
  firstName?: string | null;
  site?: string | null;
  link?: string | null;
}): string {
  const first = String(input.firstName || "").trim() || "there";
  const site = String(input.site || "").trim() || "your job";
  const link = String(input.link || "").trim() || "{link}";
  return `Hi ${first}, your work at ${site} is finished. Please open this link to sign the job off and tell the office how it went. The installers do not see what you write. ${link} Thanks, Shaun`;
}

export function refuseClientLinkSend(body: { send?: unknown } | null): void {
  if (body?.send === true || body?.send === "true") {
    throw new GroupWorkOrderError(
      "client_message_disabled",
      "Sending the client sign-off link is switched off. Nothing was sent.",
      409,
    );
  }
}

export function newShareToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
}

const QUERY_FAULTS: {
  needle: string;
  code: string;
  message: string;
  status: number;
  keepDetail?: boolean;
}[] = [
  { needle: "group_not_on_job", code: "group_not_on_job", message: "You are not on this job's crew. Add yourself to the job first, or ask a crew mate or the office.", status: 409 },
  { needle: "group_person_not_a_trade", code: "group_person_not_a_trade", message: "Choose an active trade in your company.", status: 409 },
  { needle: "group_did_not_work", code: "group_did_not_work", message: DID_NOT_WORK_MESSAGE, status: 409 },
  { needle: "group_has_hours", code: "group_has_hours", message: "You have hours on this job. Remove them first, or ask the office.", status: 409 },
  { needle: "group_claim_disabled", code: "group_claim_disabled", message: "Group claims are switched off.", status: 409 },
  { needle: "group_office_hours_disputed", code: "group_office_hours_disputed", message: "A crew member disputes the hours the office entered for them. The office must enter them again before the split can be frozen or invoiced.", status: 409 },
  { needle: "group_member_removed_by_office", code: "group_member_removed_by_office", message: REMOVED_BY_OFFICE_MESSAGE, status: 409 },

  {
    needle: "group_removal_not_found",
    code: "group_removal_not_found",
    message: "That person was not removed from this group, so there is nothing to undo.",
    status: 404,
  },
  {
    needle: "group_pot_used_by_hours_pay",
    code: "group_pot_used_by_hours_pay",
    message:
      "The hours already paid on this job use up the whole work-order amount, so there is nothing left to split. The office needs to check the work order.",
    status: 409,
  },
  {
    // 20261119090500: an inclusive group on a job where hourly pay was billed
    // on an older invoice with no super record never pays on a guess.
    needle: "group_hours_paid_super_unknown",
    code: "group_hours_paid_super_unknown",
    message:
      "This job has older hourly pay with no super record. The crew split needs the owner's ruling.",
    status: 409,
  },
  {
    needle: "group_split_frozen",
    code: "group_split_frozen",
    message:
      "This group's pay is frozen. The office has to reopen it before anyone else can join.",
    status: 409,
  },
  {
    needle: "group_office_approver_on_crew",
    code: "group_office_approver_on_crew",
    message: "You are on this crew, so someone else in the office has to approve its hours.",
    status: 403,
  },
  {
    needle: "group_office_approval_reason_required",
    code: "group_office_approval_reason_required",
    message: "Say why the office is approving the crew's hours.",
    status: 400,
  },
  {
    needle: "group_office_approval_no_hours",
    code: "group_office_approval_no_hours",
    message: "No hours are logged on this group yet.",
    status: 409,
  },
  {
    needle: "group_split_busy",
    code: "group_split_busy",
    message: "The weekly invoice is busy, try again.",
    status: 409,
  },
  {
    needle: "group_split_has_live_invoice",
    code: "group_split_has_live_invoice",
    message: "A share is already on a live invoice, so this split stays frozen.",
    status: 409,
  },
  {
    needle: "group_pot_missing",
    code: "group_pot_missing",
    message: "This job's work order has no agreed labour price to split.",
    status: 422,
  },
  {
    needle: "group_share_hours_missing",
    code: "group_share_hours_missing",
    message: "Submit your hours on this group before invoicing your share.",
    status: 422,
  },
  {
    needle: "group_work_order_not_found",
    code: "group_work_order_not_found",
    message: "That group work order was not found.",
    status: 404,
  },
  {
    needle: "group_split_not_frozen",
    code: "group_split_not_frozen",
    message: "This group's pay is not frozen yet, so a share line cannot be stored.",
    status: 409,
  },
  {
    needle: "group_share_amount_mismatch",
    code: "group_share_amount_mismatch",
    message:
      "The amount on the group share does not match your share. Reload and submit again.",
    status: 409,
  },
  {
    needle: "group_share_not_in_split",
    code: "group_share_not_in_split",
    message:
      "You have no share of this group. Check that your rate and hours are on the job.",
    status: 422,
  },
  {
    needle: "group_split_needs_hours",
    code: "group_split_needs_hours",
    message: "Every person on the group needs hours before the split can freeze.",
    status: 422,
    keepDetail: true,
  },
  {
    needle: "group_share_rate_missing",
    code: "group_share_rate_missing",
    message: "Someone on this group has hours and no rate on file. The office has their name.",
    status: 422,
    keepDetail: true,
  },
  {
    needle: "group_participant_needs_rate",
    code: "group_participant_needs_rate",
    message: "Someone on this group has hours and no rate. The office has their name.",
    status: 422,
    keepDetail: true,
  },
  {
    needle: "group_client_signoff_required",
    code: "group_client_signoff_required",
    message: "Record client sign-off or an office override before the split can freeze.",
    status: 409,
  },
  {
    needle: "group_share_already_invoiced",
    code: "group_share_already_invoiced",
    message: "Your share of this job is already on an invoice.",
    status: 409,
  },
  {
    needle: "group_share_owner_mismatch",
    code: "group_share_owner_mismatch",
    message: "A group share can only be invoiced by the person it belongs to.",
    status: 409,
  },
  {
    needle: "group_hours_not_member",
    code: "group_hours_not_member",
    message: "Join the group before logging hours on it.",
    status: 409,
  },
  {
    needle: "group_hours_not_assigned",
    code: "group_hours_not_assigned",
    message: "Those hours are on a day you are not allocated to this job.",
    status: 409,
  },
  {
    needle: "work_order_claim_blocked_by_group_share",
    code: "work_order_claim_blocked_by_group_share",
    message:
      "This job has a group work order, so it is paid as a share, not as hours or a normal work order.",
    status: 409,
  },
  {
    needle: "group_share_blocked_by_work_order_claim",
    code: "group_share_blocked_by_work_order_claim",
    message:
      "This job already has a live work-order or hours claim, so a group share cannot be invoiced.",
    status: 409,
  },
  {
    needle: "group_open_blocked_by_hours_claim",
    code: "group_open_blocked_by_hours_claim",
    message:
      "Someone has an hours invoice on this job that is not billed in Xero yet. It must be withdrawn, or billed in Xero, before the group can be created.",
    status: 409,
  },
  {
    needle: "group_hours_claim_unresolved",
    code: "group_hours_claim_unresolved",
    message:
      "Someone has an hours invoice on this job that is not billed in Xero yet. It must be withdrawn, or billed in Xero, before the group can be finalised.",
    status: 409,
  },
  {
    needle: "group_open_blocked_by_work_order_claim",
    code: "group_open_blocked_by_work_order_claim",
    message: "This job already has normal pay.",
    status: 409,
  },
  {
    needle: "group_work_order_void",
    code: "group_work_order_void",
    message: "This group work order has been voided.",
    status: 409,
  },
  {
    needle: "group_signature_invalid",
    code: "group_signature_invalid",
    message: "The signature has to be a PNG or JPEG image.",
    status: 422,
  },
  {
    needle: "group_work_order_ambiguous",
    code: "group_work_order_ambiguous",
    message: "This job has more than one group work order.",
    status: 409,
  },
  {
    // RQ-19.a (20261111090000): no crew group before the customer accepts.
    needle: "group_job_not_accepted",
    code: "group_job_not_accepted",
    message: "The customer has not accepted this job yet, so no crew group can open on it.",
    status: 409,
  },
  {
    needle: "group_actor_required",
    code: "group_actor_required",
    message: "Say who is doing this.",
    status: 400,
  },
];

function throwQuery(error: { message?: string } | null, what: string): void {
  if (!error) return;
  const text = String(error.message || "");
  const fault = QUERY_FAULTS.find((row) => text.includes(row.needle));
  if (fault) {
    const detail = fault.keepDetail && /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)
      ? text
      : fault.message;
    throw new GroupWorkOrderError(fault.code, detail, fault.status);
  }
  throw new GroupWorkOrderError(
    "group_work_order_unreadable",
    `Could not ${what}.`,
    503,
  );
}

async function rowsOf(
  query: PromiseLike<{ data: unknown; error: { message?: string } | null }>,
  what: string,
): Promise<Record<string, unknown>[]> {
  const { data, error } = await query;
  throwQuery(error, what);
  return Array.isArray(data) ? data as Record<string, unknown>[] : [];
}

export function liveAssignment(row: Record<string, unknown>): boolean {
  if (row.is_ghost === true) return false;
  if (String(row.role || "").toLowerCase() === "observer") return false;
  return String(row.status || "").toLowerCase() !== "cancelled";
}

async function callerAssigned(
  client: any,
  jobId: string,
  userId: string,
): Promise<boolean> {
  const rows = await rowsOf(
    client.from("job_assignments").select(
      "user_id, scheduled_date, status, role, is_ghost",
    ).eq("job_id", jobId).eq("user_id", userId),
    "check the crew assignment",
  );
  return rows.some(liveAssignment);
}

async function claimOnJob(client: any, jobId: string, userId: string): Promise<boolean> {
  const { data, error } = await client.rpc("group_claim_on_job", { p_job: jobId, p_user: userId });
  throwQuery(error, "check the claim crew");
  return data === true;
}

async function updateClaimCrew(client: any, groupId: string, caller: GroupCaller, action: string, users: string[] = []) {
  const { data, error } = await client.rpc("group_claim_update_crew", {
    p_group_id: groupId, p_actor: caller.userId, p_action: action, p_users: users,
  });
  throwQuery(error, "update the claim crew");
  return data;
}

/** Called only for a group-work-order invoice mode, after the clock or booking succeeds. */
export async function ensureGroupParticipant(client: any, jobId: string, userId: string) {
  if (!(await readSwitch(client, GROUP_CLAIM_FLOW_FLAG))) return null;
  const { data: user, error } = await client.from("users").select("id, org_id, role").eq("id", userId).maybeSingle();
  throwQuery(error, "read your profile");
  if (!user?.org_id) throw new GroupWorkOrderError("group_actor_required", "Sign in as yourself.", 403);
  // Keep the existing create's accepted-job, sealed work-order and pay guards.
  return await createGroupWorkOrder(client, { userId, orgId: user.org_id, role: user.role, isStaff: false }, { job_id: jobId });
}

/** Enrollment is additive help after a successful clock, never a clock precondition. */
export async function enrollClockGroupParticipant(
  client: any, jobId: string, userId: string, readMode: () => Promise<string | undefined>,
): Promise<void> {
  try {
    if (await readSwitch(client, GROUP_CLAIM_FLOW_FLAG) && await readMode() === "group_work_order") {
      await ensureGroupParticipant(client, jobId, userId);
    }
  } catch (error) { console.error("[clock_event] group claim enrollment failed:", error); }
}

export async function nameGroupWorkOrderCrew(client: any, caller: GroupCaller, body: Record<string, unknown>) {
  await assertClaimEnabled(client);
  const group = await resolveGroup(client, body);
  const ids = Array.isArray(body.user_ids) ? [...new Set(body.user_ids.map(String))] : [];
  if (!ids.length || ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    throw new GroupWorkOrderError("group_person_not_a_trade", "Choose an active trade in your company.", 409);
  }
  return await updateClaimCrew(client, String(group.id), caller, "name", ids);
}

// The live V2 hours flow is independent of the optional claim workflow.
// Only the verified caller is passed to the locked crew/booking check.
export async function markGroupDidNotWork(client: any, caller: GroupCaller, body: Record<string, unknown>) {
  await assertGroupEnabled(client);
  if (!caller.orgId || !caller.userId || !body.group_id || body.confirmed !== true ||
    Object.keys(body).some(key => key !== "group_id" && key !== "confirmed")) {
    throw new GroupWorkOrderError("group_declaration_required", "Confirm that you did not work on this job.", 400);
  }
  const group = await resolveGroup(client, body);
  if (group.org_id !== caller.orgId) {
    throw new GroupWorkOrderError("group_job_not_found", "That job was not found.", 404);
  }
  const { data, error } = await client.rpc("group_did_not_work", { p_group_id: group.id, p_actor: caller.userId });
  throwQuery(error, "record that you did not work on this job");
  return data;
}

export async function leaveGroupClaim(client: any, caller: GroupCaller, body: Record<string, unknown>) {
  await assertClaimEnabled(client);
  const group = await resolveGroup(client, body);
  return await updateClaimCrew(client, String(group.id), caller, "leave");
}

async function assertClaimEnabled(client: any) {
  if (!(await readSwitch(client, GROUP_CLAIM_FLOW_FLAG))) {
    throw new GroupWorkOrderError("group_claim_disabled", "Group claims are switched off.", 409);
  }
}

export async function searchTradesForClaim(client: any, caller: GroupCaller, query: string) {
  await assertClaimEnabled(client);
  if (query.trim().length < 2) return { trades: [] };
  const { data, error } = await client.rpc("group_claim_search_trades", { p_actor: caller.userId, p_query: query.trim() });
  throwQuery(error, "search the crew");
  return { trades: data ?? [] };
}

async function loadJob(client: any, jobId: string) {
  const { data, error } = await client.from("jobs").select(
    "id, org_id, job_number, client_name, site_address, site_suburb, type, work_order_id, status",
  ).eq("id", jobId).maybeSingle();
  throwQuery(error, "load the job");
  return data as Record<string, unknown> | null;
}

async function loadWorkOrder(client: any, workOrderId: string) {
  const { data, error } = await client.from("work_orders").select(
    "id, org_id, job_id, kind, status, agreed_labour_ex, sealed_content_hash",
  ).eq("id", workOrderId).maybeSingle();
  throwQuery(error, "load the job work order");
  return data as Record<string, unknown> | null;
}

async function workOrderWithAmountChanges(
  client: any,
  workOrder: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  if (!workOrder) return null;
  const flag = await client.from("feature_flags").select("enabled")
    .eq("flag_name", "work_order_amount_change_v1").maybeSingle();
  if (flag.error || flag.data?.enabled !== true) return workOrder;
  // work_order_amount_changes_wo_idx bounds the existing total RPC to this order.
  const changed = await client.rpc("work_order_amount_change_total", {
    p_work_order_id: workOrder.id,
  });
  throwQuery(changed.error, "read the changed work order amount");
  const base = moneyToCents(workOrder.agreed_labour_ex);
  const delta = changed.data == null ? null : moneyToCents(changed.data);
  if (delta == null) throw new Error("Could not read the changed work order amount");
  return { ...workOrder, agreed_labour_ex: base == null ? null : centsToMoney(base + delta) };
}

function potFromWorkOrder(workOrder: Record<string, unknown> | null): number {
  if (
    !workOrder || workOrder.kind !== "job" || workOrder.status !== "approved" ||
    !workOrder.sealed_content_hash
  ) {
    throw new GroupWorkOrderError(
      "group_pot_missing",
      "This job's work order is not an approved sealed labour price yet.",
    );
  }
  const cents = moneyToCents(workOrder.agreed_labour_ex);
  if (cents == null || cents <= 0) {
    throw new GroupWorkOrderError(
      "group_pot_missing",
      "This job's work order has no agreed labour price to split.",
    );
  }
  return centsToMoney(cents);
}

const GROUP_COLUMNS =
  "id, org_id, job_id, work_order_id, status, share_token, client_signed_at, created_by, split_frozen_at, pay_basis, approved_budget_ex, hours_office_approved_at, hours_office_approved_by, signoff_required_after, hours_paid_ex";

async function loadGroupById(client: any, groupId: string) {
  const { data, error } = await client.from("group_work_orders").select(
    GROUP_COLUMNS,
  ).eq("id", groupId).maybeSingle();
  throwQuery(error, "load the group");
  return data as Record<string, unknown> | null;
}

async function loadGroupByJob(client: any, jobId: string) {
  const rows = await rowsOf(
    client.from("group_work_orders").select(GROUP_COLUMNS).eq("job_id", jobId),
    "load the group",
  );
  return rows[0] || null;
}

async function loadGroupByToken(client: any, token: string) {
  const { data, error } = await client.from("group_work_orders").select(
    GROUP_COLUMNS,
  ).eq("share_token", token).maybeSingle();
  throwQuery(error, "load the sign-off link");
  return data as Record<string, unknown> | null;
}

async function loadParticipants(client: any, groupId: string) {
  return await rowsOf(
    client.from("group_work_order_participants").select(
      "id, group_id, user_id, joined_at, crew_signed_at, signature_name",
    ).eq("group_id", groupId),
    "load the crew",
  );
}

function requireParticipant(
  participants: readonly Record<string, unknown>[],
  userId: string,
): void {
  if (!participants.some((row) => String(row.user_id) === userId)) {
    throw new GroupWorkOrderError(
      "group_work_order_not_participant",
      "You are not on this group work order.",
      403,
    );
  }
}

async function resolveGroup(
  client: any,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const groupId = String(body.group_id || "").trim();
  const jobId = String(body.job_id || body.jobId || "").trim();
  const group = groupId
    ? await loadGroupById(client, groupId)
    : jobId
    ? await loadGroupByJob(client, jobId)
    : null;
  if (!group) {
    throw new GroupWorkOrderError(
      "group_work_order_not_found",
      "There is no group work order for that job.",
      404,
    );
  }
  if (group.status === "void") {
    throw new GroupWorkOrderError(
      "group_work_order_void",
      "This group work order has been voided.",
      409,
    );
  }
  return group;
}

function groupIsSigned(group: Record<string, unknown>): boolean {
  return group.status === "client_signed" || Boolean(group.client_signed_at);
}

export async function groupFeatureOn(client: any): Promise<boolean> {
  return await readSwitch(client, GROUP_WORK_ORDER_FLAG);
}

async function assertGroupEnabled(client: any): Promise<void> {
  if (await groupFeatureOn(client)) return;
  throw new GroupWorkOrderError(
    "group_work_order_disabled",
    "Feature off. Group work orders are switched off.",
    409,
  );
}

function parseSignature(value: unknown, required: boolean): string | null {
  if (value == null || value === "") {
    if (!required) return null;
    throw new GroupWorkOrderError(
      "group_signature_required",
      "The client has to draw a signature.",
      400,
    );
  }
  const png = signatureDataUrl(value);
  if (!png) {
    throw new GroupWorkOrderError(
      "group_signature_invalid",
      "The signature has to be a PNG or JPEG image.",
    );
  }
  return png;
}

function signerName(value: unknown): string {
  const name = String(value || "").trim();
  if (!name) {
    throw new GroupWorkOrderError(
      "group_signature_name_required",
      "Enter the name with the signature.",
      400,
    );
  }
  if (name.length > 120) {
    throw new GroupWorkOrderError(
      "group_signature_name_required",
      "That name is too long.",
      400,
    );
  }
  return name;
}

function deviceLabel(value: unknown): string | null {
  const device = String(value || "").trim();
  if (!device) return null;
  return device.slice(0, 200);
}

export async function assertNoNormalPayOnJob(
  client: any,
  jobId: string,
  callerUserId: string | null = null,
): Promise<void> {
  const lines = await rowsOf(
    client.from("trade_invoice_lines").select(
      "job_id, line_type, description, group_share_id, source_work_order_id, trade_invoice_id",
    ).eq("job_id", jobId),
    "load pay on the job",
  );
  if (lines.length === 0) return;
  const invoiceIds = [
    ...new Set(lines.map((line) => String(line.trade_invoice_id || "")).filter(
      Boolean,
    )),
  ];
  const invoices = invoiceIds.length === 0 ? [] : await rowsOf(
    client.from("trade_invoices").select("id, status").in("id", invoiceIds),
    "load invoices on the job",
  );
  const statusById = new Map(
    invoices.map((row) => [String(row.id), row.status]),
  );
  for (const line of lines) {
    const invoiceId = String(line.trade_invoice_id || "");
    if (!statusById.has(invoiceId)) continue;
    if (String(statusById.get(invoiceId) || "") === "ops-reject") continue;
    // Ordinary hours are taken off the pot instead (20261106160000).
    if (isNormalWorkOrderPayLine(line) && !isPaidHoursLine(line)) {
      throw new GroupWorkOrderError(
        "group_open_blocked_by_work_order_claim",
        "This job already has a work-order claim. The office needs to check it before a group can be created.",
        409,
      );
    }
  }
  // An hours claim not billed in Xero yet is not paid: it must be withdrawn
  // or billed before the group opens (20261106160000).
  const { claims } = await readHoursPayOnJob(client, jobId);
  if (claims.length > 0) {
    throw new GroupWorkOrderError(
      "group_open_blocked_by_hours_claim",
      await unresolvedHoursClaimMessage(client, claims, "open", callerUserId),
      409,
    );
  }
}

export async function createGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const jobId = String(body.job_id || body.jobId || "").trim();
  if (!jobId) {
    throw new GroupWorkOrderError("group_job_required", "Name the job.", 400);
  }
  const job = await loadJob(client, jobId);
  if (!job) {
    throw new GroupWorkOrderError(
      "group_job_not_found",
      "That job was not found.",
      404,
    );
  }
  const claimFlow = await readSwitch(client, GROUP_CLAIM_FLOW_FLAG);
  if (claimFlow && String(job.org_id) !== caller.orgId) {
    throw new GroupWorkOrderError("group_job_not_found", "That job was not found.", 404);
  }
  const assigned = await callerAssigned(client, jobId, caller.userId) ||
    (claimFlow && await claimOnJob(client, jobId, caller.userId));
  if (!assigned && !caller.isStaff) {
    throw new GroupWorkOrderError(
      "group_work_order_not_assigned",
      "You are not allocated to this job.",
      403,
    );
  }
  const workOrderId = String(job.work_order_id || "");
  if (!workOrderId) {
    throw new GroupWorkOrderError(
      "group_pot_missing",
      "This job has no job work order to split.",
    );
  }
  const existing = await loadGroupByJob(client, jobId);
  if (existing) {
    if (existing.status === "void") {
      throw new GroupWorkOrderError(
        "group_work_order_void",
        "This group work order has been voided.",
        409,
      );
    }
    if (String(existing.work_order_id) !== workOrderId) {
      throw new GroupWorkOrderError(
        "group_work_order_exists",
        "This job already has a group on a different work order.",
        409,
      );
    }
    if (claimFlow) {
      await updateClaimCrew(client, String(existing.id), caller, "sync");
      return publicGroupCard(existing);
    }
    const participants = await loadParticipants(client, String(existing.id));
    if (!participants.some((row) => String(row.user_id) === caller.userId)) {
      if (!assigned && !caller.isStaff) {
        throw new GroupWorkOrderError(
          "group_work_order_not_participant",
          "You are not on this group work order.",
          403,
        );
      }
      await insertParticipant(client, String(existing.id), caller.userId);
    }
    return publicGroupCard(existing);
  }
  // Read the pot only to refuse a group that can never be invoiced.
  // The amount is not returned.
  potFromWorkOrder(await loadWorkOrder(client, workOrderId));
  await assertNoNormalPayOnJob(client, jobId, caller.userId);
  if ((await readHoursPaidUserIds(client, jobId)).has(caller.userId)) {
    throw new GroupWorkOrderError("group_member_paid_by_hours", PAID_BY_HOURS_NO_GROUP_MESSAGE, 409);
  }
  const payBasis = await groupPayBasisForNewGroup(client);
  const token = newShareToken();
  const { data, error } = await client.from("group_work_orders").insert({
    org_id: job.org_id || caller.orgId,
    job_id: jobId,
    work_order_id: workOrderId,
    status: "open",
    pay_basis: payBasis,
    share_token: token,
    created_by: caller.userId,
  }).select(
    "id, org_id, job_id, work_order_id, status, share_token, client_signed_at",
  ).single();
  throwQuery(error, "open the group");
  if (claimFlow) await updateClaimCrew(client, String(data.id), caller, "sync");
  else await insertParticipant(client, String(data.id), caller.userId);
  return publicGroupCard(data);
}

/**
 * Owner, 30 Oct 2026: Grok Bots create group work orders "so that nithin hugo
 * and henry can create group work orders for the boys". Agent door: opens the
 * full employer-super group on a job's approved work order (or reuses the
 * open one) and puts the named crew on it. requested_by_user_id is the staff
 * member asking (office roles only) and is recorded as created_by. Every crew
 * member must be allocated to the job. Pay comes from the work order, as for
 * a group the crew start themselves; nothing is frozen, invoiced or sent.
 */
export async function agentCreateGroupWorkOrder(client: any, body: Record<string, unknown>) {
  await assertGroupEnabled(client);
  const jobId = String(body.job_id || "").trim();
  if (!jobId) throw new GroupWorkOrderError("group_job_required", "Name the job.", 400);
  const requesterId = String(body.requested_by_user_id || "").trim();
  const crewIds = [...new Set((Array.isArray(body.crew_user_ids) ? body.crew_user_ids : []).map((v) => String(v || "").trim()).filter(Boolean))];
  if (crewIds.length < 2) {
    throw new GroupWorkOrderError("group_crew_required", "Name at least two crew for a group work order.", 400);
  }
  const people = await rowsOf(client.from("users").select("id, name, role, org_id").in("id", [requesterId, ...crewIds].filter(Boolean)), "load the crew");
  const requester = people.find((u) => String(u.id) === requesterId);
  if (!requester || !callerIsStaff(requester.role)) {
    throw new GroupWorkOrderError("group_requester_not_office", "Say which office person is asking; only office staff can set up a group for the crew.", 403);
  }
  const job = await loadJob(client, jobId);
  if (!job) throw new GroupWorkOrderError("group_job_not_found", "That job was not found.", 404);
  const missing = crewIds.filter((id) => !people.some((u) => String(u.id) === id));
  if (missing.length) throw new GroupWorkOrderError("group_crew_not_found", "A crew member was not found.", 404);
  const notAllocated: string[] = [];
  for (const id of crewIds) if (!(await callerAssigned(client, jobId, id))) notAllocated.push(id);
  if (notAllocated.length) {
    const names = notAllocated.map((id) => String(people.find((u) => String(u.id) === id)?.name || "A crew member"));
    throw new GroupWorkOrderError("group_crew_not_allocated", `${names.join(", ")} ${names.length > 1 ? "are" : "is"} not allocated to this job. Allocate them first.`, 409);
  }
  const workOrderId = String(job.work_order_id || "");
  if (!workOrderId) throw new GroupWorkOrderError("group_pot_missing", "This job has no job work order to split.");
  let group = await loadGroupByJob(client, jobId);
  let created = false;
  if (group) {
    if (group.status === "void") throw new GroupWorkOrderError("group_work_order_void", "This group work order has been voided.", 409);
    if (String(group.work_order_id) !== workOrderId) {
      throw new GroupWorkOrderError("group_work_order_exists", "This job already has a group on a different work order.", 409);
    }
  } else {
    potFromWorkOrder(await loadWorkOrder(client, workOrderId));
    await assertNoNormalPayOnJob(client, jobId);
    const payBasis = await groupPayBasisForNewGroup(client);
    const { data, error } = await client.from("group_work_orders").insert({
      org_id: job.org_id || requester.org_id,
      job_id: jobId,
      work_order_id: workOrderId,
      status: "open",
      pay_basis: payBasis,
      share_token: newShareToken(),
      created_by: requesterId,
    }).select("id, org_id, job_id, work_order_id, status, share_token, client_signed_at, split_frozen_at").single();
    throwQuery(error, "open the group");
    group = data;
    created = true;
  }
  const on = await loadParticipants(client, String(group!.id));
  const paid = await readHoursPaidUserIds(client, jobId);
  const removed = await standingRemovals(client, [String(group!.id)], crewIds);
  const isRemoved = (id: string) => removed.has(`${group!.id}:${id}`) && !on.some((row) => String(row.user_id) === id);
  const added: string[] = [];
  for (const id of crewIds) {
    if (paid.has(id)) continue;
    if (isRemoved(id)) continue;
    if (on.some((row) => String(row.user_id) === id)) continue;
    await insertParticipant(client, String(group!.id), id);
    added.push(id);
  }
  const nameOf = (id: string) => String(people.find((u) => String(u.id) === id)?.name || "");
  return {
    ...publicGroupCard(group!),
    created,
    job_number: job.job_number ?? null,
    crew: crewIds.map((id) => ({ user_id: id, name: nameOf(id), added: added.includes(id), paid_by_hours: paid.has(id), removed_by_office: isRemoved(id) })),
    note: crewIds.some(isRemoved)
      ? "Group set up. Someone named was removed from this group by the office and was not put back; the office restores them from the group if they should be on it."
      : "Group set up. Each crew member logs hours, approves the crew's hours and invoices their share in the trade app; the client signs on the phone or the office signs off.",
  };
}

async function insertParticipant(client: any, groupId: string, userId: string) {
  // Office removal wins: only the office's restore puts them back.
  await assertNotRemovedByOffice(client, groupId, userId);
  const group = await loadGroupById(client, groupId);
  if (group && (await readHoursPaidUserIds(client, String(group.job_id))).has(userId)) {
    throw new GroupWorkOrderError("group_member_paid_by_hours", PAID_BY_HOURS_MESSAGE, 409);
  }
  if (group?.split_frozen_at) {
    throw new GroupWorkOrderError(
      "group_split_frozen",
      "This group's pay is frozen. The office has to reopen it before anyone else can join.",
      409,
    );
  }
  const { error } = await client.from("group_work_order_participants").insert({
    group_id: groupId,
    user_id: userId,
  });
  throwQuery(error, "join the group");
}

function publicGroupCard(group: Record<string, unknown>) {
  return {
    ok: true,
    group_id: group.id,
    job_id: group.job_id,
    status: group.status,
    client_signed: groupIsSigned(group),
  };
}

export async function joinGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  if (await readSwitch(client, GROUP_CLAIM_FLOW_FLAG)) {
    await updateClaimCrew(client, String(group.id), caller, "join");
    return publicGroupCard(group);
  }
  const jobId = String(group.job_id);
  const assigned = await callerAssigned(client, jobId, caller.userId);
  if (!assigned && !caller.isStaff) {
    throw new GroupWorkOrderError(
      "group_work_order_not_assigned",
      "You are not allocated to this job.",
      403,
    );
  }
  const participants = await loadParticipants(client, String(group.id));
  if (participants.some((row) => String(row.user_id) === caller.userId)) {
    return publicGroupCard(group);
  }
  await assertNotRemovedByOffice(client, String(group.id), caller.userId);
  if (group.split_frozen_at) {
    throw new GroupWorkOrderError(
      "group_split_frozen",
      "This group's pay is frozen. The office has to reopen it before anyone else can join.",
      409,
    );
  }
  await insertParticipant(client, String(group.id), caller.userId);
  return publicGroupCard(group);
}

export async function signGroupWorkOrderCrew(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, caller.userId);
  const name = signerName(body.signer_name || body.signature_name);
  const png = parseSignature(body.signature_png, false);
  const signedAt = new Date().toISOString();
  const { error: sigError } = await client.from("group_work_order_signatures")
    .insert({
      group_id: group.id,
      signer_kind: "crew",
      user_id: caller.userId,
      signer_name: name,
      signature_png: png,
      signed_via: "on_site",
      captured_by_user_id: caller.userId,
      signed_at: signedAt,
    });
  throwQuery(sigError, "store the signature");
  const { error } = await client.from("group_work_order_participants").update({
    crew_signed_at: signedAt,
    signature_name: name,
  }).eq("group_id", group.id).eq("user_id", caller.userId);
  throwQuery(error, "record that you signed");
  return { ok: true, crew_signed: true, client_signed: groupIsSigned(group) };
}

export async function submitGroupWorkOrderHours(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, caller.userId);
  if (await readGroupClaimFlow(client)) {
    await confirmGroupWorkOrderHours(client, caller.userId, { group_id: group.id, days: [body] }, "upsert");
    return await readGroupWorkOrderMyShare(client, caller, { group_id: group.id });
  }
  const entry = groupHoursFromBody(body);
  const { error } = await client.from("group_work_order_time_entries").upsert({
    group_id: group.id,
    user_id: caller.userId,
    work_date: entry.work_date,
    start_time: entry.start_time,
    finish_time: entry.finish_time,
    break_minutes: entry.break_minutes,
    hours: entry.hours,
  }, { onConflict: "group_id,user_id,work_date" });
  throwQuery(error, "save your hours");
  return await readGroupWorkOrderMyShare(client, caller, {
    group_id: group.id,
  });
}

// Mirror confirmed clock-off times onto an open, unfrozen group work order so
// crew who clock on and off on site have their group hours pre-filled too.
// Strictly non-blocking: skips frozen/disabled/non-group jobs without failing
// regular timesheet logging.
export async function syncClockOffToGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  jobId: string,
  timeEntry: {
    work_date: string;
    start_time: string;
    finish_time: string;
    break_minutes: number;
  },
): Promise<{ synced: boolean; group_id?: string }> {
  try {
    if (!(await groupFeatureOn(client))) return { synced: false };
    const { data: group, error } = await client
      .from("group_work_orders")
      .select(GROUP_COLUMNS)
      .eq("job_id", jobId)
      .maybeSingle();
    if (error || !group || group.split_frozen_at) return { synced: false };
    if (["cancelled", "void", "voided"].includes(String(group.status || "").toLowerCase())) {
      return { synced: false };
    }
    const participants = await loadParticipants(client, String(group.id));
    if (!participants.some((p: any) => String(p.user_id) === String(caller.userId))) {
      return { synced: false };
    }
    await submitGroupWorkOrderHours(client, caller, {
      group_id: group.id,
      work_date: timeEntry.work_date,
      start_time: timeEntry.start_time,
      finish_time: timeEntry.finish_time,
      break_minutes: timeEntry.break_minutes,
    });
    return { synced: true, group_id: String(group.id) };
  } catch {
    return { synced: false };
  }
}

export async function deleteGroupWorkOrderHours(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, caller.userId);
  const workDate = String(body.work_date || "").trim();
  if (!workDate) {
    throw new GroupWorkOrderError(
      "time_entry_required",
      "Name the day to remove.",
      400,
    );
  }
  if (await readGroupClaimFlow(client)) {
    await confirmGroupWorkOrderHours(client, caller.userId, { group_id: group.id, days: [{ work_date: workDate }] }, "delete");
    return await readGroupWorkOrderMyShare(client, caller, { group_id: group.id });
  }
  const { error } = await client.from("group_work_order_time_entries").delete()
    .eq("group_id", group.id).eq("user_id", caller.userId).eq(
      "work_date",
      workDate,
    );
  throwQuery(error, "remove your hours");
  return await readGroupWorkOrderMyShare(client, caller, {
    group_id: group.id,
  });
}

type ShareView = {
  hoursByUser: Map<string, number>;
  awaiting: GroupAwaiting;
  signed: boolean;
  signoff: Record<string, unknown> | null;
  needsHours: string[];
  needsRate: string[];
  // Owner, 30 Oct 2026: on a full-employer-super group the crew approve each
  // other's hours on site before the shares are finalised.
  needsApproval: string[];
  hoursOfficeApproved: boolean;
};


function signedAfterHours(signedAt: unknown, latestHoursAt: string | null): boolean {
  if (!latestHoursAt) return true;
  const signed = Date.parse(String(signedAt || ""));
  const latest = Date.parse(latestHoursAt);
  if (!Number.isFinite(signed) || !Number.isFinite(latest)) return false;
  return signed > latest;
}

function rowInstant(row: Record<string, unknown>): string | null {
  const created = row.created_at == null || row.created_at === ""
    ? null
    : String(row.created_at);
  const updated = row.updated_at == null || row.updated_at === ""
    ? null
    : String(row.updated_at);
  if (!created) return updated;
  if (!updated) return created;
  const createdAt = Date.parse(created);
  const updatedAt = Date.parse(updated);
  if (!Number.isFinite(createdAt)) return Number.isFinite(updatedAt) ? updated : null;
  if (!Number.isFinite(updatedAt)) return created;
  return updatedAt > createdAt ? updated : created;
}

function latestStamp(rows: readonly Record<string, unknown>[]): string | null {
  let latest: number | null = null;
  let text: string | null = null;
  for (const row of rows) {
    const instant = rowInstant(row);
    if (!instant) continue;
    const at = Date.parse(instant);
    if (!Number.isFinite(at)) continue;
    if (latest == null || at > latest) {
      latest = at;
      text = instant;
    }
  }
  return text;
}

/** Later of two stamps. A null stamp is ignored. Equal stamps return the first. */
function laterInstant(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (!Number.isFinite(a)) return Number.isFinite(b) ? right : left;
  if (!Number.isFinite(b)) return left;
  return b > a ? right : left;
}

/**
 * A group freeze counts a drawn signature or a reasoned, attributed office
 * waiver (owner approved 27 October 2026). The newest revoked row fails.
 * Either approval must postdate every hours change, including deletions
 * and participant removal. An identical hours re-save does not invalidate it.
 */
function signoffCounts(
  row: Record<string, unknown> | null,
  minimum: number,
  latestHoursAt: string | null,
  allowLegacyWaiver = false,
  reopenedAt?: unknown,
): boolean {
  if (!row) return false;
  const method = String(row.method || "");
  if (method === "revoked") return false;
  if (method === "office_waiver") {
    return allowLegacyWaiver && String(row.waiver_reason || "").trim().length >= 3 &&
      Boolean(String(row.captured_by_actor || "").trim()) &&
      signedAfterHours(row.created_at, latestHoursAt);
  }
  if (method === "office_on_behalf") {
    if (!hasOfficeClientConfirmation(row) || row.happy !== true) return false;
    if (reopenedAt) {
      const reopened = Date.parse(String(reopenedAt));
      if (!Number.isFinite(reopened) || String(row.client_confirmed_on) < new Date(reopened + 8 * 3600_000).toISOString().slice(0,10)) return false;
    }
  } else {
    if (method !== "on_site" && method !== "share_link") return false;
    if (!row.signature_media_id) return false;
  }
  if (row.happy === false) return false;
  if (
    row.satisfaction_rating != null &&
    Number(row.satisfaction_rating) < minimum
  ) {
    return false;
  }
  return signedAfterHours(row.created_at, latestHoursAt);
}

function newestSignoff(
  rows: readonly Record<string, unknown>[],
): Record<string, unknown> | null {
  const sorted = [...rows].sort((a, b) => {
    const at = String(a.created_at || "");
    const bt = String(b.created_at || "");
    if (at !== bt) return at < bt ? 1 : -1;
    const aid = String(a.id || "");
    const bid = String(b.id || "");
    return aid < bid ? 1 : aid > bid ? -1 : 0;
  });
  return sorted[0] || null;
}


// Only the pre-existing frozen cohort keeps the old office-waiver authority.
// The policy instant is immutable and is set by the migration's first apply.
async function legacyFrozenWaiverCounts(client: any, group: Record<string, unknown> | null, row: Record<string, unknown> | null): Promise<boolean> {
  if (row?.method !== "office_waiver" || !group?.split_frozen_at) return false;
  const { data, error } = await client.from("group_client_signoff_policy")
    .select("client_confirmation_since").eq("id", 1).maybeSingle();
  throwQuery(error, "check the historical sign-off policy");
  const since = Date.parse(String(data?.client_confirmation_since || ""));
  const frozen = Date.parse(String(group.split_frozen_at));
  if (!Number.isFinite(since) || !Number.isFinite(frozen)) {
    throw new GroupWorkOrderError("group_work_order_unreadable", "The historical sign-off policy could not be checked.", 503);
  }
  return frozen < since;
}

async function happyMinimum(client: any): Promise<number> {
  const { data, error } = await client.from("client_signoff_settings").select(
    "min_happy_rating",
  ).eq("id", 1).maybeSingle();
  if (error || data?.min_happy_rating == null) return 4;
  const minimum = Number(data.min_happy_rating);
  return Number.isInteger(minimum) ? minimum : 4;
}

async function latestHoursOnJob(client: any, jobId: string): Promise<string | null> {
  const groups = await rowsOf(
    client.from("group_work_orders").select("id, status, hours_changed_at, signoff_required_after").eq(
      "job_id",
      jobId,
    ),
    "load groups on the job",
  );
  const live = groups.filter((row) => String(row.status || "") !== "void");
  const liveIds = live.map((row) => String(row.id));
  if (liveIds.length === 0) return null;
  const stamps = await rowsOf(
    client.from("group_work_order_time_entries").select("created_at, updated_at").in(
      "group_id",
      liveIds,
    ),
    "load hours",
  );
  // max() over both, not a later-of that treats a missing side as unknown.
  // Deleting the last hour row leaves hours_changed_at.
  const changed = latestStamp(
    live.flatMap((row) => [{ created_at: row.hours_changed_at }, { created_at: row.signoff_required_after }]),
  );
  return laterInstant(latestStamp(stamps), changed);
}

/**
 * A job that already has a non-void group is paid as a share. Ordinary
 * hours on a draft are 409 here, even while the switch is off: the line
 * trigger does not read the flag and would otherwise come back as a 500.
 * Travel, materials, equipment, an adjustment, a final-payout deduction,
 * commission, and the share itself are not this check. A line with no
 * job is not either.
 */
export async function assertGroupJobDraftUsesShare(
  client: any,
  lines: readonly FenceLine[],
): Promise<void> {
  const jobIds = [
    ...new Set(
      lines.filter((line) => isNormalWorkOrderPayLine(line) && line.job_id)
        .map((line) => String(line.job_id)).filter(Boolean),
    ),
  ];
  if (jobIds.length === 0) return;
  const groups = await rowsOf(
    client.from("group_work_orders").select("job_id, status").in(
      "job_id",
      jobIds,
    ),
    "check group work orders",
  );
  if (groups.some((row) => String(row.status || "") !== "void")) {
    throw new GroupWorkOrderError(
      "group_job_uses_share",
      "This job is on a group work order. Save your share, not ordinary hours.",
      409,
    );
  }
}

/** Patio pay uses the group route after the first patio group's scheduled
 * start. A prior ordinary claim alone must not exempt a later job. Only a
 * genuinely allocated job that started before that boundary may finish by
 * hours. Existing money remains evidence, never permission for a new claim.
 */
export const PATIO_PAY_GROUP_ONLY_FLAG = "patio_pay_group_only_v1";

/** Read the first patio group's job, including a voided historical group so
 * voiding it cannot move the transition. Unknown dates grant no exemption.
 * Every assignment page is read; nullable legacy statuses remain included.
 */
export async function readPatioLegacyHoursJobIds(
  client: any,
  jobs: readonly Record<string, unknown>[],
): Promise<Set<string>> {
  const legacy = new Set<string>();
  const orgIds = [
    ...new Set(jobs.map((job) => String(job.org_id || "")).filter(Boolean)),
  ];
  for (const orgId of orgIds) {
    const anchors = await rowsOf(
      client.from("group_work_orders")
        .select("job_id, jobs!inner(type)").eq("org_id", orgId)
        .eq("jobs.type", "patio").order("created_at", { ascending: true })
        .order("id", { ascending: true }).range(0, 0),
      "read the patio group transition",
    );
    const anchorId = String(anchors[0]?.job_id || "");
    if (!anchorId) continue;
    const ids = [
      ...new Set([
        anchorId,
        ...jobs.filter((job) => job.org_id === orgId)
          .map((job) => String(job.id)),
      ]),
    ];
    const first = new Map<string, string>();
    for (let offset = 0; offset < ids.length; offset += 25) {
      for (let page = 0;; page++) {
        const rows = await rowsOf(
          client.from("job_assignments")
            .select("id, job_id, scheduled_date, status, role, is_ghost")
            .in("job_id", ids.slice(offset, offset + 25)).order("id", {
              ascending: true,
            })
            .range(page * 500, page * 500 + 499),
          "read the patio scheduling boundary",
        );
        for (const row of rows) {
          const day = String(row.scheduled_date || "");
          if (
            !liveAssignment(row) || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
            !Number.isFinite(Date.parse(day)) ||
            new Date(day).toISOString().slice(0, 10) !== day
          ) continue;
          const id = String(row.job_id);
          if (!first.has(id) || day < first.get(id)!) first.set(id, day);
        }
        if (rows.length < 500) break;
      }
    }
    const cutover = first.get(anchorId);
    if (!cutover) continue;
    for (const job of jobs) {
      const id = String(job.id);
      if (job.org_id === orgId && first.has(id) && first.get(id)! < cutover) {
        legacy.add(id);
      }
    }
  }
  return legacy;
}

/**
 * Whether an earlier ordinary pay claim on a patio job counts as the job being
 * paid by hours. A draft, a rejected claim and a failed one never do. The
 * route read (what the app offers) and the submit guard (what the server
 * accepts) both use this, so the app never offers an hours card the submit
 * then refuses.
 */
export function priorPayClaimHoldsHoursRoute(status: unknown): boolean {
  const value = String(status || "");
  return Boolean(value) && !["draft", "ops-reject", "failed"].includes(value);
}

export type GroupDiscovery = {
  state: "create" | "join" | "member" | "setup_required";
  reason?: string;
  message?: string;
  /** The caller's own saved draft that holds the group's setup, so the app
   * can open that week. Present only with reason hours_claim_unresolved. */
  own_draft?: { invoice_id: string; week_start: string | null };
};

const UNRESOLVED_HOURS_SETUP_MESSAGE =
  "Someone has an hours invoice on this job that is not billed in Xero yet. It must be withdrawn, or billed in Xero, before the group can be created.";

function groupDiscovery(
  group: Record<string, unknown> | undefined,
  member: boolean,
  workOrder: Record<string, unknown> | undefined,
  hasWorkOrderClaim: boolean,
  callerPaidByHours = false,
  hasUnresolvedHoursClaim = false,
  extra: {
    didNotWork?: boolean;
    removedByOffice?: boolean;
    /** Unbilled hours claims on the job, when only the caller's own drafts. */
    ownDrafts?: readonly UnresolvedHoursClaim[];
  } = {},
): GroupDiscovery {
  if (group) {
    if (group.status === "void") {
      return {
        state: "setup_required",
        reason: "group_void",
        message: "The office needs to check this voided group work order.",
      };
    }
    if (member) return { state: "member" };
    // The office removed them: only the office puts them back
    // (20261106170000), so never offer a join.
    if (extra.didNotWork) {
      return { state: "setup_required", reason: "did_not_work", message: DID_NOT_WORK_MESSAGE };
    }
    if (extra.removedByOffice) {
      return { state: "setup_required", reason: "removed_by_office", message: REMOVED_BY_OFFICE_MESSAGE };
    }
    // Paid by the hour on this job: the group is the rest of the crew's
    // (20261106160000), so never offer a join that would be refused.
    if (callerPaidByHours) {
      return { state: "setup_required", reason: "paid_by_hours", message: PAID_BY_HOURS_MESSAGE };
    }
    return group.split_frozen_at
      ? {
        state: "setup_required",
        reason: "group_frozen",
        message: "The office needs to reopen this group before you can join.",
      }
      : { state: "join" };
  }
  if (hasWorkOrderClaim) {
    return {
      state: "setup_required",
      reason: "normal_pay_exists",
      message:
        "This job already has a work-order claim. The office needs to check it before a group can be created.",
    };
  }
  if (hasUnresolvedHoursClaim) {
    const own = extra.ownDrafts || [];
    if (own.length) {
      const first = [...own].sort((a, b) => String(a.weekStart || "").localeCompare(String(b.weekStart || "")))[0];
      return {
        state: "setup_required",
        reason: "hours_claim_unresolved",
        message: `Your saved draft invoice${draftWeeks(own)} has hours on this job. Open that invoice and take this job off it, then save it again, or delete the draft. Then the group can be created.`,
        own_draft: { invoice_id: first.invoiceId, week_start: first.weekStart },
      };
    }
    return { state: "setup_required", reason: "hours_claim_unresolved", message: UNRESOLVED_HOURS_SETUP_MESSAGE };
  }
  if (callerPaidByHours) {
    // No group yet: there is no group pay to speak of.
    return { state: "setup_required", reason: "paid_by_hours", message: PAID_BY_HOURS_NO_GROUP_MESSAGE };
  }
  const reason = groupSetupReason(workOrder);
  if (reason === "group_missing") return { state: "create" };
  return {
    state: "setup_required",
    reason,
    message: reason === "work_order_not_approved"
      ? "The office needs to approve the job work order before the crew group can be created."
      : "The office needs to set the job work-order amount before the crew group can be created.",
  };
}

export type InvoicePayableRoute = {
  job_id: string;
  route: "hours" | "group" | "group_setup_required";
  group_id: string | null;
  discovery?: GroupDiscovery;
  setup_reason?:
    | "group_missing"
    | "work_order_missing"
    | "work_order_not_approved"
    | "allowance_missing";
};

function groupSetupReason(
  workOrder: Record<string, unknown> | null | undefined,
): InvoicePayableRoute["setup_reason"] {
  return !workOrder
    ? "work_order_missing"
    : workOrder.kind !== "job" || workOrder.status !== "approved" ||
        !workOrder.sealed_content_hash
    ? "work_order_not_approved"
    : !(Number(workOrder.agreed_labour_ex) > 0)
    ? "allowance_missing"
    : "group_missing";
}

/** Price-free routing for jobs the caller has already been authorised to read. */
export async function readInvoicePayableRoutes(
  client: any,
  jobIds: readonly string[],
  groups: readonly Record<string, unknown>[],
  orgId: string,
  memberGroupIds: readonly string[] = [],
  callerUserId: string | null = null,
): Promise<InvoicePayableRoute[]> {
  const ids = [...new Set(jobIds.filter(Boolean))];
  if (!ids.length) return [];
  const { data: flag, error } = await client.from("feature_flags")
    .select("enabled").eq("flag_name", PATIO_PAY_GROUP_ONLY_FLAG).maybeSingle();
  throwQuery(error, "check how these jobs are paid");
  const result: InvoicePayableRoute[] = [];
  for (let offset = 0; offset < ids.length; offset += 25) {
    const jobs = await rowsOf(
      client.from("jobs").select("id, type, work_order_id, org_id").eq("org_id", orgId)
        .in("id", ids.slice(offset, offset + 25)),
      "check the invoice job routes",
    );
    const patioIds = flag?.enabled === true
      ? jobs.filter((job) => job.type === "patio").map((job) => String(job.id))
      : [];
    const supportedIds = jobs.filter((job) =>
      ["fencing", "patio"].includes(String(job.type)) &&
      !groups.some((group) => String(group.job_id) === String(job.id))
    ).map((job) => String(job.id));
    // Pay is read on grouped jobs too, so a crew member already paid by the
    // hour is told so rather than offered a join (20261106160000).
    const payReadIds = jobs.filter((job) => ["fencing", "patio"].includes(String(job.type)))
      .map((job) => String(job.id));
    const workOrderIds = jobs.filter((job) =>
      supportedIds.includes(String(job.id))
    )
      .map((job) => String(job.work_order_id || "")).filter(Boolean);
    const [prior, workOrders] = await Promise.all([
      payReadIds.length
        ? rowsOf(
          client.from("trade_invoice_lines")
            .select(
              "job_id, line_type, description, group_share_id, source_work_order_id, trade_invoices!inner(id, status, user_id, week_start, xero_bill_id, xero_bill_status)",
            )
            .in("job_id", payReadIds),
          "check earlier pay on these jobs",
        )
        : [],
      workOrderIds.length
        ? rowsOf(
          client.from("work_orders")
            .select("id, kind, status, sealed_content_hash, agreed_labour_ex")
            .in("id", workOrderIds),
          "check the group work order setup",
        )
        : [],
    ]);
    const legacyJobs = patioIds.length
      ? await readPatioLegacyHoursJobIds(client, jobs.filter((job) => patioIds.includes(String(job.id))))
      : new Set<string>();
    // Groups the caller is not on: an office removal there stands until the
    // office restores them (20261106170000).
    const selfExcluded = new Set<string>();
    const removals = callerUserId
      ? await standingRemovals(
        client,
        jobs.map((job) => groups.find((row) => String(row.job_id) === String(job.id)))
          .filter((group) => group && !memberGroupIds.includes(String(group.id)))
          .map((group) => String(group!.id)),
        [callerUserId], selfExcluded,
      )
      : new Set<string>();
    for (const job of jobs) {
      const jobId = String(job.id);
      const group = groups.find((row) => String(row.job_id) === jobId);
      const workOrder = workOrders.find((row) =>
        String(row.id) === String(job.work_order_id)
      );
      const normalPay = prior.filter((row: any) => {
        const invoice = Array.isArray(row.trade_invoices)
          ? row.trade_invoices[0]
          : row.trade_invoices;
        return String(row.job_id) === jobId && invoice &&
          invoice.status !== "ops-reject" && isNormalWorkOrderPayLine(row);
      });
      const invoiceOf = (row: any) =>
        Array.isArray(row.trade_invoices) ? row.trade_invoices[0] : row.trade_invoices;
      const unbilledHours = normalPay.filter((row: any) => isPaidHoursLine(row) && !isBilledHoursInvoice(invoiceOf(row)));
      // When every unbilled hours claim is the caller's own saved draft, the
      // note names that draft and its week (the weekly builder no longer
      // shows the line, so the trade could not see what held the group).
      const ownDrafts: UnresolvedHoursClaim[] = Boolean(callerUserId) && unbilledHours.length > 0 &&
          unbilledHours.every((row: any) =>
            String(invoiceOf(row)?.status || "") === "draft" && String(invoiceOf(row)?.user_id || "") === callerUserId
          )
        ? [...new Map(unbilledHours.map((row: any) => {
          const invoice = invoiceOf(row);
          return [String(invoice?.id || ""), {
            userId: String(callerUserId),
            invoiceId: String(invoice?.id || ""),
            status: "draft",
            weekStart: invoice?.week_start ? String(invoice.week_start).slice(0, 10) : null,
          }];
        })).values()]
        : [];
      const discovery = supportedIds.includes(jobId) || group
        ? groupDiscovery(
          group,
          memberGroupIds.includes(String(group?.id)),
          workOrder,
          normalPay.some((row: any) => !isPaidHoursLine(row)),
          Boolean(callerUserId) && normalPay.some((row: any) =>
            isPaidHoursLine(row) && isBilledHoursInvoice(invoiceOf(row)) &&
            String(invoiceOf(row)?.user_id || "") === callerUserId
          ),
          unbilledHours.length > 0,
          {
            didNotWork: Boolean(group) && selfExcluded.has(String(group!.id)),
            removedByOffice: Boolean(group) && removals.has(`${group!.id}:${callerUserId}`),
            ownDrafts,
          },
        )
        : undefined;
      if (group && group.status !== "void") {
        result.push({
          job_id: jobId,
          discovery,
          route: "group",
          group_id: String(group.id),
        });
        continue;
      }
      const legacy = normalPay.some((row: any) => {
        const invoice = Array.isArray(row.trade_invoices)
          ? row.trade_invoices[0]
          : row.trade_invoices;
        return priorPayClaimHoldsHoursRoute(invoice?.status);
      });
      if (!patioIds.includes(jobId) || (legacy && legacyJobs.has(jobId))) {
        result.push({
          job_id: jobId,
          route: "hours",
          group_id: null,
          discovery,
        });
        continue;
      }
      result.push({
        job_id: jobId,
        discovery,
        route: "group_setup_required",
        group_id: null,
        setup_reason: groupSetupReason(workOrder),
      });
    }
  }
  return result;
}

export async function assertPatioPaysThroughGroup(
  client: any,
  lines: readonly FenceLine[],
  excludeInvoiceId: string | null = null,
  // Called once before the refusal when the job has no work order amount, so
  // the office can be asked to set one. Its failure never changes the 409.
  onNoWorkOrderAmount: ((jobId: string) => Promise<unknown>) | null = null,
): Promise<void> {
  const jobIds = [
    ...new Set(
      lines.filter((line) => isNormalWorkOrderPayLine(line) && line.job_id)
        .map((line) => String(line.job_id)).filter(Boolean),
    ),
  ];
  if (jobIds.length === 0) return;
  const { data: flag, error: flagError } = await client.from("feature_flags")
    .select("enabled").eq("flag_name", PATIO_PAY_GROUP_ONLY_FLAG).maybeSingle();
  throwQuery(flagError, "check the patio pay rule");
  if (flag?.enabled !== true) return;
  // Patio pay goes through a group only while groups themselves are on: with
  // group_work_order_v1 off nobody can open or join a group, so refusing hours
  // would leave a patio trade with no way to be paid at all. A failed read of
  // that switch refuses as the patio rule does (it never reads as "off").
  const { data: groupFlag, error: groupFlagError } = await client.from("feature_flags")
    .select("enabled").eq("flag_name", GROUP_WORK_ORDER_FLAG).maybeSingle();
  throwQuery(groupFlagError, "check whether group work orders are on");
  if (groupFlag?.enabled !== true) return;
  const jobs = await rowsOf(
    client.from("jobs").select("id, type, work_order_id, org_id").in("id", jobIds),
    "check the job type",
  );
  const patio = jobs.filter((j) => String(j.type || "") === "patio")
    .map((j) => String(j.id));
  if (patio.length === 0) return;
  const prior = await rowsOf(
    client.from("trade_invoice_lines").select(
      "job_id, line_type, description, group_share_id, source_work_order_id, trade_invoice_id, trade_invoices!inner(status)",
    ).in("job_id", patio),
    "check earlier pay on the job",
  );
  const groups = await rowsOf(
    client.from("group_work_orders").select("job_id, status").in("job_id", patio),
    "check group work orders",
  );
  const legacyJobs = await readPatioLegacyHoursJobIds(client, jobs.filter((job) => patio.includes(String(job.id))));
  for (const jobId of patio) {
    const legacy = prior.some((row: any) => {
      const invoice = Array.isArray(row.trade_invoices) ? row.trade_invoices[0] : row.trade_invoices;
      return String(row.job_id) === jobId &&
        String(row.trade_invoice_id || "") !== String(excludeInvoiceId || "") &&
        priorPayClaimHoldsHoursRoute(invoice?.status) &&
        isNormalWorkOrderPayLine(row);
    });
    const grouped = groups.some((g) =>
      String(g.job_id) === jobId && String(g.status || "") !== "void"
    );
    if (!grouped && legacy && legacyJobs.has(jobId)) continue;
    const job = jobs.find((row) => String(row.id) === jobId);
    const setup = grouped ? null : groupSetupReason(job?.work_order_id
      ? await loadWorkOrder(client, String(job.work_order_id)) : null);
    if (!grouped && setup !== "group_missing" && onNoWorkOrderAmount) {
      await onNoWorkOrderAmount(jobId).catch((e) =>
        console.error("[patio-pay] work order request failed:", (e as Error)?.message)
      );
    }
    throw new GroupWorkOrderError(
      "patio_pay_group_only",
      grouped
        ? "Patio jobs are paid through the group work order. Log your hours on the group and invoice your share."
        : setup === "group_missing"
        ? "Group work order needs setting up. The approved work-order amount is ready; the office needs to set up the crew group before you invoice your share."
        : setup === "work_order_not_approved"
        ? "Group work order needs setting up. The office needs to approve the job work order first."
        : "Group work order needs setting up. The office needs to set the job work-order amount first.",
      409,
    );
  }
}

/**
 * What a weekly invoice hours card may say about groups. A job paid by the
 * hour with no live group carries no group-setup or paid-by-the-hour note:
 * those belong to group jobs. It may still offer Create. The job's own group
 * page keeps the full reason (readTradeGroupWorkOrder).
 */
export function invoiceCardRoute(route: InvoicePayableRoute): InvoicePayableRoute {
  if (route.route !== "hours" || !route.discovery || route.discovery.state === "create") return route;
  const { discovery: _note, ...rest } = route;
  return rest;
}

/** The one plain next step for a job paid through a group work order. */
export function groupRouteNextStep(route: InvoicePayableRoute | null | undefined): string {
  if (!route) {
    return "We could not check how this job is paid. Reload to try again.";
  }
  const discovery = route.discovery;
  if (discovery?.state === "create") {
    return "This job is paid through a group work order. Create the crew group, then add your hours there.";
  }
  if (discovery?.state === "join") {
    return "This job is paid through a group work order. Join the crew group, then add your hours there.";
  }
  if (discovery?.state === "member") {
    return "This job is paid through your crew group. Add your hours there.";
  }
  if (discovery?.message) return discovery.message;
  return route.setup_reason === "work_order_not_approved"
    ? "This job is paid through a group work order. The office needs to approve the job work order first."
    : route.setup_reason === "work_order_missing" || route.setup_reason === "allowance_missing"
    ? "This job is paid through a group work order. The office needs to set the job work-order amount first."
    : "This job is paid through a group work order. Add your hours on the crew group.";
}

/** Drop assignments whose job has a non-void group. A row with no job stays. */
export function withoutGroupJobAssignments<
  T extends { jobs?: { id?: unknown } | null },
>(assignments: readonly T[], groupJobIds: ReadonlySet<string>): T[] {
  return assignments.filter((row) => {
    const id = row.jobs?.id;
    if (id == null || id === "") return true;
    return !groupJobIds.has(String(id));
  });
}

/** Read the database's one crew population. Missing/malformed RPC results
 * refuse rather than quietly granting readiness or opening an empty group.
 */
export async function readGroupWorkOrderCrew(
  client: any,
  jobIds: readonly string[],
): Promise<Map<string, string[]>> {
  const ids = [...new Set(jobIds.filter(Boolean))];
  const crew = new Map<string, Set<string>>(
    ids.map((id) => [id, new Set<string>()]),
  );
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    for (let page = 0;; page++) {
      const { data, error } = await client.rpc("group_work_order_crew", {
        p_job_ids: batch,
      })
        .order("job_id").order("user_id").range(page * 500, page * 500 + 499);
      if (
        error || !Array.isArray(data) || data.some((row: any) =>
          !batch.includes(String(row?.job_id || "")) ||
          typeof row?.user_id !== "string" || !row.user_id
        )
      ) {
        throw new GroupWorkOrderError(
          "group_crew_unreadable",
          "The group crew could not be checked. Try again before continuing.",
          503,
        );
      }
      for (const row of data) crew.get(String(row.job_id))!.add(row.user_id);
      if (data.length < 500) break;
    }
  }
  return new Map([...crew].map(([job, people]) => [job, [...people].sort()]));
}

async function loadShareView(
  client: any,
  group: Record<string, unknown>,
  participants: readonly Record<string, unknown>[],
): Promise<ShareView> {
  const [entries, signoffs, minimum, latestHoursAt, crewByJob] = await Promise
    .all([
      rowsOf(
        client.from("group_work_order_time_entries").select(
          "user_id, work_date, hours, created_at",
        ).eq("group_id", group.id),
        "load hours",
      ),
      rowsOf(
        client.from("job_client_signoffs").select(
          "id, job_id, method, happy, satisfaction_rating, created_at, signature_media_id, waiver_reason, signed_name," + SIGNED_CLIENT_COPY_COLUMNS,
        ).eq("job_id", group.job_id),
        "load the client sign-off",
      ),
      happyMinimum(client),
      latestHoursOnJob(client, String(group.job_id)),
      readGroupWorkOrderCrew(client, [String(group.job_id)]),
    ]);
  // Owner, 6 Nov 2026: a crew member logs their own hours for any day on the
  // job, and logging them is their own confirmation. A member's hours count,
  // booked day or not; the twin of group_work_order_write_split (20261106140000).
  const requiredCrew = new Set(crewByJob.get(String(group.job_id)) || []);
  const memberIds = new Set(participants.map((row) => String(row.user_id)));
  const hoursByUser = new Map<string, number>();
  const counting: { userId: string; workDate: string }[] = [];
  for (const entry of entries) {
    const hours = Number(entry.hours || 0);
    if (!(hours > 0)) continue;
    const userId = String(entry.user_id);
    const workDate = String(entry.work_date || "");
    if (!requiredCrew.has(userId) || !memberIds.has(userId)) continue;
    hoursByUser.set(userId, (hoursByUser.get(userId) || 0) + hours);
    counting.push({ userId, workDate });
  }
  const needsHours = [...requiredCrew]
    .filter((userId) => (hoursByUser.get(userId) || 0) <= 0).sort();
  const rateUsers = [...new Set(counting.map((row) => row.userId))];
  const rates = rateUsers.length === 0 ? [] : await rowsOf(
    client.from("trade_rates").select(
      "user_id, hourly_rate, effective_from, effective_to",
    ).eq("org_id", group.org_id).in("user_id", rateUsers),
    "load rates",
  );
  const needsRate = [...new Set(counting.filter((entry) => {
    const rate = rateOnDay(
      rates.filter((row) => String(row.user_id) === entry.userId).map((
        row,
      ) => ({
        hourly_rate: row.hourly_rate,
        effective_from: row.effective_from == null
          ? null
          : String(row.effective_from),
        effective_to: row.effective_to == null ? null : String(row.effective_to),
      })),
      entry.workDate,
    );
    return rate == null || Math.round(rate * 100) <= 0;
  }).map((entry) => entry.userId))].sort();
  const signed = signoffCounts(
    newestSignoff(signoffs),
    minimum,
    latestHoursAt,
    await legacyFrozenWaiverCounts(client, group, newestSignoff(signoffs)),
    group.signoff_required_after,
  );
  // An approval counts only when it is newer than every hours change. The
  // office can approve for the whole crew (owner, 30 Oct 2026), on the same terms.
  const hoursOfficeApproved = Boolean(group.hours_office_approved_at) &&
    signedAfterHours(group.hours_office_approved_at, latestHoursAt);
  // Nobody approves anyone else's hours (owner, 6 Nov 2026). Kept empty so
  // older screens that still read it never wait on it.
  const needsApproval: string[] = [];
  let awaiting: GroupAwaiting = "ready";
  // P1-13.4: with the sign-off switch off the signature gates nothing, so the
  // state goes on to the next one. client_signed stays the truth.
  if (!signed && await groupSignoffSwitchOn(client)) awaiting = "awaiting_signoff";
  else if (group.split_frozen_at) awaiting = "frozen";
  else if (needsHours.length > 0) awaiting = "awaiting_others";
  else if (needsRate.length > 0) awaiting = "awaiting_rate";
  else if (needsApproval.length > 0) awaiting = "awaiting_crew_approval";
  return { hoursByUser, awaiting, signed, signoff: newestSignoff(signoffs), needsHours, needsRate, needsApproval, hoursOfficeApproved };
}

/** The price-free Create/Join decision used by both Trade entry points. */
export async function readTradeGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  if (!(await groupFeatureOn(client))) return { enabled: false };
  const groupId = String(body.group_id || "");
  const group = groupId ? await loadGroupById(client, groupId) : null;
  if (groupId && !group) {
    throw new GroupWorkOrderError(
      "group_work_order_not_found",
      "That group was not found.",
      404,
    );
  }
  const jobId = String(body.job_id || body.jobId || group?.job_id || "");
  const job = jobId ? await loadJob(client, jobId) : null;
  if (
    !job || !caller.orgId || String(job.org_id) !== caller.orgId ||
    (group && String(group.job_id) !== jobId)
  ) {
    throw new GroupWorkOrderError(
      "group_job_not_found",
      "That job was not found.",
      404,
    );
  }
  const claimFlow = await readSwitch(client, GROUP_CLAIM_FLOW_FLAG);
  const claimGroup = claimFlow ? (group || await loadGroupByJob(client, jobId)) : null;
  const claimMember = claimGroup && (await loadParticipants(client, String(claimGroup.id)))
    .some(row => String(row.user_id) === caller.userId);
  if (
    !caller.isStaff && !claimMember && !(await callerAssigned(client, jobId, caller.userId)) &&
    !(claimFlow && await claimOnJob(client, jobId, caller.userId))
  ) {
    throw new GroupWorkOrderError(
      "group_work_order_not_assigned",
      "You are not allocated to this job.",
      403,
    );
  }
  const existing = group || await loadGroupByJob(client, jobId);
  if (existing && String(existing.org_id) !== caller.orgId) {
    throw new GroupWorkOrderError(
      "group_job_not_found",
      "That job was not found.",
      404,
    );
  }
  const participants = existing
    ? await loadParticipants(client, String(existing.id))
    : [];
  const memberIds =
    participants.some((row) => String(row.user_id) === caller.userId)
      ? [String(existing!.id)]
      : [];
  const [route] = await readInvoicePayableRoutes(
    client,
    [jobId],
    existing ? [existing] : [],
    caller.orgId,
    memberIds,
    caller.userId,
  );
  const discovery = route?.discovery ||
    {
      state: "setup_required",
      reason: "unsupported_job",
      message: "Group work orders are not available for this job.",
    };
  if (discovery.state === "member") {
    return {
      ...await readGroupWorkOrderMyShare(client, caller, {
        group_id: existing!.id,
      }),
      enabled: true,
      discovery,
    };
  }
  return {
    enabled: true,
    job_id: jobId,
    group_id: existing?.id || null,
    participant: false,
    discovery,
  };
}

export async function readGroupWorkOrderMyShare(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  // Before any price is read. A non-participant gets no number.
  requireParticipant(participants, caller.userId);
  const view = await loadShareView(client, group, participants);
  const ownHours = view.hoursByUser.get(caller.userId) || 0;
  const awaiting: GroupAwaiting = view.awaiting === "frozen"
    ? "frozen"
    : ownHours > 0
    ? view.awaiting
    : "needs_hours";
  let pot: number | null = null;
  if (awaiting !== "needs_hours") {
    const workOrder = await loadWorkOrder(client, String(group.work_order_id));
    try {
      pot = group.approved_budget_ex != null ? Number(group.approved_budget_ex) : potFromWorkOrder(await workOrderWithAmountChanges(client, workOrder));
    } catch (error) {
      if (
        !(error instanceof GroupWorkOrderError) ||
        error.code !== "group_pot_missing"
      ) {
        throw error;
      }
    }
  }
  let myShare: number | null = null;
  if (awaiting === "frozen") {
    const shares = await rowsOf(
      client.from("group_work_order_shares").select("user_id, share_ex").eq(
        "group_id",
        group.id,
      ).eq("user_id", caller.userId),
      "load your share",
    );
    myShare = shares[0] ? Number(shares[0].share_ex) : null;
  }
  const response = participantShareResponse({
    groupId: String(group.id),
    clientSigned: view.signed,
    ownHours,
    potEx: pot,
    myShareEx: myShare,
    awaiting,
  });
  if (isAllInBasis(group.pay_basis)) {
    Object.assign(response, {pay_basis: group.pay_basis, budget_includes_super: true});
    if (myShare != null) {
      const pay = await allInSharePay(client, group, myShare);
      Object.assign(response, {my_budget: myShare, my_share: pay.invoice_ex, my_cash_pay: pay.cash_pay, my_super: pay.super_amount, budget_remainder: pay.budget_remainder});
    }
  }
  if (await readGroupClaimFlow(client)) {
    Object.assign(response, { claim: await readGroupClaim(client, String(group.id), caller.userId) });
  }
  return response;
}

async function allInSharePay(client: any, group: Record<string, unknown>, budget: number) {
  const { data, error } = await client.rpc("group_work_order_share_pay", {p_group_id: group.id, p_budget_ex: budget});
  throwQuery(error, "check pay and super within your group allocation");
  if (!data || !(Number(data.invoice_ex) >= 0)) throw new GroupWorkOrderError("group_share_amount_invalid", "Your group allocation could not be checked.", 503);
  const employer = group.pay_basis === GROUP_PAY_BASIS_EMPLOYER_SUPER;
  const inclusive = group.pay_basis === GROUP_PAY_BASIS_INCLUSIVE;
  const canonical = calculateTradeInvoiceMoney({grossEarned: Number(data.invoice_ex), gstOn:false, earningsDate:new Date().toISOString().slice(0,10), superBasis: groupShareInvoiceBasis(group.pay_basis)});
  if (canonical.super_rate !== .12 || (!employer && !inclusive && TRADE_INVOICE_WORKER_WITHHOLD_RATE !== .06) || Math.abs(Number(canonical.company_total_out) - Number(data.company_total_out)) > .001 || Math.abs(Number(canonical.net_pay)-Number(data.cash_pay)) > .001 || Math.abs(Number(canonical.super_amount)-Number(data.super_amount)) > .001) {
    throw new GroupWorkOrderError("group_super_policy_changed", "The office needs to confirm this group's super policy before invoicing.",409);
  }
  return data as Record<string, any>;
}

/** Refuses an all-in share mixed with other work; says which super basis prices it. */
export async function assertAllInGroupInvoiceStandalone(client: any, caller: GroupCaller, body: Record<string, any>): Promise<{ superBasis: TradeInvoiceSuperBasis | null }> {
  const extras = Array.isArray(body.extra_items) ? body.extra_items : [];
  const shareItems = extras.filter(isGroupShareInvoiceItem);
  let superBasis: TradeInvoiceSuperBasis | null = null;
  if (!shareItems.length || !(await groupFeatureOn(client))) return { superBasis };
  for (const item of shareItems) {
    const group = await resolveGroup(client,item);
    if (!isAllInBasis(group.pay_basis)) continue;
    // A full employer-super share is priced on employer_12_v2; an inclusive
    // share (P1-13.4) on inclusive_12_112_v1, its line being the share itself.
    superBasis = groupShareInvoiceBasis(group.pay_basis) ?? superBasis;
    requireParticipant(await loadParticipants(client,String(group.id)),caller.userId);
    if (extras.length !== 1 || Object.keys(body).some(key => !["extra_items","gst_on","notes"].includes(key))) {
      throw new GroupWorkOrderError("group_share_separate_invoice", "Submit this group share with its own button. Other jobs and extras stay on your weekly invoice.",409);
    }
  }
  return { superBasis };
}


const HOLD_WORDS: Record<string, string> = {
  signoff_not_current: "a current sign-off",
  shares_not_final: "the shares to be finalised",
  pool_not_reconciled: "an office check of the pool",
  share_amount_mismatch: "an office check of a share",
  share_duplicate: "an office check of a share",
  participant_without_share: "an office check of the crew",
  no_positive_share: "an office check of the crew",
  group_void: "an office check",
};

function nameList(names: string[]): string {
  return names.length <= 1 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

/** One plain sentence: who the crew's pay is waiting on. */
export function groupHoldSentence(state: Record<string, any>, nameOf: (userId: string) => string): string {
  const people = Array.isArray(state.people) ? state.people : [];
  const invoice = people.filter((p: any) => p.state === "not_invoiced").map((p: any) => nameOf(String(p.user_id)));
  const review = people.filter((p: any) => p.state === "submitted" || p.state === "queried").map((p: any) => nameOf(String(p.user_id)));
  const parts: string[] = [];
  if (invoice.length) parts.push(nameList(invoice) + " to invoice");
  if (review.length) parts.push("the office to approve " + nameList(review));
  for (const reason of Array.isArray(state.reasons) ? state.reasons : []) {
    const words = HOLD_WORDS[String(reason)];
    if (words && !parts.includes(words)) parts.push(words);
  }
  return parts.length ? "Waiting on " + nameList(parts) + "." : "";
}

/** Crew names and status for a participant. Never another trade's money. */
async function readGroupCrewStatus(client: any, caller: GroupCaller, groupId: string) {
  const { data: state, error } = await client.rpc("group_work_order_release_state", { p_group_id: groupId });
  if (error || !state || !Array.isArray(state.people)) {
    // The status is help, not a gate: a failed read shows no crew line and
    // the server still holds payment.
    return {};
  }
  const ids = state.people.map((p: any) => String(p.user_id));
  const users = ids.length
    ? await rowsOf(client.from("users").select("id, name").in("id", ids), "load your crew's names")
    : [];
  const nameOf = (id: string) => {
    const full = String(users.find((u) => String(u.id) === id)?.name || "").trim();
    return full ? full.split(/\s+/)[0] : "A crew member";
  };
  let sources: Record<string, unknown>[] = [];
  if (await readSwitch(client, GROUP_CLAIM_FLOW_FLAG)) {
    try {
      const sourceRead = await client.rpc("group_claim_crew_sources", { p_group_id: groupId });
      if (!sourceRead.error && Array.isArray(sourceRead.data)) sources = sourceRead.data;
      else console.error("[group claim] crew source unavailable");
    } catch { console.error("[group claim] crew source unavailable"); }
  }
  const released = state.released === true;
  return {
    crew_status: state.people.filter((p: any) => p.state !== "no_share").map((p: any) => ({
      name: nameOf(String(p.user_id)),
      me: String(p.user_id) === caller.userId,
      ...(sources.length ? { how: sources.find(row => row.user_id === p.user_id)?.how ?? null } : {}),
      state: released ? "released" : String(p.state),
    })),
    release: {
      released,
      ready: state.ready === true,
      signoff: state.signoff === "client" || state.signoff === "office" ? state.signoff : null,
      total: Number(state.total || 0),
      invoiced: Number(state.invoiced || 0),
      approved: Number(state.approved || 0),
      hold: released ? [] : [groupHoldSentence(state, nameOf)].filter(Boolean),
    },
  };
}

/**
 * Every crew member's hours and the sign-off. Hours only, never rates or pay.
 * Logging your own hours is your confirmation (owner, 6 Nov 2026): nobody
 * approves anyone else's, so crew_approval_required is always false.
 */
async function readGroupCrewHours(client: any, caller: GroupCaller, group: Record<string, unknown>) {
  const participants = await loadParticipants(client, String(group.id));
  const view = await loadShareView(client, group, participants);
  const ids = participants.map((row) => String(row.user_id));
  const users = ids.length ? await rowsOf(client.from("users").select("id, name").in("id", ids), "load your crew's names") : [];
  const required = isAllInBasis(group.pay_basis);
  const crewHours = participants.map((row) => {
    const id = String(row.user_id);
    const full = String(users.find((u) => String(u.id) === id)?.name || "").trim();
    const hours = Math.round((view.hoursByUser.get(id) || 0) * 100) / 100;
    return {
      name: full ? full.split(/\s+/)[0] : "A crew member",
      me: id === caller.userId,
      hours,
      // Confirmed by the person who logged them.
      approved: hours > 0,
      approved_by_office: required && view.hoursOfficeApproved && hours > 0,
    };
  });
  const signoff = view.signed && view.signoff ? view.signoff : null;
  return {
    crew_approval_required: false,
    hours_office_approved: required && view.hoursOfficeApproved,
    crew_hours: crewHours,
    my_hours_approved: crewHours.some((row) => row.me && row.approved),
    client_signoff: signoff ? {
      kind: signoff.method === "office_waiver" ? "office" : "client",
      name: signoff.method === "office_waiver" ? null : (signoff.signed_name ?? null),
      at: signoff.created_at ?? null,
      happy: signoff.happy ?? null,
    } : null,
  };
}

/**
 * Records the crew's payment release for a group share bill before any Xero
 * call. Not ready, or not readable, holds the bill.
 */
export async function claimGroupReleaseForInvoice(
  client: any,
  lines: Record<string, unknown>[],
  actor: string,
): Promise<{ held: false } | { held: true; message: string; hold: string[] }> {
  const shareIds = [...new Set(lines.map((line) => line.group_share_id).filter(Boolean).map(String))];
  if (!shareIds.length) return { held: false };
  const shares = await rowsOf(client.from("group_work_order_shares").select("id, group_id").in("id", shareIds), "check the group release");
  if (shares.length !== shareIds.length) {
    throw new GroupWorkOrderError("group_release_unreadable", "The group payment release could not be checked. This bill is held.", 503);
  }
  const allGroupIds = [...new Set(shares.map((row) => String(row.group_id)))];
  const groups = await rowsOf(client.from("group_work_orders").select("id, pay_basis").in("id", allGroupIds), "check the group release");
  // Older gross groups ride on weekly invoices and keep their per-share
  // office review; the whole-crew release is for all-in groups, which are
  // always invoiced on their own.
  const groupIds = groups.filter((row) => isAllInBasis(row.pay_basis)).map((row) => String(row.id));
  if (!groupIds.length) return { held: false };
  if (groupIds.length !== 1 || allGroupIds.length !== 1) {
    throw new GroupWorkOrderError("group_release_unreadable", "This bill mixes group work and cannot be released. The office needs to check it.", 503);
  }
  const userId = /^user:([0-9a-f-]{36})$/i.exec(actor)?.[1] || null;
  const { data, error } = await client.rpc("claim_group_work_order_release", { p_group_id: groupIds[0], p_actor: actor, p_actor_user_id: userId });
  if (error || !data) {
    throw new GroupWorkOrderError("group_release_unreadable", "The group payment release could not be checked. This bill is held.", 503);
  }
  if (data.claimed === true) return { held: false };
  const state = data.state || {};
  const ids = Array.isArray(state.people) ? state.people.map((p: any) => String(p.user_id)) : [];
  const users = ids.length ? await rowsOf(client.from("users").select("id, name").in("id", ids), "load the crew's names") : [];
  const sentence = groupHoldSentence(state, (id) => String(users.find((u) => String(u.id) === id)?.name || "a crew member").trim());
  return { held: true, message: "Held for the whole crew. " + (sentence || "The group is not ready for payment."), hold: sentence ? [sentence] : [] };
}

/**
 * Owner, 30 Oct 2026: "i dont want to have to click approve from admin. i just
 * want it to release straight from trade into xero. unless it doesnt have
 * client sign off then we can manually tick". A full employer-super group that
 * is ready (every share in, sign-off current, pool reconciled, nothing
 * queried) but not yet released, because its last share was not a crew
 * submit (an office-issued share, or a sign-off given after the last submit),
 * is released by the sweep. Returns one live, unpushed share invoice per such
 * group; the caller pushes it, which claims the release under the job lock and
 * sends every crew bill to Xero as a draft.
 */
export async function readyUnreleasedGroupInvoiceIds(client: any): Promise<string[]> {
  if (!(await groupFeatureOn(client))) return [];
  const groups = await rowsOf(client.from("group_work_orders")
    .select("id, pay_basis, status, split_frozen_at")
    .in("pay_basis", [GROUP_PAY_BASIS_EMPLOYER_SUPER, GROUP_PAY_BASIS_INCLUSIVE]).neq("status", "void"),
    "load groups to release").then((rows) => rows.filter((g) => g.split_frozen_at));
  if (!groups.length) return [];
  const released = await rowsOf(client.from("group_work_order_releases").select("group_id")
    .in("group_id", groups.map((g) => String(g.id))), "load group releases");
  const done = new Set(released.map((r) => String(r.group_id)));
  const ids: string[] = [];
  for (const group of groups) {
    if (done.has(String(group.id))) continue;
    const { data: state, error } = await client.rpc("group_work_order_release_state", { p_group_id: group.id });
    if (error || !state || state.ready !== true || state.released === true) continue;
    const shares = await rowsOf(client.from("group_work_order_shares").select("id").eq("group_id", String(group.id)), "load group shares");
    if (!shares.length) continue;
    const lines = await rowsOf(client.from("trade_invoice_lines").select("trade_invoice_id")
      .in("group_share_id", shares.map((s) => String(s.id))), "load group share lines");
    const invoiceIds = [...new Set(lines.map((row) => String(row.trade_invoice_id)))];
    if (!invoiceIds.length) continue;
    const invoices = await rowsOf(client.from("trade_invoices").select("id, status, xero_bill_id")
      .in("id", invoiceIds).is("pay_run_id", null), "load group share invoices");
    const live = invoices.find((inv) => !inv.xero_bill_id && inv.status === "pending_acknowledgment");
    if (live) ids.push(String(live.id));
  }
  return ids;
}

/** Approved bills of the same released group that are not in Xero yet. */
export async function releasedGroupSiblingInvoiceIds(client: any, invoiceId: string): Promise<string[] | null> {
  const own = await rowsOf(client.from("trade_invoice_lines").select("group_share_id").eq("trade_invoice_id", invoiceId).not("group_share_id", "is", null), "check the group release");
  if (!own.length) return null;
  const share = await rowsOf(client.from("group_work_order_shares").select("group_id").eq("id", String(own[0].group_share_id)), "check the group release");
  if (!share.length) return null;
  const groupId = String(share[0].group_id);
  const released = await rowsOf(client.from("group_work_order_releases").select("group_id").eq("group_id", groupId), "check the group release");
  if (!released.length) return null;
  const allShares = await rowsOf(client.from("group_work_order_shares").select("id").eq("group_id", groupId), "check the group release");
  const lines = await rowsOf(client.from("trade_invoice_lines")
    .select("trade_invoice_id, invoice:trade_invoices!inner(id, status, xero_bill_id, pay_run_id)")
    .in("group_share_id", allShares.map((row) => String(row.id))), "check the group release");
  const ids = new Set<string>();
  for (const row of lines) {
    const invoice = Array.isArray(row.invoice) ? row.invoice[0] : row.invoice;
    // A pay run's invoice is the run's to push, never a released sibling's.
    if (invoice && String(invoice.id) !== invoiceId && !invoice.xero_bill_id && !invoice.pay_run_id && ["approved", "acknowledged"].includes(String(invoice.status))) {
      ids.add(String(invoice.id));
    }
  }
  return [...ids];
}

/** Outstanding own group claims, including older work, for the normal invoice. */
export async function readMyGroupWorkOrders(client: any, caller: GroupCaller) {
  if (!(await groupFeatureOn(client))) return { enabled: false, groups: [] };
  if (!caller.orgId) throw new GroupWorkOrderError("group_org_required", "Your organisation could not be checked.", 403);
  async function paged(make: () => any, what: string) {
    const rows: Record<string,unknown>[] = [];
    for (let offset=0;;offset+=500) {
      const page=await rowsOf(make().range(offset,offset+499),what);
      rows.push(...page); if(page.length<500) return rows;
    }
  }
  const memberships = await paged(() => client.from("group_work_order_participants")
    .select("group_id").eq("user_id",caller.userId).order("group_id"),"load your group work orders");
  const allocations = await paged(() => client.from("job_assignments")
    .select("job_id,status,role,is_ghost,added_by,self_added_status").eq("user_id",caller.userId).order("id"),"load your group allocations");
  // Membership permits a pay claim, never customer contact before acceptance.
  const contactAllowed = new Set(allocations.filter(liveAssignment).filter(bookingGrantsContactAccess).map(row => String(row.job_id)));
  const contactHidden = new Set(allocations.filter(row => !bookingGrantsContactAccess(row)).map(row => String(row.job_id)).filter(id => !contactAllowed.has(id)));
  const memberIds=[...new Set(memberships.map(row=>String(row.group_id)))];
  const assignedIds=[...new Set(allocations.filter(liveAssignment).map(row=>String(row.job_id || "")).filter(Boolean))];
  const byId = new Map<string,Record<string,unknown>>();
  for (const [field,ids] of [["id",memberIds],["job_id",assignedIds]] as const) {
    for(let offset=0;offset<ids.length;offset+=100) {
      const found=await rowsOf(client.from("group_work_orders")
        .select("id, org_id, job_id, work_order_id, status, split_frozen_at, pay_basis, approved_budget_ex")
        .eq("org_id",caller.orgId).in(field,ids.slice(offset,offset+100)).neq("status","void"),"load your group work orders");
      for(const group of found) byId.set(String(group.id),group);
    }
  }
  const groups=[...byId.values()];
  const payableRoutes = await readInvoicePayableRoutes(client, assignedIds, groups, caller.orgId, memberIds, caller.userId);
  const cardRoutes = payableRoutes.map(invoiceCardRoute);
  if (!groups.length) return { enabled: true, groups: [], payable_routes: cardRoutes };
  const jobIds = [...new Set(groups.map(row => String(row.job_id)))];
  const jobs: Record<string,unknown>[] = [], claims: Record<string,unknown>[] = [];
  for(let offset=0;offset<jobIds.length;offset+=100) {
    const batch=jobIds.slice(offset,offset+100);
    jobs.push(...await rowsOf(client.from("jobs").select("id, job_number, client_name, site_suburb, type")
      .eq("org_id",caller.orgId).in("id",batch),"load your group jobs"));
    // A non-draft, non-rejected line already holds the share. Never offer it twice.
    claims.push(...await rowsOf(client.from("trade_invoice_lines")
      .select("job_id, office_review_status, invoice:trade_invoices!inner(id, invoice_number, user_id, status)")
      .eq("line_type",GROUP_SHARE_LINE_TYPE).eq("invoice.user_id",caller.userId)
      .in("job_id",batch),"check your submitted group shares"));
  }
  const claimed = new Map<string, Record<string, unknown>>();
  for (const row of claims) {
    const invoice = Array.isArray(row.invoice) ? row.invoice[0] : row.invoice;
    if (invoice && !GROUP_FENCE_RELEASED_INVOICE_STATUSES.includes(invoice.status)) {
      claimed.set(String(row.job_id), { invoice_id: invoice.id, invoice_number: invoice.invoice_number, status: invoice.status, review: row.office_review_status ?? null });
    }
  }
  const result = [];
  // Sequential reads bound database fan-out; every price still uses the participant guard.
  for (const group of groups) {
    const discovery = payableRoutes.find((route) => route.job_id === String(group.job_id))?.discovery;
    const submitted = claimed.get(String(group.job_id)) || null;
    // Paid shares live in Pay history; a share without a membership is not ours.
    if (submitted && (submitted.status === "paid" || !memberIds.includes(String(group.id)))) continue;
    const job = jobs.find(row => String(row.id) === String(group.job_id));
    if (!job) continue;
    if (!memberIds.includes(String(group.id))) {
      // Allocation grants discovery, never another participant's price or pay.
      result.push({discovery,group_id:group.id,job_id:group.job_id,job_number:job.job_number,client_name:contactHidden.has(String(group.job_id)) && !caller.isStaff ? null : job.client_name,
        site_suburb:job.site_suburb,job_type:job.type,pot_total:null,my_share:null,needs_hours:true,
        client_signed:null,awaiting:discovery?.state === "join" ? "needs_join" : "awaiting_office",
        group_share_office_review_required:true});
      continue;
    }
    const share = await readGroupWorkOrderMyShare(client, caller, { group_id: group.id });
    const projection = share.awaiting === "ready"
      ? (await readSplit(client, String(group.id), false)).find(row => String(row.user_id) === caller.userId)
      : null;
    const projectedBudget = projection ? Number(projection.share_ex) : null;
    const pay = projectedBudget != null && isAllInBasis(group.pay_basis) ? await allInSharePay(client,group,projectedBudget) : null;
    const crew = { ...await readGroupCrewStatus(client, caller, String(group.id)), ...await readGroupCrewHours(client, caller, group) };
    result.push({ ...share, discovery, ...(submitted ? { submitted } : {}), ...crew, projected_my_share: pay ? Number(pay.invoice_ex) : projectedBudget,
      ...(pay ? {projected_my_budget: projectedBudget, projected_cash_pay: pay.cash_pay, projected_super: pay.super_amount, budget_remainder: pay.budget_remainder} : {}), job_id: group.job_id, job_number: job.job_number,
      client_name: contactHidden.has(String(group.job_id)) && !caller.isStaff ? null : job.client_name, site_suburb: job.site_suburb, job_type: job.type });
  }
  return { enabled: true, group_job_ids: jobIds, groups: result, payable_routes: cardRoutes };
}

async function readSplit(
  client: any,
  groupId: string,
  freeze: boolean,
): Promise<Record<string, unknown>[]> {
  const name = freeze
    ? "freeze_group_work_order_split"
    : "project_group_work_order_split";
  const { data, error } = await client.rpc(name, { p_group_id: groupId });
  throwQuery(error, freeze ? "freeze the split" : "price the split");
  const shares = asRecord(data).shares;
  return Array.isArray(shares) ? shares as Record<string, unknown>[] : [];
}

function releasedStatus(status: unknown): boolean {
  return GROUP_FENCE_RELEASED_INVOICE_STATUSES.includes(
    String(
      status || "",
    ) as typeof GROUP_FENCE_RELEASED_INVOICE_STATUSES[number],
  );
}

export async function previewGroupClientLink(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  refuseClientLinkSend(body);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, caller.userId);
  const job = await loadJob(client, String(group.job_id));
  const { data: flag } = await client.from("feature_flags").select("enabled")
    .eq("flag_name", GROUP_WORK_ORDER_CLIENT_LINK_FLAG).maybeSingle();
  const sendingEnabled = flag?.enabled === true;
  // The token is for the office to send to the client. A trade captures
  // the signature on their own phone and never receives the public token.
  const preview: Record<string, unknown> = {
    ok: true,
    sent: false,
    sending_enabled: sendingEnabled,
    send_implemented: false,
    draft_message: draftClientLinkMessage({
      firstName: body.first_name as string | undefined,
      site: String(job?.site_suburb || job?.site_address || ""),
      link: caller.isStaff ? body.link as string | undefined : undefined,
    }),
  };
  if (caller.isStaff) preview.share_token = group.share_token;
  return preview;
}

export async function readGroupWorkOrderPublic(client: any, token: string) {
  await assertGroupEnabled(client);
  const group = await requireTokenGroup(client, token);
  const job = await loadJob(client, String(group.job_id));
  if (!job || String(job.org_id) !== String(group.org_id)) {
    throw new GroupWorkOrderError("group_share_token_invalid", "This sign-off link is not valid.", 404);
  }
  const feedback = await rowsOf(
    client.from("group_work_order_feedback").select("id").eq(
      "group_id",
      group.id,
    ),
    "load feedback",
  );
  return {
    ok: true,
    job_number: job?.job_number || null,
    site_suburb: job?.site_suburb || null,
    job_type: job?.type || null,
    client_signed: await countingSignoff(client, String(group.job_id), group),
    form: clientSignoffForm(job || {}),
    feedback_submitted: feedback.length > 0,
    office_only_notice: OFFICE_FEEDBACK_NOTICE,
  };
}

async function requireTokenGroup(client: any, token: string) {
  const trimmed = String(token || "").trim();
  if (!trimmed) {
    throw new GroupWorkOrderError(
      "group_share_token_required",
      "This sign-off link is missing its code.",
      400,
    );
  }
  const group = await loadGroupByToken(client, trimmed);
  if (!group || group.status === "void") {
    throw new GroupWorkOrderError(
      "group_share_token_invalid",
      "This sign-off link is not valid.",
      404,
    );
  }
  return group;
}

function optionalRating(value: unknown): number | null {
  if (value == null || value === "") return null;
  const rating = Number(value);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new GroupWorkOrderError(
      "group_feedback_rating_invalid",
      "Rate the job from 1 to 5.",
    );
  }
  return rating;
}

function happyFlag(value: unknown): boolean | null {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

async function countingSignoff(
  client: any,
  jobId: string,
  group?: Record<string, unknown> | null,
): Promise<boolean> {
  const [rows, minimum, latestHoursAt] = await Promise.all([
    rowsOf(
      client.from("job_client_signoffs").select(
        "id, job_id, method, happy, satisfaction_rating, created_at, signature_media_id, waiver_reason, signed_name," + SIGNED_CLIENT_COPY_COLUMNS,
      ).eq("job_id", jobId),
      "load the client sign-off",
    ),
    happyMinimum(client),
    latestHoursOnJob(client, jobId),
  ]);
  const latest = newestSignoff(rows);
  const currentGroup = group === undefined ? await loadGroupByJob(client, jobId) : group;
  const legacy = await legacyFrozenWaiverCounts(client, currentGroup, latest);
  return signoffCounts(latest, minimum, latestHoursAt, legacy, currentGroup?.signoff_required_after);
}

/** Current client confirmation guards active groups and patio work on the group route, including missing setup. */
export async function assertGroupClientConfirmationBeforeCompletion(
  client: any, jobId: string, recordOnSite?: () => Promise<unknown>,
): Promise<{ grouped: boolean; requiresConfirmation: boolean; capture: unknown }> {
  const found = await loadGroupByJob(client, jobId);
  const group = found && found.status !== "void" ? found : null;
  let requiresConfirmation = Boolean(group);
  if (!group) {
    const job = await loadJob(client, jobId);
    if (job?.type === "patio") {
      // Reuse the canonical price-free route, including its flag, genuine
      // pre-group work exception and existing-pay checks. Missing setup must
      // not let a group-required job bypass client confirmation.
      const routes = await readInvoicePayableRoutes(client, [jobId], [], String(job.org_id));
      if (!routes[0]) throw new GroupWorkOrderError("group_work_order_unreadable", "Could not check how this job is paid. Refresh before ending the work.", 503);
      requiresConfirmation = routes[0].route === "group_setup_required";
    }
  }
  if (!requiresConfirmation) return { grouped: false, requiresConfirmation: false, capture: null };
  let capture: unknown = null;
  // A newly offered on-site signature is newer evidence, including rejection.
  // Do not hide it behind an earlier office/client approval.
  if (recordOnSite) {
    const attempt = await recordOnSite();
    if (attempt && (attempt as {recorded?:boolean}).recorded === true) capture = attempt;
  }
  const signoffRequired = await groupSignoffSwitchOn(client);
  if (signoffRequired && !(await countingSignoff(client, jobId, group))) {
    throw new GroupWorkOrderError("group_client_signoff_required", "The client must sign off the current work before it can be ended. The office can record the client's signed copy or written confirmation on their behalf.", 409);
  }
  return { grouped: Boolean(group), requiresConfirmation: signoffRequired, capture };
}

async function storeClientSignature(
  client: any,
  group: Record<string, unknown>,
  input: {
    name: string;
    png: string;
    method: "share_link" | "on_site";
    capturedBy: string | null;
    actor: string;
    device: string | null;
    happy: boolean | null;
    rating: number | null;
    confirmation?: { client_confirmed_on: string; work_done: string; outstanding_items: string | null };
    /** On-site only: what the client is not happy with. */
    outstandingItems?: string | null;
    /** On-site only: the app's id for this capture, when it sends one. */
    captureId?: string | null;
  },
) {
  if (await countingSignoff(client, String(group.job_id), group)) {
    return { ok: true, client_signed: true, already_signed: true };
  }
  if (input.method === "on_site") {
    await recordOnSiteSignoffOnce(client, group, input);
    return await finishClientSignature(client, group);
  }
  const { data: media, error: mediaError } = await client.from("job_media")
    .insert({
      job_id: group.job_id,
      type: "photo",
      storage_url: input.png,
      label: "Client signature",
      phase: "signature",
      uploaded_by: input.capturedBy,
    }).select("id").single();
  throwQuery(mediaError, "store the signature");
  const mediaId = (media as { id?: string } | null)?.id;
  if (!mediaId) {
    throw new GroupWorkOrderError(
      "group_work_order_unreadable",
      "Could not store the signature.",
      503,
    );
  }
  const { error } = await client.from("job_client_signoffs").insert({
    org_id: group.org_id,
    job_id: group.job_id,
    method: input.method,
    signed_name: input.name,
    happy: input.happy,
    satisfaction_rating: input.rating,
    signature_media_id: mediaId,
    captured_by: input.capturedBy,
    captured_by_actor: input.actor,
    captured_device: input.device,
    ...(input.confirmation || {}),
  });
  throwQuery(error, "record the client's signature");
  return await finishClientSignature(client, group);
}

/** After a signature is stored: does it count, and stamp an open group signed. */
async function finishClientSignature(client: any, group: Record<string, unknown>) {
  const counts = await countingSignoff(client, String(group.job_id), group);
  if (counts && group.status === "open") {
    const signedAt = new Date().toISOString();
    const { error: stampError } = await client.from("group_work_orders")
      .update({
        status: "client_signed",
        client_signed_at: signedAt,
        updated_at: signedAt,
      }).eq("id", group.id).eq("status", "open");
    throwQuery(stampError, "record the client's signature");
  }
  return { ok: true, client_signed: counts, already_signed: false };
}

export async function clientSignGroupWorkOrder(
  client: any,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await requireTokenGroup(
    client,
    String(body.share_token || ""),
  );
  let confirmation: {client_confirmed_on:string;work_done:string;outstanding_items:string|null} | undefined;
  if (body.form_version === "client-confirmation-v1") {
    const day = String(body.client_confirmed_on || "").trim();
    const work = String(body.work_done || "").trim();
    const notes = String(body.outstanding_items || "").trim();
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0,10);
    if (!validSignoffDay(day) || day > today || !work || work.length > 10000 || notes.length > 10000 || typeof body.happy !== "boolean") {
      throw new GroupWorkOrderError("group_client_form_incomplete", "Enter the work completed, confirmation date and whether you accept the work.", 400);
    }
    confirmation = {client_confirmed_on:day,work_done:work,outstanding_items:notes || null};
  }
  // The public link cannot choose the on-site method. That capture is the
  // participant's signed-in phone.
  return await storeClientSignature(client, group, {
    name: signerName(body.signer_name || body.signature_name),
    png: parseSignature(body.signature_png, true) || "",
    method: "share_link",
    confirmation,
    capturedBy: null,
    actor: "client link",
    device: deviceLabel(body.device || body.captured_device),
    happy: happyFlag(body.happy),
    rating: optionalRating(body.satisfaction_rating),
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A uuid made from a hash, so the same capture always gets the same key. */
function uuidFromHex(hex: string): string {
  const h = hex.slice(0, 32).split("");
  h[12] = "5";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const v = h.join("");
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20)}`;
}

/**
 * Writes one on-site sign-off and its signature image, once per capture, in
 * one database call (record_on_site_client_signoff, 20261106193000). The key
 * is the app's capture id when it sends one, else the group, the person
 * capturing, the signature image and the answers. A second copy of the same
 * capture (double tap, retry after a lost response, even at the same moment)
 * gets the stored row and writes nothing. A capture id sent again with
 * different answers is refused.
 */
async function recordOnSiteSignoffOnce(
  client: any,
  group: Record<string, unknown>,
  input: {
    name: string;
    png: string;
    capturedBy: string | null;
    actor: string;
    device: string | null;
    happy: boolean | null;
    rating: number | null;
    outstandingItems?: string | null;
    captureId?: string | null;
  },
): Promise<void> {
  const answers = await sha256Hex(JSON.stringify([
    input.name, input.happy, input.rating, input.outstandingItems || null, await sha256Hex(input.png),
  ]));
  const scope = `${group.id}:${input.capturedBy || ""}`;
  const key = uuidFromHex(await sha256Hex(
    input.captureId ? `on_site_signoff:capture:${scope}:${input.captureId.toLowerCase()}` : `on_site_signoff:answers:${scope}:${answers}`,
  ));
  const { data, error } = await client.rpc("record_on_site_client_signoff", {
    p_capture_request_id: key,
    p_capture_payload_hash: `sha256:${answers}`,
    p_org_id: group.org_id,
    p_job_id: group.job_id,
    p_signed_name: input.name,
    p_happy: input.happy,
    p_satisfaction_rating: input.rating,
    p_signature_png: input.png,
    p_captured_by: input.capturedBy,
    p_captured_by_actor: input.actor,
    p_captured_device: input.device,
    p_outstanding_items: input.outstandingItems || null,
  });
  throwQuery(error, "record the client's signature");
  const result = (data || {}) as { signoff_id?: string; same_capture?: boolean };
  if (!result.signoff_id) {
    throw new GroupWorkOrderError("group_work_order_unreadable", "Could not store the signature.", 503);
  }
  if (result.same_capture === false) {
    throw new GroupWorkOrderError(
      "group_client_signoff_capture_reused",
      "This sign-off was already saved with different answers. Start a new sign-off.",
      409,
    );
  }
}

/** The app's id for one capture: a uuid, or none. */
function onSiteCaptureId(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !UUID_RE.test(value.trim())) {
    throw new GroupWorkOrderError("group_client_capture_id_invalid", "The sign-off capture id must be a uuid.", 400);
  }
  return value.trim();
}

/** What the client is not happy with, required when they are not happy. */
function onSiteOutstandingItems(happy: boolean | null, value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > 10000) {
    throw new GroupWorkOrderError("group_client_reason_too_long", "Keep what the client is not happy with under 10,000 characters.", 400);
  }
  if (happy === false && !text) {
    throw new GroupWorkOrderError("group_client_reason_required", "Say what the client is not happy with.", 400);
  }
  return text || null;
}

export async function captureGroupClientSignoff(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, caller.userId);
  const happy = happyFlag(body.happy);
  const signed = await storeClientSignature(client, group, {
    name: signerName(body.signer_name || body.signature_name),
    png: parseSignature(body.signature_png, true) || "",
    method: "on_site",
    capturedBy: caller.userId,
    actor: `user:${caller.userId}`,
    device: deviceLabel(body.device || body.captured_device),
    happy,
    rating: optionalRating(body.satisfaction_rating),
    outstandingItems: onSiteOutstandingItems(happy, body.outstanding_items),
    captureId: onSiteCaptureId(body.capture_id),
  });
  const ratings = body.ratings && typeof body.ratings === "object" ? body.ratings as Record<string, unknown> : null;
  // Feedback is for a sign-off that counts. A client who is not happy (or a
  // rating under the bar) leaves the shares locked and is not asked for it,
  // so the stored signature is never followed by a 409 that invites a retry.
  if (ratings && signed.client_signed === true) {
    await submitGroupWorkOrderFeedback(client, {
      ...ratings,
      share_token: group.share_token,
      submitted_via: "on_site",
      free_text: body.note,
    });
  }
  return signed;
}

export async function submitGroupWorkOrderFeedback(
  client: any,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await requireTokenGroup(client, String(body.share_token || ""));
  if (!(await countingSignoff(client, String(group.job_id), group))) {
    throw new GroupWorkOrderError(
      "group_client_signoff_required",
      "The client signs the job before leaving feedback.",
      409,
    );
  }
  const freeText = String(body.free_text || "").trim().slice(0, 4000) || null;
  const via = body.submitted_via === "on_site" ? "on_site" : "share_link";
  const existing = await rowsOf(
    client.from("group_work_order_feedback").select(
      "sales_process_rating, communication_rating, cleanliness_rating, punctuality_rating, crew_rating",
    ).eq("group_id", group.id),
    "load feedback",
  );
  let ratings: number[];
  if (existing.length === 0) {
    const parsed = feedbackRatings(body);
    const { error } = await client.from("group_work_order_feedback").insert({
      group_id: group.id,
      sales_process_rating: parsed.ratings.sales_process,
      sales_process_comment: parsed.comments.sales_process,
      communication_rating: parsed.ratings.communication,
      communication_comment: parsed.comments.communication,
      cleanliness_rating: parsed.ratings.cleanliness,
      cleanliness_comment: parsed.comments.cleanliness,
      punctuality_rating: parsed.ratings.punctuality,
      punctuality_comment: parsed.comments.punctuality,
      crew_rating: parsed.ratings.crew,
      crew_comment: parsed.comments.crew,
      free_text: freeText,
      submitted_via: via,
    });
    throwQuery(error, "save the feedback");
    ratings = FEEDBACK_DIMENSIONS.map((dimension) => parsed.ratings[dimension]);
  } else {
    // A second post cannot change the ratings the Google prompt uses.
    const saved = existing[0];
    ratings = [
      Number(saved.sales_process_rating),
      Number(saved.communication_rating),
      Number(saved.cleanliness_rating),
      Number(saved.punctuality_rating),
      Number(saved.crew_rating),
    ];
  }
  const [url, minimum] = await Promise.all([
    reviewUrl(client),
    happyMinimum(client),
  ]);
  const prompt = promptGoogleReview(ratings, minimum);
  return {
    ok: true,
    office_only_notice: OFFICE_FEEDBACK_NOTICE,
    prompt_google_review: prompt,
    ...(prompt && url ? { google_review_url: url } : {}),
  };
}

async function reviewUrl(client: any): Promise<string | null> {
  const { data, error } = await client.from("group_work_order_settings").select(
    "google_review_url",
  ).eq("id", 1).maybeSingle();
  throwQuery(error, "load review settings");
  return data?.google_review_url ? String(data.google_review_url) : null;
}

export async function readGroupWorkOrderFeedback(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const rows = await rowsOf(
    client.from("group_work_order_feedback").select(
      "sales_process_rating, sales_process_comment, communication_rating, communication_comment, cleanliness_rating, cleanliness_comment, punctuality_rating, punctuality_comment, crew_rating, crew_comment, free_text, submitted_at, submitted_via",
    ).eq("group_id", group.id),
    "load feedback",
  );
  return {
    ok: true,
    group_id: group.id,
    job_id: group.job_id,
    feedback: rows[0] || null,
  };
}

export async function readGroupWorkOrderOffice(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const [participants, entries, shares, feedback, removals] = await Promise.all([
    loadParticipants(client, String(group.id)),
    rowsOf(
      client.from("group_work_order_time_entries").select(
        "user_id, work_date, hours, start_time, finish_time, break_minutes",
      ).eq("group_id", group.id),
      "load hours",
    ),
    rowsOf(
      client.from("group_work_order_shares").select(
        "user_id, hours, points, share_ex, pot_ex",
      ).eq("group_id", group.id),
      "load shares",
    ),
    rowsOf(
      client.from("group_work_order_feedback").select(
        "sales_process_rating, communication_rating, cleanliness_rating, punctuality_rating, crew_rating, free_text, submitted_at",
      ).eq("group_id", group.id),
      "load feedback",
    ),
    // Office removals still standing: their bookings do not make them crew
    // for this group (20261106170000).
    rowsOf(
      client.from("group_work_order_crew_removals").select(
        "user_id, removed_by, removed_at",
      ).eq("group_id", group.id).is("restored_at", null),
      "load removals",
    ),
  ]);
  const [workOrder, view, hoursPay] = await Promise.all([
    loadWorkOrder(client, String(group.work_order_id)),
    loadShareView(client, group, participants),
    readHoursPayOnJob(client, String(group.job_id)),
  ]);
  const potWorkOrder = group.approved_budget_ex != null
    ? workOrder
    : await workOrderWithAmountChanges(client, workOrder);
  const hoursPaid = hoursPay.paid;
  const unresolvedIds = [...hoursPay.unresolved].sort();
  const unresolvedNames = await namesOf(client, unresolvedIds);
  const nameIds = [...new Set([
    ...participants.map((p) => String(p.user_id)),
    ...removals.flatMap((r) => [String(r.user_id), String(r.removed_by)]),
  ])];
  const people = nameIds.length ? await rowsOf(
    client.from("users").select("id, name").in("id", nameIds),
    "load crew names",
  ) : [];
  return {
    ok: true,
    group_id: group.id,
    job_id: group.job_id,
    status: group.status,
    client_signed: view.signed,
    split_frozen: Boolean(group.split_frozen_at),
    awaiting: view.awaiting,
    client_signoff_method: view.signed ? view.signoff?.method : null,
    client_signoff_reason: view.signed ? view.signoff?.waiver_reason : null,
    client_signoff_actor: view.signed ? view.signoff?.captured_by_actor : null,
    pay_basis: group.pay_basis || "gross_v1",
    budget_includes_super: isAllInBasis(group.pay_basis),
    pot_total: group.approved_budget_ex != null ? Number(group.approved_budget_ex) : potWorkOrder
      ? moneyToCents(potWorkOrder.agreed_labour_ex) == null
        ? null
        : centsToMoney(moneyToCents(potWorkOrder.agreed_labour_ex) || 0)
      : null,
    // Crew paid by the hour on this job: left out of the split, and the pot
    // is reduced by what they were paid (20261106160000).
    paid_by_hours: [...hoursPaid].sort(([a], [b]) => a.localeCompare(b))
      .map(([userId, gross]) => ({ user_id: userId, gross_ex: Math.round(gross * 100) / 100 })),
    hours_paid_ex: group.hours_paid_ex == null ? null : Number(group.hours_paid_ex),
    // Hours claims not billed in Xero yet: they hold the freeze until withdrawn
    // or billed (20261106160000).
    hours_claims_unresolved: unresolvedIds.map((userId) => ({
      user_id: userId || null,
      name: unresolvedNames[unresolvedIds.indexOf(userId)] ?? null,
    })),
    needs_hours: view.needsHours,
    needs_rate: view.needsRate,
    needs_approval: view.needsApproval,
    hours_office_approved: view.hoursOfficeApproved,
    participants: participants.map((row) => ({
      user_id: row.user_id,
      name: people.find((p) => p.id === row.user_id)?.name || row.signature_name || null,
      signature_name: row.signature_name || null,
      crew_signed: Boolean(row.crew_signed_at),
    })),
    removed: removals.map((row) => ({
      user_id: row.user_id,
      name: people.find((p) => p.id === row.user_id)?.name || null,
      removed_by: row.removed_by,
      removed_by_name: people.find((p) => p.id === row.removed_by)?.name || null,
      removed_at: row.removed_at,
    })),
    hours: entries,
    shares,
    feedback: feedback[0] || null,
  };
}

export async function unfreezeGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const { data, error } = await client.rpc("unfreeze_group_work_order_split", {
    p_group_id: group.id,
    p_actor: caller.userId,
  });
  throwQuery(error, "reopen the split");
  const payload = asRecord(data);
  return {
    ok: true,
    group_id: group.id,
    split_frozen: false,
    shares: Array.isArray(payload.shares) ? payload.shares : [],
    stripped_invoice_ids: Array.isArray(payload.stripped_invoice_ids)
      ? payload.stripped_invoice_ids
      : [],
  };
}

/**
 * The office approves the crew's hours on their behalf (owner, 30 Oct 2026).
 * Recorded on the group with a reason, never as a crew signature. Someone on
 * the crew cannot approve their own group.
 */
export async function officeApproveGroupHours(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  assertOffice(caller);
  if (!caller.userId) {
    throw new GroupWorkOrderError("operator_access_required", "Sign in as yourself to approve the crew's hours.", 403);
  }
  const group = await resolveGroup(client, body);
  const { data, error } = await client.rpc("office_approve_group_hours", {
    p_group_id: group.id,
    p_actor_user_id: caller.userId,
    p_reason: String(body.reason || ""),
  });
  throwQuery(error, "approve the crew's hours");
  const payload = asRecord(data);
  return { ok: true, group_id: group.id, hours_office_approved: true, approved_at: payload.approved_at ?? null };
}

export async function freezeGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  await assertGroupEnabled(client);
  const group = await resolveGroup(client, body);
  const participants = await loadParticipants(client, String(group.id));
  if (!caller.isStaff) requireParticipant(participants, caller.userId);
  // An hours claim not billed in Xero yet holds the freeze, named
  // (20261106160000). The database refuses it too.
  if (!group.split_frozen_at) {
    const { claims } = await readHoursPayOnJob(client, String(group.job_id));
    if (claims.length > 0) {
      throw new GroupWorkOrderError(
        "group_hours_claim_unresolved",
        await unresolvedHoursClaimMessage(client, claims, "freeze", caller.userId),
        409,
      );
    }
  }
  // The freeze waits for hours, rates and the client sign-off, never for one
  // crew member approving another's hours (owner, 6 Nov 2026).
  const { error } = await client.rpc("freeze_group_work_order_split", {
    p_group_id: group.id,
  });
  throwQuery(error, "freeze the split");
  if (participants.some((row) => String(row.user_id) === caller.userId)) {
    return await readGroupWorkOrderMyShare(client, caller, {
      group_id: group.id,
    });
  }
  return { ok: true, group_id: group.id, split_frozen: true };
}

export async function revokeGroupSignoff(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const { error } = await client.rpc("revoke_group_client_signoff", {
    p_group_id: group.id,
    p_actor: caller.userId,
  });
  throwQuery(error, "revoke the sign-off");
  return { ok: true, revoked: true, group_id: group.id };
}

export async function voidGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const { error } = await client.rpc("void_group_work_order", {
    p_group_id: group.id,
    p_actor: caller.userId,
    p_reason: String(body.reason || "").slice(0, 500),
  });
  throwQuery(error, "void the group");
  return { ok: true, void: true, group_id: group.id };
}

export async function removeGroupWorkOrderParticipant(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const userId = String(body.user_id || body.userId || "").trim();
  if (!userId) {
    throw new GroupWorkOrderError(
      "group_actor_required",
      "Name the person to remove.",
      400,
    );
  }
  const { error } = await client.rpc("remove_group_work_order_participant", {
    p_group_id: group.id,
    p_user: userId,
    p_actor: caller.userId,
  });
  throwQuery(error, "remove the participant");
  await recordWorkOrderPeopleChange(client, { orgId: group.org_id, workOrderId: group.work_order_id,
    jobId: group.job_id, actorUserId: caller.userId, reason: String(body.reason || "").trim(),
    detail: { action: "remove" } });
  return { ok: true, removed: true, group_id: group.id, user_id: userId };
}

/**
 * Office undo of a removal: the person is back on the group and their
 * bookings count again. Recorded with who and when (20261106170000).
 */
export async function restoreGroupWorkOrderParticipant(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const userId = String(body.user_id || body.userId || "").trim();
  if (!userId) {
    throw new GroupWorkOrderError(
      "group_actor_required",
      "Name the person to put back.",
      400,
    );
  }
  const { error } = await client.rpc("restore_group_work_order_participant", {
    p_group_id: group.id,
    p_user: userId,
    p_actor: caller.userId,
  });
  throwQuery(error, "put the participant back");
  await recordWorkOrderPeopleChange(client, { orgId: group.org_id, workOrderId: group.work_order_id,
    jobId: group.job_id, actorUserId: caller.userId, reason: "Person restored to the claim by the office",
    detail: { action: "restore" } });
  return { ok: true, restored: true, group_id: group.id, user_id: userId };
}

export async function rekeyGroupWorkOrder(
  client: any,
  caller: GroupCaller,
  body: Record<string, unknown>,
) {
  assertOffice(caller);
  const group = await resolveGroup(client, body);
  const { data, error } = await client.rpc("rekey_group_work_order", {
    p_group_id: group.id,
    p_actor: caller.userId,
  });
  throwQuery(error, "re-key the group");
  return {
    ok: true,
    group_id: group.id,
    work_order_id: asRecord(data).work_order_id || null,
  };
}

function assertOffice(caller: GroupCaller): void {
  if (caller.isStaff || callerIsStaff(caller.role)) return;
  throw new GroupWorkOrderError(
    "operator_access_required",
    "Feedback and the full split are for the office.",
    403,
  );
}

function clientMoney(item: Record<string, unknown>): number | null {
  const quantity = item.quantity == null ? null : Number(item.quantity);
  const rate = item.rate == null && item.unit_rate == null
    ? null
    : Number(item.rate ?? item.unit_rate);
  if (
    quantity != null && rate != null && Number.isFinite(quantity) &&
    Number.isFinite(rate)
  ) {
    return Number((quantity * rate).toFixed(2));
  }
  for (const key of ["line_total_ex", "amount", "total", "rate", "unit_rate"]) {
    if (item[key] === undefined || item[key] === null || item[key] === "") {
      continue;
    }
    const n = Number(item[key]);
    if (Number.isFinite(n)) return Number(n.toFixed(2));
  }
  return null;
}

export async function resolveGroupShareInvoiceExtra(
  client: any,
  input: { userId: string; item: Record<string, unknown> },
) {
  const shareShaped = Boolean(input.item.group_share_id) ||
    isGroupShareInvoiceItem(input.item);
  // A share-shaped line is refused before any group-table read while the
  // switch is off. A normal line still returns after the flag read.
  if (!(await groupFeatureOn(client))) {
    if (shareShaped) {
      throw new GroupWorkOrderError(
        "group_work_order_disabled",
        "Feature off. Group work orders are switched off.",
        409,
      );
    }
    return null;
  }
  if (input.item.group_share_id && !isGroupShareInvoiceItem(input.item)) {
    throw new GroupWorkOrderError(
      "group_share_line_type_required",
      "A group share has to be submitted as its own line.",
    );
  }
  if (!isGroupShareInvoiceItem(input.item)) return null;
  const group = await resolveGroup(client, input.item);
  const participants = await loadParticipants(client, String(group.id));
  requireParticipant(participants, input.userId);
  const entries = await rowsOf(
    client.from("group_work_order_time_entries").select(
      "user_id, work_date, hours",
    ).eq("group_id", group.id).eq("user_id", input.userId),
    "load hours",
  );
  // Every hour a crew member logged counts, booked day or not (6 Nov 2026).
  const ownHours = entries.reduce((sum, row) => sum + Math.max(0, Number(row.hours || 0)), 0);
  if (ownHours <= 0) {
    throw new GroupWorkOrderError(
      "group_share_hours_missing",
      "Submit your hours on this group before invoicing your share.",
    );
  }
  // Quote only. The line trigger freezes in the same statement as the insert.
  const shares = await readSplit(client, String(group.id), false);
  const mine = shares.find((row) => String(row.user_id) === input.userId);
  if (!mine) {
    throw new GroupWorkOrderError(
      "group_share_not_in_split",
      "You have no share of this group. Check that your rate and hours are on the job.",
    );
  }
  const shareBudget = Number(mine.share_ex);
  const shareEx = isAllInBasis(group.pay_basis) ? Number((await allInSharePay(client,group,shareBudget)).invoice_ex) : shareBudget;
  if (!(shareEx > 0)) {
    throw new GroupWorkOrderError(
      "group_share_zero",
      "Your share of this job rounds to zero, so there is nothing to invoice.",
    );
  }
  const claimed = clientMoney(input.item);
  if (
    claimed != null && moneyToCents(claimed) !== moneyToCents(shareEx)
  ) {
    throw new GroupWorkOrderError(
      "group_share_amount_mismatch",
      "The amount on the group share does not match your share. Reload and submit again.",
      409,
    );
  }
  const job = await loadJob(client, String(group.job_id));
  const jobNumber = String(job?.job_number || input.item.job_number || "");
  return {
    line_type: GROUP_SHARE_LINE_TYPE,
    description: `Group work order share for ${jobNumber || "this job"}`,
    quantity: 1,
    total_hours: 0,
    unit: "ea",
    unit_rate: shareEx,
    line_total_ex: shareEx,
    hourly_rate: null,
    line_date: null,
    work_date: null,
    start_time: null,
    finish_time: null,
    break_minutes: null,
    division: job?.type || null,
    job_id: group.job_id,
    job_number: jobNumber || null,
    client_name: job?.client_name || null,
    site_address:
      [job?.site_address, job?.site_suburb].filter(Boolean).join(", ") ||
      null,
    query_note:
      "Group work order share. Server-priced from the sealed job work order. Not hours times rate.",
    source_work_order_id: null,
    source_trade_invoice_line_id: null,
    deduction_user_id: null,
    deduction_assignment_id: null,
    deduction_trade_rate_id: null,
    line_position: null,
    wo_allocated: null,
    wo_labour_deduction: null,
    wo_labour_lines: null,
    group_share_id: group.split_frozen_at ? mine.id : null,
    // Group shares require an office check even when the wider rollout is off.
    // This is a server-owned stamp, never an approval supplied by the trade.
    office_review_status: "awaiting",
    _hoursFlag: null,
    _woProblems: null,
  };
}

/**
 * The two older invoice doors. While group_work_order_v1 is off this returns
 * before any group-table read: the invoice-line trigger is the safety net.
 * While it is on, a job with a group work order is paid as a share, and a
 * group share cannot be submitted through either door.
 */
export async function assertLegacyInvoiceNotOnGroupJob(
  client: any,
  input: { jobIds: readonly string[]; lines?: readonly FenceLine[] },
): Promise<void> {
  if (!(await groupFeatureOn(client))) return;
  for (const line of input.lines || []) {
    if (isGroupShareLine(line)) {
      throw new GroupWorkOrderError(
        "group_share_wrong_door",
        "A group share is invoiced on the weekly invoice, not this path.",
        409,
      );
    }
  }
  const jobIds = [...new Set(input.jobIds.map((id) => String(id)).filter(Boolean))];
  if (jobIds.length === 0) return;
  const groups = await rowsOf(
    client.from("group_work_orders").select("id, job_id, status").in(
      "job_id",
      jobIds,
    ),
    "check group work orders",
  );
  if (groups.some((row) => row.status !== "void")) {
    throw new GroupWorkOrderError(
      "group_work_order_use_share_path",
      "This job has a group work order. Invoice your share on the weekly invoice.",
      409,
    );
  }
}

export async function assertGroupWorkOrderInvoiceFence(
  client: any,
  input: { userId: string; lines: readonly FenceLine[] },
): Promise<void> {
  if (!(await groupFeatureOn(client))) return;
  const submitting = input.lines.map((line) => ({
    ...line,
    user_id: input.userId,
  }));
  const jobIds = [
    ...new Set(
      submitting.map((line) => String(line.job_id || "")).filter(Boolean),
    ),
  ];
  if (jobIds.length === 0) return;
  const lines = await rowsOf(
    client.from("trade_invoice_lines").select(
      "job_id, line_type, description, source_work_order_id, group_share_id, trade_invoice_id",
    ).in("job_id", jobIds),
    "check existing claims",
  );
  const invoiceIds = [
    ...new Set(lines.map((row) => String(row.trade_invoice_id || ""))),
  ]
    .filter(Boolean);
  const invoices = invoiceIds.length === 0 ? [] : await rowsOf(
    client.from("trade_invoices").select("id, status, user_id").in(
      "id",
      invoiceIds,
    ),
    "check existing claims",
  );
  const byId = new Map(invoices.map((row) => [String(row.id), row]));
  const live: FenceLine[] = lines.filter((row) => {
    const invoice = byId.get(String(row.trade_invoice_id || ""));
    return invoice && !releasedStatus(invoice.status);
  }).map((row) => {
    const owner = byId.get(String(row.trade_invoice_id || ""))?.user_id;
    return {
      job_id: row.job_id == null ? null : String(row.job_id),
      line_type: row.line_type == null ? null : String(row.line_type),
      description: row.description == null ? null : String(row.description),
      source_work_order_id: row.source_work_order_id == null
        ? null
        : String(row.source_work_order_id),
      group_share_id: row.group_share_id == null
        ? null
        : String(row.group_share_id),
      user_id: owner == null ? null : String(owner),
    };
  });
  const problem = findFenceProblem(input.userId, submitting, live);
  if (problem) {
    throw new GroupWorkOrderError(problem.code, problem.message, 409);
  }
}

/** The seed URL. Responses read group_work_order_settings, never this constant. */
export const GROUP_REVIEW_URL_SEED = SEEDED_GOOGLE_REVIEW_URL;

export function groupBody(value: unknown): Record<string, unknown> {
  return asRecord(value);
}

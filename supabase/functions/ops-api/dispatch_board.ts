// deno-lint-ignore-file no-explicit-any
// Dispatch v2 board: which jobs the Dispatch list shows, in which stage group,
// Active or Archive, and what each card carries (full name, days in stage,
// install date, deposit, the moves the header rail may offer, the Arrival line).
// Contract: docs/dispatch-v2-board-contract.md.
//
// Opt-in: `pipeline&dispatch=1&board=v2`. Without `board=v2` the v1 Dispatch
// list (dispatch_job_list.ts, dispatch_stage.ts) answers exactly as before.
//
// The rules here are pure. The reads live at the bottom of this file and are
// called from `pipeline` in index.ts; `dispatch_arrival` (one job) also lives
// here. Nothing in this module writes anything.
//
// The plain rules, in business words:
// - A job is on the board when its REAL pipeline status is Order Materials,
//   Awaiting Supplier, Order Confirmed, Schedule Install, Scheduled, In
//   Progress or Rectification (fencing, patio, decking). A repair is on it
//   when its Repairs board stage is Materials or Scheduled. Nothing earlier,
//   no make-safes, no other types. Dispatch's own v1 stage
//   (job_dispatch_state) never decides this.
// - In Progress and Rectification are on the board (Shaun, 27 Oct 2026)
//   because that is where extra materials get ordered once a crew is on site:
//   a flashing, a downpipe, a fix-up part. They stay Active for as long as the
//   job is at that stage, whatever the install day.
// - Archive is Dispatch's own and never changes the real status. A Scheduled
//   job (or one already moved past Rectification) goes to Archive the day
//   after its last install day, Perth time. Archive shows the last 30 days; a
//   search finds older ones.
// - A Scheduled job with no install booked stays Active with a flag.
// - Each supplier order on a card carries its material stage and who it is
//   waiting on (dispatch_v2_material_stage.ts). A card is "waiting on us" when
//   any order is, or when the job itself is (Order Materials with nothing
//   ordered yet, Schedule Install).

import { STATUS_LABELS } from "../_shared/stage-gate/job-state-machine.ts";
import { dispatchScheduleWarnings } from "./dispatch_schedule_warnings.ts";
import { insuranceRepairStage } from "./insurance_repairs_board.ts";
import { dispatchWorkType } from "./dispatch_job_list.ts";
import {
  type DispatchInstallBooking,
  dispatchInstallBookingsByJob,
  dispatchInstallDay,
  isDispatchInstallBooking,
} from "./dispatch_install.ts";
import {
  isDispatchDeliveryCounted,
  isDispatchDeliveryDate,
} from "./dispatch_deliveries.ts";
import { fetchAllRows, fetchAllRowsInChunks } from "./makesafe_compact_reads.ts";
import { isDispatchPdfCandidate } from "./dispatch_v2_order_documents.ts";
import {
  type DispatchV2DateMode,
  type DispatchV2Fulfilment,
  dispatchV2FulfilmentOf,
} from "./dispatch_v2_emails.ts";
import {
  DISPATCH_BOOK_INSTALL_TODO,
  type DispatchMaterialStageKey,
  dispatchMaterialStageLabel,
  type DispatchMaterialStageReply,
  type DispatchMaterialStageReplyNote,
  type DispatchMaterialStageShown,
  dispatchMaterialTodo,
  type DispatchMaterialWaitingOn,
  dispatchMaterialWaitingOn,
  dispatchPoMaterialStage,
  dispatchShortDay,
  dispatchV2BoxStage,
  type DispatchV2BoxStage,
} from "./dispatch_v2_material_stage.ts";
import {
  type DispatchEarliestInstall,
  dispatchEarliestInstall,
} from "./dispatch_v2_working_days.ts";
import {
  type DispatchV2Accounts,
  dispatchV2AccountsOf,
  dispatchV2ApprovedNameFor,
  dispatchV2TermsFor,
} from "./dispatch_v2_payment.ts";
import {
  dispatchV2ReplyFlagged,
  OUR_SENT_ORDER_SENDER_VIA,
} from "./dispatch_v2_replies_store.ts";
import { supplierKeyOf } from "./dispatch_v2_replies_rules.ts";

// ── The request ─────────────────────────────────────────────────────────────

export const DISPATCH_BOARD_PARAM = "board";
export const DISPATCH_BOARD_V2 = "v2";
export const DISPATCH_BOARD_VIEW_PARAM = "view";

export type DispatchBoardView = "active" | "archive";

export type DispatchBoardRequest = { view: DispatchBoardView };

// `board=v2` only means something on the Dispatch list (`dispatch=1`). The
// view defaults to Active; anything other than `archive` is Active.
export function dispatchBoardRequest(
  params: { get(name: string): string | null },
): DispatchBoardRequest | null {
  if (params.get("dispatch") !== "1") return null;
  if (params.get(DISPATCH_BOARD_PARAM) !== DISPATCH_BOARD_V2) return null;
  const view = params.get(DISPATCH_BOARD_VIEW_PARAM) === "archive"
    ? "archive"
    : "active";
  return { view };
}

// ── The stages ──────────────────────────────────────────────────────────────

// The real pipeline statuses the board shows, in pipeline order. These are
// jobs.status values, moved by the existing `update_job_status` action.
export const DISPATCH_BOARD_STATUSES = [
  "order_materials",
  "awaiting_supplier",
  "order_confirmed",
  "schedule_install",
  "scheduled",
  "in_progress",
  "rectification",
] as const;

// The two board stages a crew has already been on site for. A job here stays
// Active whatever its install day, and its orders made from then on are
// extra orders.
export const DISPATCH_BOARD_ON_SITE_STATUSES = [
  "in_progress",
  "rectification",
];

function isOnSiteStage(stage: { track: string; key: string }): boolean {
  return stage.track === "pipeline" &&
    DISPATCH_BOARD_ON_SITE_STATUSES.includes(stage.key);
}

// The Repairs board stages the board shows, in order. These live in
// jobs.metadata.repair_stage and are moved by `update_repair_stage`.
export const DISPATCH_BOARD_REPAIR_STAGES = ["materials", "scheduled"] as const;

// Every real status after Rectification. A job here has left Dispatch's
// window; it is only ever seen in Archive (by its install day).
export const DISPATCH_BOARD_AFTER_STATUSES = [
  "complete",
  "final_payment",
  "invoiced",
  "get_review",
  "archived",
];

// Repairs board stages after Scheduled.
export const DISPATCH_BOARD_REPAIR_AFTER_STAGES = ["on_site", "complete"];

// The work types the board lists. Make-safe, insurance, miscellaneous and
// quick quote jobs are never on it, even for a search.
export const DISPATCH_BOARD_WORK_TYPES = [
  "fencing",
  "patio",
  "decking",
  "repair",
];

export const DISPATCH_BOARD_ARCHIVE_DAYS = 30;

// The archive read looks this many days further back than the 30 shown, so a
// multi-day install whose first day is older than 30 days still comes back
// when its last day is inside the 30 (the pure rule below makes the final cut).
export const DISPATCH_BOARD_ARCHIVE_LOOKBACK_DAYS = 14;

// Past this many candidate jobs the archive read stops narrowing the job read
// by id (a very long id list would make the request URL too long) and reads
// every accepted job instead. Same answer, just slower.
export const DISPATCH_BOARD_ARCHIVE_ID_LIMIT = 300;

// The Active view's database filter, one flat PostgREST `or`: a job in one of
// the seven statuses, or a repair-family job (whose Repairs board stage is only
// known in code, below). The status floor and the make-safe filter of the v1
// list still apply on top of this.
export const DISPATCH_BOARD_ACTIVE_FILTER =
  `status.in.(${DISPATCH_BOARD_STATUSES.join(",")}),` +
  "type.eq.repair,metadata->>ses_family.eq.repair,metadata->>makesafe_job_family.eq.repair";

export type DispatchBoardTrack = "pipeline" | "repairs";

export type DispatchBoardStage = {
  track: DispatchBoardTrack;
  key: string;
  label: string;
  // 1-based position in its track's stage list; 0 for a stage after the window.
  order: number;
  // window = one of the board stages; after = past Scheduled (Archive only).
  phase: "window" | "after";
};

const REPAIR_STAGE_LABELS: Record<string, string> = {
  wo_in: "WO In",
  scoping: "Scoping",
  quoted: "Quoted",
  variation: "Variation",
  approved: "Approved",
  materials: "Materials",
  scheduled: "Scheduled",
  on_site: "On Site",
  complete: "Complete",
};

function token(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

export function dispatchBoardStatusLabel(status: string): string {
  return STATUS_LABELS[status] || status;
}

// The stage list the header rail draws, per track, in order.
export function dispatchBoardStageList(track: DispatchBoardTrack) {
  const keys: readonly string[] = track === "repairs"
    ? DISPATCH_BOARD_REPAIR_STAGES
    : DISPATCH_BOARD_STATUSES;
  return keys.map((key, index) => ({
    track,
    key,
    label: track === "repairs"
      ? REPAIR_STAGE_LABELS[key]
      : dispatchBoardStatusLabel(key),
    order: index + 1,
  }));
}

// The job row as the Dispatch list reads it (index.ts `pipeline`): type,
// status and the `ds_` family and Repairs stage aliases.
export type DispatchBoardJob = {
  id?: string | null;
  type?: string | null;
  status?: string | null;
  job_number?: string | null;
  client_name?: string | null;
  site_suburb?: string | null;
  scheduled_at?: string | null;
  ds_ses_family?: string | null;
  ds_makesafe_family?: string | null;
  ds_repair_stage?: string | null;
};

// The Repairs board stage of a repair, by the Repairs board's own reader: a
// stamped metadata.repair_stage wins, else it is read from the job status.
function repairBoardStage(job: DispatchBoardJob): string {
  return insuranceRepairStage({
    repair_stage: job?.ds_repair_stage,
    status: job?.status,
  });
}

// Where a job sits on the board, or null when it is not a board job at all.
export function dispatchBoardStage(
  job: DispatchBoardJob,
): DispatchBoardStage | null {
  const workType = dispatchWorkType(job);
  if (!DISPATCH_BOARD_WORK_TYPES.includes(workType)) return null;
  if (workType === "repair") {
    const stage = repairBoardStage(job);
    const at = (DISPATCH_BOARD_REPAIR_STAGES as readonly string[]).indexOf(
      stage,
    );
    if (at >= 0) {
      return {
        track: "repairs",
        key: stage,
        label: REPAIR_STAGE_LABELS[stage],
        order: at + 1,
        phase: "window",
      };
    }
    if (DISPATCH_BOARD_REPAIR_AFTER_STAGES.includes(stage)) {
      return {
        track: "repairs",
        key: stage,
        label: REPAIR_STAGE_LABELS[stage] || stage,
        order: 0,
        phase: "after",
      };
    }
    return null;
  }
  const status = token(job?.status);
  const at = (DISPATCH_BOARD_STATUSES as readonly string[]).indexOf(status);
  if (at >= 0) {
    return {
      track: "pipeline",
      key: status,
      label: dispatchBoardStatusLabel(status),
      order: at + 1,
      phase: "window",
    };
  }
  if (DISPATCH_BOARD_AFTER_STATUSES.includes(status)) {
    return {
      track: "pipeline",
      key: status,
      label: dispatchBoardStatusLabel(status),
      order: 0,
      phase: "after",
    };
  }
  return null;
}

// ── Perth days ──────────────────────────────────────────────────────────────

// Perth is UTC+8 all year (no daylight saving), so a fixed offset is exact.
const PERTH_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function ymd(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

// The Perth calendar day of a timestamp, YYYY-MM-DD.
export function perthDayOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + PERTH_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return new Date(ms + days * DAY_MS).toISOString().slice(0, 10);
}

// Whole calendar days from `from` to `to` (both YYYY-MM-DD).
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) /
      DAY_MS,
  );
}

// ── The install ─────────────────────────────────────────────────────────────

export type DispatchBoardInstall = {
  booked: boolean;
  // The day the card shows: the earliest install day on or after today, else
  // the latest one (dispatch_install.ts, the v1 rule).
  day: string | null;
  first_day: string | null;
  // The last day of the install, counting a booking's scheduled_end.
  last_day: string | null;
  // The day the job goes to Archive (last_day + 1), when it is Scheduled.
  archive_on: string | null;
  // Every install day is before today.
  passed: boolean;
  // Every install booking on `day` is still tentative.
  tentative: boolean;
};

// The install from the job's install bookings (any rows: cancelled, ghost,
// observer and non-install rows are left out here, as in dispatch_install.ts).
export function dispatchBoardInstall(
  bookings: DispatchInstallBooking[] | null | undefined,
  today: string,
): DispatchBoardInstall {
  const installs = (bookings || []).filter(isDispatchInstallBooking);
  if (installs.length === 0) {
    return {
      booked: false,
      day: null,
      first_day: null,
      last_day: null,
      archive_on: null,
      passed: false,
      tentative: false,
    };
  }
  let first: string | null = null;
  let last: string | null = null;
  for (const row of installs) {
    const start = ymd(row.scheduled_date) as string;
    const end = ymd(row.scheduled_end);
    const finish = end && end > start ? end : start;
    if (!first || start < first) first = start;
    if (!last || finish > last) last = finish;
  }
  const { day } = dispatchInstallDay(installs, today);
  const onDay = installs.filter((row) => ymd(row.scheduled_date) === day);
  return {
    booked: true,
    day,
    first_day: first,
    last_day: last,
    archive_on: last ? addDays(last, 1) : null,
    passed: !!last && last < today,
    tentative: onDay.length > 0 &&
      onDay.every((row) => token(row.confirmation_status) === "tentative"),
  };
}

// ── Active or Archive ───────────────────────────────────────────────────────

// Which view a board job belongs in, or null when it is in neither (a job past
// Scheduled with no install booking: there is no day to place it by).
// `install` null means the bookings read failed: a window job then stays
// Active (never hidden), and nothing can be placed in Archive.
export function dispatchBoardPlacement(
  stage: DispatchBoardStage,
  install: DispatchBoardInstall | null,
): DispatchBoardView | null {
  if (stage.phase === "after") {
    return install && install.booked ? "archive" : null;
  }
  // Only Scheduled leaves for Archive by date. An earlier stage with an install
  // day already gone (a tentative placeholder that slipped) stays Active, and
  // the card says the day has passed.
  if (stage.key !== "scheduled") return "active";
  if (install && install.booked && install.passed) return "archive";
  return "active";
}

// Whether an Archive job is inside the window shown (the last 30 days by its
// last install day). A search shows every Archive job, however old.
export function dispatchBoardInArchiveWindow(
  install: DispatchBoardInstall | null,
  today: string,
  searching: boolean,
): boolean {
  if (searching) return true;
  if (!install?.last_day) return false;
  return install.last_day >= addDays(today, -DISPATCH_BOARD_ARCHIVE_DAYS);
}

// ── Days in stage ───────────────────────────────────────────────────────────

// One status or Repairs-stage change, as the list reads it from job_events:
// `status_changed` (update_job_status, detail_json.new_status) and
// `repair_stage_changed` (update_repair_stage, detail_json.to_stage).
export type DispatchBoardStageEvent = {
  job_id?: string | null;
  event_type?: string | null;
  created_at?: string | null;
  ev_status?: string | null;
  ev_stage?: string | null;
};

export const DISPATCH_BOARD_STAGE_EVENT_TYPES = [
  "status_changed",
  "repair_stage_changed",
];

export const DISPATCH_BOARD_STAGE_EVENT_SELECT =
  "id, job_id, event_type, created_at, ev_status:detail_json->>new_status, ev_stage:detail_json->>to_stage";

export type DispatchBoardDaysSource =
  | "status_event"
  | "repair_stage_event"
  | "status_stamp"
  | "unknown";

// When the job came into the stage it is in now: the change that moved it in,
// oldest to newest, so a re-save of the same status does not restart the
// count and a move out and back in does.
function enteredAt(
  events: DispatchBoardStageEvent[],
  valueOf: (event: DispatchBoardStageEvent) => string | null,
  current: string,
): string | null {
  const sorted = [...events].sort((a, b) =>
    String(a.created_at ?? "") < String(b.created_at ?? "") ? -1 : 1
  );
  let previous: string | null = null;
  let since: string | null = null;
  for (const event of sorted) {
    const value = valueOf(event);
    if (value === null) continue;
    if (value === current && previous !== current) {
      since = event.created_at ?? null;
    }
    previous = value;
  }
  return since;
}

export function dispatchBoardStageSince(
  job: DispatchBoardJob,
  stage: DispatchBoardStage,
  events: DispatchBoardStageEvent[],
): { since: string | null; source: DispatchBoardDaysSource } {
  const status = token(job?.status);
  if (stage.track === "repairs") {
    // A stamped stage moved on the Repairs board: its own change events.
    if (token(job?.ds_repair_stage) === stage.key) {
      const since = enteredAt(
        events.filter((e) => e.event_type === "repair_stage_changed"),
        (e) => (e.ev_stage ? token(e.ev_stage) : null),
        stage.key,
      );
      return since
        ? { since, source: "repair_stage_event" }
        : { since: null, source: "unknown" };
    }
    // An unstamped repair reads its stage from the status, so the status
    // changes say when it came in (each mapped to its Repairs stage).
    const since = enteredAt(
      events.filter((e) => e.event_type === "status_changed"),
      (e) =>
        e.ev_status ? insuranceRepairStage({ status: e.ev_status }) : null,
      stage.key,
    );
    return since
      ? { since, source: "status_event" }
      : { since: null, source: "unknown" };
  }
  const since = enteredAt(
    events.filter((e) => e.event_type === "status_changed"),
    (e) => (e.ev_status ? token(e.ev_status) : null),
    status,
  );
  if (since) return { since, source: "status_event" };
  // Scheduled is the one board status with its own stamp on the job.
  if (status === "scheduled" && job?.scheduled_at) {
    return { since: job.scheduled_at, source: "status_stamp" };
  }
  return { since: null, source: "unknown" };
}

// ── Deposit ─────────────────────────────────────────────────────────────────

export type DispatchBoardDeposit = {
  required: boolean;
  paid: boolean | null;
  state: "paid" | "not_paid" | "not_required" | "unknown";
};

// Insurance repairs take no deposit. Every other board job needs one; paid is
// the Ops Dash rule (pipeline's `deposit_paid`: a PAID ACCREC invoice whose
// reference carries DEP). A failed invoice read is `unknown`, never "not paid".
export function dispatchBoardDeposit(
  workType: string,
  invoice: { deposit_paid?: boolean } | null,
  invoicesReadOk: boolean,
): DispatchBoardDeposit {
  if (workType === "repair") {
    return { required: false, paid: null, state: "not_required" };
  }
  if (!invoicesReadOk) return { required: true, paid: null, state: "unknown" };
  const paid = invoice?.deposit_paid === true;
  return { required: true, paid, state: paid ? "paid" : "not_paid" };
}

// ── Moves (the header rail) ─────────────────────────────────────────────────

export type DispatchBoardMoves = {
  // The existing ops-api action the screen calls to move the job.
  action: "update_job_status" | "update_repair_stage";
  // The body field that carries the target stage.
  field: "status" | "stage";
  current: string;
  targets: Array<{
    key: string;
    label: string;
    direction: "forward" | "back";
  }>;
};

// Every other stage in the job's track, forwards and backwards (both ruled
// allowed, with the same confirm). Null for a job past Scheduled: it is moved
// from the Ops Dash, not from Dispatch.
export function dispatchBoardMoves(
  stage: DispatchBoardStage,
): DispatchBoardMoves | null {
  if (stage.phase !== "window") return null;
  const list = dispatchBoardStageList(stage.track);
  return {
    action: stage.track === "repairs"
      ? "update_repair_stage"
      : "update_job_status",
    field: stage.track === "repairs" ? "stage" : "status",
    current: stage.key,
    targets: list
      .filter((entry) => entry.key !== stage.key)
      .map((entry) => ({
        key: entry.key,
        label: entry.label,
        direction: entry.order > stage.order ? "forward" : "back",
      })),
  };
}

// ── The Arrival line ────────────────────────────────────────────────────────

// A supplier box (job_material_suppliers) with the v2 arrival columns
// (migration 20261023160000_dispatch_v2_board_arrival_dates.sql). In v2 one
// supplier box is one order: one email, one delivery date.
export type DispatchBoardSupplierBox = {
  id?: string | null;
  job_id?: string | null;
  supplier_id?: string | null;
  supplier_name?: string | null;
  position?: number | null;
  created_at?: string | null;
  delivery_date?: string | null;
  delivery_date_confirmed_at?: string | null;
  delivery_date_source?: string | null;
  delivery_date_set_at?: string | null;
  delivery_date_set_by_email?: string | null;
  // The material stage a person set (migration
  // 20261028170000_dispatch_v2_material_stages.sql).
  material_stage?: string | null;
  material_stage_set_at?: string | null;
  material_stage_set_by_email?: string | null;
  // Mark paid (migration 20261029120100_dispatch_v2_box_paid.sql).
  paid_at?: string | null;
  paid_by_email?: string | null;
  // Pay on pickup / delivery (migration 20261029120200_dispatch_v2_box_pay_on.sql).
  pay_on?: string | null;
  pay_on_set_at?: string | null;
  pay_on_set_by_email?: string | null;
  // The latest hand pick of Awaiting payment (migration
  // 20261029120300_dispatch_v2_box_payment_reopened.sql).
  payment_reopened_at?: string | null;
  // ASAP or Pick a date (migration 20261030120000_dispatch_v2_box_date_mode.sql).
  order_date_mode?: string | null;
  // Follow-up & on-site proof (migration 20261201110000_dispatch_site_check_delivery_plan.sql).
  last_followup_at?: string | null;
  last_followup_kind?: string | null;
  remittance_sent_at?: string | null;
  pre_delivery_checked_at?: string | null;
  on_site_confirmed_at?: string | null;
  on_site_confirmed_by?: string | null;
  on_site_source?: string | null;
  on_site_note?: string | null;
  on_site_issue_flag?: boolean | null;
  on_site_issue_note?: string | null;
};

export const DISPATCH_BOARD_BOX_SELECT =
  "id, job_id, supplier_id, supplier_name, position, created_at, delivery_date, delivery_date_confirmed_at, delivery_date_source, delivery_date_set_at, delivery_date_set_by_email, material_stage, material_stage_set_at, material_stage_set_by_email, paid_at, paid_by_email, pay_on, pay_on_set_at, pay_on_set_by_email, payment_reopened_at, order_date_mode, last_followup_at, last_followup_kind, remittance_sent_at, pre_delivery_checked_at, on_site_confirmed_at, on_site_confirmed_by, on_site_source, on_site_note, on_site_issue_flag, on_site_issue_note";

// The material lines in the boxes, only for the material stage: which lines
// are still to be ordered, and when each last changed.
export const DISPATCH_BOARD_LINE_SELECT =
  "id, job_id, supplier_id, status, dispatch_order_email_id, purchase_order_id, created_at, updated_at";

// The v2 supplier order emails that really went (status sent), and those
// saved as drafts and not sent yet (status draft; Needs you now "Order
// drafted", Shaun 13 Nov 2026). A test copy to admin@ is never status sent,
// so it never counts as an order sent; only status sent ones ever count as
// sent (dispatchArrival filters them). The table comes with the supplier
// order emails slice
// (20261023214200_dispatch_v2_emails_draft_list_and_order_emails.sql).
export const DISPATCH_BOARD_SENT_EMAIL_SELECT =
  "id, job_id, supplier_id, status, sent_at, delivery_date, body_text";
// The statuses the board reads: sent, and draft for order_drafted.
export const DISPATCH_BOARD_EMAIL_STATUSES = ["sent", "draft"];

// The account list (on account or pay first): which approved entry each Xero
// supplier is linked to, and each entry's on_account (migration
// 20261029120000_dispatch_v2_on_account_suppliers.sql).
export const DISPATCH_ACCOUNT_LINK_SELECT = "supplier_id, approved_id";
export const DISPATCH_ACCOUNT_ENTRY_SELECT = "id, name, active, on_account";

// Matched supplier replies (dispatch_v2_supplier_emails, migration
// 20261023230000_dispatch_v2_replies_tables.sql): the reply step of the
// material stage (contract section 3c). snippet, delivery_date and
// provider_message_id say whether the reply has a PDF, a date or a price
// (dispatchV2ReplyHasSubstance); only such a reply moves a box.
//
// Items 17 and 5 (18 Nov 2026): supplier_key, supplier_name, sender_via and
// dismissed_at too, for the Supplier replied tags (dispatchBoardReplies) and
// for the reply that stops Follow up (replied_at on each order).
export const DISPATCH_BOARD_REPLY_SELECT =
  "id, job_id, state, order_id, received_at, matched_at, rung, snippet, delivery_date, provider_message_id, supplier_key, supplier_name, sender_via, dismissed_at";

// The open delivery date suggestions (dispatch_v2_delivery_suggestions):
// Needs you now's "Accept X date" without opening the job (item 5a).
export const DISPATCH_BOARD_SUGGESTION_SELECT =
  "id, job_id, order_id, email_id, supplier_name, delivery_date, state";
const DISPATCH_V2_REPLIES_SWITCH = "dispatch_v2_replies_v1";

export type DispatchBoardSentEmail = {
  id?: string | null;
  job_id?: string | null;
  supplier_id?: string | null;
  status?: string | null;
  sent_at?: string | null;
  // The delivery date the email asked for (its Date: line).
  delivery_date?: string | null;
  // The body as sent: its opening line says delivery or pickup.
  body_text?: string | null;
};

// Per supplier on one job: when its order email last went, the date it
// asked for, and whether it was a delivery or a pickup.
export function dispatchBoardSentBySupplier(
  emails: DispatchBoardSentEmail[] | null | undefined,
): Map<
  string,
  {
    sent_at: string;
    requested_date: string | null;
    fulfilment: DispatchV2Fulfilment;
  }
> {
  const bySupplier = new Map<
    string,
    {
      sent_at: string;
      requested_date: string | null;
      fulfilment: DispatchV2Fulfilment;
    }
  >();
  for (const email of emails || []) {
    if (token(email?.status) !== "sent") continue;
    const supplierId = String(email?.supplier_id ?? "");
    const sentAt = text(email?.sent_at);
    if (!supplierId || !sentAt) continue;
    const seen = bySupplier.get(supplierId);
    if (seen && seen.sent_at >= sentAt) continue;
    bySupplier.set(supplierId, {
      sent_at: sentAt,
      requested_date: isDispatchDeliveryDate(email?.delivery_date)
        ? email.delivery_date as string
        : null,
      fulfilment: dispatchV2FulfilmentOf(email?.body_text),
    });
  }
  return bySupplier;
}

// A purchase order on the job (v1 Dispatch orders and orders made elsewhere,
// for example in Xero). No price column.
// last_sent_at (item 5c): when an old order with no supplier box was sent,
// so Follow up can count working days from it.
export const DISPATCH_BOARD_ORDER_SELECT =
  "id, job_id, supplier_id, supplier_name, source, status, po_type, po_number, delivery_date, confirmed_delivery_date, created_at, last_sent_at";

// An order's status that says it has gone to the supplier.
const ORDER_SENT_STATUSES = new Set([
  "sent",
  "submitted",
  "authorised",
  "acked",
  "confirmed",
  "delivered",
  "billed",
]);

export type DispatchArrivalMark = "solid" | "ring" | "none";
export type DispatchArrivalFlag =
  | "not_sent"
  | "no_date"
  | "asap"
  | "after_install"
  | null;

export type DispatchArrivalOrder = {
  // box:<supplier_id> for a supplier box, po:<id> for an order with no box.
  key: string;
  source: "supplier_box" | "dispatch_order" | "other_order";
  supplier_id: string | null;
  supplier_name: string | null;
  order_sent: boolean;
  // A supplier box with an order email saved as a draft and not sent yet
  // (Needs you now "Order drafted", Shaun 13 Nov 2026): Shaun has written
  // it, only the send is left. Always false for a purchase order.
  order_drafted: boolean;
  // When the order went to the supplier: the box's newest sent order email,
  // or for an old purchase order with no box its last_sent_at (else when it
  // was made), once its status says sent (item 5c). Null when not sent.
  sent_at: string | null;
  // Item 5b: when that supplier last replied to this order (a matched reply
  // after sent_at, naming the order, or naming no order but from the same
  // supplier). Any reply stops Follow up. Null when none.
  replied_at: string | null;
  delivery_date: string | null;
  // Where the date came from: the box (set by hand or from an accepted
  // supplier reply), the date our sent email asked for, or a purchase order.
  date_source: "box" | "requested" | "order" | null;
  date_confirmed: boolean;
  // A supplier box only (null for a purchase order): the box's id (what
  // dispatch_v2_set_delivery_date takes), and how the box's OWN date was set:
  // 'by_hand' (typed by a person) or 'supplier_reply' (Accept on a reply),
  // when and by whom. Null when the box has no date of its own.
  box_id: string | null;
  box_date_source: "by_hand" | "supplier_reply" | null;
  box_date_set_at: string | null;
  box_date_set_by_email: string | null;
  // solid = confirmed date, ring = a date not confirmed, none = no date.
  mark: DispatchArrivalMark;
  // The red cases: no date yet on a sent "Pick a date" order, or a date
  // after the install. not_sent is an order still being put together (no
  // red). asap is a sent ASAP order with no date back yet (piece C): the
  // supplier was not asked for a day, so it is waiting, not late (no red).
  // An extra order and a delivered order never carry a red flag.
  flag: DispatchArrivalFlag;
  // Where the materials are at (dispatch_v2_material_stage.ts): the stage,
  // whether a person set it ('set'), it was worked out from the box
  // ('worked_out') or read from a purchase order's status ('order'), and who
  // set it when a person did.
  material_stage: DispatchMaterialStageKey;
  material_stage_label: string;
  // 'payment' = moved to Order confirmed by Mark paid (contract section 3c).
  material_stage_source: DispatchMaterialStageShown["source"] | "order";
  material_stage_set_at: string | null;
  material_stage_set_by_email: string | null;
  // Who it is waiting on, and the next thing to do in plain words (null once
  // delivered).
  waiting_on: DispatchMaterialWaitingOn;
  todo: string | null;
  // An extra order: ordered (or still to be ordered) on or after the install
  // day, for example a flashing once the crew is on site.
  extra: boolean;
  // Delivery or pickup, from the box's newest sent order email (its opening
  // line). Null for an order not sent from Dispatch, and for a purchase order.
  fulfilment: DispatchV2Fulfilment | null;
  // The box's payment step (dispatch_v2_payment.ts, contract section 3c):
  // its terms (on_account, pay_first, or unknown when the account list read
  // failed), whether it is paid for the current order, and what the screen
  // may offer. Null for a purchase order with no box.
  payment: DispatchV2BoxStage["payment"] | null;
  // A confirmed date is saved but the payment gate holds the stage at
  // Awaiting payment. Always false for a purchase order.
  held_by_payment: boolean;
  // The matched supplier reply that moved the box (source "reply"); null
  // otherwise, and for a purchase order.
  material_stage_reply: DispatchMaterialStageReply | null;
  // A reply that came in but said too little to move a box at Sent to
  // supplier (no PDF, date or price): shown as a note.
  material_stage_reply_note: DispatchMaterialStageReplyNote | null;
  // Follow-up & on-site confirmation fields (optional for backwards compatibility).
  last_followup_at?: string | null;
  last_followup_kind?: string | null;
  remittance_sent_at?: string | null;
  pre_delivery_checked_at?: string | null;
  on_site_confirmed_at?: string | null;
  on_site_source?: string | null;
  on_site_issue_flag?: boolean;
  on_site_issue_note?: string | null;
  // A pickup on the install's first day: the screen leaves Materials ready
  // out of the box's strip and picker. Always false for a purchase order.
  skips_ready: boolean;
  // ASAP or Pick a date (piece C): the newest sent email's Date line for a
  // sent order, else the box's choice. Null for a purchase order.
  date_mode: DispatchV2DateMode | null;
};

export type DispatchArrival = {
  today: string;
  install_day: string | null;
  orders: DispatchArrivalOrder[];
  counts: {
    orders: number;
    sent: number;
    confirmed: number;
    // Red flags: no_date and after_install. An ASAP order is never late.
    late: number;
    // Sent ASAP orders with no date back yet (flag asap, piece C).
    asap_waiting: number;
    // Orders not delivered yet, those waiting on us, and the extra orders not
    // delivered yet.
    open: number;
    on_us: number;
    extra_open: number;
    // Boxes to pay now (payment.to_pay), and boxes whose confirmed date the
    // payment gate is holding (contract section 3c).
    unpaid: number;
    held_by_payment: number;
  };
  // Whether any pay-first box is unpaid (rule 8: the job-wide "Move to Order
  // Confirmed?" offer is withheld while it is). Null when the account list
  // was not read: the payment is unknown and the screen keeps today's
  // behaviour.
  payment: DispatchArrivalPayment | null;
  // At least one order, every one with a confirmed date on or before the
  // install day (or simply confirmed, with no install booked yet).
  all_confirmed_in_time: boolean;
  // The next thing to do on each order waiting on us, in box order. With an
  // earliest install day known, the orders' "Book the install and tell the
  // client" lines become one line naming the day (piece C).
  waiting_on_us: string[];
  // The earliest day to book the install (dispatch_v2_working_days.ts): the
  // next WA working day after the last open order's confirmed date. Null
  // when an install is already booked, or while any open order has no
  // confirmed date.
  earliest_install: DispatchEarliestInstall | null;
};

export type DispatchArrivalPayment = {
  any_unpaid: boolean;
  // The boxes to pay now (payment.to_pay: unpaid and at Awaiting payment),
  // supplier names in box order.
  unpaid_suppliers: string[];
  // Every box holding the job-wide offer (payment.blocks_job_move), supplier
  // names in box order. any_unpaid is true when this is not empty.
  blocking_suppliers: string[];
};

/** The job-wide payment hold (rule 8): true while any pay-first box on the
 * job is unpaid, false when none is, null when that is not known (the
 * Arrival line or the account list could not be read). The board row, the
 * dispatch_arrival read and Accept on a supplier reply all use this. */
export function dispatchPaymentHold(
  arrival: DispatchArrival | null | undefined,
): boolean | null {
  if (!arrival || !arrival.payment) return null;
  return arrival.payment.any_unpaid;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function boxDateSource(
  value: unknown,
): DispatchArrivalOrder["box_date_source"] {
  return value === "by_hand" || value === "supplier_reply" ? value : null;
}

// `shown` is a supplier box's own label, waiting on and next step
// (dispatchV2BoxStage); a purchase order leaves it out and gets them from its
// stage here.
/** Item 5b (18 Nov 2026): the newest matched supplier reply to one sent
 * order, or null. A reply counts when it came after the order was sent and
 * names that order, or names no order (matched by job number) and is from
 * the same supplier. Our own sent orders put on the job never count. */
export function dispatchOrderRepliedAt(
  replies: any[] | null | undefined,
  order: { id: string | null; sent_at: string | null } | null,
  supplierNames: Array<string | null | undefined>,
): string | null {
  if (!order?.sent_at) return null;
  const sentAt = Date.parse(order.sent_at);
  if (!Number.isFinite(sentAt)) return null;
  const keys = new Set(
    supplierNames.map((n) => supplierKeyOf(n)).filter(Boolean),
  );
  let newest: string | null = null;
  for (const r of replies || []) {
    if (r?.state !== "matched" || r?.sender_via === OUR_SENT_ORDER_SENDER_VIA) {
      continue;
    }
    const at = text(r?.received_at) ?? text(r?.matched_at);
    const atMs = at ? Date.parse(at) : NaN;
    if (!at || !Number.isFinite(atMs) || atMs <= sentAt) continue;
    const named = text(r?.order_id);
    const tied = named
      ? !!order.id && named === order.id
      : !!text(r?.supplier_key) && keys.has(String(r.supplier_key));
    if (!tied) continue;
    if (!newest || atMs > Date.parse(newest)) newest = at;
  }
  return newest;
}

function arrivalEntry(
  base: Omit<
    DispatchArrivalOrder,
    "mark" | "flag" | "material_stage_label" | "waiting_on" | "todo"
  >,
  installDay: string | null,
  shown?: Pick<DispatchV2BoxStage, "label" | "waiting_on" | "todo">,
): DispatchArrivalOrder {
  const mark: DispatchArrivalMark = base.delivery_date
    ? (base.date_confirmed ? "solid" : "ring")
    : "none";
  const delivered = base.material_stage === "delivered";
  let flag: DispatchArrivalFlag = null;
  if (!base.delivery_date) {
    if (!base.order_sent) flag = "not_sent";
    else if (!delivered) flag = base.date_mode === "asap" ? "asap" : "no_date";
  } else if (
    installDay && base.delivery_date > installDay && !base.extra && !delivered
  ) {
    flag = "after_install";
  }
  const installBooked = !!installDay;
  if (shown) {
    return {
      ...base,
      mark,
      flag,
      material_stage_label: shown.label,
      waiting_on: shown.waiting_on,
      todo: shown.todo,
    };
  }
  return {
    ...base,
    mark,
    flag,
    material_stage_label: dispatchMaterialStageLabel(base.material_stage),
    waiting_on: dispatchMaterialWaitingOn(base.material_stage, installBooked),
    todo: dispatchMaterialTodo(
      base.material_stage,
      base.supplier_name,
      installBooked,
    ),
  };
}

// Whether an order is an extra: its newest send (or, not sent yet, today) is
// on or after the install's first day. No install booked = never extra.
function isExtraOrder(
  installDay: string | null,
  today: string,
  lastSentAt: unknown,
  stillToOrder: boolean,
): boolean {
  if (!installDay) return false;
  const sentDay = perthDayOf(lastSentAt);
  if (stillToOrder) return today >= installDay;
  return !!sentDay && sentDay >= installDay;
}

function oldestFirst(a: any, b: any): number {
  const at = String(a?.created_at ?? "");
  const bt = String(b?.created_at ?? "");
  if (at !== bt) return at < bt ? -1 : 1;
  return String(a?.id ?? "") < String(b?.id ?? "") ? -1 : 1;
}

// The Arrival line for one job: one entry per supplier box (in box order),
// then one per material order that sits under no box. A box's order is sent
// when its v2 order email went (`sentEmails`, status sent; a status draft
// row there only marks the box order_drafted); its date is the box's own
// date, else the date that email asked for (never confirmed), else a v1
// Dispatch order for the same supplier, so a v1 order still draws. A box date
// set before the box's newest send belongs to an earlier order (an extra
// order went since), so that send's asked-for date shows instead.
//
// Each entry also carries its material stage (dispatch_v2_material_stage.ts),
// worked out from the box, its sends and `lines` (the job's material lines),
// by the same dispatchV2BoxStage the materials panel calls. `accounts` is the
// account list (dispatch_v2_payment.ts); left out or null = not read, every
// box's terms are "unknown".
export function dispatchArrival(
  input: {
    boxes: DispatchBoardSupplierBox[];
    orders: any[];
    sentEmails?: DispatchBoardSentEmail[];
    lines?: any[];
    installDay: string | null;
    // The install's first day (skips_ready); left out = installDay.
    installFirstDay?: string | null;
    today: string;
    accounts?: DispatchV2Accounts | null;
    // The job's matched supplier replies; left out or null = no reply moves.
    replies?: any[] | null;
  },
): DispatchArrival {
  const installDay = input.installDay;
  const orders = (input.orders || [])
    .filter(isDispatchDeliveryCounted)
    .sort(oldestFirst);
  const boxes = [...(input.boxes || [])].sort((a, b) =>
    (a.position ?? 0) - (b.position ?? 0) || oldestFirst(a, b)
  );
  const used = new Set<string>();
  const entries: DispatchArrivalOrder[] = [];
  // Only status sent emails count as sent; status draft ones (read for
  // order_drafted) never reach the stage or the dates.
  const allEmails = input.sentEmails || [];
  const sentEmails = allEmails.filter((e) => token(e?.status) === "sent");
  const draftSuppliers = new Set(
    allEmails.filter((e) => token(e?.status) === "draft")
      .map((e) => String(e?.supplier_id ?? "")).filter(Boolean),
  );

  for (const box of boxes) {
    const supplierId = text(box.supplier_id);
    if (!supplierId) continue;
    const v1 = orders.find((o) =>
      o.source === "dispatch" && String(o.supplier_id ?? "") === supplierId &&
      !used.has(String(o.id))
    );
    if (v1) used.add(String(v1.id));
    const view = dispatchV2BoxStage({
      box,
      emails: sentEmails,
      lines: input.lines,
      terms: dispatchV2TermsFor(input.accounts, supplierId),
      installDay,
      installFirstDay: input.installFirstDay,
      replies: input.replies,
    });
    const sent = view.newest_sent;
    const boxDate = view.box_date;
    const v1Date = text(v1?.confirmed_delivery_date) ||
      text(v1?.delivery_date);
    let deliveryDate: string | null = null;
    let dateSource: DispatchArrivalOrder["date_source"] = null;
    let dateConfirmed = false;
    if (boxDate) {
      deliveryDate = boxDate;
      dateSource = "box";
      dateConfirmed = view.box_date_confirmed;
    } else if (sent?.requested_date) {
      deliveryDate = sent.requested_date;
      dateSource = "requested";
    } else if (v1Date) {
      deliveryDate = v1Date.slice(0, 10);
      dateSource = "order";
      dateConfirmed = !!text(v1?.confirmed_delivery_date);
    }
    const sentByOrder = v1
      ? ORDER_SENT_STATUSES.has(token(v1.status))
      : false;
    const unsent = view.unsent_line_changes;
    entries.push(arrivalEntry({
      key: `box:${supplierId}`,
      source: "supplier_box",
      supplier_id: supplierId,
      // Tweak 4: the approved name ("BD Metals") when the box's Xero contact
      // is linked to an approved supplier, else the name copied from Xero.
      // The Needs you now tags and the Arrival line read this name.
      supplier_name: dispatchV2ApprovedNameFor(input.accounts, supplierId) ??
        text(box.supplier_name),
      order_sent: !!sent || sentByOrder,
      order_drafted: draftSuppliers.has(supplierId),
      sent_at: sent?.sent_at ?? null,
      replied_at: dispatchOrderRepliedAt(
        input.replies,
        sent ? { id: sent.id, sent_at: sent.sent_at } : null,
        [
          dispatchV2ApprovedNameFor(input.accounts, supplierId),
          text(box.supplier_name),
        ],
      ),
      delivery_date: deliveryDate,
      date_source: dateSource,
      date_confirmed: dateConfirmed,
      box_id: text(box.id),
      box_date_source: boxDate ? boxDateSource(box.delivery_date_source) : null,
      box_date_set_at: boxDate ? text(box.delivery_date_set_at) : null,
      box_date_set_by_email: boxDate
        ? text(box.delivery_date_set_by_email)
        : null,
      last_followup_at: text(box.last_followup_at),
      last_followup_kind: text(box.last_followup_kind),
      remittance_sent_at: text(box.remittance_sent_at),
      pre_delivery_checked_at: text(box.pre_delivery_checked_at),
      on_site_confirmed_at: text(box.on_site_confirmed_at),
      on_site_source: text(box.on_site_source),
      on_site_issue_flag: box.on_site_issue_flag === true,
      on_site_issue_note: text(box.on_site_issue_note),
      fulfilment: sent?.fulfilment ?? null,
      material_stage: view.key,
      material_stage_source: view.source,
      material_stage_set_at: view.set_at,
      material_stage_set_by_email: view.set_by_email,
      extra: isExtraOrder(
        installDay,
        input.today,
        sent?.sent_at ?? null,
        view.key === "order_materials" && unsent.length > 0,
      ),
      payment: view.payment,
      held_by_payment: view.held_by_payment,
      material_stage_reply: view.reply,
      material_stage_reply_note: view.reply_note,
      skips_ready: view.skips_ready,
      // What the supplier was asked (the newest sent order's Date line);
      // the box's next-email mode while nothing was sent.
      date_mode: view.sent_date_mode ?? view.date_mode,
    }, installDay, view));
  }

  for (const order of orders) {
    if (used.has(String(order.id))) continue;
    const confirmed = text(order.confirmed_delivery_date);
    const expected = text(order.delivery_date);
    const date = confirmed || expected;
    // Item 5c: an old order with no supplier box counts its Follow up from
    // when it was sent (else when it was made), like a box's order email.
    const poSent = ORDER_SENT_STATUSES.has(token(order.status));
    const poSentAt = poSent
      ? text(order.last_sent_at) ?? text(order.created_at)
      : null;
    entries.push(arrivalEntry({
      key: `po:${order.id}`,
      source: order.source === "dispatch" ? "dispatch_order" : "other_order",
      supplier_id: text(order.supplier_id),
      supplier_name: text(order.supplier_name),
      order_sent: poSent,
      order_drafted: false,
      sent_at: poSentAt,
      replied_at: dispatchOrderRepliedAt(
        input.replies,
        { id: text(order.id), sent_at: poSentAt },
        [text(order.supplier_name)],
      ),
      delivery_date: date ? date.slice(0, 10) : null,
      date_source: date ? "order" : null,
      date_confirmed: !!confirmed,
      box_id: null,
      box_date_source: null,
      box_date_set_at: null,
      box_date_set_by_email: null,
      fulfilment: null,
      material_stage: dispatchPoMaterialStage(order.status),
      material_stage_source: "order",
      material_stage_set_at: null,
      material_stage_set_by_email: null,
      // A purchase order is an extra when it was made on or after the
      // install's first day.
      extra: !!installDay && (perthDayOf(order.created_at) ?? "") >= installDay,
      payment: null,
      held_by_payment: false,
      material_stage_reply: null,
      material_stage_reply_note: null,
      skips_ready: false,
      date_mode: null,
    }, installDay));
  }

  const confirmed = entries.filter((e) => e.date_confirmed);
  const open = entries.filter((e) => e.material_stage !== "delivered");
  const onUs = entries.filter((e) => e.waiting_on === "us");
  // Holding the job-wide offer (broad), and owed now (to pay).
  const blocking = entries.filter((e) => e.payment?.blocks_job_move === true);
  const toPay = entries.filter((e) => e.payment?.to_pay === true);
  const names = (list: DispatchArrivalOrder[]) =>
    list.map((e) => e.supplier_name || "a supplier");
  const earliest = installDay ? null : dispatchEarliestInstall({
    today: input.today,
    orders: entries.map((e) => ({
      open: e.material_stage !== "delivered",
      date: e.delivery_date,
      confirmed: e.date_confirmed,
    })),
  });
  return {
    today: input.today,
    install_day: installDay,
    orders: entries,
    counts: {
      orders: entries.length,
      sent: entries.filter((e) => e.order_sent).length,
      confirmed: confirmed.length,
      late: entries.filter((e) =>
        e.flag === "no_date" || e.flag === "after_install"
      ).length,
      asap_waiting: entries.filter((e) => e.flag === "asap").length,
      open: open.length,
      on_us: onUs.length,
      extra_open: open.filter((e) => e.extra).length,
      unpaid: toPay.length,
      held_by_payment: entries.filter((e) => e.held_by_payment).length,
    },
    payment: input.accounts?.readOk
      ? {
        any_unpaid: blocking.length > 0,
        unpaid_suppliers: names(toPay),
        blocking_suppliers: names(blocking),
      }
      : null,
    all_confirmed_in_time: entries.length > 0 &&
      entries.every((e) =>
        e.date_confirmed && e.flag !== "after_install"
      ),
    waiting_on_us: dispatchWaitingOnUs(
      onUs.map((e) => e.todo).filter((t): t is string => !!t),
      earliest,
    ),
    earliest_install: earliest,
  };
}

// The orders' next steps waiting on us. With an earliest install day known,
// every "Book the install and tell the client" becomes a single line, in the
// place of the first one, naming the day, for example "All materials by
// Wed 4/11. Book the install from Thu 5/11 and tell the client".
function dispatchWaitingOnUs(
  todos: string[],
  earliest: DispatchEarliestInstall | null,
): string[] {
  if (!earliest || !todos.includes(DISPATCH_BOOK_INSTALL_TODO)) return todos;
  const by = earliest.after_day
    ? `All materials by ${dispatchShortDay(earliest.after_day)}.`
    : "All materials are in.";
  const line =
    `${by} Book the install from ${dispatchShortDay(earliest.day)} and tell the client`;
  const out: string[] = [];
  for (const todo of todos) {
    if (todo !== DISPATCH_BOOK_INSTALL_TODO) out.push(todo);
    else if (!out.includes(line)) out.push(line);
  }
  return out;
}

// ── One board row ───────────────────────────────────────────────────────────

export type DispatchBoardRow = {
  view: DispatchBoardView;
  track: DispatchBoardTrack;
  stage_key: string;
  stage_label: string;
  stage_order: number;
  stage_phase: "window" | "after";
  real_status: string | null;
  repair_stage: string | null;
  title: string;
  job_number: string | null;
  client_name: string | null;
  suburb: string | null;
  work_type: string;
  days_in_stage: number | null;
  in_stage_since: string | null;
  days_in_stage_source: DispatchBoardDaysSource;
  install: DispatchBoardInstall | null;
  deposit: DispatchBoardDeposit;
  flags: {
    deposit_not_paid: boolean;
    no_install_booked: boolean;
    install_date_passed: boolean;
  };
  moves: DispatchBoardMoves | null;
  arrival: DispatchArrival | null;
  // Whether the card is waiting on us, and what to do, in plain words: the
  // job's own step (order the materials, book the install) then each order's.
  waiting: DispatchBoardWaiting;
  // True while any pay-first box is unpaid: the screen hides the job-wide
  // "Move to Order Confirmed?" offer. Null when not known.
  payment_hold: boolean | null;
  // Items 17 and 5: what shows under Supplier replied without opening the
  // job (dispatchBoardReplies).
  replies: DispatchBoardReplies;
  // Pre-Order Site Check & Delivery Plan summary (optional).
  site_check?: {
    status: string;
    completed_at: string | null;
    completed_by_user_id: string | null;
    waived_at: string | null;
    fee_amount_ex: number;
  } | null;
  delivery_plan?: {
    client_type: string;
    drop_zone: string | null;
    drop_zone_note: string | null;
    authority_to_leave: boolean;
    notice_sent_at: string | null;
    client_response_kind: string | null;
    client_confirmed_at: string | null;
    arrival_response_kind: string | null;
    arrival_confirmed_at: string | null;
  } | null;
};

export type DispatchBoardReplies = {
  // Every matched supplier reply nobody has dismissed, newest first. Null
  // when the replies read failed.
  flagged:
    | Array<{
      id: string;
      supplier_name: string | null;
      received_at: string | null;
    }>
    | null;
  // The open delivery date suggestions. Null when that read failed.
  open_suggestions:
    | Array<{
      id: string;
      email_id: string | null;
      order_id: string | null;
      supplier_name: string | null;
      delivery_date: string | null;
    }>
    | null;
};

/** Items 17 and 5 (18 Nov 2026): one job's Supplier replied inputs. */
export function dispatchBoardReplies(
  replies: any[] | null,
  suggestions: any[] | null,
): DispatchBoardReplies {
  const flagged = replies === null ? null : replies
    .filter((r) => dispatchV2ReplyFlagged(r))
    .map((r) => ({
      id: String(r.id),
      supplier_name: text(r.supplier_name),
      received_at: text(r.received_at) ?? text(r.matched_at),
    }))
    .sort((a, b) => (b.received_at ?? "").localeCompare(a.received_at ?? ""));
  const open = suggestions === null ? null : suggestions
    .filter((x) => x?.state === "open")
    .map((x) => ({
      id: String(x.id),
      email_id: text(x.email_id),
      order_id: text(x.order_id),
      supplier_name: text(x.supplier_name),
      delivery_date: text(x.delivery_date),
    }));
  return { flagged, open_suggestions: open };
}

export type DispatchBoardWaiting = {
  on_us: boolean;
  todo: string[];
};

// What a card is waiting on us for. The job's own step comes first: Order
// Materials (or a repair's Materials) with nothing ordered yet, and Schedule
// Install. Then each supplier order waiting on us. With no Arrival line (its
// read failed) only the job's own step is known.
export function dispatchBoardWaiting(
  stage: DispatchBoardStage,
  arrival: DispatchArrival | null,
): DispatchBoardWaiting {
  const todo: string[] = [];
  const ordersStep = (stage.track === "pipeline" &&
    stage.key === "order_materials") ||
    (stage.track === "repairs" && stage.key === "materials");
  if (ordersStep && arrival && arrival.counts.orders === 0) {
    todo.push("Order the materials");
  }
  if (stage.track === "pipeline" && stage.key === "schedule_install") {
    todo.push("Book the install");
  }
  if (arrival) todo.push(...arrival.waiting_on_us);
  return { on_us: todo.length > 0, todo };
}

export type DispatchBoardContext = {
  view: DispatchBoardView;
  today: string;
  now: Date;
  searching: boolean;
  // Install bookings by job id; null when the bookings read failed.
  bookingsByJob: Map<string, DispatchInstallBooking[]> | null;
  // Stage change events by job id; null when that read failed.
  eventsByJob: Map<string, DispatchBoardStageEvent[]> | null;
  invoicesReadOk: boolean;
  // Arrival inputs by job id; null when any of the three reads failed.
  boxesByJob: Map<string, DispatchBoardSupplierBox[]> | null;
  ordersByJob: Map<string, any[]> | null;
  sentByJob: Map<string, DispatchBoardSentEmail[]> | null;
  // The boxes' material lines by job id (the material stage); null or left
  // out = no lines.
  linesByJob?: Map<string, any[]> | null;
  // The account list (dispatch_v2_payment.ts); null or left out = not read,
  // every box's terms are "unknown".
  accounts?: DispatchV2Accounts | null;
  // Matched supplier replies by job id; null or left out = no reply moves.
  repliesByJob?: Map<string, any[]> | null;
  // Open delivery date suggestions by job id (item 5a); null or left out =
  // not read.
  suggestionsByJob?: Map<string, any[]> | null;
  siteChecksByJob?: Map<string, any> | null;
  deliveryPlansByJob?: Map<string, any> | null;
  closeoutsByJob?: Map<string, any> | null;
};

// The board fields of one job for the view asked for, or null when the job is
// not on that view. `invoice` is pipeline's own deposit figures for the row.
export function dispatchBoardRow(
  job: DispatchBoardJob,
  invoice: { deposit_paid?: boolean } | null,
  ctx: DispatchBoardContext,
): DispatchBoardRow | null {
  const stage = dispatchBoardStage(job);
  if (!stage) return null;
  const id = String(job?.id ?? "");
  const install = ctx.bookingsByJob
    ? dispatchBoardInstall(ctx.bookingsByJob.get(id), ctx.today)
    : null;
  const placement = dispatchBoardPlacement(stage, install);
  if (placement !== ctx.view) return null;
  if (
    placement === "archive" &&
    !dispatchBoardInArchiveWindow(install, ctx.today, ctx.searching)
  ) {
    return null;
  }

  const workType = dispatchWorkType(job);
  const { since, source } = ctx.eventsByJob
    ? dispatchBoardStageSince(job, stage, ctx.eventsByJob.get(id) || [])
    : { since: null, source: "unknown" as const };
  const sinceDay = perthDayOf(since);
  const deposit = dispatchBoardDeposit(workType, invoice, ctx.invoicesReadOk);
  const jobNumber = text(job?.job_number);
  const clientName = text(job?.client_name);
  const arrival = ctx.boxesByJob && ctx.ordersByJob && ctx.sentByJob
    ? dispatchArrival({
      boxes: ctx.boxesByJob.get(id) || [],
      orders: ctx.ordersByJob.get(id) || [],
      sentEmails: ctx.sentByJob.get(id) || [],
      lines: ctx.linesByJob?.get(id) || [],
      installDay: install?.day ?? null,
      installFirstDay: install?.first_day ?? null,
      today: ctx.today,
      accounts: ctx.accounts ?? null,
      replies: ctx.repliesByJob?.get(id) || [],
    })
    : null;

  return {
    view: placement,
    track: stage.track,
    stage_key: stage.key,
    stage_label: stage.label,
    stage_order: stage.order,
    stage_phase: stage.phase,
    real_status: text(job?.status),
    repair_stage: stage.track === "repairs" ? stage.key : null,
    title: [jobNumber, clientName].filter(Boolean).join(" · "),
    job_number: jobNumber,
    client_name: clientName,
    suburb: text(job?.site_suburb),
    work_type: workType,
    days_in_stage: sinceDay
      ? Math.max(0, daysBetween(sinceDay, ctx.today))
      : null,
    in_stage_since: since,
    days_in_stage_source: source,
    install,
    deposit,
    flags: {
      deposit_not_paid: deposit.state === "not_paid",
      // Amber "No install booked": a Scheduled job with nothing booked. A
      // failed bookings read never raises it.
      no_install_booked: stage.key === "scheduled" && stage.phase === "window" &&
        install !== null && !install.booked,
      // Never on In Progress or Rectification: the crew has been, so a day
      // gone by is expected there.
      install_date_passed: stage.phase === "window" &&
        stage.key !== "scheduled" && !isOnSiteStage(stage) &&
        !!install?.passed,
    },
    moves: dispatchBoardMoves(stage),
    arrival,
    waiting: dispatchBoardWaiting(stage, arrival),
    payment_hold: dispatchPaymentHold(arrival),
    replies: dispatchBoardReplies(
      ctx.repliesByJob ? ctx.repliesByJob.get(id) || [] : null,
      ctx.suggestionsByJob ? ctx.suggestionsByJob.get(id) || [] : null,
    ),
    ...(ctx.siteChecksByJob
      ? {
        site_check: (() => {
          const sc = ctx.siteChecksByJob!.get(id);
          return sc
            ? {
              status: String(sc.status || "pending"),
              completed_at: text(sc.completed_at),
              completed_by_user_id: text(sc.completed_by_user_id),
              waived_at: text(sc.waived_at),
              fee_amount_ex: Number(sc.fee_amount_ex ?? 100),
            }
            : {
              status: "pending",
              completed_at: null,
              completed_by_user_id: null,
              waived_at: null,
              fee_amount_ex: 100,
            };
        })(),
      }
      : {}),
    ...(ctx.deliveryPlansByJob
      ? {
        delivery_plan: (() => {
          const dp = ctx.deliveryPlansByJob!.get(id);
          return dp
            ? {
              client_type: String(dp.client_type || "homeowner"),
              drop_zone: text(dp.drop_zone),
              drop_zone_note: text(dp.drop_zone_note),
              authority_to_leave: dp.authority_to_leave === true,
              notice_sent_at: text(dp.notice_sent_at),
              client_response_kind: text(dp.client_response_kind),
              client_confirmed_at: text(dp.client_confirmed_at),
              arrival_response_kind: text(dp.arrival_response_kind),
              arrival_confirmed_at: text(dp.arrival_confirmed_at),
            }
            : null;
        })(),
      }
      : {}),
    ...(ctx.closeoutsByJob
      ? {
        closeout: (() => {
          const c = ctx.closeoutsByJob!.get(id);
          return c
            ? {
              crew_completed_at: text(c.crew_completed_at),
              crew_completed_by_name: text(c.crew_completed_by_name),
              completion_photo_count: Number(c.completion_photo_count || 0),
              client_notice_sent_at: text(c.client_notice_sent_at),
              client_response_kind: text(c.client_response_kind),
              client_rating: c.client_rating != null ? Number(c.client_rating) : null,
              client_responded_at: text(c.client_responded_at),
              client_response_note: text(c.client_response_note),
              operator_qa_status: String(c.operator_qa_status || "pending"),
              operator_qa_by_name: text(c.operator_qa_by_name),
              operator_qa_at: text(c.operator_qa_at),
              final_invoice_status: String(c.final_invoice_status || "pending"),
              trade_pay_released_at: text(c.trade_pay_released_at),
            }
            : null;
        })(),
      }
      : {}),
  };
}

// ── The board summary (top level of the answer) ────────────────────────────

export type DispatchBoardGroup = {
  key: string;
  track: DispatchBoardTrack | "archive";
  label: string;
  count: number;
  job_ids: string[];
};

export type DispatchBoardReads = {
  installs: "ok" | "failed";
  days_in_stage: "ok" | "failed";
  deposits: "ok" | "failed";
  arrival: "ok" | "failed";
  // The account list (on account or pay first). Failed = every box's terms
  // are "unknown": no payment gate, no reply move (contract section 3c).
  accounts: "ok" | "failed";
  // The matched supplier replies. Failed = no reply moves.
  replies: "ok" | "failed";
  // The open delivery date suggestions (item 5a). Failed = Accept X date
  // shows only for a job once opened.
  suggestions?: "ok" | "failed";
};

function byNumber(a: any, b: any): number {
  const an = String(a?.board?.job_number ?? "");
  const bn = String(b?.board?.job_number ?? "");
  return an < bn ? -1 : an > bn ? 1 : 0;
}

// Active: one group per stage in pipeline order, then the two repair groups,
// every group present even when empty. Scheduled groups sort by install day
// (soonest first, nothing booked last); the others by days in stage (longest
// waiting first). Archive: one group, most recent install first.
export function dispatchBoardGroups(
  rows: any[],
  view: DispatchBoardView,
): DispatchBoardGroup[] {
  if (view === "archive") {
    const sorted = [...rows].sort((a, b) => {
      const ad = String(a?.board?.install?.last_day ?? "");
      const bd = String(b?.board?.install?.last_day ?? "");
      if (ad !== bd) return ad < bd ? 1 : -1;
      return byNumber(a, b);
    });
    return [{
      key: "archive",
      track: "archive",
      label: "Archive",
      count: sorted.length,
      job_ids: sorted.map((row) => String(row.id)),
    }];
  }
  const groups: DispatchBoardGroup[] = [];
  for (const track of ["pipeline", "repairs"] as DispatchBoardTrack[]) {
    for (const stage of dispatchBoardStageList(track)) {
      const inGroup = rows.filter((row) =>
        row?.board?.track === track && row?.board?.stage_key === stage.key
      );
      inGroup.sort((a, b) => {
        if (stage.key === "scheduled") {
          const ad = a?.board?.install?.day ?? "9999-12-31";
          const bd = b?.board?.install?.day ?? "9999-12-31";
          if (ad !== bd) return ad < bd ? -1 : 1;
        } else {
          const ad = a?.board?.days_in_stage ?? -1;
          const bd = b?.board?.days_in_stage ?? -1;
          if (ad !== bd) return bd - ad;
        }
        return byNumber(a, b);
      });
      groups.push({
        key: track === "repairs" ? `repair_${stage.key}` : stage.key,
        track,
        label: track === "repairs" ? `Repairs: ${stage.label}` : stage.label,
        count: inGroup.length,
        job_ids: inGroup.map((row) => String(row.id)),
      });
    }
  }
  return groups;
}

export function dispatchBoardSummary(
  rows: any[],
  request: DispatchBoardRequest,
  today: string,
  searching: boolean,
  reads: DispatchBoardReads,
) {
  return {
    version: DISPATCH_BOARD_V2,
    view: request.view,
    today,
    searching,
    archive_days: DISPATCH_BOARD_ARCHIVE_DAYS,
    // The oldest last install day Archive shows without a search.
    archive_from: searching
      ? null
      : addDays(today, -DISPATCH_BOARD_ARCHIVE_DAYS),
    stages: {
      pipeline: dispatchBoardStageList("pipeline"),
      repairs: dispatchBoardStageList("repairs"),
    },
    reads,
    groups: dispatchBoardGroups(rows, request.view),
    total: rows.length,
    // Cards waiting on us (the board's Waiting on us filter).
    waiting_on_us: rows.filter((row) => row?.board?.waiting?.on_us === true)
      .length,
  };
}

// ── Reads ───────────────────────────────────────────────────────────────────

export type ReadResult<T> = { data: T[]; error: unknown | null };

async function safeRead<T>(read: () => Promise<T[]>): Promise<ReadResult<T>> {
  try {
    return { data: await read(), error: null };
  } catch (error) {
    return { data: [], error };
  }
}

function groupByJob<T extends { job_id?: string | null }>(
  rows: T[],
): Map<string, T[]> {
  const byJob = new Map<string, T[]>();
  for (const row of rows || []) {
    const key = String(row?.job_id ?? "");
    if (!key) continue;
    const list = byJob.get(key);
    if (list) list.push(row);
    else byJob.set(key, [row]);
  }
  return byJob;
}

// The Archive view's narrowing read, before the job read: the jobs with an
// install booking dated inside the window (plus the lookback) and before
// today. Null when the list would be too long to send as an id filter, or the
// read failed: the job read then reads every accepted job, and the pure rule
// still makes the cut.
export async function loadDispatchBoardArchiveCandidates(
  client: any,
  today: string,
): Promise<string[] | null> {
  const from = addDays(
    today,
    -(DISPATCH_BOARD_ARCHIVE_DAYS + DISPATCH_BOARD_ARCHIVE_LOOKBACK_DAYS),
  );
  try {
    const rows = await fetchAllRows<any>(
      () =>
        client.from("job_assignments")
          .select("id, job_id, status")
          .eq("assignment_type", "install")
          .gte("scheduled_date", from)
          .lt("scheduled_date", today),
      "pipeline.dispatch_board_archive",
      "id",
    );
    const ids = new Set<string>();
    for (const row of rows) {
      if (token(row?.status) === "cancelled") continue;
      if (row?.job_id) ids.add(String(row.job_id));
    }
    if (ids.size > DISPATCH_BOARD_ARCHIVE_ID_LIMIT) return null;
    return [...ids];
  } catch (error) {
    console.error(
      "[pipeline] dispatch board archive candidates read failed:",
      (error as Error)?.message ?? error,
    );
    return null;
  }
}

export type DispatchBoardExtras = {
  events: ReadResult<DispatchBoardStageEvent>;
  boxes: ReadResult<DispatchBoardSupplierBox>;
  orders: ReadResult<any>;
  sent: ReadResult<DispatchBoardSentEmail>;
  // Left out = no lines (stages read from the boxes and sends only).
  lines?: ReadResult<any>;
  // The account list's two reads (dispatch_v2_payment.ts). Left out = not
  // read (terms unknown).
  accountLinks?: ReadResult<any>;
  accountEntries?: ReadResult<any>;
  // The matched supplier replies. Left out = not read (no reply moves).
  replies?: ReadResult<any>;
  // The open delivery date suggestions (item 5a). Left out = not read.
  suggestions?: ReadResult<any>;
  siteChecks?: ReadResult<any>;
  deliveryPlans?: ReadResult<any>;
  closeouts?: ReadResult<any>;
};

// The reads only the v2 board makes, for the jobs the list read returned:
// stage change events (days in stage), and supplier boxes, orders, sent order
// emails and material lines (the Arrival line and its material stages), and
// the account list (on account or pay first, the whole organisation's: about
// 26 entries). Each fails on its own and never rejects.
export async function loadDispatchBoardExtras(
  client: any,
  jobIds: string[],
  orgId?: string,
): Promise<DispatchBoardExtras> {
  const ids = jobIds.map((id) => String(id));
  const [accountLinks, accountEntries] = loadDispatchAccountList(
    client,
    orgId,
    "pipeline.dispatch_board",
  );
  const replies = loadDispatchV2MatchedReplies(
    client,
    ids,
    "pipeline.dispatch_board",
  );
  const suggestions = loadDispatchV2OpenSuggestions(
    client,
    ids,
    "pipeline.dispatch_board",
  );
  const [events, boxes, orders, sent, lines, siteChecks, deliveryPlans, closeouts] = await Promise.all([
    safeRead<DispatchBoardStageEvent>(() =>
      fetchAllRowsInChunks<DispatchBoardStageEvent>(
        ids,
        (chunk) =>
          client.from("job_events")
            .select(DISPATCH_BOARD_STAGE_EVENT_SELECT)
            .in("job_id", chunk)
            .in("event_type", DISPATCH_BOARD_STAGE_EVENT_TYPES),
        "pipeline.dispatch_board_events",
        "id",
      )
    ),
    safeRead<DispatchBoardSupplierBox>(() =>
      fetchAllRowsInChunks<DispatchBoardSupplierBox>(
        ids,
        (chunk) =>
          client.from("job_material_suppliers")
            .select(DISPATCH_BOARD_BOX_SELECT)
            .in("job_id", chunk),
        "pipeline.dispatch_board_boxes",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRowsInChunks<any>(
        ids,
        (chunk) =>
          client.from("purchase_orders")
            .select(DISPATCH_BOARD_ORDER_SELECT)
            .in("job_id", chunk),
        "pipeline.dispatch_board_orders",
        "id",
      )
    ),
    safeRead<DispatchBoardSentEmail>(() =>
      fetchAllRowsInChunks<DispatchBoardSentEmail>(
        ids,
        (chunk) =>
          client.from("dispatch_supplier_order_emails")
            .select(DISPATCH_BOARD_SENT_EMAIL_SELECT)
            .in("job_id", chunk)
            .in("status", DISPATCH_BOARD_EMAIL_STATUSES),
        "pipeline.dispatch_board_sent_emails",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRowsInChunks<any>(
        ids,
        (chunk) =>
          client.from("job_material_lines")
            .select(DISPATCH_BOARD_LINE_SELECT)
            .in("job_id", chunk),
        "pipeline.dispatch_board_lines",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRowsInChunks<any>(
        ids,
        (chunk) =>
          client.from("job_pre_order_site_checks")
            .select("id, job_id, status, completed_at, completed_by_user_id, waived_at, fee_amount_ex")
            .in("job_id", chunk),
        "pipeline.dispatch_board_site_checks",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRowsInChunks<any>(
        ids,
        (chunk) =>
          client.from("job_delivery_plans")
            .select("id, job_id, client_type, drop_zone, drop_zone_note, authority_to_leave, notice_sent_at, client_response_kind, client_confirmed_at, arrival_response_kind, arrival_confirmed_at")
            .in("job_id", chunk),
        "pipeline.dispatch_board_delivery_plans",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRowsInChunks<any>(
        ids,
        (chunk) =>
          client.from("job_closeouts")
            .select("id, job_id, crew_completed_at, crew_completed_by_name, completion_photo_count, client_notice_sent_at, client_response_kind, client_rating, client_responded_at, client_response_note, operator_qa_status, operator_qa_by_name, operator_qa_at, final_invoice_status, trade_pay_released_at")
            .in("job_id", chunk),
        "pipeline.dispatch_board_closeouts",
        "id",
      )
    ),
  ]);
  for (
    const [label, result] of [
      ["job_events", events],
      ["job_material_suppliers", boxes],
      ["purchase_orders", orders],
      ["dispatch_supplier_order_emails", sent],
      ["job_material_lines", lines],
    ] as const
  ) {
    if (result.error) {
      console.error(
        `[pipeline] dispatch board ${label} read failed:`,
        (result.error as Error)?.message ?? result.error,
      );
    }
  }
  return {
    events,
    boxes,
    orders,
    sent,
    lines,
    accountLinks: await accountLinks,
    accountEntries: await accountEntries,
    replies: await replies,
    suggestions: await suggestions,
    siteChecks,
    deliveryPlans,
    closeouts,
  };
}

/** One job's install (the board's install rule), for a read that is not the
 * board: the materials panel's skips_ready. Null when the bookings read
 * failed; never rejects, logged here. */
export async function loadDispatchInstall(
  client: any,
  jobId: string,
  today: string,
  label: string,
): Promise<DispatchBoardInstall | null> {
  const bookings = await safeRead<DispatchInstallBooking>(() =>
    fetchAllRows<DispatchInstallBooking>(
      () =>
        client.from("job_assignments")
          .select(
            "id, job_id, scheduled_date, scheduled_end, assignment_type, status, is_ghost, role, confirmation_status",
          )
          .eq("job_id", jobId),
      `${label}.bookings`,
      "id",
    )
  );
  if (bookings.error) {
    console.error(
      `[dispatch] ${label} job_assignments read failed:`,
      (bookings.error as Error)?.message ?? bookings.error,
    );
    return null;
  }
  return dispatchBoardInstall(bookings.data, today);
}

/** Sets has_pdf on each reply: true when the reader kept a PDF from that
 * email (context_email_attachments, by provider_message_id), false when it
 * kept none. A failed attachments read leaves has_pdf null on every reply,
 * which dispatchV2ReplyHasSubstance counts as enough to move the box, as
 * before: a failed read never hides a real quote. Never throws. */
export async function markDispatchV2ReplyPdfs(
  client: any,
  replies: any[],
  label: string,
): Promise<any[]> {
  const rows = replies || [];
  const messages = [
    ...new Set(
      rows.map((r) => r?.provider_message_id).filter((m) =>
        typeof m === "string" && m.trim()
      ).map(String),
    ),
  ];
  // A reply with no message id cannot be looked up: unknown (null), which
  // moves the box as before.
  const known = (r: any) =>
    typeof r?.provider_message_id === "string" && r.provider_message_id.trim();
  if (!messages.length) {
    return rows.map((r) => ({ ...r, has_pdf: null }));
  }
  try {
    const atts = await fetchAllRowsInChunks<any>(
      messages,
      (chunk) =>
        client.from("context_email_attachments")
          .select("id, provider_message_id, file_name, content_type, status")
          .in("provider_message_id", chunk)
          .in("status", ["stored", "skipped_duplicate"]),
      `${label}_reply_attachments`,
      "id",
    );
    const withPdf = new Set(
      atts.filter((a) => isDispatchPdfCandidate(a))
        .map((a) => String(a.provider_message_id)),
    );
    return rows.map((r) => ({
      ...r,
      has_pdf: known(r) ? withPdf.has(String(r.provider_message_id)) : null,
    }));
  } catch (e) {
    console.error(
      `[dispatch] ${label} reply attachments read failed:`,
      (e as Error)?.message ?? e,
    );
    return rows.map((r) => ({ ...r, has_pdf: null }));
  }
}

/** The matched supplier replies on these jobs, for the reply step. Read only
 * while the replies switch (feature_flags dispatch_v2_replies_v1) is on: off
 * means no reply is read and nothing moves by itself (an empty answer, not a
 * failure). Fails on its own and never rejects; logged here. */
export async function loadDispatchV2MatchedReplies(
  client: any,
  jobIds: string[],
  label: string,
): Promise<ReadResult<any>> {
  const ids = [...new Set(jobIds.map((id) => String(id)).filter(Boolean))];
  const result = await safeRead<any>(async () => {
    if (!ids.length) return [];
    const { data: flag, error } = await client.from("feature_flags")
      .select("enabled")
      .eq("flag_name", DISPATCH_V2_REPLIES_SWITCH)
      .maybeSingle();
    if (error) throw error;
    if (flag?.enabled !== true) return [];
    const replies = await fetchAllRowsInChunks<any>(
      ids,
      (chunk) =>
        client.from("dispatch_v2_supplier_emails")
          .select(DISPATCH_BOARD_REPLY_SELECT)
          .in("job_id", chunk)
          .eq("state", "matched"),
      `${label}_replies`,
      "id",
    );
    return await markDispatchV2ReplyPdfs(client, replies, label);
  });
  if (result.error) {
    console.error(
      `[dispatch] ${label} dispatch_v2_supplier_emails read failed:`,
      (result.error as Error)?.message ?? result.error,
    );
  }
  return result;
}

/** Item 5a: the open delivery date suggestions for these jobs, so the board
 * shows Accept X date without opening the job. Fails on its own and never
 * rejects; logged here. */
export async function loadDispatchV2OpenSuggestions(
  client: any,
  jobIds: string[],
  label: string,
): Promise<ReadResult<any>> {
  const ids = [...new Set(jobIds.map((id) => String(id)).filter(Boolean))];
  const result = await safeRead<any>(async () => {
    if (!ids.length) return [];
    return await fetchAllRowsInChunks<any>(
      ids,
      (chunk) =>
        client.from("dispatch_v2_delivery_suggestions")
          .select(DISPATCH_BOARD_SUGGESTION_SELECT)
          .in("job_id", chunk)
          .eq("state", "open"),
      `${label}_suggestions`,
      "id",
    );
  });
  if (result.error) {
    console.error(
      `[dispatch] ${label} dispatch_v2_delivery_suggestions read failed:`,
      (result.error as Error)?.message ?? result.error,
    );
  }
  return result;
}

// The account list's two reads (links and entries), started together; each
// fails on its own and never rejects. Logged here, so callers only look.
function loadDispatchAccountList(
  client: any,
  orgId: string | undefined,
  label: string,
): [Promise<ReadResult<any>>, Promise<ReadResult<any>>] {
  const logged = (name: string, read: Promise<ReadResult<any>>) =>
    read.then((result) => {
      if (result.error) {
        console.error(
          `[dispatch] ${label} ${name} read failed:`,
          (result.error as Error)?.message ?? result.error,
        );
      }
      return result;
    });
  const scoped = (query: any) => orgId ? query.eq("org_id", orgId) : query;
  return [
    logged(
      "dispatch_approved_supplier_email_links",
      safeRead<any>(() =>
        fetchAllRows<any>(
          () =>
            scoped(
              client.from("dispatch_approved_supplier_email_links")
                .select(DISPATCH_ACCOUNT_LINK_SELECT),
            ),
          `${label}_account_links`,
          "supplier_id",
        )
      ),
    ),
    logged(
      "dispatch_approved_supplier_emails",
      safeRead<any>(() =>
        fetchAllRows<any>(
          () =>
            scoped(
              client.from("dispatch_approved_supplier_emails")
                .select(DISPATCH_ACCOUNT_ENTRY_SELECT),
            ),
          `${label}_account_entries`,
          "id",
        )
      ),
    ),
  ];
}

// The account list as the payment rules take it; null data when either read
// failed (dispatchV2AccountsOf then says the read failed).
function accountsFrom(
  links: ReadResult<any> | undefined,
  entries: ReadResult<any> | undefined,
): DispatchV2Accounts | null {
  if (!links || !entries) return null;
  return dispatchV2AccountsOf(
    links.error ? null : links.data,
    entries.error ? null : entries.data,
  );
}

// Apply the board to the list's rows: keep the rows on the view asked for,
// each with its `board` object. `rawById` is the job read's own rows (with the
// `ds_` aliases the list strips); `bookings` is the list's assignment read
// (null when it failed).
export function applyDispatchBoard(
  rows: any[],
  rawById: Map<string, any>,
  input: {
    request: DispatchBoardRequest;
    today: string;
    now: Date;
    searching: boolean;
    bookings: DispatchInstallBooking[] | null;
    invoicesReadOk: boolean;
    extras: DispatchBoardExtras;
  },
): { rows: any[]; summary: ReturnType<typeof dispatchBoardSummary> } {
  const { extras } = input;
  const arrivalOk = !extras.boxes.error && !extras.orders.error &&
    !extras.sent.error && !extras.lines?.error;
  const accounts = accountsFrom(extras.accountLinks, extras.accountEntries);
  const ctx: DispatchBoardContext = {
    view: input.request.view,
    today: input.today,
    now: input.now,
    searching: input.searching,
    bookingsByJob: input.bookings
      ? dispatchInstallBookingsByJob(input.bookings)
      : null,
    eventsByJob: extras.events.error ? null : groupByJob(extras.events.data),
    invoicesReadOk: input.invoicesReadOk,
    boxesByJob: arrivalOk ? groupByJob(extras.boxes.data) : null,
    ordersByJob: arrivalOk ? groupByJob(extras.orders.data) : null,
    sentByJob: arrivalOk ? groupByJob(extras.sent.data) : null,
    linesByJob: arrivalOk ? groupByJob(extras.lines?.data || []) : null,
    accounts,
    repliesByJob: extras.replies && !extras.replies.error
      ? groupByJob(extras.replies.data)
      : null,
    suggestionsByJob: extras.suggestions && !extras.suggestions.error
      ? groupByJob(extras.suggestions.data)
      : null,
    siteChecksByJob: extras.siteChecks && !extras.siteChecks.error
      ? new Map((extras.siteChecks.data || []).map((r: any) => [String(r.job_id), r]))
      : null,
    deliveryPlansByJob: extras.deliveryPlans && !extras.deliveryPlans.error
      ? new Map((extras.deliveryPlans.data || []).map((r: any) => [String(r.job_id), r]))
      : null,
    closeoutsByJob: extras.closeouts && !extras.closeouts.error
      ? new Map((extras.closeouts.data || []).map((r: any) => [String(r.job_id), r]))
      : null,
  };
  const kept: any[] = [];
  for (const row of rows) {
    const raw = rawById.get(String(row?.id)) || row;
    const board = dispatchBoardRow(raw, row, ctx);
    if (board) kept.push({ ...row, board });
  }
  const summary = dispatchBoardSummary(
    kept,
    input.request,
    input.today,
    input.searching,
    {
      installs: input.bookings ? "ok" : "failed",
      days_in_stage: extras.events.error ? "failed" : "ok",
      deposits: input.invoicesReadOk ? "ok" : "failed",
      arrival: arrivalOk ? "ok" : "failed",
      accounts: accounts?.readOk ? "ok" : "failed",
      replies: extras.replies && !extras.replies.error ? "ok" : "failed",
      suggestions: extras.suggestions && !extras.suggestions.error
        ? "ok"
        : "failed",
    },
  );
  return { rows: kept, summary };
}

// The answer for a board read that found no job.
export function emptyDispatchBoardSummary(
  request: DispatchBoardRequest,
  today: string,
  searching: boolean,
) {
  return dispatchBoardSummary([], request, today, searching, {
    installs: "ok",
    days_in_stage: "ok",
    deposits: "ok",
    arrival: "ok",
    accounts: "ok",
    replies: "ok",
    suggestions: "ok",
  });
}

// ── dispatch_arrival: one job's Arrival line and install ────────────────────

export class DispatchArrivalError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.body = { error: message, code };
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A pure read. The job's install (from its install bookings) and its Arrival
// line. Refuses a missing or malformed id with 400 before any query, an
// unknown job with 404, and a job that is not Dispatch work (make-safe and
// the other types) with 409.
export async function dispatchArrivalRead(
  client: any,
  jobIdParam: string | null,
  orgId: string,
  today: string,
  proposedInstallDate: string | null = null,
) {
  const jobId = String(jobIdParam ?? "").trim();
  if (!jobId) {
    throw new DispatchArrivalError("job_id required", 400, "invalid_request");
  }
  if (!UUID_RE.test(jobId)) {
    throw new DispatchArrivalError(
      "job_id must be a job id",
      400,
      "invalid_request",
    );
  }
  if (proposedInstallDate !== null && !isDispatchDeliveryDate(proposedInstallDate)) {
    throw new DispatchArrivalError(
      "proposed_install_date must be a real date YYYY-MM-DD",
      400,
      "invalid_request",
    );
  }
  const { data: job, error: jobError } = await client.from("jobs")
    .select(
      "id, type, status, job_number, client_name, site_suburb, ds_ses_family:metadata->>ses_family, ds_makesafe_family:metadata->>makesafe_job_family, ds_repair_stage:metadata->>repair_stage",
    )
    .eq("id", jobId)
    .eq("org_id", orgId)
    .maybeSingle();
  if (jobError) throw jobError;
  if (!job) {
    throw new DispatchArrivalError(`Job ${jobId} not found`, 404, "not_found");
  }
  const workType = dispatchWorkType(job);
  if (!DISPATCH_BOARD_WORK_TYPES.includes(workType)) {
    throw new DispatchArrivalError(
      "This job is not Dispatch work",
      409,
      "not_dispatch_work",
    );
  }
  const [accountLinks, accountEntries] = loadDispatchAccountList(
    client,
    orgId,
    "dispatch_arrival",
  );
  const repliesRead = loadDispatchV2MatchedReplies(
    client,
    [jobId],
    "dispatch_arrival",
  );
  const [bookings, boxes, orders, sent, lines] = await Promise.all([
    safeRead<DispatchInstallBooking>(() =>
      fetchAllRows<DispatchInstallBooking>(
        () =>
          client.from("job_assignments")
            .select(
              "id, job_id, scheduled_date, scheduled_end, assignment_type, status, is_ghost, role, confirmation_status",
            )
            .eq("job_id", jobId),
        "dispatch_arrival.bookings",
        "id",
      )
    ),
    safeRead<DispatchBoardSupplierBox>(() =>
      fetchAllRows<DispatchBoardSupplierBox>(
        () =>
          client.from("job_material_suppliers")
            .select(DISPATCH_BOARD_BOX_SELECT)
            .eq("job_id", jobId),
        "dispatch_arrival.boxes",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRows<any>(
        () =>
          client.from("purchase_orders")
            .select(DISPATCH_BOARD_ORDER_SELECT)
            .eq("job_id", jobId),
        "dispatch_arrival.orders",
        "id",
      )
    ),
    safeRead<DispatchBoardSentEmail>(() =>
      fetchAllRows<DispatchBoardSentEmail>(
        () =>
          client.from("dispatch_supplier_order_emails")
            .select(DISPATCH_BOARD_SENT_EMAIL_SELECT)
            .eq("job_id", jobId)
            .in("status", DISPATCH_BOARD_EMAIL_STATUSES),
        "dispatch_arrival.sent_emails",
        "id",
      )
    ),
    safeRead<any>(() =>
      fetchAllRows<any>(
        () =>
          client.from("job_material_lines")
            .select(DISPATCH_BOARD_LINE_SELECT)
            .eq("job_id", jobId),
        "dispatch_arrival.lines",
        "id",
      )
    ),
  ]);
  const install = bookings.error
    ? null
    : dispatchBoardInstall(bookings.data, today);
  const arrivalOk = !boxes.error && !orders.error && !sent.error &&
    !lines.error;
  const stage = dispatchBoardStage(job);
  const accounts = accountsFrom(await accountLinks, await accountEntries);
  const replies = await repliesRead;
  const arrival = arrivalOk
    ? dispatchArrival({
      boxes: boxes.data,
      orders: orders.data,
      sentEmails: sent.data,
      lines: lines.data,
      installDay: install?.day ?? null,
      installFirstDay: install?.first_day ?? null,
      today,
      accounts,
      replies: replies.error ? [] : replies.data,
    })
    : null;
  return {
    job_id: jobId,
    job_number: job.job_number ?? null,
    work_type: workType,
    stage,
    install,
    installs: bookings.error ? "failed" : "ok",
    arrival,
    arrival_read: arrivalOk ? "ok" : "failed",
    // The account list (on account or pay first): failed = every box's
    // payment terms are "unknown" (contract section 3c).
    accounts_read: accounts?.readOk ? "ok" : "failed",
    // The matched supplier replies: failed = no reply moves.
    replies_read: replies.error ? "failed" : "ok",
    // True while any pay-first box is unpaid; null when not known.
    payment_hold: dispatchPaymentHold(arrival),
    // What the job is waiting on us for (null when it is not on the board).
    waiting: stage ? dispatchBoardWaiting(stage, arrival) : null,
    ...(proposedInstallDate !== null
      ? dispatchScheduleWarnings(proposedInstallDate, arrival, arrivalOk)
      : {}),
  };
}

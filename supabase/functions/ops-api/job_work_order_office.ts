// deno-lint-ignore-file no-explicit-any
// Office queue for blank and draft job work orders, and the per-line review
// that holds a crew invoice out of Xero. Contract:
// docs/job-work-order-crew-invoices-v1.md.
//
// Writes go through decideOfficeWrite. The database seal still checks the
// approver. This module never calls Xero and never sets
// trade_invoice_lines.job_work_order_id.

import {
  readFlag,
  readOwnerApprovalAuthority,
  splitOwnerApprovalResult,
} from "./job_work_orders.ts";
import {
  CREW_INVOICE_LINE_OFFICE_REVIEW_FLAG,
  canApproveOwnShare,
  decideOfficeQueue,
  decideOfficeWrite,
  officeReviewLineIsHeld,
  JOB_WORK_ORDER_ALL_TYPES_FLAG,
  JOB_WORK_ORDER_OFFICE_FILL_FLAG,
  jobTypeOpensWorkOrder,
  type OfficeWriteAction,
  xeroSyncRefusal,
} from "./crew_invoice_job_work_order.ts";
import { payRunHeldRefusalFor } from "./trade_pay_run_hold.ts";

export class JobWorkOrderOfficeError extends Error {
  status: number;
  code: string;
  body: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = { error: message, code, ...extra };
  }
}

export interface OfficeActor {
  staff: boolean;
  userId: string | null;
  /** The signed-in user's company; approving needs it. */
  orgId?: string | null;
  /** True when the ops agent's server key acts for the named office person. */
  viaAgent?: boolean;
  /** Profile role supplied only by the verified browser session. */
  jwtRole?: string | null;
}

const OFFICE_ROLES = new Set(["admin", "owner", "ops_manager"]);
const ACTOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const OFFICE_AGENT_NOTE_MARK = "Entered by the office agent.";

/**
 * Owner, 21 Nov 2026: the ops agent's server key reviews a held invoice line
 * for a named office person (body.actor_user_id), the same pattern as
 * change_work_order_amount. The person must be office staff; the review is
 * recorded under their id and the note says an agent entered it. Every other
 * rule of the review (the line is held, not the submitter's own invoice, not
 * in Xero, not in a pay run) is unchanged.
 */
export async function officeActorNamedByAgent(client: any, named: unknown): Promise<OfficeActor> {
  const id = String(named ?? "").trim();
  if (!ACTOR_UUID.test(id)) {
    throw new JobWorkOrderOfficeError(403, "named_person_required", "Name the office person this review is for (actor_user_id).");
  }
  const { data, error } = await client.from("users").select("id, org_id, role").eq("id", id).maybeSingle();
  if (error) {
    throw new JobWorkOrderOfficeError(503, "actor_unreadable", "The named office person could not be checked.");
  }
  if (!data?.id || !OFFICE_ROLES.has(String(data.role || "").trim().toLowerCase())) {
    throw new JobWorkOrderOfficeError(403, "actor_not_staff", "The named person is not office staff.");
  }
  return { staff: true, userId: String(data.id), orgId: data.org_id ? String(data.org_id) : null, viaAgent: true };
}

const QUEUE_COLUMNS =
  "id, job_id, wo_number, status, agreed_labour_ex, updated_at, site_address, origin, hand_edited_at, jobs:job_id(id, job_number, type, status, client_name, site_suburb)";

async function approverLists(client: any): Promise<{
  primaryIds: string[];
  backupIds: string[];
}> {
  const { data, error } = await client.from("work_order_settings")
    .select("approver_user_ids, backup_approver_user_ids")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    throw new JobWorkOrderOfficeError(
      503,
      "approvers_unreadable",
      "The work-order approver list could not be read.",
    );
  }
  return {
    primaryIds: Array.isArray(data?.approver_user_ids)
      ? data.approver_user_ids.map(String)
      : [],
    backupIds: Array.isArray(data?.backup_approver_user_ids)
      ? data.backup_approver_user_ids.map(String)
      : [],
  };
}

async function officeApproveAuthority(client: any, userId: string): Promise<string | null> {
  try {
    return await readOwnerApprovalAuthority(client, userId);
  } catch {
    throw new JobWorkOrderOfficeError(
      503,
      "approvers_unreadable",
      "The work-order approver list could not be read.",
    );
  }
}

async function assertOfficeWrite(
  client: any,
  actor: OfficeActor,
  action: OfficeWriteAction,
  lineAlreadyHeld = false,
  invoiceSubmitterId: string | null = null,
  ownShareApproval = false,
): Promise<void> {
  const [officeFlagOn, reviewFlagOn, lists, approveAuthority] = await Promise.all([
    readFlag(client, JOB_WORK_ORDER_OFFICE_FILL_FLAG),
    readFlag(client, CREW_INVOICE_LINE_OFFICE_REVIEW_FLAG),
    approverLists(client),
    // Approving follows the database's one rule (owner first, then the named
    // lists); filling and line review keep their own lists.
    action === "approve" && actor.staff && actor.userId
      ? officeApproveAuthority(client, actor.userId)
      : Promise.resolve(action === "approve" ? null : undefined),
  ]);
  const decision = decideOfficeWrite({
    staff: actor.staff,
    userId: actor.userId,
    action,
    officeFlagOn,
    reviewFlagOn,
    primaryIds: lists.primaryIds,
    backupIds: lists.backupIds,
    lineAlreadyHeld,
    invoiceSubmitterId,
    ownShareApproval,
    approveAuthority,
  });
  if (!decision.ok) {
    throw new JobWorkOrderOfficeError(
      decision.status,
      decision.code,
      decision.error,
    );
  }
}

export async function listOfficeJobWorkOrderQueue(
  client: any,
  actor: OfficeActor,
): Promise<{ enabled: boolean; work_orders: Record<string, unknown>[] }> {
  const gate = decideOfficeQueue({ staff: actor.staff });
  if (!gate.ok) {
    throw new JobWorkOrderOfficeError(gate.status, gate.code, gate.error);
  }
  const enabled = await readFlag(client, JOB_WORK_ORDER_OFFICE_FILL_FLAG);
  if (!enabled) return { enabled: false, work_orders: [] };
  const { data, error } = await client.from("work_orders")
    .select(QUEUE_COLUMNS)
    .eq("kind", "job")
    .eq("status", "draft")
    .order("updated_at", { ascending: true })
    .limit(200);
  if (error) {
    throw new JobWorkOrderOfficeError(
      503,
      "job_work_order_queue_unreadable",
      "The work-order queue could not be read.",
    );
  }
  const workOrders = (data || []).map((row: any) => {
    const job = row.jobs || {};
    return {
      id: row.id,
      job_id: row.job_id,
      wo_number: row.wo_number,
      status: row.status,
      agreed_labour_ex: row.agreed_labour_ex ?? null,
      needs_allowance: row.agreed_labour_ex == null,
      updated_at: row.updated_at,
      site_address: row.site_address ?? null,
      origin: row.origin ?? null,
      hand_edited_at: row.hand_edited_at ?? null,
      job_number: job.job_number ?? null,
      job_type: job.type ?? null,
      job_status: job.status ?? null,
      client_name: job.client_name ?? null,
      site_suburb: job.site_suburb ?? null,
    };
  });
  return { enabled: true, work_orders: workOrders };
}

function requireId(value: unknown, code: string, message: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new JobWorkOrderOfficeError(400, code, message);
  }
  return value.trim();
}

function parseAllowance(value: unknown): number {
  if (value === null || value === undefined || value === "") {
    throw new JobWorkOrderOfficeError(
      400,
      "allowance_required",
      "Set the labour allowance. Use 0 when there is none.",
    );
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) {
    throw new JobWorkOrderOfficeError(
      400,
      "invalid_allowance",
      "The labour allowance must be zero or more.",
    );
  }
  return Math.round(amount * 100) / 100;
}

export async function fillJobWorkOrderAllowance(
  client: any,
  body: any,
  actor: OfficeActor,
): Promise<Record<string, unknown>> {
  await assertOfficeWrite(client, actor, "fill");
  const id = requireId(body?.work_order_id || body?.id, "work_order_id_required", "work_order_id is required");
  const expected = requireId(
    body?.expected_updated_at,
    "expected_updated_at_required",
    "expected_updated_at is required",
  );
  const amount = parseAllowance(body?.agreed_labour_ex ?? body?.labour_allowance);
  const { data: existing, error: readErr } = await client.from("work_orders")
    .select("id, kind, status, updated_at")
    .eq("id", id)
    .maybeSingle();
  if (readErr) {
    throw new JobWorkOrderOfficeError(503, "work_order_unreadable", "The work order could not be read.");
  }
  if (!existing || existing.kind !== "job") {
    throw new JobWorkOrderOfficeError(404, "work_order_not_found", "Work order not found.");
  }
  if (existing.status !== "draft") {
    throw new JobWorkOrderOfficeError(409, "work_order_not_draft", "Only a draft work order can be filled.");
  }
  if (String(existing.updated_at) !== String(expected)) {
    throw new JobWorkOrderOfficeError(
      409,
      "WO409",
      "The draft changed after it was read. Read it again before saving.",
    );
  }
  const { data: updated, error: updErr } = await client.from("work_orders")
    .update({ agreed_labour_ex: amount })
    .eq("id", id)
    .eq("kind", "job")
    .eq("status", "draft")
    .eq("updated_at", expected)
    .select("id, job_id, wo_number, status, agreed_labour_ex, updated_at")
    .maybeSingle();
  if (updErr) {
    throw new JobWorkOrderOfficeError(503, "work_order_fill_failed", "The labour allowance could not be saved.");
  }
  if (!updated) {
    throw new JobWorkOrderOfficeError(
      409,
      "WO409",
      "The draft changed after it was read. Read it again before saving.",
    );
  }
  return {
    work_order_id: updated.id,
    job_id: updated.job_id,
    wo_number: updated.wo_number,
    status: updated.status,
    agreed_labour_ex: updated.agreed_labour_ex,
    updated_at: updated.updated_at,
    needs_allowance: false,
  };
}

function throwApproveRpc(error: { code?: string; message?: string }): never {
  const code = String(error.code || "");
  const message = error.message || "The work order could not be approved.";
  if (code === "WO409") {
    throw new JobWorkOrderOfficeError(
      409,
      "WO409",
      "The draft changed after it was read. Read it again before approving.",
    );
  }
  if (code === "42501" && message.includes("scope_owner_approval_job_forbidden")) {
    throw new JobWorkOrderOfficeError(404, "work_order_not_found", "Work order not found.");
  }
  if (code === "42501") {
    throw new JobWorkOrderOfficeError(403, "not_approver", message);
  }
  if (code === "P0002") {
    throw new JobWorkOrderOfficeError(404, "work_order_not_found", "Work order not found.");
  }
  if (code === "23514") {
    throw new JobWorkOrderOfficeError(409, "work_order_not_ready", message);
  }
  if (code === "WO428") {
    throw new JobWorkOrderOfficeError(409, "owner_approval_required", message);
  }
  if (code === "WO412") {
    throw new JobWorkOrderOfficeError(
      409,
      "job_not_accepted",
      "The customer has not accepted this job yet, so its work order cannot be approved.",
    );
  }
  throw new JobWorkOrderOfficeError(500, "work_order_approve_failed", message);
}

export async function approveOfficeJobWorkOrder(
  client: any,
  body: any,
  actor: OfficeActor,
): Promise<Record<string, unknown>> {
  await assertOfficeWrite(client, actor, "approve");
  if (!actor.orgId) {
    throw new JobWorkOrderOfficeError(
      403,
      "operator_access_required",
      "Approving needs a signed-in session in this company.",
    );
  }
  const id = requireId(body?.work_order_id || body?.id, "work_order_id_required", "work_order_id is required");
  const expected = requireId(
    body?.expected_updated_at,
    "expected_updated_at_required",
    "expected_updated_at is required",
  );
  const { data, error } = await client.rpc("approve_job_work_order", {
    p_work_order_id: id,
    p_approver: actor.userId,
    p_via: "session",
    p_expected_updated_at: expected,
    p_org_id: actor.orgId,
  });
  if (error) throwApproveRpc(error);
  // The decision is recorded; the order is issued only when the owner
  // approval policy allows (owner_approval.issue says what it waits for).
  const { workOrder, ownerApproval, issued } = splitOwnerApprovalResult(data);
  if (!ownerApproval) return { work_order: workOrder };
  return { work_order: workOrder, issued, owner_approval: ownerApproval };
}

const REVIEW_DECISIONS: Record<string, "approved" | "queried" | "rejected"> = {
  approve: "approved",
  approved: "approved",
  query: "queried",
  queried: "queried",
  reject: "rejected",
  rejected: "rejected",
};

export async function reviewCrewInvoiceLine(
  client: any,
  body: any,
  actor: OfficeActor,
): Promise<Record<string, unknown>> {
  if (!actor.staff) {
    throw new JobWorkOrderOfficeError(
      403,
      "operator_access_required",
      "An authorised operator session is required.",
    );
  }
  const lineId = requireId(body?.line_id || body?.trade_invoice_line_id, "line_id_required", "line_id is required");
  const decision = REVIEW_DECISIONS[String(body?.decision || "").trim().toLowerCase()];
  if (!decision) {
    throw new JobWorkOrderOfficeError(
      400,
      "invalid_decision",
      "decision must be approve, query, or reject.",
    );
  }
  let note = typeof body?.note === "string" ? body.note.trim().slice(0, 2000) : null;
  if (actor.viaAgent) {
    note = [note, OFFICE_AGENT_NOTE_MARK].filter(Boolean).join(" ").slice(0, 2000);
  }
  const { data: line, error: readErr } = await client.from("trade_invoice_lines")
    .select("id, trade_invoice_id, office_review_status, job_id, group_share_id, line_type, hold_reason, override_amount, flag_type, line_total_ex, trade_invoices:trade_invoice_id(id, status, user_id, org_id, submitted_at, week_start, invoice_kind, has_manual_overrides, xero_bill_id, xero_pushed_at, query_note, pay_run_id)")
    .eq("id", lineId)
    .maybeSingle();
  if (readErr) {
    throw new JobWorkOrderOfficeError(503, "line_unreadable", "The invoice line could not be read.");
  }
  if (!line) {
    throw new JobWorkOrderOfficeError(404, "line_not_found", "Invoice line not found.");
  }
  const invoiceEmbed = line.trade_invoices;
  const invoice = (Array.isArray(invoiceEmbed) ? invoiceEmbed[0] : invoiceEmbed) || {};
  // The button indicates intent only. Recheck every fact on the server,
  // even when the list was read immediately before this request.
  const ownShareApproval = body?.approve_own_share === true;
  if (ownShareApproval) {
    if (decision !== "approved" || !canApproveOwnShare(actor, line, invoice)) {
      throw new JobWorkOrderOfficeError(403, "self_approval_forbidden", "This share is not available for self-approval.");
    }
    const { data: ownLines, error: ownReadErr } = await client.from("trade_invoice_lines")
      .select("id").eq("trade_invoice_id", invoice.id).limit(2);
    if (ownReadErr || ownLines?.length !== 1 || ownLines[0].id !== lineId) {
      throw new JobWorkOrderOfficeError(409, "share_changed", "The invoice needs an office review.");
    }
    note = "Approved by the payee. Final review in Xero.";
  }
  await assertOfficeWrite(
    client,
    actor,
    "review",
    officeReviewLineIsHeld(line.office_review_status),
    invoice.user_id ?? null,
    ownShareApproval,
  );
  if (invoice.xero_bill_id) {
    throw new JobWorkOrderOfficeError(
      409,
      "invoice_already_in_xero",
      "This invoice is already in Xero. Its lines cannot be reviewed here.",
    );
  }
  // A pay run's invoice is reviewed in the run, not line by line.
  const runHold = payRunHeldRefusalFor(invoice);
  if (runHold) {
    throw new JobWorkOrderOfficeError(runHold.status, runHold.code, runHold.message);
  }
  let write = client.from("trade_invoice_lines")
    .update({
      office_review_status: decision,
      office_reviewed_by: actor.userId,
      office_reviewed_at: new Date().toISOString(),
      office_review_note: note || null,
    })
    .eq("id", lineId);
  if (ownShareApproval) {
    // A concurrent office decision, edit or second tap must not be overwritten.
    write = write.eq("trade_invoice_id", invoice.id).eq("office_review_status", "awaiting")
      .eq("group_share_id", line.group_share_id).eq("job_id", line.job_id)
      .eq("line_type", "group share").eq("line_total_ex", line.line_total_ex)
      .is("hold_reason", null).is("override_amount", null).is("flag_type", null);
  }
  const { data: updated, error: updErr } = await write
    .select("id, trade_invoice_id, office_review_status, office_reviewed_at")
    .maybeSingle();
  if (updErr) {
    throw new JobWorkOrderOfficeError(503, "line_review_failed", "The line review could not be saved.");
  }
  if (!updated && ownShareApproval) {
    throw new JobWorkOrderOfficeError(409, "share_changed", "This share changed. Reopen the job to check its status.");
  }
  if (!updated) {
    throw new JobWorkOrderOfficeError(404, "line_not_found", "Invoice line not found.");
  }
  const { data: siblings, error: sibErr } = await client.from("trade_invoice_lines")
    .select("office_review_status")
    .eq("trade_invoice_id", line.trade_invoice_id);
  if (sibErr) {
    throw new JobWorkOrderOfficeError(
      503,
      "line_unreadable",
      "The invoice lines could not be re-read after the review.",
    );
  }
  const rows = siblings || [];
  // Submitted group shares have a dedicated invoice. Never let this
  // exception release or reject a mixed bill or an incomplete read.
  if (ownShareApproval && (rows.length !== 1 || rows[0].office_review_status !== "approved")) {
    throw new JobWorkOrderOfficeError(409, "share_changed", "The invoice changed. Ask the office to check it before release.");
  }
  let invoiceStatus = invoice.status || null;
  let released = false;
  let returnedToTrade = false;
  if (rows.some((row: { office_review_status?: string | null }) => row.office_review_status === "rejected")) {
    const rejectNote = [invoice.query_note, "A line was rejected. Fix it and send the invoice again."]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 2000);
    const { data: moved, error: statusErr } = await client.from("trade_invoices")
      .update({ status: "ops-reject", query_note: rejectNote })
      .eq("id", line.trade_invoice_id)
      .in("status", ["draft", "pending_acknowledgment", "approved", "acknowledged"])
      .is("xero_bill_id", null)
      .is("pay_run_id", null)
      .select("id, status")
      .maybeSingle();
    if (statusErr) {
      throw new JobWorkOrderOfficeError(
        503,
        "invoice_status_failed",
        "The line was rejected, but the invoice could not be returned to the trade.",
      );
    }
    if (moved?.status) {
      invoiceStatus = moved.status;
      returnedToTrade = true;
    }
  } else if (!xeroSyncRefusal(rows) && invoice.status === "pending_acknowledgment") {
    let approve = client.from("trade_invoices")
      .update({ status: "approved" })
      .eq("id", line.trade_invoice_id)
      .eq("status", "pending_acknowledgment")
      .is("xero_bill_id", null)
      .is("pay_run_id", null);
    if (ownShareApproval) {
      approve = approve.eq("user_id", invoice.user_id).eq("org_id", invoice.org_id)
        .eq("invoice_kind", "standard").eq("has_manual_overrides", false)
        .eq("submitted_at", invoice.submitted_at).is("week_start", null).is("xero_pushed_at", null);
    }
    const { data: moved, error: statusErr } = await approve
      .select("id, status")
      .maybeSingle();
    if (statusErr) {
      throw new JobWorkOrderOfficeError(
        503,
        "invoice_status_failed",
        "The line was reviewed, but the invoice status could not be updated.",
      );
    }
    if (ownShareApproval && !moved?.status) {
      throw new JobWorkOrderOfficeError(409, "share_changed", "The invoice changed. Ask the office to check it before release.");
    }
    if (moved?.status) {
      invoiceStatus = moved.status;
      released = true;
    }
  } else if (
    !xeroSyncRefusal(rows) &&
    (invoice.status === "approved" || invoice.status === "acknowledged")
  ) {
    released = true;
  }
  return {
    line_id: updated.id,
    trade_invoice_id: updated.trade_invoice_id,
    office_review_status: updated.office_review_status,
    office_reviewed_at: updated.office_reviewed_at,
    invoice_status: invoiceStatus,
    ready_for_xero_push: released,
    returned_to_trade: returnedToTrade,
  };
}

/**
 * Opens a blank job work order for a non-fence, non-patio job. Does not fill
 * it from a quote. The caller only uses this while job_work_order_all_types_v1
 * is on; the database still refuses when that flag is off.
 */
export async function openBlankJobWorkOrder(
  client: any,
  body: any,
): Promise<Record<string, unknown>> {
  const jobId = requireId(body?.job_id || body?.jobId, "job_id_required", "job_id is required");
  const { data, error } = await client.rpc("ensure_job_work_order_draft", {
    p_job_id: jobId,
    p_origin: "manual",
  });
  if (error) {
    const code = String(error.code || "");
    if (code === "23514") {
      throw new JobWorkOrderOfficeError(
        422,
        "job_type_not_eligible",
        error.message || "This job cannot have a work order yet.",
      );
    }
    if (code === "P0002") {
      throw new JobWorkOrderOfficeError(404, "job_not_found", "Job not found.");
    }
    throw new JobWorkOrderOfficeError(500, "work_order_open_failed", error.message || "The work order could not be opened.");
  }
  const workOrderId = typeof data === "string" ? data : data?.id || data;
  const { data: row, error: readErr } = await client.from("work_orders")
    .select("id, job_id, wo_number, status, agreed_labour_ex, updated_at, origin")
    .eq("id", workOrderId)
    .maybeSingle();
  if (readErr || !row) {
    throw new JobWorkOrderOfficeError(503, "work_order_unreadable", "The work order was opened but could not be read back.");
  }
  return {
    work_order_id: row.id,
    job_id: row.job_id,
    wo_number: row.wo_number,
    status: row.status,
    agreed_labour_ex: row.agreed_labour_ex ?? null,
    needs_allowance: row.agreed_labour_ex == null,
    updated_at: row.updated_at,
    origin: row.origin,
  };
}

export async function shouldOpenBlankJobWorkOrder(
  client: any,
  body: any,
): Promise<boolean> {
  const jobId = body?.job_id || body?.jobId;
  if (typeof jobId !== "string" || !jobId) return false;
  if (!(await readFlag(client, JOB_WORK_ORDER_ALL_TYPES_FLAG))) return false;
  try {
    const { data, error } = await client.from("jobs").select("type").eq("id", jobId).maybeSingle();
    if (error || !data) return false;
    const type = String(data.type || "").trim();
    if (type === "fencing" || type === "patio") return false;
    return jobTypeOpensWorkOrder(type, true);
  } catch {
    return false;
  }
}

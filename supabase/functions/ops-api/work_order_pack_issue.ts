// deno-lint-ignore-file no-explicit-any
// The work order PDF on issue (owner, 7 Dec 2026: "u should be making work
// order PDFs as a standard"; docs/work-orders-unified-v1.md).
//
// Every approval of a job or additional work order, through any door, queues
// one row in work_order_pack_issues (trigger, 20261207150000). This drain
// claims queued rows and, for each trade the work order is for, draws that
// trade's work order pack (work_order_pack.ts, the same PDF for every job
// type) and files it on the job's documents:
//
//   - type 'other' with metadata.work_order_pack = 'v1', the trade's id and
//     the pack's content hash; never visible to trades (another trade on the
//     job must not read this one's amount). The trade opens their own through
//     my_work_order_pack, which draws the same records.
//   - one document per job and trade: a new pack replaces the earlier file on
//     the same row (version + 1); an unchanged pack (same content hash) writes
//     nothing.
//
// Which trades: an additional work order named for a trade is that trade's
// alone. A main work order, or an additional one named for nobody, is billed
// by every trade on the job (pickTradeWorkOrder's rule), so each trade
// allocated to the job (not cancelled, not a ghost or observer row, role crew
// or lead_installer) gets their own pack.
//
// It sends nothing and changes no work order. A trade whose pack refuses
// (no amount yet, money in the words) is recorded as skipped with the code.

import { readWorkOrderPack, renderWorkOrderPack } from "./work_order_pack_store.ts";
import { WorkOrderPackError } from "./work_order_pack.ts";
import { packVersion, workOrderPackFileName } from "./work_order_pack_render.ts";

export const WORK_ORDER_PACK_ON_ISSUE_SWITCH = "work_order_pack_on_issue_v1";
export const WORK_ORDER_PACK_DOCUMENT_MARKER = "v1";
export const WORK_ORDER_PACK_DRAIN_LIMIT = 10;
export const WORK_ORDER_PACK_MAX_ATTEMPTS = 3;
/** A claim older than this is taken again (a drain that died mid-way). */
export const WORK_ORDER_PACK_CLAIM_STALE_MS = 15 * 60 * 1000;

const TRADE_ROLES = new Set(["crew", "lead_installer"]);

export type WorkOrderPackIssueDeps = {
  persistPdf: (args: { jobId: string; fileName: string; bytes: Uint8Array }) => Promise<{ publicUrl: string; storagePath: string }>;
  readSwitch: (name: string) => Promise<boolean>;
  now?: () => Date;
};

type TradeOutcome = {
  trade_id: string;
  state: "filed" | "unchanged" | "skipped" | "failed";
  code?: string;
  document_id?: string;
  content_hash?: string;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Pure. The trades a work order is for, from its row and the job's crew rows. */
export function workOrderPackTrades(
  wo: { kind: string; assigned_user_id?: string | null },
  assignments: ReadonlyArray<{ user_id?: string | null; status?: string | null; is_ghost?: boolean | null; role?: string | null }>,
  users: ReadonlyArray<{ id: string; role?: string | null }>,
): string[] {
  if ((wo.kind === "additional" || wo.kind === "job") && text(wo.assigned_user_id)) {
    return [text(wo.assigned_user_id)];
  }
  const tradeIds = new Set(
    users.filter((u) => TRADE_ROLES.has(text(u.role))).map((u) => String(u.id)),
  );
  const out: string[] = [];
  for (const a of assignments) {
    const id = text(a.user_id);
    if (!id || !tradeIds.has(id)) continue;
    if (text(a.status) === "cancelled" || a.is_ghost === true || text(a.role) === "observer") continue;
    if (!out.includes(id)) out.push(id);
  }
  return out.sort();
}

async function fileTradePack(
  client: any,
  jobId: string,
  tradeId: string,
  orgId: string | null,
  deps: WorkOrderPackIssueDeps,
): Promise<TradeOutcome> {
  let pack;
  try {
    pack = await readWorkOrderPack(client, { jobId, tradeId, orgId });
  } catch (error) {
    if (error instanceof WorkOrderPackError) {
      return { trade_id: tradeId, state: error.status >= 500 ? "failed" : "skipped", code: error.code };
    }
    throw error;
  }

  const existing = await client.from("job_documents")
    .select("id, version, metadata")
    .eq("job_id", jobId)
    .eq("type", "other")
    .eq("metadata->>work_order_pack", WORK_ORDER_PACK_DOCUMENT_MARKER)
    .eq("metadata->>trade_id", tradeId)
    .is("superseded_at", null)
    .limit(1);
  if (existing.error) return { trade_id: tradeId, state: "failed", code: "documents_unreadable" };
  const prior = Array.isArray(existing.data) ? existing.data[0] : null;
  if (prior && prior.metadata?.content_hash === pack.content_hash) {
    return { trade_id: tradeId, state: "unchanged", document_id: String(prior.id), content_hash: pack.content_hash };
  }

  const rendered = await renderWorkOrderPack(pack, deps.now ? deps.now() : new Date());
  const fileName = workOrderPackFileName(pack);
  // The stored file carries the version, so a link to an earlier pack never
  // shows newer figures than it was filed with.
  const uploaded = await deps.persistPdf({
    jobId,
    fileName: fileName.replace(/\.pdf$/i, ` v${packVersion(pack.content_hash)}.pdf`),
    bytes: rendered.bytes,
  });
  const metadata = {
    source: "work_order_pack_on_issue",
    work_order_pack: WORK_ORDER_PACK_DOCUMENT_MARKER,
    trade_id: tradeId,
    trade_name: pack.trade_name,
    classification: pack.classification,
    content_hash: pack.content_hash,
    work_order_ids: pack.work_orders.map((o) => o.id),
    issued_on: rendered.issuedOn,
  };
  if (prior) {
    const { error } = await client.from("job_documents").update({
      file_name: fileName,
      storage_url: uploaded.publicUrl,
      pdf_url: uploaded.publicUrl,
      version: (Number(prior.version) || 1) + 1,
      visible_to_trades: false,
      metadata,
    }).eq("id", prior.id);
    if (error) return { trade_id: tradeId, state: "failed", code: "document_write_failed" };
    return { trade_id: tradeId, state: "filed", document_id: String(prior.id), content_hash: pack.content_hash };
  }
  const inserted = await client.from("job_documents").insert({
    job_id: jobId,
    type: "other",
    file_name: fileName,
    storage_url: uploaded.publicUrl,
    pdf_url: uploaded.publicUrl,
    visible_to_trades: false,
    sent_to_client: false,
    metadata,
  }).select("id");
  if (inserted.error) return { trade_id: tradeId, state: "failed", code: "document_write_failed" };
  const row = Array.isArray(inserted.data) ? inserted.data[0] : inserted.data;
  return { trade_id: tradeId, state: "filed", document_id: row?.id ? String(row.id) : undefined, content_hash: pack.content_hash };
}

/** WRITE. One queued approval: every trade's pack filed or skipped. */
export async function issueWorkOrderPack(
  client: any,
  issue: { id: string; job_id: string; work_order_id: string; org_id?: string | null },
  deps: WorkOrderPackIssueDeps,
  // Trades whose pack this run already drew, keyed job:trade. A pack is the
  // trade's whole job, so one draw serves every approval on the job for that
  // trade; a different trade's approval still draws its own.
  drawn: Map<string, TradeOutcome> = new Map(),
): Promise<{ status: "filed" | "skipped" | "failed"; trades: TradeOutcome[]; code?: string }> {
  const { data: wo, error: woError } = await client.from("work_orders")
    .select("id, job_id, kind, status, assigned_user_id")
    .eq("id", issue.work_order_id).maybeSingle();
  if (woError) return { status: "failed", trades: [], code: "work_order_unreadable" };
  if (!wo || wo.status !== "approved") return { status: "skipped", trades: [], code: "not_approved" };

  const [assignments, users] = await Promise.all([
    client.from("job_assignments").select("user_id, status, is_ghost, role").eq("job_id", wo.job_id),
    client.from("users").select("id, role"),
  ]);
  if (assignments.error || users.error) return { status: "failed", trades: [], code: "crew_unreadable" };
  const trades = workOrderPackTrades(wo, assignments.data || [], users.data || []);
  if (trades.length === 0) return { status: "skipped", trades: [], code: "no_trade_on_job" };

  const out: TradeOutcome[] = [];
  for (const tradeId of trades) {
    const key = `${wo.job_id}:${tradeId}`;
    const prior = drawn.get(key);
    if (prior && prior.state !== "failed") {
      out.push(prior);
      continue;
    }
    let outcome: TradeOutcome;
    try {
      outcome = await fileTradePack(client, String(wo.job_id), tradeId, issue.org_id ?? null, deps);
    } catch (error: any) {
      console.error("[ops-api] work order pack on issue failed", issue.id, tradeId, error?.message || error);
      outcome = { trade_id: tradeId, state: "failed", code: "render_failed" };
    }
    drawn.set(key, outcome);
    out.push(outcome);
  }
  const status = out.some((t) => t.state === "failed")
    ? "failed"
    : out.some((t) => t.state === "filed" || t.state === "unchanged")
    ? "filed"
    : "skipped";
  return { status, trades: out };
}

/** WRITE. Claims up to `limit` queued approvals and issues each. */
export async function drainWorkOrderPackIssues(
  client: any,
  deps: WorkOrderPackIssueDeps,
  options: { limit?: number } = {},
): Promise<Record<string, unknown>> {
  if (!(await deps.readSwitch(WORK_ORDER_PACK_ON_ISSUE_SWITCH))) {
    return { success: true, switched_off: true, processed: 0 };
  }
  const now = deps.now ? deps.now() : new Date();
  const limit = Math.max(1, Math.min(Number(options.limit) || WORK_ORDER_PACK_DRAIN_LIMIT, 25));
  const staleBefore = new Date(now.getTime() - WORK_ORDER_PACK_CLAIM_STALE_MS).toISOString();
  const { data: queued, error } = await client.from("work_order_pack_issues")
    .select("id, org_id, job_id, work_order_id, status, attempts, claimed_at")
    .or(`status.eq.queued,and(status.eq.claimed,claimed_at.lt.${staleBefore})`)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) return { success: false, code: "queue_unreadable", processed: 0 };

  const results: Array<Record<string, unknown>> = [];
  // Several approvals on one job in one run draw each trade's pack once.
  const drawn = new Map<string, TradeOutcome>();
  for (const row of queued || []) {
    // Claim: compare and set on the status read, so two drains never share a row.
    const { data: claimed } = await client.from("work_order_pack_issues")
      .update({ status: "claimed", claimed_at: now.toISOString(), attempts: (Number(row.attempts) || 0) + 1 })
      .eq("id", row.id).eq("status", row.status)
      .select("id").maybeSingle();
    if (!claimed) continue;

    let outcome: { status: string; trades: TradeOutcome[]; code?: string };
    try {
      outcome = await issueWorkOrderPack(client, row, deps, drawn);
    } catch (e: any) {
      outcome = { status: "failed", trades: [], code: String(e?.message || e).slice(0, 200) };
    }
    const attempts = (Number(row.attempts) || 0) + 1;
    const finalStatus = outcome.status === "failed" && attempts < WORK_ORDER_PACK_MAX_ATTEMPTS ? "queued" : outcome.status;
    await client.from("work_order_pack_issues").update({
      status: finalStatus,
      done_at: finalStatus === "queued" ? null : new Date().toISOString(),
      detail: { trades: outcome.trades, code: outcome.code ?? null },
    }).eq("id", row.id);
    results.push({ id: row.id, job_id: row.job_id, status: finalStatus, trades: outcome.trades, code: outcome.code ?? null });
  }
  return { success: true, processed: results.length, results };
}

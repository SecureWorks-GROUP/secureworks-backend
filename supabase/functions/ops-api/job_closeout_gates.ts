// deno-lint-ignore-file no-explicit-any
// Pack B: 3-Gate Job Closeout Engine
// Gate 1: Crew Done (completion photos + hours/group work order)
// Gate 2: Client Happy (zero-login client sign-off -> final invoice ready + Google Review, OR rectification hold)
// Gate 3: Operator Quality Sign-Off (photo/site review -> releases trade/group pay)

import { clientNoticeTargets, type DeliveryPlanRow } from "./dispatch_v2_site_check.ts";

const CLIENT_CLOSEOUT_BASE = "https://secureworks-ux.pages.dev/job-closeout.html";

export function buildClientCloseoutUrl(token: string): string {
  return `${CLIENT_CLOSEOUT_BASE}?token=${encodeURIComponent(token)}`;
}

export interface JobCloseoutRow {
  id: string;
  org_id: string;
  job_id: string;
  crew_completed_at: string | null;
  crew_completed_by: string | null;
  crew_completed_by_name: string | null;
  crew_notes: string | null;
  completion_photo_count: number;
  client_token: string;
  client_token_expires_at: string | null;
  client_notice_sent_at: string | null;
  client_notice_channel: string | null;
  client_response_kind: "happy" | "needs_fix" | null;
  client_rating: number | null;
  client_responded_at: string | null;
  client_responder_name: string | null;
  client_response_note: string | null;
  google_review_prompted_at: string | null;
  operator_qa_status: "pending" | "approved" | "rectification_needed";
  operator_qa_by: string | null;
  operator_qa_by_name: string | null;
  operator_qa_at: string | null;
  operator_qa_note: string | null;
  final_invoice_status: "pending" | "ready" | "sent" | "held_rectification";
  final_invoice_triggered_at: string | null;
  trade_pay_released_at: string | null;
  trade_pay_released_by: string | null;
  created_at?: string;
  updated_at?: string;
}

export function closeoutGateSummary(row: Partial<JobCloseoutRow> | null | undefined) {
  const crewDone = Boolean(row?.crew_completed_at);
  const clientHappy = row?.client_response_kind === "happy";
  const clientNeedsFix = row?.client_response_kind === "needs_fix";
  const qaApproved = row?.operator_qa_status === "approved";
  const qaRectification = row?.operator_qa_status === "rectification_needed";
  const readyForMoney = crewDone && clientHappy && qaApproved;
  return {
    crew_done: crewDone,
    client_happy: clientHappy,
    client_needs_fix: clientNeedsFix,
    operator_qa_approved: qaApproved,
    operator_qa_rectification: qaRectification,
    ready_for_money: readyForMoney,
    next_action: !crewDone
      ? "awaiting_crew_completion"
      : clientNeedsFix || qaRectification
      ? "rectification_required"
      : !row?.client_notice_sent_at
      ? "send_client_happy_check"
      : !clientHappy
      ? "awaiting_client_happy"
      : !qaApproved
      ? "awaiting_operator_qa"
      : "complete_money_ready",
  };
}

export async function ensureJobCloseoutRow(
  sb: any,
  orgId: string,
  jobId: string,
): Promise<JobCloseoutRow | null> {
  const { data: existing, error: selErr } = await sb
    .from("job_closeouts")
    .select("*")
    .eq("job_id", jobId)
    .maybeSingle();
  if (selErr && String(selErr?.code ?? "") === "42P01") return null;
  if (existing) return existing as JobCloseoutRow;

  const { data: created, error: insErr } = await sb
    .from("job_closeouts")
    .insert({ org_id: orgId, job_id: jobId })
    .select("*")
    .single();
  if (insErr) {
    // Handle concurrent insert race cleanly
    const { data: raced } = await sb
      .from("job_closeouts")
      .select("*")
      .eq("job_id", jobId)
      .maybeSingle();
    return (raced as JobCloseoutRow) || null;
  }
  return created as JobCloseoutRow;
}

export async function getJobCloseout(
  sb: any,
  orgId: string,
  jobId: string,
) {
  const [closeoutRes, mediaRes, settingsRes] = await Promise.all([
    sb.from("job_closeouts").select("*").eq("job_id", jobId).maybeSingle(),
    sb.from("job_media")
      .select("id, phase, media_type, storage_path, storage_url, created_at")
      .eq("job_id", jobId)
      .order("created_at", { ascending: false })
      .limit(20),
    sb.from("group_work_order_settings")
      .select("google_review_url, review_prompt_min_rating")
      .limit(1)
      .maybeSingle(),
  ]);

  if (closeoutRes.error && String(closeoutRes.error?.code ?? "") === "42P01") {
    return { ok: true, available: false, closeout: null, gates: closeoutGateSummary(null), photos: [] };
  }
  const row = (closeoutRes.data as JobCloseoutRow) || null;
  const photos = (mediaRes.data || []).filter((m: any) => m && m.media_type !== "video");
  return {
    ok: true,
    available: true,
    closeout: row,
    client_url: row?.client_token ? buildClientCloseoutUrl(row.client_token) : null,
    gates: closeoutGateSummary(row),
    google_review_url: settingsRes.data?.google_review_url ?? null,
    review_prompt_min_rating: settingsRes.data?.review_prompt_min_rating ?? 4,
    photos,
  };
}

export async function markCrewDoneAndStartCloseout(
  sb: any,
  orgId: string,
  jobId: string,
  actor: { userId?: string | null; name?: string | null; email?: string | null },
  opts: { notes?: string | null; photoCount?: number; autoSendClient?: boolean } = {},
) {
  const row = await ensureJobCloseoutRow(sb, orgId, jobId);
  if (!row) return { ok: false, error: "Closeout table not ready yet" };

  const now = new Date().toISOString();
  let photoCount = Number(opts.photoCount) || 0;
  if (!photoCount) {
    try {
      const { count } = await sb
        .from("job_media")
        .select("id", { count: "exact", head: true })
        .eq("job_id", jobId);
      photoCount = Number(count) || 0;
    } catch { /* non-blocking */ }
  }

  const updatePatch: Record<string, unknown> = {
    crew_completed_at: row.crew_completed_at || now,
    crew_completed_by: actor.userId ?? row.crew_completed_by ?? null,
    crew_completed_by_name: actor.name ?? actor.email ?? row.crew_completed_by_name ?? null,
    completion_photo_count: Math.max(photoCount, row.completion_photo_count || 0),
    updated_at: now,
  };
  if (typeof opts.notes === "string" && opts.notes.trim()) {
    updatePatch.crew_notes = opts.notes.trim().slice(0, 1000);
  }
  // If coming back from rectification, reset QA to pending so operator re-checks
  if (row.operator_qa_status === "rectification_needed") {
    updatePatch.operator_qa_status = "pending";
    updatePatch.client_response_kind = null;
    updatePatch.final_invoice_status = "pending";
  }

  const { data: updated, error } = await sb
    .from("job_closeouts")
    .update(updatePatch)
    .eq("id", row.id)
    .select("*")
    .single();
  if (error) return { ok: false, error: error.message || "Could not record crew completion" };

  // Advance job status cleanly from scheduled -> in_progress if still stuck at scheduled
  try {
    const { data: job } = await sb.from("jobs").select("id, status").eq("id", jobId).maybeSingle();
    if (job && ["scheduled", "order_confirmed", "schedule_install"].includes(String(job.status || "").toLowerCase())) {
      await sb.from("jobs").update({ status: "in_progress", updated_at: now }).eq("id", jobId);
    }
    await sb.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: "crew_completed_job_closeout",
      metadata: {
        by: actor.name || actor.email || "Crew",
        photo_count: updated.completion_photo_count,
      },
    });
  } catch { /* non-blocking */ }

  let clientSend: any = null;
  if (opts.autoSendClient && !updated.client_notice_sent_at) {
    clientSend = await sendClientCloseoutCheck(sb, orgId, jobId, actor);
  }

  return {
    ok: true,
    closeout: clientSend?.closeout || updated,
    client_url: buildClientCloseoutUrl(updated.client_token),
    gates: closeoutGateSummary(clientSend?.closeout || updated),
    client_sent: Boolean(clientSend?.ok),
  };
}

export async function sendClientCloseoutCheck(
  sb: any,
  orgId: string,
  jobId: string,
  actor: { userId?: string | null; name?: string | null; email?: string | null },
) {
  const row = await ensureJobCloseoutRow(sb, orgId, jobId);
  if (!row) return { ok: false, error: "Closeout not available" };

  const [jobRes, planRes] = await Promise.all([
    sb.from("jobs")
      .select("id, org_id, job_number, client_name, client_phone, client_email, site_address, address, ghl_contact_id")
      .eq("id", jobId)
      .maybeSingle(),
    sb.from("job_delivery_plans")
      .select("*")
      .eq("job_id", jobId)
      .maybeSingle(),
  ]);
  const job = jobRes.data;
  if (!job) return { ok: false, error: "Job not found" };

  const plan: Partial<DeliveryPlanRow> = planRes.data || {
    client_type: "homeowner",
    site_contact_name: job.client_name,
    site_contact_phone: job.client_phone,
    site_contact_email: job.client_email,
  };
  const targets = clientNoticeTargets(plan, job);
  const url = buildClientCloseoutUrl(row.client_token);
  const address = job.site_address || job.address || job.job_number || "your property";
  const firstName = String(targets.smsTo?.name || targets.emailTo[0]?.name || job.client_name || "there").trim().split(/\s+/)[0];
  const smsBody = `Hi ${firstName}, our crew has finished up at ${address} (${job.job_number || ""}). Tap here to view the finished photos and confirm everything looks great: ${url} - SecureWorks Group`;
  const emailSubject = `Finished photos & quick check: ${job.job_number || ""} (${address})`;
  const emailBody = `Hi ${firstName},\n\nOur crew has completed the work at ${address}.\n\nPlease tap the link below to view the finished photos and let us know you're happy with everything (takes 15 seconds, no login needed):\n${url}\n\nThank you for choosing SecureWorks Group.`;

  const channelsSent: string[] = [];
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

  if (targets.smsTo?.phone && supabaseUrl && serviceKey) {
    try {
      const r = await fetch(`${supabaseUrl}/functions/v1/ghl-proxy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          action: "send_sms",
          phone: targets.smsTo.phone,
          contact_id: job.ghl_contact_id || undefined,
          message: smsBody,
        }),
      });
      if (r.ok) channelsSent.push("sms");
    } catch { /* non-blocking */ }
  }

  const emailRecipients = [
    ...new Set([
      ...(targets.emailTo || []).map((t) => t.email),
      ...(targets.ccEmails || []),
    ]),
  ].filter(Boolean);
  if (emailRecipients.length > 0 && supabaseUrl && serviceKey) {
    try {
      const r = await fetch(`${supabaseUrl}/functions/v1/send-outlook-email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          action: "send_email",
          from: "admin@secureworkswa.com.au",
          to: emailRecipients[0],
          cc: emailRecipients.slice(1),
          subject: emailSubject,
          body: emailBody,
        }),
      });
      if (r.ok) channelsSent.push("email");
    } catch { /* non-blocking */ }
  }

  const now = new Date().toISOString();
  const channelLabel = channelsSent.length ? channelsSent.join("+") : "link_ready";
  const { data: updated } = await sb
    .from("job_closeouts")
    .update({
      client_notice_sent_at: now,
      client_notice_channel: channelLabel,
      updated_at: now,
    })
    .eq("id", row.id)
    .select("*")
    .single();

  try {
    await sb.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: "client_closeout_check_sent",
      metadata: { channels: channelsSent, by: actor.email || actor.name || "system" },
    });
  } catch { /* non-blocking */ }

  return {
    ok: true,
    channels_sent: channelsSent,
    client_url: url,
    closeout: updated || row,
    gates: closeoutGateSummary(updated || row),
  };
}

export async function listPendingOperatorQa(
  sb: any,
  orgId: string,
  user: { role?: string | null; managed_verticals?: string[] | null },
) {
  const { data: rows, error } = await sb
    .from("job_closeouts")
    .select("id, job_id, crew_completed_at, crew_completed_by_name, completion_photo_count, client_response_kind, client_rating, client_response_note, operator_qa_status, final_invoice_status")
    .eq("org_id", orgId)
    .not("crew_completed_at", "is", null)
    .in("operator_qa_status", ["pending", "rectification_needed"])
    .order("crew_completed_at", { ascending: false })
    .limit(40);

  if (error) {
    if (String(error?.code ?? "") === "42P01") return { ok: true, jobs: [] };
    return { ok: false, error: error.message || "Could not load QA queue", jobs: [] };
  }
  if (!rows || rows.length === 0) return { ok: true, jobs: [] };

  const jobIds = rows.map((r: any) => r.job_id);
  const { data: jobs } = await sb
    .from("jobs")
    .select("id, job_number, type, client_name, site_address, address, site_suburb, suburb, status")
    .in("id", jobIds);

  const byId = new Map<string, any>();
  for (const j of jobs || []) byId.set(String(j.id), j);

  const isOffice = user.role === "ops_manager" || user.role === "admin";
  const verts = Array.isArray(user.managed_verticals) ? user.managed_verticals.map((v) => String(v).toLowerCase()) : [];

  const list = rows
    .map((r: any) => {
      const j = byId.get(String(r.job_id));
      if (!j) return null;
      const jt = String(j.type || "").toLowerCase();
      if (!isOffice && verts.length > 0 && !verts.includes(jt)) return null;
      return {
        closeout_id: r.id,
        job_id: j.id,
        job_number: j.job_number,
        type: j.type,
        client_name: j.client_name,
        address: j.site_address || j.address || j.site_suburb || j.suburb || "",
        crew_completed_at: r.crew_completed_at,
        crew_completed_by_name: r.crew_completed_by_name,
        completion_photo_count: r.completion_photo_count,
        client_response_kind: r.client_response_kind,
        client_rating: r.client_rating,
        client_response_note: r.client_response_note,
        operator_qa_status: r.operator_qa_status,
      };
    })
    .filter(Boolean);

  return { ok: true, jobs: list };
}

export async function submitOperatorQaDecision(
  sb: any,
  orgId: string,
  jobId: string,
  actor: { userId?: string | null; name?: string | null; email?: string | null },
  opts: { decision: "approved" | "rectification_needed"; note?: string | null },
) {
  const row = await ensureJobCloseoutRow(sb, orgId, jobId);
  if (!row) return { ok: false, error: "Closeout not available" };

  const decision = opts.decision === "rectification_needed" ? "rectification_needed" : "approved";
  const now = new Date().toISOString();
  const note = typeof opts.note === "string" && opts.note.trim() ? opts.note.trim().slice(0, 1000) : null;

  const patch: Record<string, unknown> = {
    operator_qa_status: decision,
    operator_qa_by: actor.userId ?? null,
    operator_qa_by_name: actor.name ?? actor.email ?? "Operator",
    operator_qa_at: now,
    operator_qa_note: note,
    updated_at: now,
  };

  if (decision === "approved") {
    patch.trade_pay_released_at = now;
    patch.trade_pay_released_by = actor.name || actor.email || "Operator";
    if (row.final_invoice_status === "pending" || row.final_invoice_status === "held_rectification") {
      patch.final_invoice_status = "ready";
      patch.final_invoice_triggered_at = now;
    }
  } else {
    patch.final_invoice_status = "held_rectification";
    patch.trade_pay_released_at = null;
  }

  const { data: updated, error } = await sb
    .from("job_closeouts")
    .update(patch)
    .eq("id", row.id)
    .select("*")
    .single();
  if (error) return { ok: false, error: error.message || "Could not save QA decision" };

  // Advance job status cleanly based on QA outcome
  try {
    const { data: job } = await sb.from("jobs").select("id, status").eq("id", jobId).maybeSingle();
    const cur = String(job?.status || "").toLowerCase();
    if (decision === "rectification_needed") {
      await sb.from("jobs").update({ status: "rectification", updated_at: now }).eq("id", jobId);
    } else if (["scheduled", "in_progress", "rectification"].includes(cur)) {
      await sb.from("jobs").update({ status: "final_payment", updated_at: now }).eq("id", jobId);
    }
    await sb.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: decision === "approved" ? "operator_qa_approved" : "operator_qa_rectification_needed",
      metadata: {
        by: actor.name || actor.email || "Operator",
        note,
        trade_pay_released: decision === "approved",
        final_invoice_status: updated.final_invoice_status,
      },
    });
  } catch { /* non-blocking */ }

  return {
    ok: true,
    decision,
    closeout: updated,
    gates: closeoutGateSummary(updated),
  };
}

// deno-lint-ignore-file no-explicit-any
// Dispatch v2: Supplier Follow-Ups (thread replies), On-Site Confirmation (3-way proof),
// and Client Delivery Notice / Arrival Check (tailored to client_type).

import {
  clientNoticeTargets,
  type DeliveryPlanRow,
  dropZoneLabel,
  formatDeliveryBlockForSupplier,
  readDeliveryAndSiteCheck,
} from "./dispatch_v2_site_check.ts";
import { DISPATCH_V2_FROM_MAILBOX } from "./dispatch_v2_emails.ts";

export type SupplierFollowupKind =
  | "chase_receipt"
  | "remittance_sent"
  | "pre_delivery_48h"
  | "overdue_check"
  | "custom_reply";

function escHtml(v: string): string {
  return String(v || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function niceDay(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return "the scheduled day";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return iso.slice(0, 10);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
}

export function buildSupplierFollowupEmail(
  kind: SupplierFollowupKind,
  ctx: {
    jobNumber: string;
    address: string;
    supplierName: string;
    deliveryDate?: string | null;
    fulfilment?: string | null;
    plan?: Partial<DeliveryPlanRow> | null;
    job?: { client_name?: string | null; client_phone?: string | null } | null;
    customMessage?: string | null;
  },
): { subject: string; bodyText: string; htmlBody: string } {
  const isPickup = ctx.fulfilment === "pickup";
  const ref = ctx.jobNumber || ctx.address || "our order";
  const dayWords = niceDay(ctx.deliveryDate);
  const { contactLine, dropLines } = formatDeliveryBlockForSupplier(ctx.plan, ctx.job);

  let intro = "";
  let subjectPrefix = "Follow up:";
  if (kind === "chase_receipt") {
    subjectPrefix = "Follow up:";
    intro = `Hi team,\n\nJust checking in to make sure you received our order for ${ref}${ctx.address ? ` (${ctx.address})` : ""}, and to confirm our lead time / expected ${isPickup ? "pickup" : "delivery"} date.`;
  } else if (kind === "remittance_sent") {
    subjectPrefix = "Payment sent:";
    intro = `Hi team,\n\nPayment has been processed today for ${ref}${ctx.address ? ` (${ctx.address})` : ""}. Could you please confirm our locked-in ${isPickup ? "pickup" : "delivery"} date${ctx.deliveryDate ? ` (${dayWords})` : ""}?`;
  } else if (kind === "pre_delivery_48h") {
    subjectPrefix = isPickup ? "Pickup check:" : "Delivery check:";
    intro = isPickup
      ? `Hi team,\n\nChecking in ahead of ${dayWords} to confirm our order for ${ref} will be ready for pickup as planned.`
      : `Hi team,\n\nChecking in ahead of ${dayWords} to confirm our delivery for ${ref} (${ctx.address || "site"}) is still locked in.`;
  } else if (kind === "overdue_check") {
    subjectPrefix = "Delivery update:";
    intro = `Hi team,\n\nOur ${isPickup ? "pickup" : "delivery"} for ${ref}${ctx.address ? ` (${ctx.address})` : ""} was scheduled for ${dayWords} and hasn't been confirmed on site yet. Could you please send an ETA or Proof of Delivery?`;
  } else {
    subjectPrefix = "Update:";
    intro = (ctx.customMessage || "").trim() || `Hi team,\n\nQuick update regarding our order for ${ref}.`;
  }

  const lines: string[] = [intro];
  if (ctx.customMessage && kind !== "custom_reply") {
    lines.push(ctx.customMessage.trim());
  }
  if (!isPickup && (kind === "pre_delivery_48h" || kind === "remittance_sent" || kind === "overdue_check")) {
    const details: string[] = [];
    if (ctx.address) details.push(`Delivery Address: ${ctx.address}`);
    if (contactLine) details.push(`On-Site Contact: ${contactLine}`);
    for (const d of dropLines) details.push(d);
    if (details.length) lines.push(details.join("\n"));
  }
  lines.push("Thanks,\nSecureWorks Group");

  const bodyText = lines.join("\n\n");
  const htmlBody = lines
    .map((p) => `<p style="margin:0 0 12px 0;font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#1e293b;">${escHtml(p).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const subject = `${subjectPrefix} Material Order Ref ${ref}`;
  return { subject, bodyText, htmlBody };
}

export async function sendSupplierFollowup(
  client: any,
  input: {
    orgId: string;
    jobId: string;
    boxId: string;
    kind: SupplierFollowupKind;
    customMessage?: string | null;
    toEmails?: string[];
    ccEmails?: string[];
    attachments?: Array<{ name: string; contentType: string; contentBytes: string }>;
    actor: { userId: string | null; email: string | null };
    supabaseUrl: string;
    serviceKey: string;
    fetchImpl?: typeof fetch;
  },
) {
  const fetchFn = input.fetchImpl ?? fetch;
  const [boxRes, orderRes, info] = await Promise.all([
    client.from("job_material_suppliers")
      .select("id, job_id, supplier_id, supplier_name, delivery_date, material_stage")
      .eq("id", input.boxId).eq("job_id", input.jobId).maybeSingle(),
    client.from("dispatch_supplier_order_emails")
      .select("id, to_emails, cc_emails, subject, body_text, sent_conversation_id, sent_internet_message_id, sent_at")
      .eq("job_id", input.jobId).eq("status", "sent")
      .order("sent_at", { ascending: false }).limit(20),
    readDeliveryAndSiteCheck(client, input.orgId, input.jobId),
  ]);
  if (boxRes.error || !boxRes.data) {
    throw Object.assign(new Error("Supplier order box not found"), { status: 404 });
  }
  const box = boxRes.data;
  const matchingOrder = (orderRes.data || []).find((o: any) =>
    !box.supplier_id || !o.supplier_id || o.supplier_id === box.supplier_id
  ) || (orderRes.data || [])[0] || null;

  const jobRes = await client.from("jobs")
    .select("id, job_number, client_name, client_phone, site_address, address")
    .eq("id", input.jobId).maybeSingle();
  const job = jobRes.data || {};

  const toEmails = (Array.isArray(input.toEmails) && input.toEmails.length
    ? input.toEmails
    : (Array.isArray(matchingOrder?.to_emails) ? matchingOrder.to_emails : []))
    .map((e: string) => String(e || "").trim()).filter(Boolean);
  if (!toEmails.length) {
    throw Object.assign(new Error("No supplier email address found for this order."), { status: 400 });
  }
  const ccEmails = (Array.isArray(input.ccEmails)
    ? input.ccEmails
    : (Array.isArray(matchingOrder?.cc_emails) ? matchingOrder.cc_emails : []))
    .map((e: string) => String(e || "").trim()).filter(Boolean);

  const fulfilment = /for\s+pick[\s-]?up/i.test(String(matchingOrder?.body_text || "")) ? "pickup" : "delivery";
  const built = buildSupplierFollowupEmail(input.kind, {
    jobNumber: String(job.job_number || ""),
    address: String(job.site_address || job.address || ""),
    supplierName: String(box.supplier_name || "Supplier"),
    deliveryDate: box.delivery_date,
    fulfilment,
    plan: info.delivery_plan,
    job,
    customMessage: input.customMessage,
  });

  const payload: Record<string, unknown> = {
    action: "dispatch_thread_reply",
    from: DISPATCH_V2_FROM_MAILBOX,
    to: toEmails,
    cc: ccEmails,
    subject: matchingOrder?.subject ? `Re: ${String(matchingOrder.subject).replace(/^re:\s*/i, "")}` : built.subject,
    htmlBody: built.htmlBody,
    signature: "shaun",
    thread_conversation_id: matchingOrder?.sent_conversation_id || null,
    thread_internet_message_id: matchingOrder?.sent_internet_message_id || null,
    attachments: Array.isArray(input.attachments) ? input.attachments : [],
  };

  const res = await fetchFn(`${input.supabaseUrl}/functions/v1/send-outlook-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": input.serviceKey,
      Authorization: `Bearer ${input.serviceKey}`,
    },
    body: JSON.stringify(payload),
  });
  const resJson = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(String((resJson as any)?.error || `Email send failed (${res.status})`));
  }

  const now = new Date().toISOString();
  const { data: logRow } = await client.from("dispatch_supplier_followups").insert({
    org_id: input.orgId,
    job_id: input.jobId,
    box_id: box.id,
    order_id: matchingOrder?.id || null,
    kind: input.kind,
    to_emails: toEmails,
    cc_emails: ccEmails,
    subject: String(payload.subject),
    body_text: built.bodyText,
    attachment_names: (input.attachments || []).map((a) => a.name),
    sent_by_user_id: input.actor.userId,
    sent_by_email: input.actor.email,
    sent_at: now,
    graph_message_id: (resJson as any)?.graph_message_id ?? null,
    internet_message_id: (resJson as any)?.internet_message_id ?? null,
    conversation_id: (resJson as any)?.conversation_id ?? matchingOrder?.sent_conversation_id ?? null,
  }).select("*").single();

  const boxPatch: Record<string, unknown> = {
    last_followup_at: now,
    last_followup_kind: input.kind,
  };
  if (input.kind === "remittance_sent") boxPatch.remittance_sent_at = now;
  if (input.kind === "pre_delivery_48h") boxPatch.pre_delivery_checked_at = now;
  await client.from("job_material_suppliers").update(boxPatch).eq("id", box.id);

  try {
    await client.from("job_events").insert({
      job_id: input.jobId,
      org_id: input.orgId,
      event_type: `dispatch_followup_${input.kind}`,
      actor_id: input.actor.userId,
      metadata: {
        box_id: box.id,
        supplier_name: box.supplier_name,
        threaded: (resJson as any)?.threaded === true,
      },
    });
  } catch { /* non-blocking */ }

  return {
    ok: true,
    followup: logRow,
    threaded: (resJson as any)?.threaded === true,
  };
}

export async function markBoxOnSite(
  client: any,
  input: {
    orgId: string;
    jobId: string;
    boxId: string;
    source: "client" | "supplier_pod" | "crew" | "office";
    issue?: boolean;
    note?: string | null;
    photoPath?: string | null;
    actorName: string;
    actorUserId?: string | null;
  },
) {
  const now = new Date().toISOString();
  const isIssue = input.issue === true;
  const patch: Record<string, unknown> = isIssue
    ? {
      on_site_issue_flag: true,
      on_site_issue_note: (input.note || "Missing or damaged materials reported").trim().slice(0, 600),
      on_site_photo_path: input.photoPath || null,
    }
    : {
      on_site_confirmed_at: now,
      on_site_confirmed_by: input.actorName,
      on_site_source: input.source,
      on_site_note: input.note ? input.note.trim().slice(0, 600) : null,
      on_site_photo_path: input.photoPath || null,
      on_site_issue_flag: false,
      on_site_issue_note: null,
      material_stage: "delivered",
      material_stage_set_at: now,
      material_stage_set_by_email: input.actorName,
    };

  const { data, error } = await client
    .from("job_material_suppliers")
    .update(patch)
    .eq("id", input.boxId)
    .eq("job_id", input.jobId)
    .select("*")
    .single();
  if (error || !data) {
    throw Object.assign(new Error(error?.message || "Supplier box not found"), { status: 404 });
  }

  try {
    await client.from("job_events").insert({
      job_id: input.jobId,
      org_id: input.orgId,
      event_type: isIssue ? "dispatch_materials_issue_reported" : "dispatch_materials_confirmed_on_site",
      actor_id: input.actorUserId ?? null,
      metadata: {
        box_id: input.boxId,
        supplier_name: data.supplier_name,
        source: input.source,
        note: input.note || null,
      },
    });
  } catch { /* non-blocking */ }

  return { ok: true, box: data };
}

function randomHexToken(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sendClientDeliveryNotice(
  client: any,
  input: {
    orgId: string;
    jobId: string;
    kind: "delivery_notice" | "arrival_check";
    deliveryDate?: string | null;
    actor: { userId: string | null; email: string | null };
    publicHost: string;
    supabaseUrl: string;
    serviceKey: string;
    fetchImpl?: typeof fetch;
  },
) {
  const fetchFn = input.fetchImpl ?? fetch;
  const [info, jobRes] = await Promise.all([
    readDeliveryAndSiteCheck(client, input.orgId, input.jobId),
    client.from("jobs")
      .select("id, org_id, job_number, client_name, client_phone, client_email, ghl_contact_id, site_address, address")
      .eq("id", input.jobId).eq("org_id", input.orgId).maybeSingle(),
  ]);
  if (jobRes.error || !jobRes.data) {
    throw Object.assign(new Error("Job not found"), { status: 404 });
  }
  const job = jobRes.data;
  const plan = info.delivery_plan;
  const token = plan.confirm_token || randomHexToken(24);
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const now = new Date().toISOString();

  const targets = clientNoticeTargets(plan, job);
  if (targets.channelSummary === "none") {
    throw Object.assign(
      new Error("No phone number or email address is set on this job or Delivery Plan."),
      { status: 400 },
    );
  }

  const host = input.publicHost.replace(/\/+$/, "");
  const confirmUrl = `${host}/d/confirm?token=${encodeURIComponent(token)}${
    input.kind === "arrival_check" ? "&mode=arrival" : ""
  }`;
  const address = String(job.site_address || job.address || "your property");
  const dayWords = niceDay(input.deliveryDate);
  const dz = dropZoneLabel(plan.drop_zone);

  const smsText = input.kind === "arrival_check"
    ? `Hi ${targets.smsTo?.name?.split(" ")[0] || "there"}, SecureWorks Group here. Just checking your materials for ${address} arrived safely today? Tap here to confirm or let us know if anything looks off: ${confirmUrl}`
    : `Hi ${targets.smsTo?.name?.split(" ")[0] || "there"}, SecureWorks Group here. Materials for ${address} are scheduled to arrive ${dayWords}${dz ? ` (${dz})` : ""}. Tap here to confirm the drop spot or suggest another spot: ${confirmUrl}`;

  const sentChannels: string[] = [];

  if (targets.smsTo?.phone && job.ghl_contact_id) {
    const smsRes = await fetchFn(`${input.supabaseUrl}/functions/v1/ghl-proxy?action=send_sms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": input.serviceKey,
        Authorization: `Bearer ${input.serviceKey}`,
      },
      body: JSON.stringify({
        contactId: job.ghl_contact_id,
        message: smsText,
        jobId: job.id,
        fromNumber: "+61489267771",
      }),
    });
    if (smsRes.ok) sentChannels.push("sms");
  }

  if (targets.emailTo.length > 0) {
    const subj = input.kind === "arrival_check"
      ? `Did your materials arrive safely? (${job.job_number || address})`
      : `Material delivery ${dayWords} - ${address} (${job.job_number || "SecureWorks"})`;
    const htmlBody = input.kind === "arrival_check"
      ? `<p style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;">Hi ${escHtml(targets.emailTo[0].name || "there")},</p>
         <p style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;">Just checking that the materials for <strong>${escHtml(address)}</strong> arrived safely today.</p>
         <p style="margin:20px 0;"><a href="${escHtml(confirmUrl)}" style="background:#F15A29;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;display:inline-block;">Confirm delivery on site</a></p>`
      : `<p style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;">Hi ${escHtml(targets.emailTo[0].name || "there")},</p>
         <p style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;">Your materials for <strong>${escHtml(address)}</strong> are scheduled for delivery on <strong>${escHtml(dayWords)}</strong>${dz ? ` (${escHtml(dz)})` : ""}.</p>
         <p style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;">Please tap the button below to confirm the drop zone (or let us know a better spot before the truck arrives):</p>
         <p style="margin:20px 0;"><a href="${escHtml(confirmUrl)}" style="background:#F15A29;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;display:inline-block;">Check &amp; Confirm Drop Zone</a></p>`;
    const mailRes = await fetchFn(`${input.supabaseUrl}/functions/v1/send-outlook-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": input.serviceKey,
        Authorization: `Bearer ${input.serviceKey}`,
      },
      body: JSON.stringify({
        from: DISPATCH_V2_FROM_MAILBOX,
        to: targets.emailTo.map((e) => e.email),
        cc: targets.ccEmails,
        subject: subj,
        htmlBody,
        signature: "shaun",
        job_id: job.id,
      }),
    });
    if (mailRes.ok) sentChannels.push("email");
  }

  const upsertPatch: Record<string, unknown> = {
    org_id: input.orgId,
    job_id: input.jobId,
    client_type: plan.client_type,
    drop_zone: plan.drop_zone,
    drop_zone_note: plan.drop_zone_note,
    access_notes: plan.access_notes,
    authority_to_leave: plan.authority_to_leave,
    site_contact_name: plan.site_contact_name,
    site_contact_phone: plan.site_contact_phone,
    site_contact_email: plan.site_contact_email,
    pm_name: plan.pm_name,
    pm_email: plan.pm_email,
    pm_phone: plan.pm_phone,
    confirm_token: token,
    confirm_token_expires_at: expiresAt,
    updated_at: now,
  };
  if (input.kind === "arrival_check") {
    upsertPatch.arrival_check_sent_at = now;
  } else {
    upsertPatch.notice_sent_at = now;
    upsertPatch.notice_channel = sentChannels.join("+") || targets.channelSummary;
    upsertPatch.notice_sent_by = input.actor.userId;
    upsertPatch.notice_sent_by_email = input.actor.email;
  }

  const { data: savedPlan } = await client
    .from("job_delivery_plans")
    .upsert(upsertPatch, { onConflict: "job_id" })
    .select("*")
    .single();

  try {
    await client.from("job_events").insert({
      job_id: input.jobId,
      org_id: input.orgId,
      event_type: input.kind === "arrival_check" ? "client_delivery_arrival_check_sent" : "client_delivery_notice_sent",
      actor_id: input.actor.userId,
      metadata: {
        channels: sentChannels,
        client_type: plan.client_type,
        delivery_date: input.deliveryDate || null,
      },
    });
  } catch { /* non-blocking */ }

  return {
    ok: true,
    confirm_url: confirmUrl,
    channels_sent: sentChannels,
    delivery_plan: savedPlan,
  };
}

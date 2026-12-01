// deno-lint-ignore-file no-explicit-any
// Pack A: 14-day Unmatched Supplier Email Reconciliation.
// Re-runs the upgraded sender & job matcher (Xero-relayed invoices, Australian
// street suffix normalization, "Your Ref: <ClientName>" refs, and promo/lead
// noise hiding) over recent unmatched rows in dispatch_v2_supplier_emails.

import {
  approvedMatchEmails,
  type ApprovedSupplierSender,
  identifySender,
  isNonOrderReferralOrPromo,
  type JobHint,
  matchEmail,
  type SupplierContact,
  supplierKeyOf,
  type V2Order,
} from "./dispatch_v2_replies_rules.ts";

export interface ReconcileSummary {
  ok: true;
  days: number;
  scanned: number;
  matched: number;
  needs_confirmation: number;
  hidden_noise: number;
  supplier_identified: number;
  unchanged: number;
  updates: Array<{
    id: string;
    subject: string;
    action: "matched" | "needs_confirmation" | "hidden_noise" | "supplier_updated";
    job_number: string | null;
    supplier_name: string | null;
    reason: string;
  }>;
}

const CLOSED_JOB_STATUSES = new Set([
  "completed",
  "complete",
  "invoiced",
  "archived",
  "cancelled",
  "lost",
  "draft",
  "quoted",
]);

export async function reconcileUnmatchedSupplierEmails(
  sb: any,
  orgId: string,
  actorEmail: string,
  opts: { days?: number; limit?: number; dryRun?: boolean } = {},
): Promise<ReconcileSummary> {
  const days = Math.max(1, Math.min(90, Number(opts.days) || 14));
  const limit = Math.max(1, Math.min(250, Number(opts.limit) || 150));
  const dryRun = opts.dryRun === true;
  const nowIso = new Date().toISOString();
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const orderSinceIso = new Date(Date.now() - 120 * 86_400_000).toISOString();

  const [emailsRes, approvedRes, linksRes, contactsRes, ordersRes, jobsRes] = await Promise.all([
    sb.from("dispatch_v2_supplier_emails")
      .select("id, business_event_id, provider_message_id, received_at, from_email, subject, body_excerpt, conversation_id, supplier_key, supplier_name, state, order_desk, match_reason")
      .eq("org_id", orgId)
      .eq("state", "unmatched")
      .gte("received_at", sinceIso)
      .order("received_at", { ascending: false })
      .limit(limit),
    sb.from("dispatch_approved_supplier_emails")
      .select("id, name, to_emails, cc_emails, also_known_emails, active")
      .eq("org_id", orgId)
      .eq("active", true),
    sb.from("dispatch_approved_supplier_email_links")
      .select("approved_id, supplier_id")
      .eq("org_id", orgId),
    sb.from("suppliers")
      .select("id, name, email")
      .eq("org_id", orgId),
    sb.from("dispatch_supplier_order_emails")
      .select("id, job_id, supplier_id, supplier_name, status, sent_at, sent_internet_message_id, sent_conversation_id")
      .eq("org_id", orgId)
      .in("status", ["sent", "send_unknown"])
      .gte("sent_at", orderSinceIso)
      .order("sent_at", { ascending: false })
      .limit(500),
    sb.from("jobs")
      .select("id, job_number, client_name, site_address, address, site_suburb, suburb, status, type")
      .eq("org_id", orgId)
      .order("updated_at", { ascending: false })
      .limit(500),
  ]);

  const rows = emailsRes.data || [];
  const linksByApproved = new Map<string, string[]>();
  for (const l of linksRes.data || []) {
    const arr = linksByApproved.get(String(l.approved_id)) ?? [];
    arr.push(String(l.supplier_id));
    linksByApproved.set(String(l.approved_id), arr);
  }
  const approved: ApprovedSupplierSender[] = (approvedRes.data || []).map((r: any) => ({
    supplier_key: supplierKeyOf(r.name),
    supplier_name: String(r.name || ""),
    supplier_ids: linksByApproved.get(String(r.id)) ?? [],
    emails: approvedMatchEmails(r),
  }));
  const contacts: SupplierContact[] = (contactsRes.data || []).map((c: any) => ({
    id: String(c.id),
    name: String(c.name || ""),
    email: c.email ? String(c.email) : null,
  }));

  const jobsById = new Map<string, JobHint>();
  const jobsByNumber = new Map<string, JobHint>();
  for (const j of jobsRes.data || []) {
    const st = String(j.status || "").toLowerCase();
    if (CLOSED_JOB_STATUSES.has(st)) continue;
    const hint: JobHint = {
      job_id: String(j.id),
      job_number: j.job_number ? String(j.job_number) : null,
      client_name: j.client_name ? String(j.client_name) : null,
      site_address: (j.site_address || j.address) ? String(j.site_address || j.address) : null,
      site_suburb: (j.site_suburb || j.suburb) ? String(j.site_suburb || j.suburb) : null,
      status: j.status ? String(j.status) : null,
      type: j.type ? String(j.type) : null,
    };
    jobsById.set(hint.job_id, hint);
    if (hint.job_number) jobsByNumber.set(hint.job_number.toUpperCase(), hint);
  }

  const orderConversationIds = new Map<string, string[]>();
  const orders: V2Order[] = (ordersRes.data || []).map((o: any) => {
    const id = String(o.id);
    if (o.sent_conversation_id) orderConversationIds.set(id, [String(o.sent_conversation_id)]);
    const job = jobsById.get(String(o.job_id));
    return {
      order_id: id,
      job_id: String(o.job_id),
      job_number: job?.job_number ?? null,
      supplier_id: o.supplier_id ? String(o.supplier_id) : null,
      supplier_name: String(o.supplier_name || ""),
      status: String(o.status || "sent"),
      sent_at: o.sent_at ?? null,
      sent_internet_message_id: o.sent_internet_message_id ?? null,
      sent_conversation_id: o.sent_conversation_id ?? null,
      confirmed_delivery_date: null,
    };
  });

  const summary: ReconcileSummary = {
    ok: true,
    days,
    scanned: rows.length,
    matched: 0,
    needs_confirmation: 0,
    hidden_noise: 0,
    supplier_identified: 0,
    unchanged: 0,
    updates: [],
  };

  for (const row of rows) {
    const subject = String(row.subject || "");
    const fromEmail = row.from_email ? String(row.from_email) : null;

    if (isNonOrderReferralOrPromo(fromEmail, subject)) {
      summary.hidden_noise++;
      summary.updates.push({
        id: String(row.id),
        subject,
        action: "hidden_noise",
        job_number: null,
        supplier_name: row.supplier_name ?? null,
        reason: "Referral lead or marketing promo filtered from supplier tray",
      });
      if (!dryRun) {
        await sb.from("dispatch_v2_supplier_emails").update({
          state: "hidden",
          order_desk: false,
          match_reason: "Hidden by reconcile: referral lead or promo noise",
          updated_at: nowIso,
          updated_by_email: actorEmail,
        }).eq("id", row.id);
      }
      continue;
    }

    const sender = identifySender(fromEmail, approved, contacts, "supplier", subject);
    const result = matchEmail(
      {
        email: {
          business_event_id: String(row.business_event_id || row.id),
          sequence_number: 0,
          provider_message_id: row.provider_message_id ?? null,
          received_at: row.received_at ?? null,
          from_email: fromEmail,
          subject,
          body: String(row.body_excerpt || ""),
          conversation_id: row.conversation_id ?? null,
          sender_kind: "supplier",
          has_attachments: false,
          attachment_names: [],
        },
        sender,
        orders,
        orderConversationIds,
        jobsByNumber,
        jobsById,
        refLinks: new Map(),
        rejectedOrderIds: [],
      },
      approved,
      nowIso,
    );

    if (result.state === "matched") {
      summary.matched++;
      summary.updates.push({
        id: String(row.id),
        subject,
        action: "matched",
        job_number: result.job_number,
        supplier_name: sender.supplier_name ?? row.supplier_name ?? null,
        reason: result.reason,
      });
      if (!dryRun) {
        await sb.from("dispatch_v2_supplier_emails").update({
          state: "matched",
          match_rung: result.rung,
          job_id: result.job_id,
          order_id: result.order_id,
          supplier_key: sender.supplier_key ?? row.supplier_key,
          supplier_name: sender.supplier_name ?? row.supplier_name,
          match_reason: result.reason,
          updated_at: nowIso,
          updated_by_email: actorEmail,
        }).eq("id", row.id);
      }
      continue;
    }

    if (result.state === "needs_confirmation") {
      summary.needs_confirmation++;
      summary.updates.push({
        id: String(row.id),
        subject,
        action: "needs_confirmation",
        job_number: result.job_number,
        supplier_name: sender.supplier_name ?? row.supplier_name ?? null,
        reason: result.reason,
      });
      if (!dryRun) {
        await sb.from("dispatch_v2_supplier_emails").update({
          state: "needs_confirmation",
          match_rung: result.rung,
          job_id: result.job_id,
          order_id: result.order_id,
          supplier_key: sender.supplier_key ?? row.supplier_key,
          supplier_name: sender.supplier_name ?? row.supplier_name,
          match_reason: result.reason,
          candidates: result.candidates,
          updated_at: nowIso,
          updated_by_email: actorEmail,
        }).eq("id", row.id);
      }
      continue;
    }

    const newlyIdentifiedSupplier = Boolean(sender.supplier_key && !row.supplier_key);
    const hasNewCandidates = result.candidates.length > 0;
    if (newlyIdentifiedSupplier || hasNewCandidates) {
      summary.supplier_identified++;
      summary.updates.push({
        id: String(row.id),
        subject,
        action: "supplier_updated",
        job_number: result.candidates[0]?.job_number ?? null,
        supplier_name: sender.supplier_name ?? row.supplier_name ?? null,
        reason: result.reason,
      });
      if (!dryRun) {
        await sb.from("dispatch_v2_supplier_emails").update({
          supplier_key: sender.supplier_key ?? row.supplier_key,
          supplier_name: sender.supplier_name ?? row.supplier_name,
          match_reason: result.reason,
          candidates: result.candidates,
          updated_at: nowIso,
          updated_by_email: actorEmail,
        }).eq("id", row.id);
      }
      continue;
    }

    summary.unchanged++;
  }

  return summary;
}

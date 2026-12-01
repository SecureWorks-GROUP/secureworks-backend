// deno-lint-ignore-file no-explicit-any
// Dispatch v2: Shared Job Delivery Plan + Pre-Order Site Check ($100 operator credit).
//
// End-to-end flow:
//   1. Scoper captures initial delivery/drop-zone snapshot in Scope Engine (optional).
//   2. Deposit clears -> job waits at Pre-Order Site Check (or office fast-tracks via Waive).
//   3. Operator visits site, verifies Scope Engine materials + drop zone + site contact,
//      taps Approve -> unlocks Dispatch ordering AND automatically credits $100 ex GST
//      onto the operator's weekly invoice (trade_invoice_site_check.ts).

export const PRE_ORDER_SITE_CHECK_FEE_EX = 100;

export const DELIVERY_CLIENT_TYPES = [
  "homeowner",
  "rental",
  "insurance",
  "strata",
  "commercial",
  "vacant",
] as const;
export type DeliveryClientType = typeof DELIVERY_CLIENT_TYPES[number];

export const DROP_ZONE_PRESETS: Record<string, string> = {
  left_driveway: "Left side of driveway",
  right_driveway: "Right side of driveway",
  front_verge: "Front verge / nature strip",
  side_access: "Side access",
  behind_gate: "Behind gate / backyard",
  carport: "Under carport / patio area",
  other: "Other (see notes)",
};

export const SITE_CHECK_STATUSES = [
  "pending",
  "booked",
  "passed",
  "variation_needed",
  "waived",
] as const;
export type SiteCheckStatus = typeof SITE_CHECK_STATUSES[number];

export type ScopeDeliverySnapshot = {
  client_type: DeliveryClientType;
  drop_zone: string | null;
  drop_zone_note: string | null;
  access_notes: string | null;
  authority_to_leave: boolean;
  site_contact_name: string | null;
  site_contact_phone: string | null;
  site_contact_email: string | null;
  pm_name: string | null;
  pm_email: string | null;
  pm_phone: string | null;
};

export type DeliveryPlanRow = ScopeDeliverySnapshot & {
  id?: string | null;
  job_id: string;
  drop_photo_path: string | null;
  drop_photo_pin_x: number | null;
  drop_photo_pin_y: number | null;
  confirm_token: string | null;
  notice_sent_at: string | null;
  notice_channel: string | null;
  client_response_kind: "approved" | "change_requested" | null;
  client_confirmed_at: string | null;
  client_confirmed_name: string | null;
  client_response_note: string | null;
  client_response_photo_path: string | null;
  arrival_check_sent_at: string | null;
  arrival_confirmed_at: string | null;
  arrival_response_kind: "arrived_ok" | "arrived_issue" | null;
  arrival_response_note: string | null;
  arrival_response_photo_path: string | null;
  updated_at?: string | null;
  seeded_from_scope?: boolean;
};

function cleanStr(v: unknown, max = 500): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}

export function cleanClientType(v: unknown, fallback: DeliveryClientType = "homeowner"): DeliveryClientType {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if ((DELIVERY_CLIENT_TYPES as readonly string[]).includes(s)) {
    return s as DeliveryClientType;
  }
  if (s === "tenant") return "rental";
  if (s === "builder") return "commercial";
  return fallback;
}

export function cleanPinCoord(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Extracts any delivery / drop-zone snapshot captured inside Scope Engine v2
 * (Patio: `scope.draft.site.delivery`, Fence: `scope.job.delivery`). Pure.
 */
export function extractScopeDeliverySnapshot(scopeJson: unknown, job?: any): ScopeDeliverySnapshot | null {
  if (!scopeJson || typeof scopeJson !== "object") return null;
  const s = scopeJson as Record<string, any>;
  const raw =
    (s?.draft?.site?.delivery && typeof s.draft.site.delivery === "object" ? s.draft.site.delivery : null) ??
    (s?.job?.delivery && typeof s.job.delivery === "object" ? s.job.delivery : null) ??
    (s?.delivery && typeof s.delivery === "object" ? s.delivery : null);
  if (!raw) return null;

  const inferType: DeliveryClientType =
    job?.type === "repair" || job?.metadata?.ses_family || job?.metadata?.makesafe_job_family
      ? "insurance"
      : "homeowner";

  return {
    client_type: cleanClientType(raw.clientType ?? raw.client_type, inferType),
    drop_zone: cleanStr(raw.dropZone ?? raw.drop_zone, 80),
    drop_zone_note: cleanStr(raw.dropZoneNote ?? raw.drop_zone_note, 500),
    access_notes: cleanStr(raw.accessNotes ?? raw.access_notes, 500),
    authority_to_leave: raw.authorityToLeave === true || raw.authority_to_leave === true,
    site_contact_name: cleanStr(raw.onSiteContactName ?? raw.onSiteContact?.name ?? raw.site_contact_name, 120),
    site_contact_phone: cleanStr(raw.onSiteContactPhone ?? raw.onSiteContact?.phone ?? raw.site_contact_phone, 40),
    site_contact_email: cleanStr(raw.onSiteContactEmail ?? raw.site_contact_email, 160),
    pm_name: cleanStr(raw.pmName ?? raw.pm_name, 120),
    pm_email: cleanStr(raw.pmEmail ?? raw.pm_email, 160),
    pm_phone: cleanStr(raw.pmPhone ?? raw.pm_phone, 40),
  };
}

export function dropZoneLabel(key: string | null | undefined): string {
  if (!key) return "";
  return DROP_ZONE_PRESETS[key] ?? key;
}

/**
 * Plain-text Drop Zone & Site Contact block for supplier order & 48h check emails.
 * Ensures the driver gets the ON-SITE contact mobile (never an insurer's 1300 number).
 */
export function formatDeliveryBlockForSupplier(
  plan: Partial<DeliveryPlanRow> | null | undefined,
  job?: { client_name?: string | null; client_phone?: string | null } | null,
): { contactLine: string | null; dropLines: string[] } {
  if (!plan) return { contactLine: null, dropLines: [] };
  const contactName = cleanStr(plan.site_contact_name, 120) ??
    (plan.client_type === "homeowner" ? cleanStr(job?.client_name, 120) : null);
  const contactPhone = cleanStr(plan.site_contact_phone, 40) ??
    (plan.client_type === "homeowner" ? cleanStr(job?.client_phone, 40) : null);
  const contactParts = [contactName, contactPhone].filter(Boolean);
  const contactLine = contactParts.length ? contactParts.join(" · ") : null;

  const dropLines: string[] = [];
  const dz = dropZoneLabel(plan.drop_zone);
  if (dz || plan.drop_zone_note) {
    const bits = [dz, cleanStr(plan.drop_zone_note, 300)].filter(Boolean);
    dropLines.push(`Drop Zone: ${bits.join(" - ")}`);
  }
  if (plan.access_notes) {
    dropLines.push(`Site Access: ${cleanStr(plan.access_notes, 300)}`);
  }
  if (plan.authority_to_leave) {
    dropLines.push("Authority to Leave (ATL): Yes, okay to unload in drop zone if unattended.");
  }
  return { contactLine, dropLines };
}

export type ClientNoticeTargets = {
  smsTo: { name: string | null; phone: string | null } | null;
  emailTo: Array<{ name: string | null; email: string }>;
  ccEmails: string[];
  channelSummary: string;
};

/**
 * Picks the exact SMS and Email recipients for a job's delivery notice based
 * on its Client Type preset (Homeowner, Rental, Insurance, Strata, Commercial, Vacant).
 */
export function clientNoticeTargets(
  plan: Partial<DeliveryPlanRow> | null | undefined,
  job: { client_name?: string | null; client_phone?: string | null; client_email?: string | null },
): ClientNoticeTargets {
  const cType = cleanClientType(plan?.client_type, "homeowner");
  const siteName = cleanStr(plan?.site_contact_name, 120);
  const sitePhone = cleanStr(plan?.site_contact_phone, 40);
  const siteEmail = cleanStr(plan?.site_contact_email, 160);
  const pmName = cleanStr(plan?.pm_name, 120);
  const pmEmail = cleanStr(plan?.pm_email, 160);
  const jobName = cleanStr(job?.client_name, 120);
  const jobPhone = cleanStr(job?.client_phone, 40);
  const jobEmail = cleanStr(job?.client_email, 160);

  let smsTo: { name: string | null; phone: string | null } | null = null;
  const emailTo: Array<{ name: string | null; email: string }> = [];
  const ccEmails: string[] = [];

  if (cType === "rental") {
    // Tenant gets SMS; Property Manager gets Email.
    if (sitePhone || jobPhone) smsTo = { name: siteName ?? jobName, phone: sitePhone ?? jobPhone };
    if (pmEmail) emailTo.push({ name: pmName ?? "Property Manager", email: pmEmail });
    if (siteEmail && siteEmail.toLowerCase() !== pmEmail?.toLowerCase()) ccEmails.push(siteEmail);
    else if (!pmEmail && jobEmail) emailTo.push({ name: jobName, email: jobEmail });
  } else if (cType === "insurance" || cType === "strata" || cType === "commercial") {
    // On-site contact gets SMS; Case/Strata/Site Manager gets formal email paper trail.
    if (sitePhone) smsTo = { name: siteName ?? "Site Contact", phone: sitePhone };
    else if (jobPhone) smsTo = { name: jobName, phone: jobPhone };
    if (pmEmail) emailTo.push({ name: pmName ?? "Manager", email: pmEmail });
    if (jobEmail && jobEmail.toLowerCase() !== pmEmail?.toLowerCase()) {
      if (emailTo.length === 0) emailTo.push({ name: jobName, email: jobEmail });
      else ccEmails.push(jobEmail);
    }
    if (siteEmail && !emailTo.some((e) => e.email.toLowerCase() === siteEmail.toLowerCase()) &&
        !ccEmails.some((e) => e.toLowerCase() === siteEmail.toLowerCase())) {
      ccEmails.push(siteEmail);
    }
  } else if (cType === "vacant") {
    // Owner gets SMS + Email requesting Authority to Leave.
    if (sitePhone || jobPhone) smsTo = { name: siteName ?? jobName, phone: sitePhone ?? jobPhone };
    const ownerEmail = siteEmail ?? jobEmail ?? pmEmail;
    if (ownerEmail) emailTo.push({ name: siteName ?? jobName, email: ownerEmail });
  } else {
    // Homeowner: SMS (+ email if present).
    if (sitePhone || jobPhone) smsTo = { name: siteName ?? jobName, phone: sitePhone ?? jobPhone };
    const homeEmail = siteEmail ?? jobEmail;
    if (homeEmail) emailTo.push({ name: siteName ?? jobName, email: homeEmail });
  }

  const parts: string[] = [];
  if (smsTo?.phone) parts.push("sms");
  if (emailTo.length > 0) parts.push("email");
  return {
    smsTo,
    emailTo,
    ccEmails,
    channelSummary: parts.join("+") || "none",
  };
}

/** Whether a job's Pre-Order Site Check is cleared so Shaun can order materials. */
export function siteCheckCleared(check: { status?: string | null } | null | undefined): boolean {
  const s = String(check?.status ?? "").toLowerCase();
  return s === "passed" || s === "waived";
}

export async function readDeliveryAndSiteCheck(
  client: any,
  orgId: string,
  jobId: string,
) {
  const [jobRes, planRes, checkRes, followRes] = await Promise.all([
    client.from("jobs")
      .select("id, org_id, job_number, type, status, client_name, client_phone, client_email, site_address, address, metadata, scope_json")
      .eq("id", jobId).eq("org_id", orgId).maybeSingle(),
    client.from("job_delivery_plans")
      .select("*")
      .eq("job_id", jobId).eq("org_id", orgId).maybeSingle(),
    client.from("job_pre_order_site_checks")
      .select("*")
      .eq("job_id", jobId).eq("org_id", orgId).maybeSingle(),
    client.from("dispatch_supplier_followups")
      .select("id, box_id, order_id, kind, to_emails, subject, sent_by_email, sent_at")
      .eq("job_id", jobId).eq("org_id", orgId)
      .order("sent_at", { ascending: false }).limit(25),
  ]);
  if (jobRes.error || !jobRes.data) {
    throw Object.assign(new Error("Job not found"), { status: 404 });
  }
  const job = jobRes.data;
  const scopeSeed = extractScopeDeliverySnapshot(job.scope_json, job);

  let deliveryPlan: DeliveryPlanRow;
  if (planRes.data) {
    deliveryPlan = { ...planRes.data, seeded_from_scope: false };
  } else {
    const defaultType: DeliveryClientType =
      scopeSeed?.client_type ??
      (job.type === "repair" || job.metadata?.ses_family || job.metadata?.makesafe_job_family ? "insurance" : "homeowner");
    deliveryPlan = {
      job_id: job.id,
      client_type: defaultType,
      drop_zone: scopeSeed?.drop_zone ?? null,
      drop_zone_note: scopeSeed?.drop_zone_note ?? null,
      access_notes: scopeSeed?.access_notes ?? null,
      authority_to_leave: scopeSeed?.authority_to_leave ?? false,
      site_contact_name: scopeSeed?.site_contact_name ?? (defaultType === "homeowner" ? cleanStr(job.client_name, 120) : null),
      site_contact_phone: scopeSeed?.site_contact_phone ?? (defaultType === "homeowner" ? cleanStr(job.client_phone, 40) : null),
      site_contact_email: scopeSeed?.site_contact_email ?? (defaultType === "homeowner" ? cleanStr(job.client_email, 160) : null),
      pm_name: scopeSeed?.pm_name ?? null,
      pm_email: scopeSeed?.pm_email ?? null,
      pm_phone: scopeSeed?.pm_phone ?? null,
      drop_photo_path: null,
      drop_photo_pin_x: null,
      drop_photo_pin_y: null,
      confirm_token: null,
      notice_sent_at: null,
      notice_channel: null,
      client_response_kind: null,
      client_confirmed_at: null,
      client_confirmed_name: null,
      client_response_note: null,
      client_response_photo_path: null,
      arrival_check_sent_at: null,
      arrival_confirmed_at: null,
      arrival_response_kind: null,
      arrival_response_note: null,
      arrival_response_photo_path: null,
      seeded_from_scope: Boolean(scopeSeed),
    };
  }

  let operatorName: string | null = null;
  const opId = checkRes.data?.completed_by_user_id ?? checkRes.data?.assigned_to_user_id ?? null;
  if (opId) {
    const uRes = await client.from("users").select("name, email").eq("id", opId).maybeSingle();
    operatorName = uRes.data?.name || uRes.data?.email || null;
  }

  return {
    ok: true,
    job_id: job.id,
    job_number: job.job_number,
    delivery_plan: deliveryPlan,
    site_check: checkRes.data
      ? { ...checkRes.data, operator_name: operatorName }
      : {
        job_id: job.id,
        status: "pending",
        fee_amount_ex: PRE_ORDER_SITE_CHECK_FEE_EX,
        invoice_eligible: false,
        materials_verified: false,
        drop_zone_verified: false,
        operator_name: null,
      },
    followups: Array.isArray(followRes.data) ? followRes.data : [],
  };
}

export async function saveDeliveryPlan(
  client: any,
  orgId: string,
  jobId: string,
  input: Record<string, unknown>,
  actor: { userId: string | null; email: string | null },
) {
  const now = new Date().toISOString();
  const payload: Record<string, unknown> = {
    org_id: orgId,
    job_id: jobId,
    client_type: cleanClientType(input.client_type, "homeowner"),
    drop_zone: cleanStr(input.drop_zone, 80),
    drop_zone_note: cleanStr(input.drop_zone_note, 500),
    access_notes: cleanStr(input.access_notes, 500),
    authority_to_leave: input.authority_to_leave === true,
    site_contact_name: cleanStr(input.site_contact_name, 120),
    site_contact_phone: cleanStr(input.site_contact_phone, 40),
    site_contact_email: cleanStr(input.site_contact_email, 160),
    pm_name: cleanStr(input.pm_name, 120),
    pm_email: cleanStr(input.pm_email, 160),
    pm_phone: cleanStr(input.pm_phone, 40),
    updated_by: actor.userId,
    updated_by_email: actor.email,
    updated_at: now,
  };
  if (Object.prototype.hasOwnProperty.call(input, "drop_photo_path")) {
    payload.drop_photo_path = cleanStr(input.drop_photo_path, 400);
  }
  if (Object.prototype.hasOwnProperty.call(input, "drop_photo_pin_x")) {
    payload.drop_photo_pin_x = cleanPinCoord(input.drop_photo_pin_x);
  }
  if (Object.prototype.hasOwnProperty.call(input, "drop_photo_pin_y")) {
    payload.drop_photo_pin_y = cleanPinCoord(input.drop_photo_pin_y);
  }

  const { data, error } = await client
    .from("job_delivery_plans")
    .upsert(payload, { onConflict: "job_id" })
    .select("*")
    .single();
  if (error) throw new Error(`Could not save delivery plan: ${error.message}`);

  try {
    await client.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: "delivery_plan_updated",
      actor_id: actor.userId,
      metadata: {
        client_type: data.client_type,
        drop_zone: data.drop_zone,
        authority_to_leave: data.authority_to_leave,
      },
    });
  } catch { /* non-blocking audit */ }

  return { ok: true, delivery_plan: data };
}

export async function completePreOrderSiteCheck(
  client: any,
  orgId: string,
  jobId: string,
  input: Record<string, unknown>,
  actor: { userId: string; email: string | null },
) {
  const now = new Date().toISOString();
  const outcome = input.status === "variation_needed" ? "variation_needed" : "passed";
  const materialsVerified = input.materials_verified !== false;
  const dropZoneVerified = input.drop_zone_verified !== false;
  const photoPaths = Array.isArray(input.photo_paths)
    ? input.photo_paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 12)
    : [];

  // Preserve any existing completed_by_user_id if already paid/credited so re-edits
  // cannot reassign or double-credit the $100 check-in fee.
  const existing = await client.from("job_pre_order_site_checks")
    .select("id, status, completed_by_user_id, completed_at, fee_amount_ex, invoice_eligible")
    .eq("job_id", jobId).eq("org_id", orgId).maybeSingle();
  const alreadyCompleted = existing.data?.status === "passed" && Boolean(existing.data?.completed_by_user_id);

  // Save delivery plan updates alongside the site check if supplied.
  let deliveryPlan = null;
  if (input.delivery_plan && typeof input.delivery_plan === "object") {
    const saved = await saveDeliveryPlan(
      client,
      orgId,
      jobId,
      input.delivery_plan as Record<string, unknown>,
      actor,
    );
    deliveryPlan = saved.delivery_plan;
  }

  const checkPayload: Record<string, unknown> = {
    org_id: orgId,
    job_id: jobId,
    status: outcome,
    completed_by_user_id: alreadyCompleted ? existing.data.completed_by_user_id : actor.userId,
    completed_at: alreadyCompleted ? existing.data.completed_at : now,
    materials_verified: materialsVerified,
    materials_notes: cleanStr(input.materials_notes, 2000),
    drop_zone_verified: dropZoneVerified,
    measurements_notes: cleanStr(input.measurements_notes, 2000),
    photo_paths: photoPaths,
    fee_amount_ex: alreadyCompleted ? existing.data.fee_amount_ex : PRE_ORDER_SITE_CHECK_FEE_EX,
    invoice_eligible: outcome === "passed" ? true : (existing.data?.invoice_eligible === true),
    updated_at: now,
  };

  const { data: siteCheck, error } = await client
    .from("job_pre_order_site_checks")
    .upsert(checkPayload, { onConflict: "job_id" })
    .select("*")
    .single();
  if (error) throw new Error(`Could not save site check: ${error.message}`);

  try {
    await client.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: outcome === "passed" ? "pre_order_site_check_completed" : "pre_order_site_check_variation_needed",
      actor_id: actor.userId,
      metadata: {
        site_check_id: siteCheck.id,
        fee_amount_ex: Number(siteCheck.fee_amount_ex),
        invoice_eligible: siteCheck.invoice_eligible,
        materials_verified: materialsVerified,
        drop_zone_verified: dropZoneVerified,
      },
    });
  } catch { /* non-blocking audit */ }

  return {
    ok: true,
    site_check: siteCheck,
    delivery_plan: deliveryPlan,
    credit_amount_ex: siteCheck.invoice_eligible ? Number(siteCheck.fee_amount_ex) : 0,
    already_credited: alreadyCompleted,
  };
}

export async function waivePreOrderSiteCheck(
  client: any,
  orgId: string,
  jobId: string,
  reason: unknown,
  actor: { userId: string | null; email: string | null },
) {
  const now = new Date().toISOString();
  const existing = await client.from("job_pre_order_site_checks")
    .select("id, status, invoice_eligible")
    .eq("job_id", jobId).eq("org_id", orgId).maybeSingle();
  if (existing.data?.status === "passed") {
    throw Object.assign(new Error("Site check is already completed and approved."), { status: 409 });
  }
  const { data, error } = await client
    .from("job_pre_order_site_checks")
    .upsert({
      org_id: orgId,
      job_id: jobId,
      status: "waived",
      waived_by_user_id: actor.userId,
      waived_at: now,
      waive_reason: cleanStr(reason, 300) || "Approved straight to Dispatch without site revisit",
      invoice_eligible: false,
      updated_at: now,
    }, { onConflict: "job_id" })
    .select("*")
    .single();
  if (error) throw new Error(`Could not waive site check: ${error.message}`);

  try {
    await client.from("job_events").insert({
      job_id: jobId,
      org_id: orgId,
      event_type: "pre_order_site_check_waived",
      actor_id: actor.userId,
      metadata: { reason: data.waive_reason },
    });
  } catch { /* non-blocking audit */ }

  return { ok: true, site_check: data };
}

export async function listPendingSiteChecksForOperator(
  client: any,
  orgId: string,
  user: { id: string; isOffice: boolean; seesAll: boolean; managedVerticals: string[] },
) {
  const jobsRes = await client.from("jobs")
    .select("id, job_number, type, status, client_name, site_address, address, created_at, updated_at")
    .eq("org_id", orgId)
    .in("status", ["order_materials"])
    .order("updated_at", { ascending: false })
    .limit(80);
  if (jobsRes.error) throw new Error(jobsRes.error.message);
  const jobs = Array.isArray(jobsRes.data) ? jobsRes.data : [];
  if (!jobs.length) return { ok: true, jobs: [] };

  const ids = jobs.map((j: any) => j.id);
  const [checksRes, plansRes] = await Promise.all([
    client.from("job_pre_order_site_checks")
      .select("job_id, status, assigned_to_user_id, scheduled_for, completed_at, fee_amount_ex")
      .in("job_id", ids),
    client.from("job_delivery_plans")
      .select("job_id, client_type, drop_zone, drop_zone_note")
      .in("job_id", ids),
  ]);
  const checkByJob = new Map<string, any>();
  for (const c of checksRes.data || []) checkByJob.set(c.job_id, c);
  const planByJob = new Map<string, any>();
  for (const p of plansRes.data || []) planByJob.set(p.job_id, p);

  const managedSet = new Set((user.managedVerticals || []).map((v) => String(v).toLowerCase()));
  const out = [];
  for (const j of jobs) {
    const check = checkByJob.get(j.id);
    if (check && (check.status === "passed" || check.status === "waived")) continue;
    const assignedToMe = check?.assigned_to_user_id === user.id;
    const vertical = String(j.type || "").toLowerCase();
    const inMyVertical = managedSet.has(vertical) || (vertical === "patio" && managedSet.has("patios"));
    if (!user.isOffice && !user.seesAll && !assignedToMe && !inMyVertical) continue;
    const plan = planByJob.get(j.id);
    out.push({
      job_id: j.id,
      job_number: j.job_number,
      type: j.type,
      client_name: j.client_name,
      address: j.site_address || j.address || "",
      status: check?.status || "pending",
      scheduled_for: check?.scheduled_for || null,
      assigned_to_me: assignedToMe,
      fee_amount_ex: Number(check?.fee_amount_ex ?? PRE_ORDER_SITE_CHECK_FEE_EX),
      drop_zone: plan?.drop_zone || null,
      client_type: plan?.client_type || "homeowner",
    });
  }
  return { ok: true, jobs: out };
}

// deno-lint-ignore-file no-explicit-any
// Public no-login Client Delivery Notice & On-Site Arrival Confirmation API.
//
// Security pattern mirrors `customer_model.ts` + `upload_plans.ts`:
//   - Token-scoped (`job_delivery_plans.confirm_token`) — never trusts a client job_id.
//   - Returns ONLY explicitly allow-listed customer-safe fields (zero prices, zero internal notes).
//   - Cache-Control: no-store, strict origin CORS.

import { DROP_ZONE_PRESETS } from "../ops-api/dispatch_v2_site_check.ts";

const ALLOWED_ORIGINS = new Set([
  "https://quote.secureworksgroup.app",
  "https://secureworksgroup.app",
  "https://secureworks-ux.pages.dev",
]);

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://quote.secureworksgroup.app";
  return {
    "Access-Control-Allow-Origin": allow,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
  };
}

function respond(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders(req) });
}

export async function handlePublicDeliveryConfirm(
  req: Request,
  sb: any,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const token = String(url.searchParams.get("token") || body?.token || "").trim();
  if (!token || token.length < 16 || !/^[a-fA-F0-9_-]+$/.test(token)) {
    return respond(req, { error: "Invalid delivery link." }, 400);
  }

  const { data: plan, error: planErr } = await sb
    .from("job_delivery_plans")
    .select("*")
    .eq("confirm_token", token)
    .maybeSingle();
  if (planErr || !plan) {
    return respond(req, { error: "This delivery link could not be found." }, 404);
  }
  if (plan.confirm_token_expires_at && Date.parse(plan.confirm_token_expires_at) < Date.now()) {
    return respond(req, { error: "This delivery link has expired. Please call our office." }, 410);
  }

  const [jobRes, boxesRes] = await Promise.all([
    sb.from("jobs")
      .select("id, org_id, job_number, client_name, site_address, address")
      .eq("id", plan.job_id)
      .maybeSingle(),
    sb.from("job_material_suppliers")
      .select("id, supplier_name, delivery_date, delivery_date_confirmed_at, material_stage, on_site_confirmed_at")
      .eq("job_id", plan.job_id)
      .order("delivery_date", { ascending: true }),
  ]);
  const job = jobRes.data;
  if (!job) return respond(req, { error: "Job not found." }, 404);

  if (req.method === "GET") {
    let dropPhotoUrl: string | null = null;
    if (plan.drop_photo_path) {
      try {
        const signed = await sb.storage.from("job-photos").createSignedUrl(plan.drop_photo_path, 3600);
        dropPhotoUrl = signed?.data?.signedUrl || null;
      } catch { /* optional photo */ }
    }
    const deliveries = (boxesRes.data || []).map((b: any) => ({
      supplier_name: b.supplier_name || "Materials",
      delivery_date: b.delivery_date || null,
      confirmed: Boolean(b.delivery_date_confirmed_at),
      on_site: Boolean(b.on_site_confirmed_at) || b.material_stage === "delivered",
    }));
    return respond(req, {
      ok: true,
      job_number: job.job_number,
      address: job.site_address || job.address || "",
      client_name: plan.site_contact_name || job.client_name || "",
      client_type: plan.client_type,
      drop_zone: plan.drop_zone,
      drop_zone_label: plan.drop_zone ? (DROP_ZONE_PRESETS[plan.drop_zone] || plan.drop_zone) : null,
      drop_zone_note: plan.drop_zone_note,
      access_notes: plan.access_notes,
      authority_to_leave: Boolean(plan.authority_to_leave),
      drop_photo_url: dropPhotoUrl,
      drop_photo_pin_x: plan.drop_photo_pin_x,
      drop_photo_pin_y: plan.drop_photo_pin_y,
      deliveries,
      client_response_kind: plan.client_response_kind,
      client_confirmed_at: plan.client_confirmed_at,
      client_response_note: plan.client_response_note,
      arrival_response_kind: plan.arrival_response_kind,
      arrival_confirmed_at: plan.arrival_confirmed_at,
      arrival_response_note: plan.arrival_response_note,
    });
  }

  if (req.method === "POST") {
    const mode = body?.mode === "arrival" ? "arrival" : "drop";
    const now = new Date().toISOString();
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 800) : null;
    const responderName = typeof body?.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 120)
      : (plan.site_contact_name || job.client_name || "Client");

    if (mode === "arrival") {
      const response = body?.response === "arrived_issue" ? "arrived_issue" : "arrived_ok";
      await sb.from("job_delivery_plans").update({
        arrival_response_kind: response,
        arrival_confirmed_at: now,
        arrival_response_note: note,
        updated_at: now,
      }).eq("id", plan.id);

      // Update supplier boxes on this job cleanly.
      const boxes = boxesRes.data || [];
      for (const b of boxes) {
        if (response === "arrived_ok" && !b.on_site_confirmed_at) {
          await sb.from("job_material_suppliers").update({
            on_site_confirmed_at: now,
            on_site_confirmed_by: responderName,
            on_site_source: "client",
            on_site_note: note,
            on_site_issue_flag: false,
            material_stage: "delivered",
            material_stage_set_at: now,
          }).eq("id", b.id);
        } else if (response === "arrived_issue") {
          await sb.from("job_material_suppliers").update({
            on_site_issue_flag: true,
            on_site_issue_note: note || "Client reported a delivery issue",
          }).eq("id", b.id);
        }
      }

      try {
        await sb.from("job_events").insert({
          job_id: job.id,
          org_id: job.org_id,
          event_type: response === "arrived_ok" ? "client_confirmed_materials_on_site" : "client_reported_delivery_issue",
          metadata: { responder: responderName, note },
        });
      } catch { /* non-blocking */ }

      return respond(req, { ok: true, mode: "arrival", response, confirmed_at: now });
    }

    // Drop zone confirmation / change request
    const response = body?.response === "change_requested" ? "change_requested" : "approved";
    const atl = body?.authority_to_leave === true || plan.authority_to_leave === true;
    await sb.from("job_delivery_plans").update({
      client_response_kind: response,
      client_confirmed_at: now,
      client_confirmed_name: responderName,
      client_response_note: note,
      authority_to_leave: atl,
      updated_at: now,
    }).eq("id", plan.id);

    try {
      await sb.from("job_events").insert({
        job_id: job.id,
        org_id: job.org_id,
        event_type: response === "approved" ? "client_approved_drop_zone" : "client_requested_drop_zone_change",
        metadata: { responder: responderName, note, authority_to_leave: atl },
      });
    } catch { /* non-blocking */ }

    return respond(req, { ok: true, mode: "drop", response, confirmed_at: now, authority_to_leave: atl });
  }

  return respond(req, { error: "Method not allowed" }, 405);
}

// deno-lint-ignore-file no-explicit-any
// Public no-login Client Happy Closeout & Google Review API.
//
// Security pattern mirrors delivery_confirm.ts:
//   - Token-scoped (`job_closeouts.client_token`) — never trusts a client job_id.
//   - Returns ONLY explicitly allow-listed customer-safe fields (zero prices, zero internal notes).
//   - Cache-Control: no-store, strict origin CORS.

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

export async function handlePublicJobCloseout(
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
    return respond(req, { error: "Invalid sign-off link." }, 400);
  }

  const { data: closeout, error: cErr } = await sb
    .from("job_closeouts")
    .select("*")
    .eq("client_token", token)
    .maybeSingle();
  if (cErr || !closeout) {
    return respond(req, { error: "This sign-off link could not be found." }, 404);
  }
  if (closeout.client_token_expires_at && Date.parse(closeout.client_token_expires_at) < Date.now()) {
    return respond(req, { error: "This sign-off link has expired. Please call our office." }, 410);
  }

  const [jobRes, mediaRes, settingsRes] = await Promise.all([
    sb.from("jobs")
      .select("id, org_id, job_number, client_name, site_address, address, type")
      .eq("id", closeout.job_id)
      .maybeSingle(),
    sb.from("job_media")
      .select("id, phase, media_type, storage_path, storage_url")
      .eq("job_id", closeout.job_id)
      .order("created_at", { ascending: false })
      .limit(12),
    sb.from("group_work_order_settings")
      .select("google_review_url, review_prompt_min_rating")
      .limit(1)
      .maybeSingle(),
  ]);
  const job = jobRes.data;
  if (!job) return respond(req, { error: "Job not found." }, 404);

  const googleReviewUrl = settingsRes.data?.google_review_url || null;
  const minRating = Number(settingsRes.data?.review_prompt_min_rating) || 4;

  if (req.method === "GET") {
    const rawPhotos = (mediaRes.data || [])
      .filter((m: any) => m && m.media_type !== "video" && (m.storage_path || m.storage_url))
      .slice(0, 6);
    const photos: Array<{ id: string; url: string; phase: string | null }> = [];
    for (const p of rawPhotos) {
      let signedUrl: string | null = null;
      if (p.storage_path && !/^https?:\/\//i.test(p.storage_path)) {
        try {
          const s = await sb.storage.from("job-photos").createSignedUrl(p.storage_path, 3600);
          signedUrl = s?.data?.signedUrl || null;
        } catch { /* fallback below */ }
      }
      if (!signedUrl && p.storage_url) signedUrl = String(p.storage_url);
      if (signedUrl) photos.push({ id: String(p.id), url: signedUrl, phase: p.phase ?? null });
    }

    const showGoogleReview = closeout.client_response_kind === "happy" &&
      Boolean(googleReviewUrl) &&
      (closeout.client_rating == null || Number(closeout.client_rating) >= minRating);

    return respond(req, {
      ok: true,
      job_number: job.job_number,
      job_type: job.type,
      address: job.site_address || job.address || "",
      client_name: job.client_name || "",
      crew_completed_at: closeout.crew_completed_at,
      photos,
      client_response_kind: closeout.client_response_kind,
      client_rating: closeout.client_rating,
      client_responded_at: closeout.client_responded_at,
      client_response_note: closeout.client_response_note,
      show_google_review: showGoogleReview,
      google_review_url: showGoogleReview ? googleReviewUrl : null,
    });
  }

  if (req.method === "POST") {
    const response = body?.response === "needs_fix" ? "needs_fix" : "happy";
    const ratingRaw = Number(body?.rating);
    const rating = Number.isInteger(ratingRaw) && ratingRaw >= 1 && ratingRaw <= 5 ? ratingRaw : (response === "happy" ? 5 : null);
    const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 800) : null;
    const responderName = typeof body?.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 120)
      : (job.client_name || "Client");
    const now = new Date().toISOString();

    const showGoogleReview = response === "happy" && Boolean(googleReviewUrl) && (rating == null || rating >= minRating);
    const patch: Record<string, unknown> = {
      client_response_kind: response,
      client_rating: rating,
      client_responded_at: now,
      client_responder_name: responderName,
      client_response_note: note,
      updated_at: now,
    };

    if (response === "happy") {
      patch.final_invoice_status = closeout.operator_qa_status === "rectification_needed"
        ? "held_rectification"
        : "ready";
      patch.final_invoice_triggered_at = now;
      if (showGoogleReview) patch.google_review_prompted_at = now;
    } else {
      patch.final_invoice_status = "held_rectification";
      patch.operator_qa_status = "rectification_needed";
    }

    await sb.from("job_closeouts").update(patch).eq("id", closeout.id);

    try {
      if (response === "needs_fix") {
        await sb.from("jobs").update({ status: "rectification", updated_at: now }).eq("id", job.id);
      }
      await sb.from("job_events").insert({
        job_id: job.id,
        org_id: job.org_id,
        event_type: response === "happy" ? "client_confirmed_happy" : "client_requested_rectification",
        metadata: { responder: responderName, rating, note },
      });
    } catch { /* non-blocking */ }

    return respond(req, {
      ok: true,
      response,
      rating,
      confirmed_at: now,
      show_google_review: showGoogleReview,
      google_review_url: showGoogleReview ? googleReviewUrl : null,
    });
  }

  return respond(req, { error: "Method not allowed" }, 405);
}

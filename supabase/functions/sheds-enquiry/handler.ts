// Sheds website enquiry endpoint. Everything it needs is passed in, so the
// tests run it with no network and no database.
//
//   POST /sheds-enquiry                 from the Sheds site's form
//   POST /sheds-enquiry?action=retry    from pg_cron, service key only
//
// Order matters: save first, answer the customer, then tell MaxLead. A MaxLead
// fault is never the customer's problem and never loses the enquiry.
// Logs carry enquiry ids and codes only, never a customer's details.

import { readEnquiry } from "./enquiry.ts";
import { deliverToMaxLead, type SavedEnquiry } from "./maxlead.ts";

export type Deps = {
  env: (name: string) => string | undefined;
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<
    { data: unknown; error: unknown }
  >;
  fetch: typeof fetch;
  fields: ReadonlyMap<string, string>;
  isServiceCaller: (req: Request) => Promise<boolean>;
  /** Run after the answer has gone out. */
  later: (work: Promise<unknown>) => void;
};

// Where the form may be used. The second line is the Cloudflare Pages project's
// own preview addresses: if Shaun's project gets another name, change it here.
export const LAUNCH_ORIGIN = "https://sheds.secureworksgroup.app";
const PREVIEW_ORIGIN = /^https:\/\/([a-z0-9-]+\.)?secureworks-sheds\.pages\.dev$/;

const MAX_BODY = 32_000;
const CALL_US = "Sorry, we couldn't send that. Please call us instead.";

export async function handleShedsEnquiry(
  req: Request,
  deps: Deps,
): Promise<Response> {
  const origin = req.headers.get("origin") ?? "";
  const allowed = origin === LAUNCH_ORIGIN || PREVIEW_ORIGIN.test(origin);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Vary: "Origin",
    ...(allowed
      ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      }
      : {}),
  };
  const answer = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers });
  const refuse = (status: number, code: string, message = CALL_US) =>
    answer(status, { ok: false, code, message });

  if (req.method === "POST" && new URL(req.url).searchParams.get("action") === "retry") {
    if (!(await deps.isServiceCaller(req))) return refuse(401, "unauthorized");
    let handled = 0;
    while (handled < 5 && await deliverNext(null, deps)) handled++;
    return answer(200, { ok: true, handled });
  }

  if (!allowed) return refuse(403, "origin_not_allowed");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return refuse(405, "method_not_allowed");

  const text = await req.text();
  if (text.length > MAX_BODY) return refuse(413, "too_large");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "not_json");
  }
  // A hidden box people never see. Say so plainly rather than fake a success:
  // a browser's autofill must not cost us a customer.
  if (body?.leave_blank) return refuse(422, "blocked");

  const read = readEnquiry(body);
  if (!read.ok) {
    // A tab opened before the two-name rollout has no matching inputs to highlight.
    const oldForm = body?.name != null && body.first_name == null && body.last_name == null;
    return answer(422, {
      ok: false,
      code: "check_details",
      message: oldForm
        ? "The form has changed. Refresh the page and enter your first and last names."
        : "Please check the highlighted details.",
      errors: read.errors,
    });
  }

  let saved: { status?: string; id?: string } = {};
  try {
    const { data, error } = await deps.rpc("submit_shed_enquiry", {
      p_enquiry: read.enquiry,
      p_ip_key: await visitorKey(req, deps),
    });
    if (!error && data) saved = data as typeof saved;
  } catch { /* answered below */ }

  switch (saved.status) {
    case "saved":
      deps.later(deliverNext(saved.id!, deps));
      return answer(200, { ok: true, duplicate: false });
    case "duplicate":
      return answer(200, { ok: true, duplicate: true });
    case "closed":
      return refuse(503, "closed");
    case "rate_limited":
      return refuse(429, "rate_limited");
    default:
      console.error("[sheds-enquiry] save failed");
      return refuse(503, "not_saved");
  }
}

/** Deliver one due enquiry. False when there was none. Never throws. */
async function deliverNext(id: string | null, deps: Deps): Promise<boolean> {
  try {
    const claim = await deps.rpc("claim_shed_enquiry_delivery", { p_id: id });
    const row = (claim.data as SavedEnquiry[] | null)?.[0];
    if (claim.error || !row) return false;
    const result = await deliverToMaxLead(row, {
      token: deps.env("GHL_API_TOKEN") ?? "",
      locationId: deps.env("GHL_LOCATION_ID") ?? "",
      fields: deps.fields,
      rememberTarget: async (contactId, opportunityId) => {
        const saved = await deps.rpc("remember_shed_enquiry_target", {
          p_id: row.id,
          p_attempt: row.delivery_attempts,
          p_contact_id: contactId,
          p_opportunity_id: opportunityId,
        });
        return !saved.error && saved.data === true;
      },
    }, deps.fetch);
    if (result.error) {
      console.error(`[sheds-enquiry] ${row.id} attempt ${row.delivery_attempts}: ${result.error}`);
    }
    const done = await deps.rpc("finish_shed_enquiry_delivery", {
      p_id: row.id,
      p_attempt: row.delivery_attempts,
      p_contact_id: result.contactId,
      p_opportunity_id: result.opportunityId,
      p_error: result.error,
    });
    if (done.error) console.error(`[sheds-enquiry] ${row.id} outcome not recorded`);
    return true;
  } catch {
    console.error("[sheds-enquiry] delivery run failed");
    return false;
  }
}

/** A daily, keyed hash of the visitor's address: enough to count, not to trace. */
async function visitorKey(req: Request, deps: Deps): Promise<string | null> {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim();
  const secret = deps.env("SUPABASE_SERVICE_ROLE_KEY");
  if (!ip || !secret) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const day = new Date().toISOString().slice(0, 10);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`sheds-enquiry|${day}|${ip}`));
  return Array.from(new Uint8Array(mac).slice(0, 16))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

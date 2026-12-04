// ai-call-followup: what happens after Kian (the fencing AI receptionist)
// answers a call.
//
// POST (the GHL workflow webhook, shared secret header):
//   1. Find the contact's newest inbound call (or the one the webhook names)
//      and record it once (ai_call_followups.call_message_id is unique, so a
//      second delivery does nothing).
//   2. Read the call transcript from GHL. Patio calls (Connor) and calls that
//      are not a new fencing enquiry are recorded and left alone.
//   3. Read Khairo's GHL calendar and pick two scope times inside his booking
//      windows. Ask the AI to read the call and draft the booking text around
//      those exact times; a draft that fails the text guards is replaced by a
//      fixed template.
//   4. Thank-you text: fixed wording, from 772, sent straight away only when
//      AI_CALL_FOLLOWUP_THANKYOU_AUTO=true, mode is live, the number is a
//      mobile, it is 8am to 6pm Monday to Saturday in Perth, and nobody has
//      texted the contact since the call. Otherwise held.
//   5. The booking text always waits for Khairo: a GHL note on the contact and
//      (when an alert contact is set) a text to Khairo, both with a one-time
//      review link.
//
// GET ?review=<token>: the review page (draft in an editable box, Send / Skip).
// POST ?review=<token>: sends the (edited) booking text once, from 772.
//
// Modes (AI_CALL_FOLLOWUP_MODE): off (default) does nothing; draft records,
// drafts and writes the GHL note but texts nobody; live also texts.

import {
  agentFromTranscript,
  type Busy,
  cleanFirstName,
  clientTextAllowedAt,
  clientTextProblem,
  HANG_UP_MAX_WORDS,
  mentionsFencing,
  phoneKind,
  pickScopeSlots,
  safeId,
  type Slot,
  templateBookingText,
  thankYouText,
  timingSafeEqual,
  wordCount,
} from "./rules.ts";
import type { CallReading, ReadResult } from "./ai.ts";

export const KHAIRO_LINE = "+61489267772";
export const ADMIN_LINE = "+61489267771";
export const DEFAULT_SCOPER_USER_ID = "RgDWTnYL6zL3eJA6nLht";
const REVIEW_TTL_MS = 48 * 3_600_000;
/** Only a call this recent is followed up (the webhook fires on transcript). */
const CALL_MAX_AGE_MS = 6 * 3_600_000;

export type Mode = "off" | "draft" | "live";

export function resolveMode(raw: string | undefined): Mode {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "live" ? "live" : v === "draft" ? "draft" : "off";
}

export interface GhlContact {
  id: string;
  firstName: string | null;
  phone: string | null;
}

export interface CallRef {
  messageId: string;
  at: number;
}

export type SendResult =
  | { ok: true; messageId: string | null }
  | { ok: false; unknown: boolean; error: string };

export interface FollowupRow {
  id: string;
  mode: "draft" | "live";
  ghl_contact_id: string;
  status: string;
  phone_kind: string | null;
  caller_first_name: string | null;
  suburb: string | null;
  summary: string | null;
  slots: Slot[];
  booking_text: string | null;
  review_expires_at: string | null;
}

export interface Deps {
  env(name: string): string | undefined;
  now(): number;
  randomToken(): string;
  sha256Hex(text: string): Promise<string>;
  getContact(id: string): Promise<GhlContact | null>;
  /** Recent call messages on the contact's conversations, newest first. */
  listContactMessages(contactId: string): Promise<unknown[] | null>;
  /** Raw transcription answer, or null when GHL has none. Throws when unreadable. */
  readTranscription(messageId: string): Promise<unknown>;
  /** Flattened transcript text from the raw answer, or null when empty. */
  flattenTranscript(raw: unknown): Promise<string | null>;
  /** Khairo's busy blocks, or null when the calendar cannot be read. */
  calendarBusy(
    userId: string,
    fromMs: number,
    toMs: number,
  ): Promise<Busy[] | null>;
  /** true / false, or null when unreadable. */
  hasUpcomingAppointment(
    contactId: string,
    nowMs: number,
  ): Promise<boolean | null>;
  readCall(args: {
    transcript: string;
    contactFirstName: string | null;
    slots: readonly Slot[];
  }): Promise<ReadResult>;
  sendSms(
    args: { contactId: string; message: string; fromNumber: string },
  ): Promise<SendResult>;
  addNote(contactId: string, body: string): Promise<boolean>;
  /** Insert; null when this call already has a row. */
  insertFollowup(row: Record<string, unknown>): Promise<{ id: string } | null>;
  updateFollowup(id: string, patch: Record<string, unknown>): Promise<void>;
  findByTokenHash(hash: string): Promise<FollowupRow | null>;
  /** pending_review -> sending, compare-and-set. true when this caller won. */
  claimForSend(id: string): Promise<boolean>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function secretFrom(headers: Headers): string | null {
  const direct = headers.get("x-webhook-secret");
  if (direct) return direct.trim();
  const auth = headers.get("authorization");
  if (!auth) return null;
  return auth.replace(/^Bearer\s+/i, "").trim();
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? v as Record<string, unknown>
    : {};
}

/** The newest inbound call message on the contact, no older than the limit. */
export function pickLatestInboundCall(
  messages: readonly unknown[],
  nowMs: number,
): CallRef | null {
  let best: CallRef | null = null;
  for (const raw of messages) {
    const m = obj(raw);
    const type = String(m.messageType ?? m.type ?? "");
    if (!/CALL/i.test(type)) continue;
    if (String(m.direction ?? "").toLowerCase() !== "inbound") continue;
    const id = safeId(m.id);
    const at = Date.parse(String(m.dateAdded ?? m.dateUpdated ?? ""));
    if (!id || !Number.isFinite(at)) continue;
    if (nowMs - at > CALL_MAX_AGE_MS) continue;
    if (!best || at > best.at) best = { messageId: id, at };
  }
  return best;
}

/** Was anything texted to the contact from our side since the call? */
export function outboundTextSince(
  messages: readonly unknown[],
  sinceMs: number,
): boolean {
  return messages.some((raw) => {
    const m = obj(raw);
    const type = String(m.messageType ?? m.type ?? "");
    if (!/SMS/i.test(type)) return false;
    if (String(m.direction ?? "").toLowerCase() !== "outbound") return false;
    const at = Date.parse(String(m.dateAdded ?? ""));
    return Number.isFinite(at) && at >= sinceMs;
  });
}

function reviewUrl(env: Deps["env"], token: string): string {
  const base = (env("SUPABASE_URL") ?? "").replace(/\/+$/, "");
  return `${base}/functions/v1/ai-call-followup?review=${token}`;
}

export async function handleRequest(
  req: Request,
  deps: Deps,
): Promise<Response> {
  const url = new URL(req.url);
  const review = url.searchParams.get("review");
  if (review !== null) return await handleReview(req, review, deps);
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const expected = (deps.env("AI_CALL_FOLLOWUP_SECRET") ?? "").trim();
  if (!expected) return json(503, { error: "secret_unset" });
  const given = secretFrom(req.headers);
  if (!given || !timingSafeEqual(given, expected)) {
    return json(401, { error: "unauthorised" });
  }

  const mode = resolveMode(deps.env("AI_CALL_FOLLOWUP_MODE"));
  if (mode === "off") return json(200, { status: "off" });

  let body: Record<string, unknown>;
  try {
    body = obj(await req.json());
  } catch {
    return json(400, { error: "body_not_json" });
  }
  const custom = obj(body.customData);
  const contactId = safeId(
    body.contact_id ?? body.contactId ?? custom.contact_id ?? custom.contactId,
  );
  if (!contactId) return json(400, { error: "contact_id_required" });
  return json(
    200,
    await followUpCall(
      deps,
      mode,
      contactId,
      safeId(custom.call_message_id ?? body.call_message_id),
    ),
  );
}

/** Text Khairo (the alert contact) from the admin line. Live mode only. */
async function alertStaff(
  deps: Deps,
  mode: "draft" | "live",
  message: string,
): Promise<boolean> {
  const alertContact = safeId(deps.env("AI_CALL_FOLLOWUP_ALERT_CONTACT_ID"));
  if (mode !== "live" || !alertContact) return false;
  const sent = await deps.sendSms({
    contactId: alertContact,
    message,
    fromNumber: ADMIN_LINE,
  });
  return sent.ok;
}

export async function followUpCall(
  deps: Deps,
  mode: "draft" | "live",
  contactId: string,
  namedCallId: string | null,
): Promise<Record<string, unknown>> {
  const now = deps.now();
  const contact = await deps.getContact(contactId);
  if (!contact) return { status: "contact_unreadable" };
  const messages = await deps.listContactMessages(contactId);
  if (!messages) return { status: "messages_unreadable" };

  let call: CallRef | null = null;
  if (namedCallId) {
    const found = pickLatestInboundCall(
      messages.filter((m) => obj(m).id === namedCallId),
      now,
    );
    call = found ?? { messageId: namedCallId, at: now };
  } else {
    call = pickLatestInboundCall(messages, now);
  }
  if (!call) return { status: "no_recent_inbound_call" };

  const kind = phoneKind(contact.phone);
  const inserted = await deps.insertFollowup({
    mode,
    ghl_contact_id: contactId,
    call_message_id: call.messageId,
    phone_kind: kind,
    status: "received",
  });
  if (!inserted) {
    return { status: "duplicate", call_message_id: call.messageId };
  }
  const id = inserted.id;

  const skip = async (reason: string) => {
    await deps.updateFollowup(id, {
      status: "skipped",
      skip_reason: reason,
      updated_at: new Date(now).toISOString(),
    });
    return { status: "skipped", reason, followup_id: id };
  };

  let transcript: string | null;
  try {
    transcript = await deps.flattenTranscript(
      await deps.readTranscription(call.messageId),
    );
  } catch {
    return await skip("transcript_unreadable");
  }
  if (!transcript) return await skip("no_transcript");
  const agent = agentFromTranscript(transcript);
  await deps.updateFollowup(id, { agent });
  if (agent === "patio" && !mentionsFencing(transcript)) {
    return await skip("patio_line");
  }
  if (agent === "fencing" && wordCount(transcript) < HANG_UP_MAX_WORDS) {
    // Rang the fencing AI and hung up: a lead to call back, not to text.
    await deps.updateFollowup(id, {
      status: "call_only",
      skip_reason: "hung_up_early",
      updated_at: new Date(now).toISOString(),
    });
    const note =
      `AI call follow-up: caller hung up straight after Kian's greeting. ` +
      `Give them a call back.`;
    await deps.addNote(contactId, note);
    const alerted = await alertStaff(deps, mode, note);
    return {
      status: "call_only",
      reason: "hung_up_early",
      followup_id: id,
      alerted,
    };
  }

  const scoper = deps.env("AI_CALL_FOLLOWUP_SCOPER_USER_ID") ||
    DEFAULT_SCOPER_USER_ID;
  const busy = await deps.calendarBusy(scoper, now, now + 12 * 86_400_000);
  const booked = await deps.hasUpcomingAppointment(contactId, now);
  const slots = busy ? pickScopeSlots(now, busy) : [];

  const contactName = cleanFirstName(contact.firstName);
  const ai = await deps.readCall({
    transcript,
    contactFirstName: contactName,
    slots,
  });
  const reading: CallReading | null = ai.ok ? ai.reading : null;
  // A Kian call is a fencing lead. Anything else needs the AI to say so.
  if (agent !== "fencing" && reading?.fencing_enquiry !== true) {
    return await skip(
      agent === "patio" ? "patio_line" : "not_a_fencing_enquiry",
    );
  }
  const name = contactName ?? cleanFirstName(reading?.first_name);
  const alreadyBooked = booked === true || reading?.already_booked === true;

  let bookingText: string | null = null;
  let bookingSource: string | null = null;
  if (!alreadyBooked) {
    const draft = reading?.booking_text ?? null;
    if (draft && !clientTextProblem(draft, slots)) {
      bookingText = draft.trim();
      bookingSource = "ai";
    } else {
      bookingText = templateBookingText(name, slots);
      bookingSource = ai.ok
        ? `template:${clientTextProblem(draft, slots)}`
        : `template:${ai.reason}`;
    }
  }

  // Thank-you text: the only text that may go without a person's OK.
  let thankyou: {
    status: string;
    reason: string | null;
    messageId?: string | null;
  };
  const autoOn =
    (deps.env("AI_CALL_FOLLOWUP_THANKYOU_AUTO") ?? "").trim() === "true";
  if (mode !== "live") thankyou = { status: "held", reason: "draft_mode" };
  else if (!autoOn) thankyou = { status: "held", reason: "auto_off" };
  else if (kind !== "mobile") {
    thankyou = { status: "held", reason: `phone_${kind}` };
  } else if (!clientTextAllowedAt(now)) {
    thankyou = { status: "held", reason: "quiet_hours" };
  } else if (outboundTextSince(messages, call.at)) {
    thankyou = { status: "held", reason: "already_texted" };
  } else {
    const sent = await deps.sendSms({
      contactId,
      message: thankYouText(name, alreadyBooked),
      fromNumber: KHAIRO_LINE,
    });
    thankyou = sent.ok
      ? { status: "sent", reason: null, messageId: sent.messageId }
      : {
        status: sent.unknown ? "unknown" : "failed",
        reason: sent.error.slice(0, 200),
      };
  }

  const token = deps.randomToken();
  const tokenHash = await deps.sha256Hex(token);
  const link = reviewUrl(deps.env, token);
  const status = kind === "mobile" && bookingText
    ? "pending_review"
    : kind === "mobile"
    ? "skipped"
    : "call_only";
  await deps.updateFollowup(id, {
    status,
    skip_reason: status === "skipped" ? "already_booked" : null,
    caller_first_name: name,
    suburb: reading?.suburb ?? null,
    summary: reading?.summary ?? null,
    calendar_read: busy ? "read" : "unreadable",
    slots,
    booking_text: bookingText,
    booking_text_source: bookingSource,
    thankyou_status: thankyou.status,
    thankyou_reason: thankyou.reason,
    thankyou_message_id: thankyou.messageId ?? null,
    review_token_hash: status === "pending_review" ? tokenHash : null,
    review_expires_at: status === "pending_review"
      ? new Date(now + REVIEW_TTL_MS).toISOString()
      : null,
    updated_at: new Date(now).toISOString(),
  });

  const headline = [
    `AI call follow-up (${
      mode === "live" ? "live" : "draft only, nothing sent"
    })`,
    `Caller: ${name ?? "name not given"}${
      reading?.suburb ? `, ${reading.suburb}` : ""
    }`,
    reading?.summary
      ? `Wants: ${reading.summary}`
      : `AI read: ${ai.ok ? "no summary" : ai.reason}`,
    kind === "landline"
      ? "Landline: call back, do not text."
      : kind === "unknown"
      ? "Number is not a mobile: call back."
      : null,
    alreadyBooked ? "Already has a site visit booked." : null,
    `Thank-you text: ${thankyou.status}${
      thankyou.reason ? ` (${thankyou.reason})` : ""
    }`,
    busy ? null : "Calendar could not be read, so no times were offered.",
  ].filter(Boolean).join("\n");
  const noteBody = status === "pending_review"
    ? `${headline}\n\nBooking text waiting for your OK:\n${bookingText}\n\nReview and send: ${link}`
    : headline;
  await deps.addNote(contactId, noteBody);

  const alerted = await alertStaff(
    deps,
    mode,
    status === "pending_review"
      ? `${headline}\n\nDraft: ${bookingText}\n\nOK it here: ${link}`
      : headline,
  );

  return {
    status,
    followup_id: id,
    thankyou: thankyou.status,
    booking_text_source: bookingSource,
    slots: slots.length,
    alerted,
  };
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

function page(status: number, title: string, inner: string): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${
      escapeHtml(title)
    }</title>` +
    `<style>body{font:16px/1.45 system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;color:#1a1a1a}` +
    `textarea{width:100%;min-height:170px;font:inherit;padding:8px;box-sizing:border-box}` +
    `button{font:inherit;padding:10px 18px;margin:12px 8px 0 0;border-radius:6px;border:1px solid #888;background:#fff}` +
    `button.send{background:#1f6f3f;color:#fff;border-color:#1f6f3f}.muted{color:#555;font-size:14px}</style>` +
    `</head><body><h1 style="font-size:20px">${
      escapeHtml(title)
    }</h1>${inner}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function handleReview(
  req: Request,
  token: string,
  deps: Deps,
): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    return page(404, "Link not found", "");
  }
  const row = await deps.findByTokenHash(await deps.sha256Hex(token));
  if (!row) return page(404, "Link not found", "");
  const now = deps.now();
  const expired = !row.review_expires_at ||
    Date.parse(row.review_expires_at) < now;

  if (req.method === "GET") {
    if (row.status !== "pending_review") {
      return page(
        200,
        "Already handled",
        `<p>This text is ${escapeHtml(row.status.replace(/_/g, " "))}.</p>`,
      );
    }
    if (expired) {
      return page(
        410,
        "Link expired",
        "<p>Text the client from GHL instead.</p>",
      );
    }
    const slots = row.slots.map((s) => `<li>${escapeHtml(s.label)}</li>`).join(
      "",
    );
    const canSend = row.mode === "live";
    return page(
      200,
      `Booking text for ${row.caller_first_name ?? "caller"}`,
      `<p>${escapeHtml(row.summary ?? "No summary.")}${
        row.suburb ? ` (${escapeHtml(row.suburb)})` : ""
      }</p>` +
        (slots
          ? `<p class="muted">Times from your GHL calendar (travel not checked):</p><ul>${slots}</ul>`
          : "") +
        `<form method="post"><textarea name="message" maxlength="420">${
          escapeHtml(row.booking_text ?? "")
        }</textarea>` +
        (canSend
          ? `<button class="send" name="do" value="send">Send from 0489 267 772</button>`
          : `<p class="muted">Draft mode: sending is switched off.</p>`) +
        `<button name="do" value="skip">Skip, I'll handle it</button></form>` +
        `<p class="muted">Sends once, only Mon to Sat 8am to 6pm.</p>`,
    );
  }
  if (req.method !== "POST") return page(405, "Not allowed", "");
  if (row.status !== "pending_review") {
    return page(409, "Already handled", "<p>Nothing was sent again.</p>");
  }
  if (expired) return page(410, "Link expired", "<p>Nothing was sent.</p>");

  const form = await req.formData().catch(() => null);
  const action = String(form?.get("do") ?? "");
  if (action === "skip") {
    if (!(await deps.claimForSend(row.id))) {
      return page(409, "Already handled", "");
    }
    await deps.updateFollowup(row.id, {
      status: "skipped_by_staff",
      updated_at: new Date(now).toISOString(),
    });
    return page(200, "Skipped", "<p>Nothing was sent.</p>");
  }
  if (action !== "send") return page(400, "Choose Send or Skip", "");
  if (
    row.mode !== "live" ||
    resolveMode(deps.env("AI_CALL_FOLLOWUP_MODE")) !== "live"
  ) {
    return page(409, "Sending is switched off", "<p>Nothing was sent.</p>");
  }
  if (row.phone_kind !== "mobile") {
    return page(
      409,
      "Not a mobile",
      "<p>Call them instead. Nothing was sent.</p>",
    );
  }
  if (!clientTextAllowedAt(now)) {
    return page(
      409,
      "Too early or too late",
      "<p>Texts go Mon to Sat, 8am to 6pm. Open this link again then. Nothing was sent.</p>",
    );
  }
  const message = String(form?.get("message") ?? "").trim();
  const problem = clientTextProblem(message);
  if (problem) {
    return page(
      400,
      "Check the text",
      `<p>Not sent: ${
        escapeHtml(problem.replace(/_/g, " "))
      }. Go back and fix it.</p>`,
    );
  }

  if (!(await deps.claimForSend(row.id))) {
    return page(409, "Already handled", "<p>Nothing was sent again.</p>");
  }
  const sent = await deps.sendSms({
    contactId: row.ghl_contact_id,
    message,
    fromNumber: KHAIRO_LINE,
  });
  const stamp = new Date(now).toISOString();
  if (sent.ok) {
    await deps.updateFollowup(row.id, {
      status: "sent",
      sent_text: message,
      sent_at: stamp,
      sent_message_id: sent.messageId,
      updated_at: stamp,
    });
    return page(
      200,
      "Sent",
      `<p>Sent from 0489 267 772:</p><p>${escapeHtml(message)}</p>`,
    );
  }
  await deps.updateFollowup(row.id, {
    status: sent.unknown ? "send_unknown" : "send_failed",
    sent_text: message,
    send_error: sent.error.slice(0, 300),
    updated_at: stamp,
  });
  return page(
    502,
    sent.unknown ? "Not sure it sent" : "Did not send",
    sent.unknown
      ? "<p>GHL did not answer clearly. Check the conversation in GHL before texting again.</p>"
      : "<p>GHL refused the text. Send it from GHL instead.</p>",
  );
}

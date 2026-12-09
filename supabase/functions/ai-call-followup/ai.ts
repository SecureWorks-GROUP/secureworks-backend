// The one model call: read the AI receptionist's call transcript, pull out the
// caller's name, suburb and job, and draft Khairo's booking text around the
// two times the calendar gave. Provider: xAI (Grok), OpenAI-compatible chat
// completions. The model never picks the times and never sends anything: its
// draft passes clientTextProblem() or is replaced by the fixed template.

import type { Slot } from "./rules.ts";

export const XAI_URL = "https://api.x.ai/v1/chat/completions";
export const DEFAULT_MODEL = "grok-4-latest";
const TIMEOUT_MS = 25_000;
const MAX_TRANSCRIPT_CHARS = 12_000;

export interface CallReading {
  first_name: string | null;
  suburb: string | null;
  summary: string | null;
  already_booked: boolean;
  fencing_enquiry: boolean;
  booking_text: string | null;
}

export type ReadResult =
  | { ok: true; reading: CallReading }
  | { ok: false; reason: string };

export function buildMessages(args: {
  transcript: string;
  contactFirstName: string | null;
  slots: readonly Slot[];
}) {
  const times = args.slots.length
    ? args.slots.map((s, i) => `${i + 1}. ${s.label}`).join("\n")
    : "(none: the calendar could not be read, so ask what days suit them)";
  const system = [
    "You read phone call transcripts for SecureWorks Fencing in Perth, Western Australia.",
    "The caller spoke to Kian, our AI receptionist. Khairo is the fencing salesperson who visits to measure up and quote.",
    "Return only a JSON object with these keys:",
    '  "first_name": the caller\'s first name if they said it, else null',
    '  "suburb": the suburb of the job if said, else null',
    '  "summary": one plain sentence, under 160 characters, of what they want (fence type, length, neighbours, timing)',
    '  "already_booked": true only if the call clearly booked a site visit for a set day and time',
    '  "fencing_enquiry": true if this is a new fencing job enquiry',
    '  "booking_text": a text message from Khairo to the caller offering exactly the times listed below',
    "Rules for booking_text:",
    '- Start with "Hi <first name>," (or "Hi there," if no name). Under 300 characters.',
    "- Friendly, short, Australian, first person as Khairo. Mention what they called about in a few words.",
    "- Copy each time exactly as written below, word for word. Offer no other times.",
    '- Ask which one suits. Sign off "Cheers, Khairo".',
    "- No prices, no links, no dashes, no emojis, never mention patios.",
    "- If no times are listed, ask what days suit them for a visit.",
  ].join("\n");
  const user = [
    `Contact first name in our CRM: ${args.contactFirstName ?? "(none)"}`,
    "Times to offer:",
    times,
    "Transcript:",
    args.transcript.slice(0, MAX_TRANSCRIPT_CHARS),
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
}

/** The model's JSON, read strictly. Anything else is a refusal, never a guess. */
export function parseReading(content: unknown): ReadResult {
  if (typeof content !== "string") return { ok: false, reason: "no_content" };
  let obj: Record<string, unknown>;
  try {
    const trimmed = content.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    obj = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, reason: "not_object" };
  }
  return {
    ok: true,
    reading: {
      first_name: str(obj.first_name, 40),
      suburb: str(obj.suburb, 60),
      summary: str(obj.summary, 240),
      already_booked: obj.already_booked === true,
      fencing_enquiry: obj.fencing_enquiry === true,
      booking_text: str(obj.booking_text, 600),
    },
  };
}

export async function readCall(args: {
  apiKey: string;
  model: string;
  transcript: string;
  contactFirstName: string | null;
  slots: readonly Slot[];
  fetchFn?: typeof fetch;
}): Promise<ReadResult> {
  if (!args.apiKey) return { ok: false, reason: "ai_key_unset" };
  const fetchFn = args.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(XAI_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${args.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: args.model,
        temperature: 0.3,
        response_format: { type: "json_object" },
        messages: buildMessages(args),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "ai_unreachable" };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false, reason: `ai_http_${res.status}` };
  }
  let body: { choices?: Array<{ message?: { content?: unknown } }> };
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "ai_body_not_json" };
  }
  return parseReading(body?.choices?.[0]?.message?.content);
}

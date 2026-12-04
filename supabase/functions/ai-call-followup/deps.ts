// The live reads and writes for handler.ts: GHL (contact, conversation,
// transcript, calendar, notes, texts), the AI call, and ai_call_followups.
// deno-lint-ignore-file no-explicit-any

import { createServiceRoleClient } from "../_shared/service_role_client.ts";
import {
  flattenTranscript,
  normaliseSentences,
  readTranscriptSentences,
} from "../_shared/ghl/call_transcript.ts";
import { DEFAULT_MODEL, readCall } from "./ai.ts";
import type { Busy } from "./rules.ts";
import type { Deps, FollowupRow, SendResult } from "./handler.ts";

const GHL = "https://services.leadconnectorhq.com";

async function ghl(
  token: string,
  path: string,
  init: RequestInit & { version?: string } = {},
): Promise<{ ok: true; body: any } | { ok: false; status: number | null }> {
  let res: Response;
  try {
    res = await fetch(`${GHL}${path}`, {
      ...init,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Version: init.version ?? "2021-07-28",
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, status: null };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false, status: res.status };
  }
  const text = await res.text();
  try {
    return { ok: true, body: text.trim() ? JSON.parse(text) : null };
  } catch {
    return { ok: false, status: res.status };
  }
}

function ms(v: unknown): number {
  if (typeof v === "number") return v;
  return Date.parse(String(v ?? ""));
}

const NOT_BUSY = /^(cancelled|canceled|invalid|noshow)$/i;

export function busyFromEvents(events: unknown[]): Busy[] {
  const out: Busy[] = [];
  for (const raw of events) {
    const e = (raw ?? {}) as Record<string, unknown>;
    if (NOT_BUSY.test(String(e.appointmentStatus ?? e.status ?? ""))) continue;
    const start = ms(e.startTime);
    const end = ms(e.endTime);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      out.push({ start, end });
    }
  }
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(
    /\//g,
    "_",
  ).replace(/=+$/, "");
}

export function liveDeps(): Deps {
  const env = (name: string) => Deno.env.get(name);
  const token = env("GHL_API_TOKEN") ?? "";
  const locationId = env("GHL_LOCATION_ID") ?? "";
  const db = createServiceRoleClient(
    env("SUPABASE_URL")!,
    env("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  return {
    env,
    now: () => Date.now(),
    randomToken,
    sha256Hex,

    async getContact(id) {
      const r = await ghl(token, `/contacts/${encodeURIComponent(id)}`);
      if (!r.ok) return null;
      const c = r.body?.contact ?? {};
      return {
        id,
        firstName: typeof c.firstName === "string" ? c.firstName : null,
        phone: typeof c.phone === "string" ? c.phone : null,
      };
    },

    async listContactMessages(contactId) {
      const q = new URLSearchParams({ locationId, contactId, limit: "5" });
      const s = await ghl(token, `/conversations/search?${q}`);
      if (!s.ok) return null;
      const out: unknown[] = [];
      for (const conv of (s.body?.conversations ?? []) as any[]) {
        if (typeof conv?.id !== "string") continue;
        const m = await ghl(
          token,
          `/conversations/${encodeURIComponent(conv.id)}/messages?limit=40`,
        );
        if (!m.ok) return null;
        out.push(...((m.body?.messages?.messages ?? []) as unknown[]));
      }
      return out;
    },

    async readTranscription(messageId) {
      const r = await ghl(
        token,
        `/conversations/locations/${encodeURIComponent(locationId)}/messages/${
          encodeURIComponent(messageId)
        }/transcription`,
        { version: "v3" },
      );
      if (!r.ok) {
        if (r.status === 404 || r.status === 400) return null;
        throw new Error(`transcription_${r.status ?? "transport"}`);
      }
      return r.body;
    },

    async flattenTranscript(raw) {
      const read = readTranscriptSentences(raw);
      if (!read.ok) throw new Error(read.reason);
      if (read.sentences.length === 0) return null;
      const flat = await flattenTranscript(normaliseSentences(read.sentences));
      return flat.text.trim() || null;
    },

    async calendarBusy(userId, fromMs, toMs) {
      const q = new URLSearchParams({
        locationId,
        userId,
        startTime: String(fromMs),
        endTime: String(toMs),
      });
      const events = await ghl(token, `/calendars/events?${q}`);
      if (!events.ok || !Array.isArray(events.body?.events)) return null;
      const blocked = await ghl(token, `/calendars/blocked-slots?${q}`);
      if (!blocked.ok) return null;
      return [
        ...busyFromEvents(events.body.events),
        ...busyFromEvents(blocked.body?.events ?? []),
      ];
    },

    async hasUpcomingAppointment(contactId, nowMs) {
      const r = await ghl(
        token,
        `/contacts/${encodeURIComponent(contactId)}/appointments`,
      );
      if (!r.ok) return null;
      return busyFromEvents(r.body?.events ?? []).some((b) => b.end > nowMs);
    },

    readCall: (args) =>
      readCall({
        apiKey: env("XAI_API_KEY") ?? "",
        model: env("AI_CALL_FOLLOWUP_MODEL") || DEFAULT_MODEL,
        ...args,
      }),

    async sendSms({ contactId, message, fromNumber }): Promise<SendResult> {
      const r = await ghl(token, `/conversations/messages`, {
        method: "POST",
        body: JSON.stringify({ type: "SMS", contactId, message, fromNumber }),
      });
      if (r.ok) {
        const id = r.body?.messageId ?? r.body?.id ?? null;
        return { ok: true, messageId: typeof id === "string" ? id : null };
      }
      // No answer or a 5xx: GHL may have sent it. Never resend on its own.
      const unknown = r.status === null || r.status >= 500;
      return { ok: false, unknown, error: `ghl_${r.status ?? "transport"}` };
    },

    async addNote(contactId, body) {
      const r = await ghl(
        token,
        `/contacts/${encodeURIComponent(contactId)}/notes`,
        {
          method: "POST",
          body: JSON.stringify({ body }),
        },
      );
      return r.ok;
    },

    async insertFollowup(row) {
      const { data, error } = await db.from("ai_call_followups").insert(row)
        .select("id").single();
      if (error) {
        if ((error as any).code === "23505") return null;
        throw new Error(`insert_failed:${(error as any).code ?? "unknown"}`);
      }
      return { id: (data as any).id };
    },

    async updateFollowup(id, patch) {
      const { error } = await db.from("ai_call_followups").update(patch).eq(
        "id",
        id,
      );
      if (error) {
        console.error("[ai-call-followup] update failed", (error as any).code);
      }
    },

    async findByTokenHash(hash) {
      const { data, error } = await db
        .from("ai_call_followups")
        .select(
          "id,mode,ghl_contact_id,status,phone_kind,caller_first_name,suburb,summary,slots,booking_text,review_expires_at",
        )
        .eq("review_token_hash", hash)
        .maybeSingle();
      if (error) {
        throw new Error(`read_failed:${(error as any).code ?? "unknown"}`);
      }
      return (data as FollowupRow | null) ?? null;
    },

    async claimForSend(id) {
      const { data, error } = await db
        .from("ai_call_followups")
        .update({ status: "sending", updated_at: new Date().toISOString() })
        .eq("id", id)
        .eq("status", "pending_review")
        .select("id");
      if (error) return false;
      return Array.isArray(data) && data.length === 1;
    },
  };
}

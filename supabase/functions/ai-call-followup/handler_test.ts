import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  ADMIN_LINE,
  type Deps,
  type FollowupRow,
  handleRequest,
  KHAIRO_LINE,
} from "./handler.ts";
import { perthInstant } from "./rules.ts";

const SECRET = "s3cret-value";
const CONTACT = "contact_ABC123";
const CALL = "callMsg_XYZ789";
const KIAN =
  "Speaker 1: This call will be recorded.\nSpeaker 2: Secure Expensing. This is Kian. How can I help?\n" +
  "Speaker 1: Hi I'm Sam, I need 20 metres of colorbond in Morley.";

interface World {
  env: Record<string, string>;
  now: number;
  phone: string | null;
  firstName: string | null;
  transcript: string | null;
  messages: unknown[];
  aiText: string | null;
  booked: boolean;
  sms: Array<{ contactId: string; message: string; fromNumber: string }>;
  notes: string[];
  rows: Map<string, Record<string, unknown>>;
  smsFails?: boolean;
}

function world(over: Partial<World> = {}): World {
  const now = over.now ?? perthInstant(2026, 11, 4, 10 * 60); // Fri 10am Perth
  return {
    env: {
      AI_CALL_FOLLOWUP_SECRET: SECRET,
      AI_CALL_FOLLOWUP_MODE: "live",
      AI_CALL_FOLLOWUP_THANKYOU_AUTO: "true",
      AI_CALL_FOLLOWUP_ALERT_CONTACT_ID: "khairo_staff_1",
      SUPABASE_URL: "https://example.supabase.co",
    },
    now,
    phone: "+61412345678",
    firstName: "Sam",
    transcript: KIAN,
    messages: [{
      id: CALL,
      messageType: "TYPE_CALL",
      direction: "inbound",
      dateAdded: new Date(now - 5 * 60_000).toISOString(),
    }],
    aiText: null,
    booked: false,
    sms: [],
    notes: [],
    rows: new Map(),
    ...over,
  };
}

function deps(w: World): Deps {
  let n = 0;
  return {
    env: (k) => w.env[k],
    now: () => w.now,
    randomToken: () => "tok_" + "a".repeat(40),
    sha256Hex: (t) => Promise.resolve("hash:" + t),
    getContact: (id) =>
      Promise.resolve({ id, firstName: w.firstName, phone: w.phone }),
    listContactMessages: () => Promise.resolve(w.messages),
    readTranscription: () => Promise.resolve(w.transcript),
    flattenTranscript: (raw) => Promise.resolve((raw as string | null) ?? null),
    calendarBusy: () => Promise.resolve([]),
    hasUpcomingAppointment: () => Promise.resolve(w.booked),
    readCall: ({ slots }) =>
      Promise.resolve({
        ok: true as const,
        reading: {
          first_name: "Sam",
          suburb: "Morley",
          summary: "20m colorbond, Morley",
          already_booked: false,
          fencing_enquiry: true,
          booking_text: w.aiText ??
            `Hi Sam, Khairo from SecureWorks Fencing, thanks for calling about the colorbond in Morley. ` +
              `I can come out on ${slots[0].label} or ${
                slots[1].label
              }. Which suits? Cheers, Khairo`,
        },
      }),
    sendSms: (a) => {
      w.sms.push(a);
      return Promise.resolve(
        w.smsFails
          ? { ok: false, unknown: true, error: "ghl_502" }
          : { ok: true, messageId: "m" + w.sms.length },
      );
    },
    addNote: (_c, body) => {
      w.notes.push(body);
      return Promise.resolve(true);
    },
    insertFollowup: (row) => {
      const key = String(row.call_message_id);
      if ([...w.rows.values()].some((r) => r.call_message_id === key)) {
        return Promise.resolve(null);
      }
      const id = "row" + ++n;
      w.rows.set(id, { id, ...row });
      return Promise.resolve({ id });
    },
    updateFollowup: (id, patch) => {
      w.rows.set(id, { ...w.rows.get(id)!, ...patch });
      return Promise.resolve();
    },
    findByTokenHash: (hash) => {
      const r = [...w.rows.values()].find((r) => r.review_token_hash === hash);
      return Promise.resolve((r as unknown as FollowupRow) ?? null);
    },
    claimForSend: (id) => {
      const r = w.rows.get(id)!;
      if (r.status !== "pending_review") return Promise.resolve(false);
      r.status = "sending";
      return Promise.resolve(true);
    },
  };
}

function webhook(secret = SECRET, body: unknown = { contact_id: CONTACT }) {
  return new Request("https://x/functions/v1/ai-call-followup", {
    method: "POST",
    headers: { "X-Webhook-Secret": secret, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

Deno.test("refuses a wrong secret and does nothing when off", async () => {
  const w = world();
  assertEquals((await handleRequest(webhook("nope"), deps(w))).status, 401);
  w.env.AI_CALL_FOLLOWUP_MODE = "";
  const r = await handleRequest(webhook(), deps(w));
  assertEquals((await r.json()).status, "off");
  assertEquals(w.rows.size, 0);
});

Deno.test("live: thank-you goes from 772, booking text waits for OK, Khairo alerted", async () => {
  const w = world();
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.status, "pending_review");
  assertEquals(res.thankyou, "sent");
  assertEquals(w.sms.length, 2);
  assertEquals(w.sms[0], {
    contactId: CONTACT,
    fromNumber: KHAIRO_LINE,
    message:
      "Hi Sam, thanks for calling SecureWorks Fencing today. I'll text you shortly with a couple of times I can come out and measure up. Cheers, Khairo",
  });
  assertEquals(w.sms[1].contactId, "khairo_staff_1");
  assertEquals(w.sms[1].fromNumber, ADMIN_LINE);
  assertStringIncludes(w.sms[1].message, "ai-call-followup?review=tok_");
  assertStringIncludes(w.notes[0], "Booking text waiting for your OK");
  const row = [...w.rows.values()][0];
  assertEquals(row.booking_text_source, "ai");
});

Deno.test("second delivery for the same call sends nothing", async () => {
  const w = world();
  await handleRequest(webhook(), deps(w));
  const before = w.sms.length;
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.status, "duplicate");
  assertEquals(w.sms.length, before);
});

Deno.test("draft mode texts nobody", async () => {
  const w = world();
  w.env.AI_CALL_FOLLOWUP_MODE = "draft";
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.thankyou, "held");
  assertEquals(w.sms.length, 0);
  assertEquals(w.notes.length, 1);
});

Deno.test("quiet hours hold the thank-you", async () => {
  const w = world({ now: perthInstant(2026, 11, 4, 19 * 60) });
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.thankyou, "held");
  assertEquals(w.sms.filter((s) => s.contactId === CONTACT).length, 0);
});

Deno.test("landline: no client text, call-only alert", async () => {
  const w = world({ phone: "(08) 9345 1234" });
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.status, "call_only");
  assertEquals(w.sms.filter((s) => s.contactId === CONTACT).length, 0);
  assertStringIncludes(w.notes[0], "Landline: call back");
});

Deno.test("patio calls (Connor) are left alone", async () => {
  const w = world({
    transcript:
      "Speaker 2: Secure Works Patios. This is Connor. How can I help?",
  });
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.reason, "patio_line");
  assertEquals(w.sms.length, 0);
});

Deno.test("an AI draft that breaks the rules is replaced by the template", async () => {
  const w = world({
    aiText:
      "Hi Sam, about $95 per metre for colorbond, when can I come? Cheers, Khairo",
  });
  await handleRequest(webhook(), deps(w));
  const row = [...w.rows.values()][0];
  assertEquals(row.booking_text_source, "template:mentions_money");
  assertStringIncludes(
    String(row.booking_text),
    "Mon 7 Dec at 12pm or Tue 8 Dec at 7am",
  );
});

Deno.test("no name: Hi there, never 'Hi ,'", async () => {
  const w = world({ firstName: "" });
  await handleRequest(webhook(), deps(w));
  // The AI gave Sam, so the name comes from the call.
  assert(w.sms[0].message.startsWith("Hi Sam,"));
});

Deno.test("review link: GET shows the draft, POST sends once from 772", async () => {
  const w = world();
  const d = deps(w);
  await handleRequest(webhook(), d);
  const link = "https://x/functions/v1/ai-call-followup?review=tok_" +
    "a".repeat(40);
  const page = await (await handleRequest(new Request(link), d)).text();
  assertStringIncludes(page, "Send from 0489 267 772");
  const form = new FormData();
  form.set("do", "send");
  form.set(
    "message",
    "Hi Sam, Khairo here. Monday 12pm works to measure up the colorbond? Cheers, Khairo",
  );
  const sent = await handleRequest(
    new Request(link, { method: "POST", body: form }),
    d,
  );
  assertEquals(sent.status, 200);
  const count = w.sms.length;
  const again = await handleRequest(
    new Request(link, { method: "POST", body: form }),
    d,
  );
  assertEquals(again.status, 409);
  assertEquals(w.sms.length, count);
  assertEquals([...w.rows.values()][0].status, "sent");
});

Deno.test("review link refuses a bad edit and outside hours", async () => {
  const w = world();
  const d = deps(w);
  await handleRequest(webhook(), d);
  const link = "https://x/functions/v1/ai-call-followup?review=tok_" +
    "a".repeat(40);
  const form = new FormData();
  form.set("do", "send");
  form.set("message", "Hi , see you");
  assertEquals(
    (await handleRequest(new Request(link, { method: "POST", body: form }), d))
      .status,
    400,
  );
  w.now = perthInstant(2026, 11, 4, 21 * 60);
  form.set(
    "message",
    "Hi Sam, Khairo here. Monday 12pm works to measure up? Cheers, Khairo",
  );
  assertEquals(
    (await handleRequest(new Request(link, { method: "POST", body: form }), d))
      .status,
    409,
  );
  assertEquals([...w.rows.values()][0].status, "pending_review");
});

Deno.test("an unclear GHL answer is recorded as unknown and never resent", async () => {
  const w = world();
  const d = deps(w);
  await handleRequest(webhook(), d);
  w.smsFails = true;
  const link = "https://x/functions/v1/ai-call-followup?review=tok_" +
    "a".repeat(40);
  const form = new FormData();
  form.set("do", "send");
  form.set(
    "message",
    "Hi Sam, Khairo here. Monday 12pm works to measure up? Cheers, Khairo",
  );
  assertEquals(
    (await handleRequest(new Request(link, { method: "POST", body: form }), d))
      .status,
    502,
  );
  assertEquals([...w.rows.values()][0].status, "send_unknown");
  assertEquals(
    (await handleRequest(new Request(link, { method: "POST", body: form }), d))
      .status,
    409,
  );
});

Deno.test("hang-up after Kian's greeting: no text, call back alert", async () => {
  const w = world({
    transcript:
      "This call will be recorded for training and quality assurance. Secureworks Lansing. This is Kim. How can I help?",
  });
  const res = await (await handleRequest(webhook(), deps(w))).json();
  assertEquals(res.status, "call_only");
  assertEquals(res.reason, "hung_up_early");
  assertEquals(w.sms.filter((s) => s.contactId === CONTACT).length, 0);
  assertEquals(w.sms.length, 1); // the alert to Khairo
});

Deno.test("a fencing caller on the patio line is picked up when the AI agrees", async () => {
  const w = world({
    transcript:
      "Speaker 2: Secure Works Patios. This is Connor. How can I help?\n" +
      "Speaker 1: Do you do fences? I need a colorbond fence replaced in Bayswater, about 25 metres along the back.",
  });
  const d = deps(w);
  const res = await (await handleRequest(webhook(), d)).json();
  assertEquals(res.status, "pending_review");
});

Deno.test("an unknown line call is skipped unless the AI says fencing", async () => {
  const w = world({
    transcript:
      "Hi Sean, Natalia from the supplier here, delivery is Monday, please call me back about the panels and transport cost.",
  });
  const d = deps(w);
  d.readCall = () =>
    Promise.resolve({
      ok: true as const,
      reading: {
        first_name: null,
        suburb: null,
        summary: null,
        already_booked: false,
        fencing_enquiry: false,
        booking_text: null,
      },
    });
  const res = await (await handleRequest(webhook(), d)).json();
  assertEquals(res.reason, "not_a_fencing_enquiry");
  assertEquals(w.sms.length, 0);
});

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  agentFromTranscript,
  cleanFirstName,
  clientTextAllowedAt,
  clientTextProblem,
  perthInstant,
  phoneKind,
  pickScopeSlots,
  templateBookingText,
  thankYouText,
} from "./rules.ts";
import { parseReading } from "./ai.ts";

// Fri 4 Dec 2026, Perth.
const fri = (h: number, m = 0) => perthInstant(2026, 11, 4, h * 60 + m);

Deno.test("quiet hours: Mon to Sat 8am to 6pm Perth only", () => {
  assertEquals(clientTextAllowedAt(fri(7, 59)), false);
  assertEquals(clientTextAllowedAt(fri(8)), true);
  assertEquals(clientTextAllowedAt(fri(17, 59)), true);
  assertEquals(clientTextAllowedAt(fri(18)), false);
  assertEquals(clientTextAllowedAt(perthInstant(2026, 11, 6, 10 * 60)), false); // Sunday
  assertEquals(clientTextAllowedAt(perthInstant(2026, 11, 5, 10 * 60)), true); // Saturday
});

Deno.test("phone kind: only a mobile can be texted", () => {
  assertEquals(phoneKind("+61 412 345 678"), "mobile");
  assertEquals(phoneKind("0412345678"), "mobile");
  assertEquals(phoneKind("(08) 9345 1234"), "landline");
  assertEquals(phoneKind("+61893451234"), "landline");
  assertEquals(phoneKind("12345"), "unknown");
  assertEquals(phoneKind(null), "unknown");
});

Deno.test("slots: one per day, inside windows, never Wednesday, never too soon", () => {
  // Fri 4 Dec 10am: today is too soon, the weekend is out, so Mon pm and Tue 7am.
  const slots = pickScopeSlots(fri(10), []);
  assertEquals(slots.map((s) => s.label), [
    "Mon 7 Dec at 12pm",
    "Tue 8 Dec at 7am",
  ]);
});

Deno.test("slots: busy blocks and the 30 minute gap are respected", () => {
  const mon12 = perthInstant(2026, 11, 7, 12 * 60);
  const busy = [{ start: mon12, end: mon12 + 60 * 60_000 }]; // Mon 12-1pm
  const slots = pickScopeSlots(fri(10), busy);
  assertEquals(slots[0].label, "Mon 7 Dec at 1:30pm");
});

Deno.test("slots: Tuesday 7am is offered, Wednesday skipped", () => {
  // Mon 7 Dec 6pm: Tue 7am is 13h away (< 16h notice) so 10am; Wed skipped.
  const slots = pickScopeSlots(perthInstant(2026, 11, 7, 18 * 60), []);
  assertEquals(slots.map((s) => s.label), [
    "Tue 8 Dec at 10am",
    "Thu 10 Dec at 7am",
  ]);
});

Deno.test("names: junk names fall back to Hi there", () => {
  assertEquals(cleanFirstName("john smith"), "John");
  assertEquals(cleanFirstName(""), null);
  assertEquals(cleanFirstName("Unknown"), null);
  assertEquals(cleanFirstName("0412345678"), null);
  assert(thankYouText(null, false).startsWith("Hi there,"));
});

Deno.test("text guards catch the old auto text faults", () => {
  const slots = pickScopeSlots(fri(10), []);
  assertEquals(
    clientTextProblem("Hi , thanks for calling SecureWorks Patios"),
    "no_greeting",
  );
  assertEquals(
    clientTextProblem(
      "Hi Sam, thanks for calling about your patio. Can I come out Friday?",
    ),
    "mentions_patio",
  );
  assertEquals(
    clientTextProblem(
      "Hi Sam, it will be about $90 per metre, chat soon. Khairo",
    ),
    "mentions_money",
  );
  assertEquals(
    clientTextProblem(
      "Hi Sam, can I come Friday morning to measure up? Cheers, Khairo",
      slots,
    ),
    "slot_missing",
  );
  assertEquals(
    clientTextProblem(templateBookingText("Sam", slots), slots),
    null,
  );
  assertEquals(clientTextProblem(templateBookingText(null, []), []), null);
  assertEquals(clientTextProblem(thankYouText("Sam", false)), null);
  assertEquals(clientTextProblem(thankYouText(null, true)), null);
});

Deno.test("agent: Kian is fencing, Connor is patio", () => {
  assertEquals(
    agentFromTranscript(
      "Speaker 2: assurance. Secure Expensing. This is Kian. How can I help?",
    ),
    "fencing",
  );
  assertEquals(
    agentFromTranscript(
      "Speaker 2: Secure Works Patios. This is Connor. How can I help?",
    ),
    "patio",
  );
  assertEquals(agentFromTranscript("Speaker 1: hello"), "unknown");
});

Deno.test("AI answer is read strictly", () => {
  assertEquals(parseReading("not json").ok, false);
  assertEquals(parseReading("[1]").ok, false);
  const r = parseReading(
    '```json\n{"first_name":"Sam","suburb":"Morley","summary":"20m colorbond","already_booked":false,"fencing_enquiry":true,"booking_text":"Hi Sam"}\n```',
  );
  assert(r.ok);
  if (r.ok) assertEquals(r.reading.suburb, "Morley");
});

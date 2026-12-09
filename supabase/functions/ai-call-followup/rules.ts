// Pure rules for the AI receptionist follow-up: quiet hours, phone kind, the
// scope booking windows, the two offered times, and the text guards.
// No I/O and no clock: every function takes "now" as an argument.

const PERTH_OFFSET_MS = 8 * 3_600_000; // Perth has no daylight saving.
const MINUTE = 60_000;
const DAY = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Perth wall-clock parts of an instant. */
export function perthParts(ms: number) {
  const d = new Date(ms + PERTH_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

/** The instant of a Perth wall-clock time. */
export function perthInstant(
  year: number,
  month: number,
  day: number,
  minutes: number,
): number {
  return Date.UTC(year, month, day, 0, minutes) - PERTH_OFFSET_MS;
}

/**
 * Client texts only Monday to Saturday, 8am to 6pm Perth (the PA bot's rule:
 * nothing before 8am, after 6pm or on Sundays).
 */
export function clientTextAllowedAt(ms: number): boolean {
  const p = perthParts(ms);
  if (p.weekday === 0) return false;
  return p.minutes >= 8 * 60 && p.minutes < 18 * 60;
}

export type PhoneKind = "mobile" | "landline" | "unknown";

/** E.164 for an Australian number, or null. */
export function normaliseAuPhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("0")) digits = "61" + digits.slice(1);
  if (!/^61\d{9}$/.test(digits)) return null;
  return "+" + digits;
}

/** Only an Australian mobile (+614...) can take a text. A landline is call only. */
export function phoneKind(raw: unknown): PhoneKind {
  const e164 = normaliseAuPhone(raw);
  if (!e164) return "unknown";
  if (/^\+614\d{8}$/.test(e164)) return "mobile";
  if (/^\+61[2378]\d{8}$/.test(e164)) return "landline";
  return "unknown";
}

/**
 * Khairo's scope booking windows (from the KHAIRO PA bot): Monday afternoon,
 * Tuesday and Thursday 7 to 5, Friday 12 to 4. Wednesday is only offered when
 * it is the client's only day, so it is never offered first.
 * Minutes from Perth midnight, [start, end).
 */
export const SCOPE_WINDOWS: Readonly<
  Record<number, readonly [number, number]>
> = {
  1: [12 * 60, 17 * 60],
  2: [7 * 60, 17 * 60],
  4: [7 * 60, 17 * 60],
  5: [12 * 60, 16 * 60],
};

/** A scope visit is about 30 minutes, with about 30 minutes between scopes. */
export const VISIT_MINUTES = 30;
export const GAP_MINUTES = 30;
/** Offer nothing sooner than this, so Khairo can still say yes before the time. */
export const MIN_NOTICE_MINUTES = 16 * 60;
export const LOOKAHEAD_DAYS = 10;
/** Candidate start times sit on the half hour. */
const STEP_MINUTES = 30;

export interface Busy {
  start: number;
  end: number;
}

export interface Slot {
  start_iso: string;
  label: string;
}

export function slotLabel(ms: number): string {
  const p = perthParts(ms);
  const h24 = Math.floor(p.minutes / 60);
  const m = p.minutes % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const time = `${h12}${m ? ":" + String(m).padStart(2, "0") : ""}${
    h24 < 12 ? "am" : "pm"
  }`;
  return `${WEEKDAYS[p.weekday]} ${p.day} ${MONTHS[p.month]} at ${time}`;
}

/**
 * The two times to offer: the earliest free time on each of the first two
 * days that have one. A time is free when the visit plus the gap either side
 * misses every busy block. Calendar read only; travel between suburbs is
 * left to Khairo's review.
 */
export function pickScopeSlots(
  nowMs: number,
  busy: readonly Busy[],
  count = 2,
): Slot[] {
  const out: Slot[] = [];
  const earliest = nowMs + MIN_NOTICE_MINUTES * MINUTE;
  const today = perthParts(nowMs);
  for (let i = 0; i <= LOOKAHEAD_DAYS && out.length < count; i++) {
    const midnight = perthInstant(today.year, today.month, today.day, 0) +
      i * DAY;
    const dp = perthParts(midnight);
    const window = SCOPE_WINDOWS[dp.weekday];
    if (!window) continue;
    for (let m = window[0]; m + VISIT_MINUTES <= window[1]; m += STEP_MINUTES) {
      const start = midnight + m * MINUTE;
      if (start < earliest) continue;
      const end = start + VISIT_MINUTES * MINUTE;
      const clash = busy.some((b) =>
        b.start < end + GAP_MINUTES * MINUTE &&
        b.end > start - GAP_MINUTES * MINUTE
      );
      if (clash) continue;
      out.push({
        start_iso: new Date(start).toISOString(),
        label: slotLabel(start),
      });
      break; // one per day
    }
  }
  return out;
}

const NOT_A_NAME =
  /^(unknown|n\/?a|none|customer|client|caller|test|voice ?ai|new lead)$/i;

/** A first name fit to put after "Hi", or null. */
export function cleanFirstName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const first = raw.trim().split(/\s+/)[0] ?? "";
  if (!/^[A-Za-z][A-Za-z'-]{0,19}$/.test(first)) return null;
  if (NOT_A_NAME.test(first)) return null;
  return first[0].toUpperCase() + first.slice(1).toLowerCase();
}

export function greeting(name: string | null): string {
  return name ? `Hi ${name}` : "Hi there";
}

/** The thank-you text. Fixed wording, so it can go out without review. */
export function thankYouText(
  name: string | null,
  alreadyBooked: boolean,
): string {
  if (alreadyBooked) {
    return `${greeting(name)}, thanks for calling SecureWorks Fencing today. ` +
      `If anything changes before your site visit, just text me here. Cheers, Khairo`;
  }
  return `${greeting(name)}, thanks for calling SecureWorks Fencing today. ` +
    `I'll text you shortly with a couple of times I can come out and measure up. Cheers, Khairo`;
}

/** The booking text used when the AI draft is missing or fails the guards. */
export function templateBookingText(
  name: string | null,
  slots: readonly Slot[],
): string {
  const hi = greeting(name);
  if (slots.length >= 2) {
    return `${hi}, Khairo from SecureWorks Fencing. Thanks for calling about your fence. ` +
      `I can come out to measure up and quote on ${slots[0].label} or ${
        slots[1].label
      }. ` +
      `Do either of those suit you? Cheers, Khairo`;
  }
  if (slots.length === 1) {
    return `${hi}, Khairo from SecureWorks Fencing. Thanks for calling about your fence. ` +
      `I can come out to measure up and quote on ${slots[0].label}. ` +
      `Does that suit, or is there a better day for you? Cheers, Khairo`;
  }
  return `${hi}, Khairo from SecureWorks Fencing. Thanks for calling about your fence. ` +
    `What days suit you for me to come out and measure up? Cheers, Khairo`;
}

export const MAX_TEXT_CHARS = 420;

/**
 * Why a client text must not go out, or null when it may. Applied to the AI
 * draft, and again to whatever is sent from the review page.
 */
export function clientTextProblem(
  text: unknown,
  slots: readonly Slot[] = [],
): string | null {
  if (typeof text !== "string") return "missing";
  const t = text.trim();
  if (t.length < 30) return "too_short";
  if (t.length > MAX_TEXT_CHARS) return "too_long";
  if (!/^Hi [A-Za-z]/.test(t)) return "no_greeting";
  if (/^Hi\s*,/.test(t) || /\{|\}|\[|\]/.test(t)) return "placeholder";
  if (/patio/i.test(t)) return "mentions_patio";
  if (/\$|\bprice\b|\bcost\b|per metre/i.test(t)) return "mentions_money";
  if (/https?:\/\//i.test(t)) return "has_link";
  if (/—|–/.test(t)) return "dash";
  for (const s of slots) {
    if (!t.includes(s.label)) return "slot_missing";
  }
  return null;
}

/** Voice AI agent heard in the transcript: Kian on fencing, Connor on patios. */
export function agentFromTranscript(
  text: string,
): "fencing" | "patio" | "unknown" {
  const head = text.slice(0, 600);
  if (/\bconnor\b|secure ?works patios/i.test(head)) return "patio";
  // Transcription spells Kian many ways: Kean, Keean, Kim; "Secure Expensing"
  // and "Secureworks Lansing" are "SecureWorks Fencing" misheard.
  if (
    /this is (kian|keean|kean|keegan|kim)\b|secure ?works (fencing|lansing)|secure expensing/i
      .test(head)
  ) {
    return "fencing";
  }
  return "unknown";
}

/** Words in the transcript. A call under this many is a hang-up after the greeting. */
export const HANG_UP_MAX_WORDS = 30;

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** The caller mentions fencing, greetings aside (a fencing lead on the patio line). */
export function mentionsFencing(text: string): boolean {
  const withoutGreetings = text.replace(
    /secure ?works? ?(fencing|patios)|secure expensing/gi,
    "",
  );
  return /fenc|colou?r ?bo?u?nd/i.test(withoutGreetings);
}

/** Constant-time string comparison (length is not secret). */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** A GHL id: letters, digits, dash and underscore only. */
export function safeId(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(raw.trim())
    ? raw.trim()
    : null;
}

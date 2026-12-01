// deno-lint-ignore-file no-explicit-any
// Dispatch v2 (slices 5 and 6): the rules for supplier order emails, with no
// database and no outside call, so every rule here is tested on its own.
// Contract: docs/dispatch-v2-emails-contract.md. The actions that use these
// rules: dispatch_v2_store.ts.
//
// The email is the wiki template
// (secureworks-wiki/harness/ops/skills/secureworks-material-ordering/
// references/material-order-template.md), exactly:
//
//   Hi Team, could we please order the following for delivery:
//
//   Date: 4 November 2026
//   Address: 12 Example Street, Clarkson
//   Contact: 0400 000 000 (Jeremy)
//
//   Materials Needed:
//
//   1. 14 x 1800H standard width panels with 2400H posts
//   Profile: Neetascreen
//   Colour: Monument
//
//   2. 4 x bags of quickset
//
//   3. Fixings, Post Caps and Screws as necessary
//
//
//   Please confirm when you can, thank you.
//
// Subject "Material Order Ref SWF-xxxxx". No sign-off, no PO number, no
// prices, no internal notes. The job number is in the subject only.
//
// Delivery or pickup (Shaun, 29 Oct 2026: a Lysaght reply "you can collect on
// 02/11" was suggested as a delivery). A pickup order opens "...order the
// following for pickup:" and has no Address line. There is no column for it:
// the email's own opening line is the record (dispatchV2FulfilmentOf), so an
// email edited by hand to say pickup counts as a pickup too.
//
// Pickup never carries the client's phone (Tweak 6, Shaun 5 Nov 2026): the
// phone is for a driver on site, and nobody delivers a pickup. Shaun, 13 Nov
// 2026: a pickup does name the client, as "Contact: (First name)" under the
// Date line. A job with no client name leaves the line out, and a pickup is
// never stopped for a missing contact. A delivery keeps its full Contact
// line, and an empty one still stops the send.
//
// An order that is just a photo (Tweak 5, Shaun 5 Nov 2026): a box with a
// photo and no material line can make its email. Under "Materials Needed:"
// it says one sentence instead of numbered lines:
//
//   Materials Needed:
//
//   Please see attached for materials needed.
//
// The heading stays, because Tweak 2 reads it on orders sent from Outlook.
// The fencing standing lines are NOT added to a photo-only order. With
// photos AND real lines, the numbered lines come as usual, then
// "Please also see attached." under them.
import { goesOnSupplierCopy } from "../_shared/quote_options/supplier_copy_rule.ts";

// Every supplier order email goes out from this mailbox, through Outlook.
export const DISPATCH_V2_FROM_MAILBOX = "admin@secureworkswa.com.au";
// A test send goes only here.
export const DISPATCH_V2_TEST_TO = "admin@secureworkswa.com.au";

// The team mailbox copied on every order, by job type (Shaun, 23 Oct 2026).
// Decking is not decided: it is treated like patio until Shaun says
// otherwise, and the answer says so (team_cc_open).
const TEAM_CC: Record<string, string> = {
  fencing: "fencing@secureworkswa.com.au",
  patio: "patios@secureworkswa.com.au",
  repair: "ses@secureworkswa.com.au",
  decking: "patios@secureworkswa.com.au",
};

export type DispatchV2TeamCc = {
  email: string | null;
  // Set when the rule for this job type is not decided yet.
  open_question: string | null;
};

export function dispatchV2TeamCc(workType: unknown): DispatchV2TeamCc {
  const type = String(workType ?? "");
  const email = TEAM_CC[type] ?? null;
  if (type === "decking") {
    return {
      email,
      open_question:
        "Decking orders copy patios@ for now. Shaun has not decided the decking team mailbox.",
    };
  }
  if (!email) {
    return {
      email: null,
      open_question:
        `No team mailbox is set for ${
          type || "this"
        } jobs. Add one to CC by hand if needed.`,
    };
  }
  return { email, open_question: null };
}

// The two fencing standing lines, last on the main supplier's email only.
export const DISPATCH_V2_STANDING_LINES = [
  "4 x bags of quickset",
  "Fixings, Post Caps and Screws as necessary",
] as const;

export function dispatchV2StandingLinesApply(
  workType: unknown,
  isMainSupplier: boolean,
): boolean {
  return workType === "fencing" && isMainSupplier === true;
}

// The photo sentences (Tweak 5). Exact wording approved by Shaun, 5 Nov 2026.
// A photo-only order says the first one instead of numbered lines; an order
// with lines and photos says the second one under its numbered lines.
export const DISPATCH_V2_PHOTO_ONLY_TEXT =
  "Please see attached for materials needed.";
export const DISPATCH_V2_ALSO_ATTACHED_TEXT = "Please also see attached.";

// ── The main supplier ───────────────────────────────────────────────────────

// A box holds the panels when one of its lines names panels or sheets of
// fencing (the template's own panel line, or the scope's "Colorbond fence
// sheets").
const PANEL_RE = /\bpanels?\b|\bfence sheets?\b|\binfill sheets?\b/i;

export function dispatchV2LineIsPanel(line: any): boolean {
  return PANEL_RE.test(String(line?.description ?? ""));
}

// The job's main supplier: the ticked box if there is one, else the first box
// (by position) holding the panels, else the first box. Null with no box.
export function dispatchV2MainSupplierId(
  boxes: { supplier_id: string; position?: number; is_main_supplier?: boolean }[],
  lines: any[],
): string | null {
  const ordered = [...(Array.isArray(boxes) ? boxes : [])].sort((a, b) =>
    (Number(a.position) || 0) - (Number(b.position) || 0)
  );
  if (ordered.length === 0) return null;
  const ticked = ordered.find((box) => box.is_main_supplier === true);
  if (ticked) return String(ticked.supplier_id);
  const withPanels = ordered.find((box) =>
    (Array.isArray(lines) ? lines : []).some((line) =>
      String(line?.supplier_id ?? "") === String(box.supplier_id) &&
      dispatchV2LineIsPanel(line)
    )
  );
  return String((withPanels ?? ordered[0]).supplier_id);
}

// ── Text pieces ─────────────────────────────────────────────────────────────

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// "2026-11-04" -> "4 November 2026". Anything that is not a real calendar
// date answers null.
export function dispatchV2DeliveryDateText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

export function isDispatchV2Date(value: unknown): value is string {
  return dispatchV2DeliveryDateText(value) !== null;
}

// The site address as stored, with the suburb added when the address does not
// already name it.
export function dispatchV2AddressText(job: any): string {
  const address = cleanLine(job?.site_address);
  const suburb = cleanLine(job?.site_suburb);
  if (!address) return suburb;
  if (!suburb || address.toLowerCase().includes(suburb.toLowerCase())) {
    return address;
  }
  return `${address}, ${suburb}`;
}

// "phone (First name)", as the template asks. Either part may be missing.
export function dispatchV2ContactText(job: any): string {
  const phone = cleanLine(job?.client_phone);
  const firstName = clientFirstName(job);
  if (phone && firstName) return `${phone} (${firstName})`;
  return phone || (firstName ? `(${firstName})` : "");
}

// A pickup's Contact line: "(First name)" only, never the client's phone
// (Tweak 6, 5 Nov 2026). Shaun, 13 Nov 2026: a pickup email still names the
// client under the Date line, so the supplier can match the order to the job.
// "" when the job has no client name (the line is then left out).
export function dispatchV2PickupContactText(job: any): string {
  const firstName = clientFirstName(job);
  return firstName ? `(${firstName})` : "";
}

function clientFirstName(job: any): string {
  return cleanLine(job?.client_name).split(" ")[0] || "";
}

function cleanLine(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim();
}

// No long dashes in supplier copy (the house rule): a long dash becomes a
// comma, as the scope suggestion already does.
export function dispatchV2NoLongDashes(text: string): string {
  return text.replace(/\s*[—–]\s*/g, ", ");
}

function formatQuantity(quantity: number): string {
  return String(Math.round(quantity * 1000) / 1000);
}

// One numbered item's text, without its number: the first line is
// "qty unit x description" (or the description alone with no quantity), then
// the detail, Profile and Colour lines when set.
export function dispatchV2LineText(line: any): string {
  const description = cleanLine(line?.description);
  const quantity = typeof line?.quantity === "number" &&
      Number.isFinite(line.quantity)
    ? line.quantity
    : null;
  // A fence scope line keeps Shaun's wording ("9 x 1800H ... panels"): its unit is written on the line for the
  // record (finish line B3: the sealed line's unit), never printed on the order.
  const unit = line?.source_kind === "fence_scope_revision" ? "" : cleanLine(line?.unit);
  const head = quantity === null
    ? description
    : `${formatQuantity(quantity)}${unit ? ` ${unit}` : ""} x ${description}`;
  const extra: string[] = [];
  const detail = typeof line?.detail === "string" ? line.detail : "";
  for (const part of detail.split(/\r?\n/)) {
    const text = cleanLine(part);
    if (text) extra.push(text);
  }
  const profile = cleanLine(line?.profile);
  const colour = cleanLine(line?.colour);
  if (profile) extra.push(`Profile: ${profile}`);
  if (colour) extra.push(`Colour: ${colour}`);
  return dispatchV2NoLongDashes([head, ...extra].join("\n"));
}

export function dispatchV2Subject(jobNumber: unknown): string {
  const number = cleanLine(jobNumber);
  return number ? `Material Order Ref ${number}` : "Material Order Ref";
}

// P2-10.4: the order email can ask the supplier to put our job number on their
// invoice, so their bill can be matched to the job. Behind the switch
// dispatch_order_quote_ref_line_v1, seeded off: a supplier reads these words,
// so the owner approves them before it is turned on.
export const DISPATCH_ORDER_QUOTE_REF_FLAG = "dispatch_order_quote_ref_line_v1";

/** "Please quote this reference on your invoice: <job number>", or "" when
 * the job has no number (the line is then left out). */
export function dispatchV2QuoteRefLine(jobNumber: unknown): string {
  const number = cleanLine(jobNumber);
  return number
    ? dispatchV2NoLongDashes(`Please quote this reference on your invoice: ${number}`)
    : "";
}

// ── Delivery or pickup ──────────────────────────────────────────────────────

export type DispatchV2Fulfilment = "delivery" | "pickup";

// Words that mean the supplier's yard, not our site: pickup, pick up,
// pick-up, collect, collection.
const PICKUP_WORDS_RE = /\bpick[\s-]?up\b|\bcollect(ion|ed|ing)?\b/i;

/** Whether some text talks about a pickup (pickup / pick up / collect). */
export function dispatchV2MentionsPickup(value: unknown): boolean {
  return PICKUP_WORDS_RE.test(String(value ?? ""));
}

/** Delivery or pickup, read from an order email's opening line (the first
 * line with words on it). Pickup when that line says pickup, pick up,
 * pick-up, collect or collection; otherwise delivery. */
export function dispatchV2FulfilmentOf(bodyText: unknown): DispatchV2Fulfilment {
  const first = String(bodyText ?? "").split(/\r?\n/).find((line) =>
    line.trim() !== ""
  ) ?? "";
  return dispatchV2MentionsPickup(first) ? "pickup" : "delivery";
}

/** A fulfilment from a request body: "delivery", "pickup", or null when
 * not given. Anything else is undefined (the caller refuses it). */
export function dispatchV2FulfilmentParam(
  value: unknown,
): DispatchV2Fulfilment | null | undefined {
  if (value === undefined || value === null) return null;
  if (value === "delivery" || value === "pickup") return value;
  return undefined;
}

// ── ASAP or Pick a date ─────────────────────────────────────────────────────

// Every supplier box has a date choice (contract section 3c, rule 10). ASAP:
// the email's Date line says "Date: ASAP" and the send is allowed. Pick a
// date: the Date line carries the day, and an empty one stops the send.
export type DispatchV2DateMode = "asap" | "date";

export const DISPATCH_V2_ASAP_DATE_TEXT = "ASAP";

/** A date mode from a request body: "asap", "date", or null when not given.
 * Anything else is undefined (the caller refuses it). */
export function dispatchV2DateModeParam(
  value: unknown,
): DispatchV2DateMode | null | undefined {
  if (value === undefined || value === null) return null;
  if (value === "asap" || value === "date") return value;
  return undefined;
}

/** ASAP or Pick a date, read from an order email's Date line, exactly as
 * pickup is read from its opening line: "Date: ASAP" (any case) is asap,
 * anything else (a day, an empty line, no Date line) is date. A hand edit of
 * the line changes what Dispatch thinks. */
export function dispatchV2DateModeOf(bodyText: unknown): DispatchV2DateMode {
  const match = String(bodyText ?? "").match(/^Date:[ \t]*(.*?)[ \t\r]*$/im);
  return match && match[1].toUpperCase() === DISPATCH_V2_ASAP_DATE_TEXT
    ? "asap"
    : "date";
}

// ── The body ────────────────────────────────────────────────────────────────

export type DispatchV2BuiltLine = {
  line_id: string | null;
  updated_at: string | null;
  text: string;
  standing: boolean;
};

export type DispatchV2Built = {
  subject: string;
  body_text: string;
  lines: DispatchV2BuiltLine[];
  standing_lines_included: boolean;
  // True when the order is just photos: no material line, at least one
  // photo, and "Please see attached for materials needed." in the body.
  photo_only: boolean;
  // Which of Date / Address / Contact came out empty. A send is refused while
  // any is still empty in the body. A pickup has no Address line and its
  // Contact line is only there when the client has a name, so neither can be
  // missing on a pickup.
  missing: ("date" | "address" | "contact")[];
};

export function dispatchV2BuildEmail(input: {
  job: any;
  workType: string;
  isMainSupplier: boolean;
  lines: any[];
  deliveryDate: string | null;
  // Default delivery. A pickup has no Address line, and its Contact line is
  // "(First name)" only.
  fulfilment?: DispatchV2Fulfilment | null;
  // Default "date". ASAP writes "Date: ASAP" and ignores deliveryDate.
  dateMode?: DispatchV2DateMode | null;
  // How many photos go with the email (default none). With photos and no
  // line, the order is photo-only; with both, the lines say
  // "Please also see attached." under them.
  photoCount?: number | null;
  // P2-10.4: true adds "Please quote this reference on your invoice: <job
  // number>" as the body's last line (Shaun's signature, the sign-off, is
  // added after the body by send-outlook-email). The caller passes true only
  // while dispatch_order_quote_ref_line_v1 is on. False or left out: the body
  // is exactly what it was before.
  quoteRefLine?: boolean | null;
  // Optional Delivery Plan block (on-site contact + drop zone / access / ATL).
  // Left unset or empty: the email body is unchanged.
  deliveryPlan?: { contactLine?: string | null; dropLines?: string[] } | null;
}): DispatchV2Built {
  const pickup = input.fulfilment === "pickup";
  const dateText = input.dateMode === "asap"
    ? DISPATCH_V2_ASAP_DATE_TEXT
    : dispatchV2DeliveryDateText(input.deliveryDate) ?? "";
  const address = pickup ? "" : dispatchV2AddressText(input.job);
  // Tweak 6: a pickup leaves the client's phone out. Shaun, 13 Nov 2026: it
  // keeps "Contact: (First name)" under the Date line.
  // On delivery orders, prefer the Delivery Plan's On-Site Contact so drivers
  // always get the right on-site mobile (never an insurer's 1300 number).
  const contact = pickup
    ? dispatchV2PickupContactText(input.job)
    : (input.deliveryPlan?.contactLine?.trim() || dispatchV2ContactText(input.job));
  const dropLines = !pickup && Array.isArray(input.deliveryPlan?.dropLines)
    ? input.deliveryPlan!.dropLines.filter((l) => typeof l === "string" && l.trim().length > 0)
    : [];
  const photos = Math.max(0, Math.floor(Number(input.photoCount) || 0));
  // A line with no words on it (an empty row) is not a line.
  const built: DispatchV2BuiltLine[] = (input.lines || []).map((line) => ({
    line_id: line?.id ? String(line.id) : null,
    updated_at: line?.updated_at ? String(line.updated_at) : null,
    text: dispatchV2LineText(line),
    standing: false,
  })).filter((line) => line.text);
  const photoOnly = built.length === 0 && photos > 0;
  // The standing lines go only on an order that has real lines: a
  // photo-only order says only the photo sentence (Shaun, 5 Nov 2026).
  const standing = !photoOnly && dispatchV2StandingLinesApply(
    input.workType,
    input.isMainSupplier,
  );
  if (standing) {
    for (const text of DISPATCH_V2_STANDING_LINES) {
      built.push({ line_id: null, updated_at: null, text, standing: true });
    }
  }
  const numbered = built.map((line, index) => `${index + 1}. ${line.text}`);
  // What goes under "Materials Needed:".
  const materials = photoOnly
    ? [DISPATCH_V2_PHOTO_ONLY_TEXT]
    : photos > 0
    ? [numbered.join("\n\n"), "", DISPATCH_V2_ALSO_ATTACHED_TEXT]
    : [numbered.join("\n\n")];
  const body: string[] = [
    `Hi Team, could we please order the following for ${
      pickup ? "pickup" : "delivery"
    }:`,
    "",
    `Date: ${dateText}`.trimEnd(),
    ...(pickup ? [] : [`Address: ${address}`.trimEnd()]),
    // A pickup with no client name leaves its Contact line out (a pickup
    // never waits on a contact); a delivery always has the line.
    ...(pickup && !contact ? [] : [`Contact: ${contact}`.trimEnd()]),
    ...dropLines,
    "",
    "Materials Needed:",
    "",
    ...materials,
    "",
    "",
    "Please confirm when you can, thank you.",
  ];
  const quoteRef = input.quoteRefLine === true
    ? dispatchV2QuoteRefLine(input.job?.job_number)
    : "";
  if (quoteRef) body.push("", quoteRef);
  const bodyText = body.join("\n");
  const missing: DispatchV2Built["missing"] = [];
  if (!dateText) missing.push("date");
  if (!pickup && !address) missing.push("address");
  if (!pickup && !contact) missing.push("contact");
  return {
    subject: dispatchV2Subject(input.job?.job_number),
    body_text: bodyText,
    lines: built,
    standing_lines_included: standing,
    photo_only: photoOnly,
    missing,
  };
}

// Can a held email be sent as far as its contents go? It needs at least one
// material line or one photo. A photo-only email whose photos were all taken
// off says "see attached" with nothing attached, so it is refused
// (nothing_to_order) until a photo is put back or the email is made again.
export function dispatchV2EmailHasSomethingToOrder(email: any): boolean {
  const lines = Array.isArray(email?.order_lines) ? email.order_lines : [];
  const photos = Array.isArray(email?.photo_ids) ? email.photo_ids : [];
  return lines.length > 0 || photos.length > 0;
}

// Which of the Date / Address / Contact lines are still empty in a body as
// it will be sent (after any edit by hand). A line that was removed by hand
// counts as filled: the person chose to leave it out.
export function dispatchV2EmptyDetailLines(bodyText: string): string[] {
  const empty: string[] = [];
  for (const label of ["Date", "Address", "Contact"]) {
    const re = new RegExp(`^${label}:[ \\t]*$`, "m");
    if (re.test(bodyText)) empty.push(label.toLowerCase());
  }
  return empty;
}

// The plain-text body as the HTML Outlook sends: every character escaped,
// every line break kept. Nothing is added here: send-outlook-email appends
// Shaun's signature (signature "shaun", see DispatchV2OutlookPayload).
export function dispatchV2BodyHtml(bodyText: string): string {
  const escaped = String(bodyText)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  return `<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt">${
    escaped.replace(/\r?\n/g, "<br>")
  }</div>`;
}

// A test copy: the same email, clearly marked, to admin@ only. The real To
// and CC are written at the top so the test shows where the order would go.
export function dispatchV2TestEmail(input: {
  subject: string;
  bodyText: string;
  to: string[];
  cc: string[];
}): { subject: string; body_text: string } {
  const header = [
    "TEST ONLY. This copy went only to admin@secureworkswa.com.au. Nothing was sent to the supplier.",
    `The real email goes to: ${input.to.join(", ") || "(no To address)"}`,
    `CC: ${input.cc.join(", ") || "(none)"}`,
    "",
    "----------",
    "",
  ].join("\n");
  return {
    subject: `TEST ONLY: ${input.subject}`,
    body_text: `${header}${input.bodyText}`,
  };
}

// ── Addresses ───────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

export function isDispatchV2Email(value: unknown): value is string {
  return typeof value === "string" && EMAIL_RE.test(value.trim());
}

// A list of addresses from the screen: an array of strings, each trimmed and
// lower-cased, repeats dropped. Anything that is not an address is refused,
// never silently dropped.
export function cleanDispatchV2EmailList(
  value: unknown,
  field: string,
  { min, max }: { min: number; max: number },
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be a list of email addresses` };
  }
  const out: string[] = [];
  for (const item of value) {
    if (!isDispatchV2Email(item)) {
      return {
        ok: false,
        error: `${field} has something that is not an email address: ${
          String(item).slice(0, 80)
        }`,
      };
    }
    const email = item.trim().toLowerCase();
    if (!out.includes(email)) out.push(email);
  }
  if (out.length < min || out.length > max) {
    return {
      ok: false,
      error: min > 0
        ? `${field} needs ${min} to ${max} addresses`
        : `${field} takes at most ${max} addresses`,
    };
  }
  return { ok: true, value: out };
}

// The CC a held email starts with: the supplier's own CC, then the team
// mailbox, repeats dropped, never an address already in To.
export function dispatchV2DefaultCc(
  supplierCc: string[],
  teamCc: string | null,
  to: string[],
): string[] {
  const out: string[] = [];
  for (const email of [...(supplierCc || []), ...(teamCc ? [teamCc] : [])]) {
    const clean = String(email).trim().toLowerCase();
    if (clean && !to.includes(clean) && !out.includes(clean)) out.push(clean);
  }
  return out;
}

// ── The scope suggestion for the draft list ─────────────────────────────────

// What never goes on supplier copy (the template's exclusions): calculated
// concrete, tek screws, removal, labour, delivery fees. One rule, shared with
// the quote option checks (supplier_copy_rule.ts).
export function dispatchV2SuggestionAllowed(description: unknown): boolean {
  return goesOnSupplierCopy(description);
}

// The draft list can be filled from the scope on a fencing or patio job that
// has no line yet.
export function dispatchV2CanSuggest(
  workType: unknown,
  lineCount: number,
): boolean {
  return (workType === "fencing" || workType === "patio") && lineCount === 0;
}

// ── Photos ──────────────────────────────────────────────────────────────────

// Under Outlook's 3 MB per attachment, with room to spare. The same limit
// holds for a file (PDF, Excel, CSV, Word) since 16 Nov 2026.
export const DISPATCH_V2_PHOTO_MAX_BYTES = 3_000_000;
// Photos and files together on one order email (Shaun, 16 Nov 2026: up to
// 10; it was 3 photos before files could be added).
export const DISPATCH_V2_PHOTOS_PER_EMAIL_MAX = 10;
// Photos and files together on one job (40 from 16 Nov 2026; it was 20).
export const DISPATCH_V2_PHOTOS_PER_JOB_MAX = 40;
// All attachments on one order email together. send-outlook-email refuses a
// message over 35 MB once base64 encoded (base64 adds a third), so 20 MB of
// files stays well inside it with the body and signature.
export const DISPATCH_V2_EMAIL_ATTACHMENT_MAX_BYTES = 20_000_000;
export const DISPATCH_V2_PHOTO_BUCKET = "dispatch-material-photos";
export const DISPATCH_V2_PHOTO_LINK_SECONDS = 600;

export type DispatchV2PhotoCheck =
  | { ok: true; bytes: Uint8Array; contentType: string; extension: string }
  | { ok: false; code: string; error: string; size_bytes?: number };

// The photo the screen sends: base64 bytes of a JPEG, PNG or WebP under
// 3,000,000 bytes. The kind is read from the bytes themselves, not the name.
// A bigger photo is refused with its size: the screen shrinks photos before
// upload, so a refusal here means the shrink did not run.
export function dispatchV2CheckPhoto(base64: unknown): DispatchV2PhotoCheck {
  if (typeof base64 !== "string" || !base64.trim()) {
    return { ok: false, code: "invalid_request", error: "data_base64 required" };
  }
  const clean = base64.trim().replace(/^data:[^;,]+;base64,/, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    return {
      ok: false,
      code: "invalid_request",
      error: "data_base64 is not valid base64",
    };
  }
  // Size first, from the base64 length, so a huge upload is never decoded.
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const size = (clean.length / 4) * 3 - padding;
  if (size > DISPATCH_V2_PHOTO_MAX_BYTES) {
    return {
      ok: false,
      code: "photo_too_large",
      error: `This photo is ${
        (size / 1_000_000).toFixed(1)
      } MB. Photos must be under 3 MB to go with an Outlook email. Shrink it and try again.`,
      size_bytes: size,
    };
  }
  if (size < 1) {
    return { ok: false, code: "invalid_request", error: "The photo is empty" };
  }
  let bytes: Uint8Array;
  try {
    const raw = atob(clean);
    bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  } catch {
    return {
      ok: false,
      code: "invalid_request",
      error: "data_base64 is not valid base64",
    };
  }
  const kind = photoKind(bytes);
  if (!kind) {
    return {
      ok: false,
      code: "photo_type_not_allowed",
      error: "Only JPEG, PNG or WebP photos can be attached",
    };
  }
  return { ok: true, bytes, ...kind };
}

function photoKind(
  bytes: Uint8Array,
): { contentType: string; extension: string } | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", extension: "jpg" };
  }
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { contentType: "image/png", extension: "png" };
  }
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.slice(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return { contentType: "image/webp", extension: "webp" };
  }
  return null;
}

// ── Files on an order (16 Nov 2026) ─────────────────────────────────────────

// What a supplier box takes besides photos (Shaun, 16 Nov 2026): a PDF, an
// Excel or CSV sheet, or a Word document, e.g. a supplier's own order form.
// Each goes on the order email as an attachment, like a photo. Saved to the
// job afterwards, a file is office only; a photo stays crew-visible.
export const DISPATCH_V2_FILE_KINDS: Record<
  string,
  { extension: string; label: string }
> = {
  "application/pdf": { extension: "pdf", label: "PDF" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
    extension: "xlsx",
    label: "Excel",
  },
  "application/vnd.ms-excel": { extension: "xls", label: "Excel" },
  "text/csv": { extension: "csv", label: "CSV" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    extension: "docx",
    label: "Word",
  },
  "application/msword": { extension: "doc", label: "Word" },
};

export const DISPATCH_V2_PHOTO_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

/** Every content type a supplier box may hold: the three photo kinds and the
 * six file kinds. The table check and the bucket list match this. */
export const DISPATCH_V2_ATTACHMENT_CONTENT_TYPES = [
  ...DISPATCH_V2_PHOTO_CONTENT_TYPES,
  ...Object.keys(DISPATCH_V2_FILE_KINDS),
];

/** True for a photo (JPEG, PNG or WebP); false for a file. */
export function dispatchV2IsPhotoType(contentType: unknown): boolean {
  return DISPATCH_V2_PHOTO_CONTENT_TYPES.includes(String(contentType ?? ""));
}

export type DispatchV2AttachmentCheck =
  | {
    ok: true;
    bytes: Uint8Array;
    contentType: string;
    extension: string;
    isPhoto: boolean;
  }
  | { ok: false; code: string; error: string; size_bytes?: number };

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function nameExtension(fileName: unknown): string {
  const m = String(fileName ?? "").trim().toLowerCase().match(
    /\.([a-z0-9]{1,5})$/,
  );
  return m ? m[1] : "";
}

// Does the ZIP (xlsx or docx) hold an entry under this folder? The entry
// names sit in plain text in the ZIP's headers, so a search for "xl/" or
// "word/" tells an Excel workbook from a Word document.
function zipHasFolder(bytes: Uint8Array, folder: string): boolean {
  const needle = new TextEncoder().encode(folder);
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

// The file kind, read from the bytes. The name's extension only decides
// between kinds that share a container (the old .xls and .doc are both the
// same OLE2 box) and marks a CSV, which has no first bytes of its own.
function fileKind(bytes: Uint8Array, fileName: unknown): string | null {
  const ext = nameExtension(fileName);
  if (
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 &&
    bytes[3] === 0x46 && bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }
  if (
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    if (zipHasFolder(bytes, "xl/")) {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    if (zipHasFolder(bytes, "word/")) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    return null;
  }
  if (OLE2_MAGIC.every((b, i) => bytes[i] === b)) {
    if (ext === "xls") return "application/vnd.ms-excel";
    if (ext === "doc") return "application/msword";
    return null;
  }
  if (ext === "csv") {
    if (bytes.includes(0)) return null;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
    return "text/csv";
  }
  return null;
}

/** Do these bytes really hold this kind of photo or file? Checked again
 * before a sent attachment is copied to the job's documents. */
export function dispatchV2BytesAreKind(
  bytes: Uint8Array,
  contentType: string,
  fileName?: unknown,
): boolean {
  if (dispatchV2IsPhotoType(contentType)) {
    return photoKind(bytes)?.contentType === contentType;
  }
  const ext = DISPATCH_V2_FILE_KINDS[contentType]?.extension;
  if (!ext) return false;
  // A stored name always ends in its kind's own extension; with no name,
  // use that extension.
  return fileKind(bytes, fileName ?? `file.${ext}`) === contentType;
}

/** A photo or a file the screen sends (16 Nov 2026): base64 bytes under
 * 3,000,000 bytes. A photo is JPEG, PNG or WebP; a file is a PDF, Excel
 * (.xlsx, .xls), CSV or Word (.docx, .doc). The kind is read from the bytes;
 * the name only marks a CSV, and tells an old .xls from an old .doc.
 * Anything else is refused with its name. */
export function dispatchV2CheckAttachment(
  base64: unknown,
  fileName: unknown,
): DispatchV2AttachmentCheck {
  const photo = dispatchV2CheckPhoto(base64);
  if (photo.ok) return { ...photo, isPhoto: true };
  const shown = String(fileName ?? "").trim().slice(0, 120) || "This file";
  if (photo.code === "photo_too_large") {
    const size = photo.size_bytes ?? 0;
    return {
      ok: false,
      code: "file_too_large",
      error: `${shown} is ${
        (size / 1_000_000).toFixed(1)
      } MB. Each photo or file must be under 3 MB to go with an Outlook email. Shrink it, or send that one from Outlook.`,
      size_bytes: size,
    };
  }
  if (photo.code !== "photo_type_not_allowed") return photo;
  // Valid base64 that is not a photo: decode it and try the file kinds.
  const clean = String(base64).trim().replace(/^data:[^;,]+;base64,/, "");
  const raw = atob(clean);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const contentType = fileKind(bytes, fileName);
  if (!contentType) {
    return {
      ok: false,
      code: "file_type_not_allowed",
      error: `${shown} cannot be attached. Only photos (JPEG, PNG, WebP), PDF, Excel (.xlsx, .xls), CSV and Word (.docx, .doc) files can go on an order.`,
    };
  }
  return {
    ok: true,
    bytes,
    contentType,
    extension: DISPATCH_V2_FILE_KINDS[contentType].extension,
    isPhoto: false,
  };
}

// A file name safe to store and to attach: letters, digits, dot, dash and
// underscore, at most 120 characters, ending in the photo's real kind.
export function dispatchV2PhotoFileName(
  value: unknown,
  extension: string,
): string {
  const base = String(value ?? "")
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || "photo";
  return `${base}.${extension}`;
}

export function dispatchV2BytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function dispatchV2Sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// ── Lines on an email ───────────────────────────────────────────────────────

// The lines that go on a supplier box's email: under that supplier, not In
// stock, not already sent on an email, and not on a v1 purchase order. A
// line with no description (an empty row) is not a line and is left out
// (Tweak 5), so it can never turn into an empty numbered line on an order.
export function dispatchV2OrderableLines(
  lines: any[],
  supplierId: string,
): any[] {
  return (Array.isArray(lines) ? lines : [])
    .filter((line) =>
      String(line?.supplier_id ?? "") === supplierId &&
      line?.status !== "in_stock" &&
      !line?.dispatch_order_email_id &&
      !line?.purchase_order_id &&
      cleanLine(line?.description) !== ""
    )
    .sort((a, b) => (Number(a?.position) || 0) - (Number(b?.position) || 0));
}

// The order email statuses that mean an email went, or may have gone. A
// photo named on one of these has been sent to the supplier.
const DISPATCH_V2_GONE_STATUSES = ["sent", "sending", "send_unknown"];

// The photos a new email for one box takes (Tweak 5): the box's photos,
// oldest first, leaving out any photo that already went on a sent email (as
// lines already sent are left out), at most ten (photos and files together,
// 16 Nov 2026) and at most 20 MB of them in all: the first one that would go
// over is left for the next email. photos: the box's dispatch_material_photos
// rows (id, created_at, size_bytes). emails: the box's order emails (status,
// photo_ids).
export function dispatchV2UnsentPhotoIds(
  photos: any[],
  emails: any[],
): string[] {
  const gone = new Set<string>();
  for (const email of Array.isArray(emails) ? emails : []) {
    if (!DISPATCH_V2_GONE_STATUSES.includes(String(email?.status ?? ""))) {
      continue;
    }
    for (const id of Array.isArray(email?.photo_ids) ? email.photo_ids : []) {
      gone.add(String(id));
    }
  }
  const at = (photo: any) => String(photo?.created_at ?? "");
  const sorted = [...(Array.isArray(photos) ? photos : [])]
    .filter((photo) => photo?.id && !gone.has(String(photo.id)))
    .sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
  const out: string[] = [];
  let total = 0;
  for (const photo of sorted) {
    if (out.length >= DISPATCH_V2_PHOTOS_PER_EMAIL_MAX) break;
    const size = Math.max(0, Number(photo?.size_bytes) || 0);
    if (total + size > DISPATCH_V2_EMAIL_ATTACHMENT_MAX_BYTES) break;
    total += size;
    out.push(String(photo.id));
  }
  return out;
}

// Do the box's lines still match the lines a held email was built from? Same
// ids, same order and the same updated_at on each.
export function dispatchV2SameLines(
  snapshot: any[],
  current: any[],
): boolean {
  const built = (Array.isArray(snapshot) ? snapshot : []).filter((line) =>
    line?.line_id
  );
  if (built.length !== current.length) return false;
  return built.every((line, index) =>
    String(line.line_id) === String(current[index]?.id) &&
    sameInstant(line.updated_at, current[index]?.updated_at)
  );
}

function sameInstant(a: unknown, b: unknown): boolean {
  const left = Date.parse(String(a ?? ""));
  const right = Date.parse(String(b ?? ""));
  return Number.isFinite(left) && left === right;
}

// A send left in `sending` this long with no answer is treated as unknown.
export const DISPATCH_V2_STALE_SENDING_MS = 2 * 60 * 1000;

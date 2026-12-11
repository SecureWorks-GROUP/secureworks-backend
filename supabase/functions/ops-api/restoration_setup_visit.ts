// restoration_setup_visit.ts
//
// The setup visit on a restoration job (owner, 7 Dec 2026), and the progress
// claim it supports. Contract: docs/restoration-setup-visit-v1.md.
//
// After the builder approves the quote, the trade goes back to the job he
// scoped, opens it in SecureScan and records a setup visit: arrival photos,
// the site sign-off for the equipment, each quoted unit put in place with a
// photo (or marked not needed with a reason), the strip-out done, then "done".
// The scan's plan (scan_jobs.plan, markup.setup) carries that record.
//
// The progress claim bills the work done at that visit, never the hire:
//   now   - the set-up attendance, and the strip-out and disposal once the
//           strip-out is done;
//   hire  - equipment day hire: shown, not claimed yet (it runs until pickup);
//   later - check-ups, equipment retrieval, final readings, and strip-out that
//           was not done at this visit.
// The rule is the editor's setupClaimGroup (securescan-app web/editor.html),
// word for word; change both together.
//
// Pure rules only: no reads, no writes. The store is the action below it in
// restoration_setup_visit_store.ts.

import type { RestorationQuote, RestorationQuoteLine } from "./restoration_workflow.ts";

export const RESTORATION_SETUP_VISIT_VERSION = "restoration-setup-visit/v1" as const;

export type SetupClaimGroup = "now" | "hire" | "later";
export type SetupStripOut = "done" | "later" | "none" | null;

export const SETUP_CLAIM_GROUP_LABELS: Record<SetupClaimGroup, string> = {
  now: "Claimed now",
  hire: "Equipment on hire, not claimed yet",
  later: "Still to come",
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Which part of the claim a quote line falls in. Mirrors the editor. */
export function setupClaimGroup(
  line: Pick<RestorationQuoteLine, "kind" | "description">,
  strip: SetupStripOut,
): SetupClaimGroup {
  const t = text(line?.description).toLowerCase();
  const kind = line?.kind;
  if (kind === "equipment") return "hire";
  if (/check-?\s?up|monitoring visit|moisture check/.test(t)) return "later";
  if (/equipment removal|retriev|collect (the )?equipment|final (moisture )?readings?/.test(t)) return "later";
  if (/\bhire\b/.test(t)) return "hire";
  if (
    kind === "labour" || kind === "disposal" ||
    /strip-?\s?out|demolition|\bdemo\b|disposal|tip fees?/.test(t)
  ) return strip === "done" ? "now" : "later";
  return "now";
}

export interface SetupVisitUnit {
  id: string;
  label: string;
  type: string;
  state: "in_place" | "not_needed" | "to_go";
  has_photo: boolean;
  not_needed_reason: string | null;
}

export interface SetupVisitRecord {
  version: typeof RESTORATION_SETUP_VISIT_VERSION;
  visit_id: string;
  visit_date: string | null;
  by: string | null;
  started_at: string | null;
  completed_at: string | null;
  complete: boolean;
  arrival_photos: number;
  signoff: {
    method: string | null;
    name: string | null;
    role: string | null;
    at: string | null;
    signed: boolean;
  } | null;
  units: SetupVisitUnit[];
  in_place: number;
  not_needed: number;
  to_go: number;
  without_photo: number;
  strip_out: SetupStripOut;
  removals_done: number;
  removals_total: number;
  /** Lines a person moved between groups on the claim, by line_id. */
  claim_override: Record<string, SetupClaimGroup>;
  /** Every step the visit owes and is missing; empty when ready. */
  missing: string[];
}

/** signed: signed on the phone on site; phone: agreed by phone; none: nobody there. */
const SIGNOFF_METHODS = new Set(["signed", "phone", "none"]);

/** The editor's signoffOk: a signed sign-off needs a name and the signature. */
function signoffOk(s: Record<string, any>): boolean {
  const method = text(s.method);
  if (method === "signed") return !!text(s.name) && !!text(record(s.signature).photo);
  if (method === "phone") return !!text(s.name);
  if (method === "none") return !!text(s.note);
  return false;
}

/**
 * The setup visit as the scan's plan records it, or null when the plan has no
 * setup visit. Reads counts and states only: photos stay in the scan.
 */
export function readSetupVisit(planRaw: unknown): SetupVisitRecord | null {
  const plan = record(planRaw);
  const markup = record(plan.markup);
  const setup = record(markup.setup);
  const visits = list(markup.visits).map(record);
  const visit = visits.find((v) => text(v.id) && text(v.id) === text(setup.visit)) ||
    [...visits].reverse().find((v) => text(v.type) === "setup");
  if (!visit) return null;
  const visitId = text(visit.id);

  const units: SetupVisitUnit[] = [];
  for (const raw of list(markup.equipment)) {
    const e = record(raw);
    const id = text(e.id);
    if (!id) continue;
    // A unit collected at or before the setup visit was never on hire from it;
    // one collected later (a check-up, the completion visit) still was.
    const removedAt = text(e.removed) ? visits.findIndex((v) => text(v.id) === text(e.removed)) : -1;
    if (text(e.removed) && (removedAt < 0 || removedAt <= visits.indexOf(visit))) continue;
    const status = text(e.status);
    const wasPlanned = e.wasPlanned === true || status === "planned" || status === "not_needed";
    const placedHere = text(e.placed) === visitId;
    if (!wasPlanned && !placedHere) continue;
    const state: SetupVisitUnit["state"] = status === "planned"
      ? "to_go"
      : status === "not_needed"
      ? "not_needed"
      : "in_place";
    const hasPhoto = list(e.photos).some((p) => text(record(p).visit) === visitId && !!record(p).photo);
    units.push({
      id,
      label: text(e.label),
      type: text(e.type) || "other",
      state,
      has_photo: hasPhoto,
      not_needed_reason: state === "not_needed" ? text(e.notNeededReason) || null : null,
    });
  }

  const removals = list(markup.removals).map(record);
  const left = removals.filter((x) => text(x.status) !== "done");
  const stored = text(setup.stripOut);
  // Once the visit is finished, claim 1 stays as it was billed: the editor
  // freezes the strip-out state in setup.counts.stripOut, so a strip-out done
  // later (at the completion visit) does not move it.
  const frozen = text(setup.completedAt) ? text(record(setup.counts).stripOut) : "";
  const strip: SetupStripOut = frozen === "done" || frozen === "later" || frozen === "none"
    ? frozen
    : removals.length
    ? (left.length ? (stored === "later" ? "later" : null) : "done")
    : (stored === "none" || stored === "later" || stored === "done" ? stored : null);

  const so = record(setup.signoff);
  const signoff = Object.keys(so).length
    ? {
      method: SIGNOFF_METHODS.has(text(so.method)) ? text(so.method) : null,
      name: text(so.name) || null,
      role: text(so.role) || null,
      at: text(so.at) || null,
      signed: !!text(record(so.signature).photo),
    }
    : null;

  const overrides: Record<string, SetupClaimGroup> = {};
  for (const [lineId, group] of Object.entries(record(setup.claimOverride))) {
    if (group === "now" || group === "hire" || group === "later") overrides[lineId] = group;
  }

  const arrival = list(setup.arrival).filter((a) => !!record(a).photo).length;
  const inPlace = units.filter((u) => u.state === "in_place");
  const missing: string[] = [];
  if (!arrival) missing.push("arrival_photos");
  if (!signoffOk(so)) missing.push("site_signoff");
  if (!units.length) missing.push("no_equipment_on_plan");
  if (units.some((u) => u.state === "to_go")) missing.push("equipment_to_go");
  if (inPlace.some((u) => !u.has_photo)) missing.push("equipment_without_photo");
  if (!strip) missing.push("strip_out_not_said");

  return {
    version: RESTORATION_SETUP_VISIT_VERSION,
    visit_id: visitId,
    visit_date: text(visit.date) || null,
    by: text(setup.by) || text(visit.by) || null,
    started_at: text(setup.startedAt) || null,
    completed_at: text(setup.completedAt) || null,
    complete: !!text(setup.completedAt),
    arrival_photos: arrival,
    signoff,
    units,
    in_place: inPlace.length,
    not_needed: units.filter((u) => u.state === "not_needed").length,
    to_go: units.filter((u) => u.state === "to_go").length,
    without_photo: inPlace.filter((u) => !u.has_photo).length,
    strip_out: strip,
    removals_done: removals.length - left.length,
    removals_total: removals.length,
    claim_override: overrides,
    missing,
  };
}

export interface SetupClaimLine {
  line_id: string;
  kind: string;
  description: string;
  quantity: number;
  unit: string | null;
  unit_price_ex_gst: number;
  line_total_ex_gst: number;
  group: SetupClaimGroup;
  overridden: boolean;
}

export interface SetupProgressClaim {
  version: typeof RESTORATION_SETUP_VISIT_VERSION;
  quote_number: string;
  quote_revision: number;
  claim_number: number;
  lines: SetupClaimLine[];
  claimed_now_ex_gst: number;
  gst: number;
  claimed_now_inc_gst: number;
  hire_not_claimed_ex_gst: number;
  still_to_come_ex_gst: number;
  quote_total_ex_gst: number;
  /** The lines a Xero invoice for this claim carries (ex GST). */
  invoice_lines: { description: string; quantity: number; unit_price: number }[];
  /** The invoice's reference, with the claim number. */
  reference: string;
}

/**
 * The progress claim at the setup visit, from the APPROVED quote only. The
 * hire lines are listed so the builder sees what is running, at no charge on
 * this claim.
 */
export function setupProgressClaim(
  quote: RestorationQuote,
  setup: Pick<SetupVisitRecord, "strip_out" | "claim_override">,
  job: { job_number: string; builder_reference?: string | null },
): SetupProgressClaim {
  const lines: SetupClaimLine[] = quote.lines.map((l) => {
    const override = setup.claim_override[l.line_id];
    return {
      line_id: l.line_id,
      kind: l.kind,
      description: l.description,
      quantity: l.quantity,
      unit: l.unit,
      unit_price_ex_gst: l.unit_price_ex_gst,
      line_total_ex_gst: l.line_total_ex_gst,
      group: override || setupClaimGroup(l, setup.strip_out),
      overridden: !!override,
    };
  });
  const sum = (g: SetupClaimGroup) =>
    round2(lines.filter((l) => l.group === g).reduce((a, l) => a + l.line_total_ex_gst, 0));
  const now = sum("now");
  const gst = round2(now * 0.1);
  const reference = [job.job_number, text(job.builder_reference), "Progress claim 1"]
    .filter(Boolean).join(" ");
  return {
    version: RESTORATION_SETUP_VISIT_VERSION,
    quote_number: quote.quote_number,
    quote_revision: quote.revision,
    claim_number: 1,
    lines,
    claimed_now_ex_gst: now,
    gst,
    claimed_now_inc_gst: round2(now + gst),
    hire_not_claimed_ex_gst: sum("hire"),
    still_to_come_ex_gst: sum("later"),
    quote_total_ex_gst: round2(lines.reduce((a, l) => a + l.line_total_ex_gst, 0)),
    // A quote line is one invoice line at its own lump sum, so the invoice
    // reads like the quote the builder approved.
    invoice_lines: lines.filter((l) => l.group === "now").map((l) => ({
      description: `${l.description} (Quote ${quote.quote_number}, progress claim 1)`,
      quantity: 1,
      unit_price: l.line_total_ex_gst,
    })),
    reference,
  };
}

/**
 * The price-free summary kept on the job (jobs.metadata.restoration_setup):
 * trades can read job metadata, so it carries no money, only what was done.
 */
export function setupVisitForStorage(
  setup: SetupVisitRecord,
  scanJobId: string,
  recordedBy: string,
  now: string,
): Record<string, unknown> {
  return {
    version: RESTORATION_SETUP_VISIT_VERSION,
    scan_job_id: scanJobId,
    visit_id: setup.visit_id,
    visit_date: setup.visit_date,
    by: setup.by,
    completed_at: setup.completed_at,
    arrival_photos: setup.arrival_photos,
    signoff: setup.signoff
      ? { method: setup.signoff.method, name: setup.signoff.name, role: setup.signoff.role, at: setup.signoff.at, signed: setup.signoff.signed }
      : null,
    in_place: setup.in_place,
    not_needed: setup.not_needed,
    units: setup.units.map((u) => ({ id: u.id, label: u.label, type: u.type, state: u.state, not_needed_reason: u.not_needed_reason })),
    strip_out: setup.strip_out,
    removals_done: setup.removals_done,
    removals_total: setup.removals_total,
    recorded_by: recordedBy,
    recorded_at: now,
  };
}

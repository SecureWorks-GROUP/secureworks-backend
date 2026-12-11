// restoration_completion_claim.ts
//
// The completion visit on a restoration job (owner, 11 Dec 2026), and the
// final progress claim it supports. Contract: docs/restoration-setup-visit-v1.md,
// "Completion visit and the final claim".
//
// Restoration is invoiced against the approved quote in two claims, as on
// Lynwood (SWRESTO-261719: INV-1928, then INV-1937 "Final invoice against work
// order ... Balance of the approved quote after part payment invoice INV-1928").
// Progress claim 1 (restoration_setup_visit.ts) bills the set-up and the
// strip-out done at the setup visit while the hire is still running. The final
// claim, once the trade records the completion visit in SecureScan
// (scan_jobs.plan, markup.completion), bills the balance for what was used:
//   before - claim 1's lines: shown, not billed again;
//   now    - equipment hire for the unit-days actually on hire (placed to
//            collected), up to the quoted quantity; a hire line whose type is
//            not on the plan (an RCD box) bills "N units x D days" with D cut to
//            the days from setup to completion; check-ups, equipment removal
//            and final readings as quoted; strip-out not on claim 1 once done;
//   none   - strip-out left for others, a line the office left off, hire with
//            no days used.
// A person can move a line: markup.completion.claimOverride[line_id] = "now"
// (as quoted) or "none". The rule is the editor's completionClaim
// (securescan-app web/editor.html), word for word; change both together.
//
// Pure rules only: no reads, no writes.

import type { RestorationQuote, RestorationQuoteLine } from "./restoration_workflow.ts";
import { readSetupVisit, setupClaimGroup, setupProgressClaim } from "./restoration_setup_visit.ts";

export const RESTORATION_COMPLETION_VERSION = "restoration-completion/v1" as const;

export type CompletionClaimGroup = "before" | "now" | "none";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}
function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
function dayMs(value: unknown): number | null {
  const m = typeof value === "string" ? /^(\d{4})-(\d\d)-(\d\d)/.exec(value) : null;
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}
function timeMs(value: unknown): number | null {
  const t = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : null;
}
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const EQUIP_TYPES = new Set(["airMover", "dehumidifier", "airScrubber", "heater"]);
const HIRE_TYPES: [string, RegExp][] = [
  ["dehumidifier", /dehumid/],
  ["airMover", /air ?movers?|\bfans?\b/],
  ["airScrubber", /air ?scrubber|hepa/],
  ["heater", /heater/],
];
export function hireTypeOf(description: unknown): string | null {
  const t = text(description).toLowerCase();
  for (const [k, re] of HIRE_TYPES) if (re.test(t)) return k;
  return null;
}
function unitsByDays(description: unknown): { units: number; days: number } | null {
  const m = text(description).toLowerCase().match(/(\d+)\s*units?\b[^\n]*?\bx\s*(\d+)\s*days?/);
  return m ? { units: +m[1], days: +m[2] } : null;
}

export interface CompletionUnit {
  id: string;
  label: string;
  type: string;
  state: "collected" | "left_on_site";
  days_on_hire: number | null;
  left_reason: string | null;
}

export interface CompletionVisitRecord {
  version: typeof RESTORATION_COMPLETION_VERSION;
  visit_id: string;
  visit_date: string | null;
  by: string | null;
  started_at: string | null;
  completed_at: string | null;
  complete: boolean;
  setup_date: string | null;
  job_days: number | null;
  checkups: number;
  units: CompletionUnit[];
  collected: number;
  left_on_site: number;
  photos: number;
  points: number;
  points_measured: number;
  readings_note: string | null;
  before_photos: number;
  after_photos: number;
  notes: number;
  signoff: { method: string | null; name: string | null; role: string | null; at: string | null; signed: boolean } | null;
  strip_out_done: boolean;
  works_left_for_others: boolean;
  claim_override: Record<string, "now" | "none">;
  missing: string[];
}

/** The completion visit as the scan's plan records it, or null when there is none. Counts only. */
export function readCompletionVisit(planRaw: unknown): CompletionVisitRecord | null {
  const markup = record(record(planRaw).markup);
  const c = record(markup.completion);
  const visits = list(markup.visits).map(record);
  const cvIdx = visits.findIndex((v) => text(v.id) && text(v.id) === text(c.visit));
  if (cvIdx < 0) return null;
  const cv = visits[cvIdx];
  const idx = (id: unknown) => {
    const i = visits.findIndex((v) => text(v.id) === text(id));
    return i < 0 ? 0 : i;
  };
  const setup = visits.find((v) => text(v.type) === "setup") || null;
  const startDay = dayMs(setup ? setup.date : visits[0]?.date);
  const endDay = dayMs(cv.date);
  const jobDays = startDay != null && endDay != null ? Math.max(0, Math.round((endDay - startDay) / 86400000)) : null;

  const left = record(c.leftOnSite);
  const units: CompletionUnit[] = [];
  for (const raw of list(markup.equipment)) {
    const e = record(raw);
    const id = text(e.id);
    if (!id || text(e.status) === "planned" || text(e.status) === "not_needed") continue;
    if (idx(e.placed || "v1") > cvIdx) continue;
    const removedBy = text(e.removed) && idx(e.removed) <= cvIdx ? text(e.removed) : "";
    const start = dayMs(visits[idx(e.placed || "v1")]?.date) ?? timeMs(e.placedAt);
    const end = dayMs(visits[removedBy ? idx(removedBy) : cvIdx]?.date) ?? timeMs(e.removedAt);
    const days = start == null || end == null ? null : Math.max(0, Math.round((end - start) / 86400000));
    const why = text(left[id]);
    units.push({
      id,
      label: text(e.label),
      type: EQUIP_TYPES.has(text(e.type)) ? text(e.type) : "other",
      // Gear still on site at the completion visit counts as collected there unless the tech said it stays
      // (owner, 11 Dec 2026: the completion visit asks no equipment questions).
      state: removedBy || !why ? "collected" : "left_on_site",
      days_on_hire: days,
      left_reason: why || null,
    });
  }
  const removals = list(markup.removals).map(record);
  const stripDone = removals.every((x) => text(x.status) === "done");
  const startedAt = timeMs(c.startedAt);
  const notes = list(markup.notes).map(record).filter((n) =>
    text(n.visit) ? text(n.visit) === text(cv.id) : startedAt != null && (timeMs(n.t) ?? -Infinity) >= startedAt - 60000
  ).filter((n) => text(n.text)).length;
  const so = record(c.signoff);
  const overrides: Record<string, "now" | "none"> = {};
  for (const [lineId, g] of Object.entries(record(c.claimOverride))) if (g === "now" || g === "none") overrides[lineId] = g;
  const shots = list(c.photos).map(record).filter((p) => !!text(p.photo));
  const photos = shots.length;
  const beforePhotos = shots.filter((p) => text(p.stage) === "before").length;
  // The completion visit is a few spoken questions plus before and after photos (owner, 11 Dec 2026).
  // A return visit always takes moisture readings (owner, 11 Dec 2026): every point re-measured, or some and why not.
  const pointsAll = list(markup.readings).map(record).filter((r) => {
    const k = text(r.kind);
    return k !== "boundary" && k !== "photo" && idx(r.visit || "v1") < cvIdx;
  });
  const pointsMeasured = pointsAll.filter((r) => list(r.history).map(record).some((h) => text(h.visit) === text(cv.id))).length;
  const readingsNote = text(c.readingsNote);
  const missing: string[] = [];
  if (pointsAll.length && pointsMeasured < pointsAll.length && !(pointsMeasured > 0 && readingsNote)) missing.push("no_readings");
  if (!notes) missing.push("no_answers");
  if (photos - beforePhotos <= 0) missing.push("no_after_photos");
  return {
    version: RESTORATION_COMPLETION_VERSION,
    visit_id: text(cv.id),
    visit_date: text(cv.date) || null,
    by: text(c.by) || text(cv.by) || null,
    started_at: text(c.startedAt) || null,
    completed_at: text(c.completedAt) || null,
    complete: !!text(c.completedAt),
    setup_date: setup ? text(setup.date) || null : null,
    job_days: jobDays,
    checkups: visits.filter((v, i) => text(v.type) === "monitoring" && i < cvIdx).length,
    units,
    collected: units.filter((u) => u.state === "collected").length,
    left_on_site: units.filter((u) => u.state === "left_on_site").length,
    photos,
    points: pointsAll.length,
    points_measured: pointsMeasured,
    readings_note: readingsNote || null,
    before_photos: beforePhotos,
    after_photos: photos - beforePhotos,
    notes,
    signoff: Object.keys(so).length
      ? { method: text(so.method) || null, name: text(so.name) || null, role: text(so.role) || null, at: text(so.at) || null, signed: !!text(record(so.signature).photo) }
      : null,
    strip_out_done: stripDone,
    works_left_for_others: text(c.worksLeft) === "others",
    claim_override: overrides,
    missing,
  };
}

export interface CompletionClaimLine {
  line_id: string;
  kind: RestorationQuoteLine["kind"];
  description: string;
  quantity: number;
  unit: string | null;
  unit_price_ex_gst: number;
  line_total_ex_gst: number;
  group: CompletionClaimGroup;
  claim_quantity: number;
  claim_amount_ex_gst: number;
  note: string;
  overridden: boolean;
  check: boolean;
}

export interface CompletionClaim {
  version: typeof RESTORATION_COMPLETION_VERSION;
  quote_number: string;
  quote_revision: number;
  claim_number: 2;
  lines: CompletionClaimLine[];
  claimed_before_ex_gst: number;
  claimed_now_ex_gst: number;
  gst: number;
  claimed_now_inc_gst: number;
  not_billed_ex_gst: number;
  quote_total_ex_gst: number;
  /** Lines for the office to check before the invoice goes (more check-ups quoted than recorded). */
  checks: string[];
  invoice_lines: { description: string; quantity: number; unit_price: number }[];
  /** The Xero invoice's description line, in the Lynwood INV-1937 wording. */
  invoice_note: string;
  reference: string;
}

/** The final claim against the APPROVED quote. Claim 1 is worked out from the same plan. */
export function completionClaim(
  quote: RestorationQuote,
  planRaw: unknown,
  job: { job_number: string; builder_reference?: string | null; site?: string | null; claim1_invoice?: string | null },
): CompletionClaim | null {
  const cv = readCompletionVisit(planRaw);
  if (!cv) return null;
  const setup = readSetupVisit(planRaw);
  const before = new Set(
    setup && setup.complete
      ? setupProgressClaim(quote, setup, { job_number: job.job_number }).lines.filter((l) => l.group === "now").map((l) => l.line_id)
      : [],
  );
  const lines: CompletionClaimLine[] = quote.lines.map((l: RestorationQuoteLine) => {
    const base = {
      line_id: l.line_id, kind: l.kind, description: l.description, quantity: l.quantity, unit: l.unit,
      unit_price_ex_gst: l.unit_price_ex_gst, line_total_ex_gst: l.line_total_ex_gst,
      claim_quantity: l.quantity, claim_amount_ex_gst: l.line_total_ex_gst, note: "", overridden: false, check: false,
    };
    if (before.has(l.line_id)) return { ...base, group: "before" as const, claim_amount_ex_gst: 0, note: "On progress claim 1" };
    const ov = cv.claim_override[l.line_id];
    if (ov === "none") return { ...base, group: "none" as const, claim_quantity: 0, claim_amount_ex_gst: 0, note: "Left off by the office", overridden: true };
    if (ov === "now") return { ...base, group: "now" as const, overridden: true };
    const g = setupClaimGroup(l, "done");
    if (g === "hire" && isNum(l.unit_price_ex_gst) && isNum(l.quantity)) {
      const type = hireTypeOf(l.description);
      const mine = type ? cv.units.filter((u) => u.type === type) : [];
      let used: number | null = null;
      let how = "";
      if (mine.length) {
        if (mine.every((u) => isNum(u.days_on_hire))) {
          used = mine.reduce((a, u) => a + (u.days_on_hire as number), 0);
          how = `${mine.length} unit${mine.length > 1 ? "s" : ""}, ${used} unit-day${used === 1 ? "" : "s"} on hire`;
        }
      } else {
        const ud = unitsByDays(l.description);
        if (ud && cv.job_days != null) {
          const d = Math.min(ud.days, cv.job_days);
          used = ud.units * d;
          how = `${ud.units} unit${ud.units > 1 ? "s" : ""} x ${d} days`;
        }
      }
      if (used == null) return { ...base, group: "now" as const, note: "As quoted" };
      const qty = Math.min(l.quantity, used);
      const over = used - l.quantity;
      return {
        ...base,
        group: qty > 0 ? "now" as const : "none" as const,
        claim_quantity: qty,
        claim_amount_ex_gst: round2(qty * l.unit_price_ex_gst),
        note: how + (over > 0 ? ` · ${over} over the quote, not billed` : qty < l.quantity ? ` · ${round2(l.quantity - qty)} under the quote` : ""),
      };
    }
    const t = text(l.description).toLowerCase();
    if (g === "later" && /check-?\s?up|monitoring visit|moisture check/.test(t) && isNum(l.quantity) && cv.checkups < l.quantity) {
      return { ...base, group: "now" as const, note: `Check: SecureScan recorded ${cv.checkups} check-up visit${cv.checkups === 1 ? "" : "s"}`, check: true };
    }
    if (/strip-?\s?out|demolition|\bdemo\b|disposal|tip fees?/.test(t) || l.kind === "labour" || l.kind === "disposal") {
      return cv.strip_out_done || !cv.works_left_for_others
        ? { ...base, group: "now" as const }
        : { ...base, group: "none" as const, claim_quantity: 0, claim_amount_ex_gst: 0, note: "Strip-out left for others" };
    }
    return { ...base, group: "now" as const };
  });
  const sumNow = round2(lines.filter((l) => l.group === "now").reduce((a, l) => a + l.claim_amount_ex_gst, 0));
  const claimedBefore = round2(lines.filter((l) => l.group === "before").reduce((a, l) => a + l.line_total_ex_gst, 0));
  const quoteTotal = round2(lines.reduce((a, l) => a + l.line_total_ex_gst, 0));
  const gst = round2(sumNow * 0.1);
  const ref = text(job.builder_reference);
  const after = text(job.claim1_invoice) ? `part payment invoice ${text(job.claim1_invoice)}` : before.size ? "progress claim 1" : "";
  const invoiceNote = [
    `Final invoice against ${ref ? `work order ${ref} ` : ""}(quote ${quote.quote_number})${text(job.site) ? ", " + text(job.site) : ""}.`,
    after ? `Balance of the approved quote after ${after}.` : "",
  ].filter(Boolean).join(" ");
  return {
    version: RESTORATION_COMPLETION_VERSION,
    quote_number: quote.quote_number,
    quote_revision: quote.revision,
    claim_number: 2,
    lines,
    claimed_before_ex_gst: claimedBefore,
    claimed_now_ex_gst: sumNow,
    gst,
    claimed_now_inc_gst: round2(sumNow + gst),
    not_billed_ex_gst: round2(quoteTotal - claimedBefore - sumNow),
    quote_total_ex_gst: quoteTotal,
    checks: lines.filter((l) => l.check).map((l) => `${l.description.split("\n")[0]}: ${l.note}`),
    // Like INV-1937: hire lines carry their quantity and day rate, the rest their lump sum.
    invoice_lines: lines.filter((l) => l.group === "now").map((l) => {
      const perDay = setupClaimGroup(l, "done") === "hire" && !l.overridden && l.note !== "As quoted";
      return perDay
        ? { description: `${l.description.split("\n")[0]}${l.note ? ` (${l.note})` : ""}`, quantity: l.claim_quantity, unit_price: l.unit_price_ex_gst }
        : { description: l.description.split("\n")[0], quantity: 1, unit_price: l.claim_amount_ex_gst };
    }),
    invoice_note: invoiceNote,
    reference: [job.job_number, ref, "Final claim"].filter(Boolean).join(" "),
  };
}

/** The price-free summary kept on the job (jobs.metadata.restoration_completion). */
export function completionVisitForStorage(
  cv: CompletionVisitRecord,
  scanJobId: string,
  recordedBy: string,
  now: string,
): Record<string, unknown> {
  return {
    version: RESTORATION_COMPLETION_VERSION,
    scan_job_id: scanJobId,
    visit_id: cv.visit_id,
    visit_date: cv.visit_date,
    by: cv.by,
    completed_at: cv.completed_at,
    job_days: cv.job_days,
    collected: cv.collected,
    left_on_site: cv.left_on_site,
    units: cv.units.map((u) => ({ id: u.id, label: u.label, type: u.type, state: u.state, days_on_hire: u.days_on_hire, left_reason: u.left_reason })),
    photos: cv.photos,
    notes: cv.notes,
    signoff: cv.signoff,
    strip_out_done: cv.strip_out_done,
    works_left_for_others: cv.works_left_for_others,
    recorded_by: recordedBy,
    recorded_at: now,
  };
}

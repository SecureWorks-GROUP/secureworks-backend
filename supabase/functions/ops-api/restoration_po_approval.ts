// deno-lint-ignore-file no-explicit-any
// The ops-api Supabase client is intentionally untyped at this boundary,
// matching the sibling store modules.
//
// A builder's purchase order that approves a restoration quote (owner, 9 Dec
// 2026): "work out why it didn't auto-run, audit it, propose a fix, implement
// it". Contract: docs/restoration-po-approval-v1.md.
//
// Why this exists: ML Builders approves a restoration quote by sending a NEW
// purchase order on the same claim (Gwelup MLR-41563: PO-66000 opened the job,
// PO-66388 approved quote SWRESTO-261784-Q1). That email reads exactly like a
// first work order ("NEW WORK ORDER - MLR-41563 | ..."), so the intake parked
// it as a draft for a NEW job and nothing ever told the existing job. Lynwood's
// PO-65154 (18 Nov) sat the same way. The repair landing
// (repair_intake_auto.ts) only sees jobs.type = 'repair'.
//
// What happens now (owner, 9 Dec 2026: "Jean's work order should be created
// at quote time. When quote approved it should auto approve if it doesn't have
// one then text me", and on the card: fully automatic, text Jean too):
//   At quote save (restoration_save_quote, live): the restoration trade's ONE
//   work order for the works is drafted, made of parts (the works visit: 6
//   hours including set-up and the tip run, more when the quoted strip-out is
//   longer; the return visit: 2 hours). A re-saved quote redrafts it while it
//   is still a draft. Nothing is approved and nobody is texted.
//   When the builder's order arrives, with feature_flags
//   restoration_po_approval_auto_v1 on:
//   1. The order lands on the claim's one open restoration job: its PDF is
//      filed on the job and the purchase order recorded (never a second job or
//      an intake draft).
//   2. When the order's subtotal equals the current quote's (to the cent) and
//      that quote is with the builder, the approval is recorded with the
//      purchase order as evidence, and the board card moves to Works.
//   3. The trade's drafted work order is approved (by the owner's standing
//      rule, recorded as such) and the trade is texted the job and his hours.
//   4. The owner gets one text: what happened, or what needs him (no work
//      order to approve, a total that does not match, an unreadable total, a
//      quote not marked sent).
//
// What it never does: send anything to the builder or the client, touch Xero,
// or approve any work order but the one drafted from the quote.

import {
  canonicalCompanyDedupeKey,
  canonicalExternalObligationRef,
  canonicalObligationPoCore,
} from "../_shared/makesafe_refs.ts";
import {
  assertNoMoneyInText,
  MONEY_IN_TEXT,
  nextAdditionalWorkOrderNumber,
} from "./job_additional_work_orders.ts";
import {
  currentQuote,
  type RestorationPlan,
  type RestorationQuote,
  type RestorationQuoteLine,
  roundCents,
} from "./restoration_workflow.ts";
import { isRestorationCard } from "./restoration_workflow_store.ts";
import { CREW_APP_NAME, openInCrewLine } from "./crew_job_link.ts";

export const RESTORATION_PO_APPROVAL_FLAG = "restoration_po_approval_auto_v1";
export const RESTORATION_PO_LANDED_EVENT = "restoration_po_landed_on_job";
export const RESTORATION_PO_FOLLOW_UP_EVENT = "restoration_po_follow_up";
export const RESTORATION_PO_OWNER_TEXT_EVENT = "restoration_po_owner_texted";
export const RESTORATION_PO_ACTOR = "agent:restoration-po-approval";

/** The restoration trade the drafts are for (restoration_intake_inspection.ts). */
export const RESTORATION_WORKS_TRADE_EMAIL = "jeancrous44@gmail.com";
/** His rate, owner's words: "$40 an hour plus super", super 12% on top. */
export const RESTORATION_WORKS_TRADE_RATE_EX = 40;
export const RESTORATION_WORKS_SUPER_RATE = 0.12;
/**
 * The works visit is a FIXED number of hours, all inclusive (collecting the
 * equipment, travel, set-up, leaving), owner's standard of 10 Dec 2026 and
 * 11 Dec 2026 ("line up with those simple hours"): drying equipment only 3 h,
 * plus any demo 5 h, plus a tip run 6 h. It never grows with the quoted
 * strip-out; anything bigger is the owner's call on the job.
 */
export const RESTORATION_WORKS_FANS_ONLY_HOURS = 3;
export const RESTORATION_WORKS_WITH_DEMO_HOURS = 5;
export const RESTORATION_WORKS_WITH_TIP_RUN_HOURS = 6;
/** The standard works visit (equipment, demo and tip run). */
export const RESTORATION_WORKS_VISIT_MIN_HOURS = RESTORATION_WORKS_WITH_TIP_RUN_HOURS;
/** Owner, 9 Dec 2026: "one return visit can be for 2 hours". */
export const RESTORATION_RETURN_VISIT_HOURS = 2;
/** The quote's labour rate: a strip-out saved as a lump sum is this many dollars an hour. */
export const RESTORATION_QUOTE_LABOUR_RATE_EX = 120;
/** The title of the one work order drafted from the quote. */
export const RESTORATION_QUOTE_WORK_ORDER_TITLE = "Restoration works";
export const RESTORATION_QUOTE_WO_DRAFTED_EVENT = "restoration_quote_work_order_drafted";
export const RESTORATION_PO_TRADE_TEXT_EVENT = "restoration_po_trade_texted";
/** The owner's standing rule approves the drafted work order as this approver. */
export const RESTORATION_PO_APPROVER_EMAIL = "marnin@secureworkswa.com.au";
/** The owner's phone is read from these sign-ins, in order. */
export const RESTORATION_PO_OWNER_EMAILS: readonly string[] = [
  "marnin@secureworkswa.com.au",
  "jan@secureworkswa.com.au",
];

const DEAD_JOB_STATUSES = new Set([
  "cancelled",
  "canceled",
  "void",
  "voided",
  "superseded",
  "lost",
  "complete",
  "completed",
  "invoiced",
  "paid",
]);

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function dollars(n: number): string {
  return `$${
    roundCents(n).toLocaleString("en-AU", {
      minimumFractionDigits: n % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    })
  }`;
}

// ── The flag ────────────────────────────────────────────────────────────────

/** READ. Off when missing, off or unreadable. */
export async function restorationPoApprovalEnabled(client: any): Promise<boolean> {
  try {
    const { data, error } = await client.from("feature_flags")
      .select("enabled")
      .eq("flag_name", RESTORATION_PO_APPROVAL_FLAG)
      .limit(1);
    if (error) {
      console.error(
        "[ops-api] restoration PO approval flag unreadable, treating as off:",
        error.message || error,
      );
      return false;
    }
    return (Array.isArray(data) ? data[0] : data)?.enabled === true;
  } catch (error) {
    console.error(
      "[ops-api] restoration PO approval flag read threw, treating as off:",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

// ── Which order is a restoration order, and which job it belongs to ─────────

/**
 * Pure. Does this order read as restoration work? Never a repair order (that
 * has its own landing), and either classified restoration or a work order PDF
 * that says Restoration (ML Builders prints "Restoration - TO BE COMPLETED").
 */
export function orderReadsAsRestoration(plan: {
  identity: { jobFamily?: string | null };
  pdfDocuments?: ReadonlyArray<{ status?: string; text?: string | null }>;
}): boolean {
  const family = text(plan.identity?.jobFamily).toLowerCase();
  if (family === "repair" || family === "roof_report") return false;
  if (family === "restoration") return true;
  return (plan.pdfDocuments || []).some((document) =>
    document?.status === "extracted" && /\brestoration\b/i.test(String(document.text || ""))
  );
}

export type OpenRestorationJobMatch =
  | { kind: "none" }
  | { kind: "many"; jobIds: string[]; jobNumbers: string[] }
  | {
    kind: "one";
    jobId: string;
    jobNumber: string | null;
    externalRef: unknown;
    relation: "same" | "different" | "empty";
  };

function restorationJobPurchaseOrders(
  metadata: Record<string, any>,
  detailExternalRef: unknown,
): Set<string> {
  const cores = [
    canonicalObligationPoCore(metadata.builder_po_number),
    canonicalObligationPoCore(metadata.builder_work_order_number, true),
    canonicalObligationPoCore(metadata.external_ref, true),
    canonicalObligationPoCore(detailExternalRef, true),
    ...(Array.isArray(metadata.builder_additional_work_orders)
      ? metadata.builder_additional_work_orders.map((entry: any) =>
        canonicalObligationPoCore(entry?.purchase_order)
      )
      : []),
  ];
  return new Set(cores.filter((core): core is string => Boolean(core)));
}

/**
 * Pure. The open restoration job on this builder and claim, read from the same
 * `makesafe_job_details` rows (with their `jobs`) the obligation dedupe pages.
 */
export function matchOpenRestorationJob(
  identity: {
    builderSlug: string | null;
    externalRefCanonical: string | null;
    builderWoCanonical: string | null;
    builderPoCanonical: string | null;
  },
  rows: readonly any[],
  prefixes: readonly string[],
): OpenRestorationJobMatch {
  const targetPo = canonicalObligationPoCore(identity.builderPoCanonical);
  const company = canonicalCompanyDedupeKey(identity.builderSlug);
  const claim = canonicalExternalObligationRef(
    identity.externalRefCanonical || identity.builderWoCanonical,
    prefixes,
  );
  if (!targetPo || !company || !claim) return { kind: "none" };
  const open = new Map<string, {
    jobNumber: string | null;
    externalRef: unknown;
    relation: "same" | "different" | "empty";
  }>();
  for (const row of rows || []) {
    if (!row?.job_id) continue;
    const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
    if (!job || !isRestorationCard(job)) continue;
    const status = text(job.status).toLowerCase();
    if (DEAD_JOB_STATUSES.has(status)) continue;
    const metadata = record(job.metadata);
    const rowCompany = canonicalCompanyDedupeKey(
      row.requesting_company_slug || row.requesting_company_name ||
        metadata.requesting_company?.slug || metadata.requesting_company?.name,
    );
    if (rowCompany !== company) continue;
    const claims = [
      row.external_ref,
      metadata.external_ref,
      metadata.builder_claim_ref,
      metadata.builder_work_order_number,
    ].map((value) => canonicalExternalObligationRef(value, prefixes));
    if (!claims.includes(claim)) continue;
    const held = restorationJobPurchaseOrders(metadata, row.external_ref);
    open.set(String(row.job_id), {
      jobNumber: job.job_number ? String(job.job_number) : null,
      externalRef: row.external_ref,
      relation: held.has(targetPo) ? "same" : held.size ? "different" : "empty",
    });
  }
  const entries = [...open.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return { kind: "none" };
  if (entries.length > 1) {
    return {
      kind: "many",
      jobIds: entries.map(([id]) => id),
      jobNumbers: entries.map(([id, value]) => value.jobNumber || id).sort(),
    };
  }
  const [jobId, value] = entries[0];
  return { kind: "one", jobId, ...value };
}

// ── Does the order approve the quote? ───────────────────────────────────────

export type RestorationPoQuoteMatch =
  | { kind: "approve"; quote: RestorationQuote }
  | { kind: "already_approved"; quote: RestorationQuote }
  | { kind: "value_unread"; quote: RestorationQuote | null }
  | { kind: "no_quote" }
  | { kind: "quote_not_sent"; quote: RestorationQuote }
  | { kind: "quote_declined"; quote: RestorationQuote }
  | { kind: "value_mismatch"; quote: RestorationQuote };

/**
 * Pure. An order approves the CURRENT quote only when that quote is with the
 * builder and the order's subtotal ex GST equals the quote's to the cent. An
 * earlier revision is never approved by an order, whatever it totals.
 */
export function restorationPoQuoteMatch(
  plan: Pick<RestorationPlan, "quotes">,
  orderValueExGst: number | null,
): RestorationPoQuoteMatch {
  const quote = currentQuote(plan as RestorationPlan);
  if (!quote) return { kind: "no_quote" };
  const matches = orderValueExGst !== null &&
    Math.round(orderValueExGst * 100) === Math.round(quote.subtotal_ex_gst * 100);
  if (quote.status === "approved") {
    return matches ? { kind: "already_approved", quote } : { kind: "value_mismatch", quote };
  }
  if (orderValueExGst === null || orderValueExGst <= 0) return { kind: "value_unread", quote };
  if (quote.status === "declined") return { kind: "quote_declined", quote };
  if (quote.status !== "sent") return { kind: "quote_not_sent", quote };
  return matches ? { kind: "approve", quote } : { kind: "value_mismatch", quote };
}

/** Pure. The builder's person on an ML Builders order ("Admin Name Amber Rollo"). */
export function builderAdminName(pdfText: string | null | undefined): string | null {
  const match = String(pdfText || "").match(
    /Admin Name\s+([A-Za-z][A-Za-z' .-]{1,60}?)\s+Office Contact/,
  );
  return match ? match[1].trim() : null;
}

// ── The trade's work order, drafted at quote time ───────────────────────────

/** Pure. Hours to cents-exact pay: hours x rate, then super on top. */
export function restorationTradePay(hours: number): number {
  return roundCents(
    hours * RESTORATION_WORKS_TRADE_RATE_EX * (1 + RESTORATION_WORKS_SUPER_RATE),
  );
}

function isStripOutLine(line: RestorationQuoteLine): boolean {
  return /strip|remove|lift|scrape|detach|demol|cut out/i.test(line.description);
}

/** Pure. The quoted strip-out labour, in hours. */
export function quotedStripOutHours(lines: readonly RestorationQuoteLine[]): number {
  let hours = 0;
  for (const line of lines || []) {
    if (line.kind === "labour" && /^h(ou)?rs?$/i.test(text(line.unit))) {
      hours += Number(line.quantity) || 0;
    } else if (
      (line.kind === "labour" || line.kind === "other") && isStripOutLine(line)
    ) {
      hours += (Number(line.line_total_ex_gst) || 0) / RESTORATION_QUOTE_LABOUR_RATE_EX;
    }
  }
  return hours;
}

function quoteHasDemo(lines: readonly RestorationQuoteLine[]): boolean {
  return (lines || []).some((line) =>
    (line.kind === "labour" || line.kind === "other") && isStripOutLine(line)
  );
}

function quoteHasTipRun(lines: readonly RestorationQuoteLine[]): boolean {
  return (lines || []).some((line) => line.kind === "disposal" || /dispos|tip/i.test(line.description));
}

/**
 * Pure. The works visit's fixed hours: 3 for drying equipment only, 5 with any
 * demo, 6 with demo and a tip run. Never the quoted strip-out hours.
 */
export function restorationWorksVisitHours(lines: readonly RestorationQuoteLine[]): number {
  if (!quoteHasDemo(lines)) return RESTORATION_WORKS_FANS_ONLY_HOURS;
  return quoteHasTipRun(lines) ? RESTORATION_WORKS_WITH_TIP_RUN_HOURS : RESTORATION_WORKS_WITH_DEMO_HOURS;
}

function tradeSafe(value: string): string | null {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned || MONEY_IN_TEXT.test(cleaned)) return null;
  return cleaned.slice(0, 1000);
}

/** Pure. The bullet points under a quote line ("- Lift the carpet ..."). */
function lineBullets(description: string): string[] {
  const parts = description.split(/\n|\s[-•]\s/).map((part) => part.replace(/^[-•]\s*/, "").trim());
  return parts.filter(Boolean);
}

export interface RestorationDraftContext {
  jobNumber: string | null;
  siteAddress: string | null;
  builderName: string | null;
  claimRef: string | null;
  clientName: string | null;
  clientPhone: string | null;
  quote: Pick<RestorationQuote, "quote_number" | "lines">;
}

export interface RestorationWorkOrderDraft {
  title: string;
  hours: number;
  works_hours: number;
  return_hours: number;
  agreed_labour_ex: number;
  scope_items: Array<{ part: string; description: string; hours?: number }>;
  special_instructions: string;
}

export const RESTORATION_WORKS_PART = "Works visit: set-up, strip-out and drying equipment";
export const RESTORATION_RETURN_PART = "Return visit: final readings and equipment pick-up";

/**
 * Pure. The trade's ONE work order for the quoted works, made of two parts
 * (the pack prints each `part` as its own numbered part with its hours). Words
 * only: no amount or rate anywhere a trade reads.
 */
export function buildRestorationQuoteWorkOrder(
  ctx: RestorationDraftContext,
): RestorationWorkOrderDraft {
  const lines = ctx.quote.lines || [];
  const worksHours = restorationWorksVisitHours(lines);
  const returnHours = RESTORATION_RETURN_VISIT_HOURS;
  const stripLines = lines.filter((line) =>
    (line.kind === "labour" || line.kind === "other") && isStripOutLine(line)
  );
  const equipment = lines.filter((line) => line.kind === "equipment")
    .map((line) => tradeSafe(line.description.split(/[(:]/)[0]))
    .filter((value): value is string => Boolean(value));
  const hasDisposal = lines.some((line) =>
    line.kind === "disposal" || /dispos|tip/i.test(line.description)
  );
  const stripBullets = stripLines.flatMap((line) => lineBullets(line.description))
    .map((part) => tradeSafe(part))
    .filter((value): value is string => Boolean(value))
    .filter((value) => !/^strip-?out( works?)?:?$/i.test(value));
  const works: Array<{ part: string; description: string; hours?: number }> = [
    { part: RESTORATION_WORKS_PART, description: "Site set-up and moisture mapping: take starting readings and mark up the wet areas" },
    ...stripBullets.map((description) => ({ part: RESTORATION_WORKS_PART, description })),
    {
      part: RESTORATION_WORKS_PART,
      description: equipment.length
        ? `Install and position the drying equipment as quoted: ${equipment.join("; ")}`
        : "Install and position the drying equipment as quoted",
    },
    ...(hasDisposal
      ? [{ part: RESTORATION_WORKS_PART, description: "Bag the stripped materials and debris and take them to the tip" }]
      : []),
  ];
  // The part's hours sit on its first line, so the part totals exactly.
  works[0] = { ...works[0], hours: worksHours };
  const returnVisit = [
    { part: RESTORATION_RETURN_PART, description: "Take final moisture readings at the same points as the set-up visit, with a meter photo at each reading", hours: returnHours },
    { part: RESTORATION_RETURN_PART, description: "Switch off and collect all drying equipment from site" },
    { part: RESTORATION_RETURN_PART, description: "Check the area is left clean and tidy, and take after photos" },
  ];
  const builder = [ctx.builderName, ctx.claimRef && `ref ${ctx.claimRef}`].filter(Boolean).join(", ");
  const client = [ctx.clientName, ctx.clientPhone].filter(Boolean).join(", ");
  const draft: RestorationWorkOrderDraft = {
    title: RESTORATION_QUOTE_WORK_ORDER_TITLE,
    hours: worksHours + returnHours,
    works_hours: worksHours,
    return_hours: returnHours,
    agreed_labour_ex: restorationTradePay(worksHours + returnHours),
    scope_items: [...works, ...returnVisit],
    special_instructions: [
      builder ? `Builder: ${builder}.` : "",
      ctx.siteAddress ? `Site: ${ctx.siteAddress}.` : "",
      client ? `Call the client (${client}) to book each visit.` : "Call the client to book each visit.",
      `The works are as quoted to the builder (${ctx.quote.quote_number}); the report with the marked-up photos and drying plan is on the job.`,
      "Please leave the plumbing, and any re-plastering, painting or floor coverings: those are not part of this job.",
      "Take before and after photos, a photo of each unit in place, and a meter photo at each reading through the app.",
      "Book the return visit at the end of the drying period. If readings are still high then, please give the office a call before removing the equipment, as drying longer needs the builder's approval.",
    ].filter(Boolean).join(" "),
  };
  assertNoMoneyInText(draft.title, "The title");
  assertNoMoneyInText(draft.special_instructions, "special_instructions");
  for (const item of draft.scope_items) {
    assertNoMoneyInText(item.description, "A scope line");
    assertNoMoneyInText(item.part, "A part");
  }
  return draft;
}

/** Pure. The trade's text once his work order is approved (Butler style, 7 Dec). */
export function buildRestorationTradeText(input: {
  tradeName: string | null;
  jobNumber: string | null;
  jobId: string;
  siteAddress: string | null;
  clientName: string | null;
  clientPhone: string | null;
  woNumber: string;
  worksHours: number;
  returnHours: number;
}): string {
  const first = text(input.tradeName).split(/\s+/)[0] || "Hi";
  const client = [input.clientName, input.clientPhone].filter(Boolean).join(", ");
  return [
    `Hi ${first}, the builder approved the works on ${input.jobNumber || "a restoration job"}.`,
    input.siteAddress ? `Site: ${input.siteAddress}` : "",
    client ? `Client: ${client}` : "",
    `Your work order ${input.woNumber} is approved: works visit ${input.worksHours} hours (set-up, strip-out, equipment and tip run) and one return visit ${input.returnHours} hours (final readings and equipment pick-up).`,
    `Please call the client to book the works, then book the date in the ${CREW_APP_NAME}. The scope, photos and drying plan are on the work order.`,
    "Do not touch the plumbing, and nothing beyond the quoted strip-out.",
    openInCrewLine(input.jobId),
  ].filter(Boolean).join("\n");
}

/** Pure. The owner's one text after a builder's order lands. */
export function buildRestorationPoOwnerText(input: {
  jobNumber: string | null;
  suburb: string | null;
  builderName: string | null;
  purchaseOrder: string;
  orderValueExGst: number | null;
  match: RestorationPoQuoteMatch;
  approvalRecorded: boolean;
  movedToWorks: boolean;
  workOrder: { wo_number: string; hours: number } | null;
  workOrderProblem: string | null;
  tradeTexted: boolean;
}): string {
  const where = [input.suburb, input.jobNumber && `(${input.jobNumber})`].filter(Boolean).join(" ");
  const builder = input.builderName || "The builder";
  const value = input.orderValueExGst !== null && input.orderValueExGst > 0
    ? ` for ${dollars(input.orderValueExGst)} ex GST`
    : "";
  const quote = "quote" in input.match ? input.match.quote : null;
  const lines: string[] = [];
  if (input.match.kind === "approve") {
    lines.push(`${builder} approved ${where}: ${input.purchaseOrder}${value} matches quote ${quote?.quote_number}.`);
    lines.push(
      input.approvalRecorded
        ? `Approval recorded${input.movedToWorks ? ", job moved to Works" : ""}, PO filed on the job.`
        : "PO filed on the job, but the approval could not be recorded: it needs you.",
    );
    if (input.workOrder) {
      lines.push(
        `Jean's work order ${input.workOrder.wo_number} approved (${input.workOrder.hours} h)${input.tradeTexted ? " and Jean texted" : ", but the text to Jean did not go: please call Jean"}.`,
      );
    } else if (input.approvalRecorded) {
      lines.push(`No work order for Jean was approved: ${input.workOrderProblem || "none was drafted with the quote"}. It needs you.`);
    }
  } else {
    const why = input.match.kind === "already_approved"
      ? `quote ${quote?.quote_number} was already recorded as approved, so nothing else was done`
      : input.match.kind === "value_mismatch"
      ? `it does not match quote ${quote?.quote_number} (${dollars(quote?.subtotal_ex_gst ?? 0)} ex GST)`
      : input.match.kind === "value_unread"
      ? "its total could not be read"
      : input.match.kind === "quote_not_sent"
      ? `quote ${quote?.quote_number} is not marked as sent`
      : input.match.kind === "quote_declined"
      ? `quote ${quote?.quote_number} is recorded as declined`
      : "the job has no quote on file";
    lines.push(`${builder} sent ${input.purchaseOrder}${value} on ${where}. PO filed on the job.`);
    lines.push(
      input.match.kind === "already_approved"
        ? `Nothing else done: ${why}.`
        : `Not recorded as an approval because ${why}. It needs you.`,
    );
  }
  return lines.join("\n");
}

// ── Writes ───────────────────────────────────────────────────────────────────

export interface RestorationPoLanding {
  jobId: string;
  jobExternalRef: unknown;
  caseId: string;
  instructionKey: string;
  claimRef: string | null;
  workOrderNumber: string | null;
  purchaseOrder: string;
  valueExGst: number | null;
  builderPerson: string | null;
  sourcePostIds: readonly string[];
  receivedAt: string | null;
  /** Staged work order PDFs, in the shape `ensureIntakeWorkOrderEvidence` takes. */
  attachments: readonly any[];
}

export interface RestorationPoLandingDeps {
  attachEvidence: (client: any, jobIds: readonly string[], attachments: readonly any[]) => Promise<void>;
}

/**
 * WRITE. Records the order on the restoration job: the purchase order in the
 * job's metadata (as an additional order: the job's own intake order stays its
 * builder_po_number), the PDF on the job, and one job event per instruction.
 * Every step can run twice. Sends nothing, decides nothing.
 */
export async function landPurchaseOrderOnRestorationJob(
  client: any,
  landing: RestorationPoLanding,
  deps: RestorationPoLandingDeps,
): Promise<{ eventCreated: boolean }> {
  if (!landing.attachments.length) {
    throw new Error("restoration landing refused: no work order PDF staged");
  }
  const { data: job, error: jobError } = await client.from("jobs")
    .select("id,job_number,type,status,metadata")
    .eq("id", landing.jobId)
    .maybeSingle();
  if (jobError || !job?.id) {
    throw new Error(`restoration landing job read failed: ${jobError?.message || jobError || "job not found"}`);
  }
  if (!isRestorationCard(job)) {
    throw new Error("restoration landing refused: target is not a restoration job");
  }
  const metadata = record(job.metadata);
  const targetPo = canonicalObligationPoCore(landing.purchaseOrder);
  if (!targetPo) throw new Error("restoration landing refused: no purchase order");
  const held = restorationJobPurchaseOrders(metadata, landing.jobExternalRef);
  if (!held.has(targetPo)) {
    const nextMetadata = {
      ...metadata,
      builder_additional_work_orders: [
        ...(Array.isArray(metadata.builder_additional_work_orders) ? metadata.builder_additional_work_orders : []),
        {
          purchase_order: landing.purchaseOrder,
          work_order_number: landing.workOrderNumber,
          claim_ref: landing.claimRef,
          job_family: "restoration",
          value_ex_gst: landing.valueExGst,
          received_at: landing.receivedAt,
          source_post_ids: [...landing.sourcePostIds],
        },
      ],
    };
    const { error } = await client.from("jobs").update({ metadata: nextMetadata }).eq("id", landing.jobId);
    if (error) throw new Error(`restoration landing job write failed: ${error.message || error}`);
  }
  await deps.attachEvidence(client, [landing.jobId], landing.attachments);
  const { data: events, error: eventsError } = await client.from("job_events")
    .select("id,detail_json")
    .eq("job_id", landing.jobId)
    .eq("event_type", RESTORATION_PO_LANDED_EVENT);
  if (eventsError) {
    throw new Error(`restoration landing event read failed: ${eventsError.message || eventsError}`);
  }
  if ((events || []).some((event: any) => event?.detail_json?.instruction_key === landing.instructionKey)) {
    return { eventCreated: false };
  }
  // Job events are read by trades: no amount here (the value is in metadata,
  // which the office reads, and on the filed PDF).
  const { error: eventError } = await client.from("job_events").insert({
    job_id: landing.jobId,
    event_type: RESTORATION_PO_LANDED_EVENT,
    detail_json: {
      notice: "builder_purchase_order_on_existing_restoration_job",
      instruction_key: landing.instructionKey,
      intake_case_id: landing.caseId,
      purchase_order: landing.purchaseOrder,
      work_order_number: landing.workOrderNumber,
      claim_ref: landing.claimRef,
      received_at: landing.receivedAt,
      source_post_ids: [...landing.sourcePostIds],
    },
  });
  if (eventError) throw new Error(`restoration landing event write failed: ${eventError.message || eventError}`);
  return { eventCreated: true };
}

// ── Quote time: draft the trade's work order ────────────────────────────────

const JOB_COLUMNS_FOR_WO =
  "id, org_id, job_number, type, status, client_name, client_phone, site_address, site_suburb, metadata";
const WO_COLUMNS =
  "id, org_id, job_id, kind, status, wo_number, title, agreed_labour_ex, assigned_user_id, updated_at, created_at";

function builderDisplayName(detail: any): string | null {
  const display = text(detail?.requesting_company_display_name);
  if (display) return display;
  const name = text(detail?.requesting_company_name);
  if (/^mlb$/i.test(name)) return "ML Builders";
  return name || null;
}

async function readTrade(client: any): Promise<{ id: string; name: string | null; phone: string | null } | null> {
  const { data, error } = await client.from("users").select("id, name, phone")
    .eq("email", RESTORATION_WORKS_TRADE_EMAIL).maybeSingle();
  if (error || !data?.id) return null;
  return { id: String(data.id), name: data.name || null, phone: data.phone ? String(data.phone) : null };
}

async function readQuoteWorkOrders(client: any, jobId: string, tradeId: string): Promise<any[]> {
  const { data, error } = await client.from("work_orders").select(WO_COLUMNS)
    .eq("job_id", jobId).eq("kind", "additional")
    .order("created_at", { ascending: true });
  if (error) throw new Error(`work orders unreadable: ${error.message || error}`);
  return (data || []).filter((row: any) =>
    row.title === RESTORATION_QUOTE_WORK_ORDER_TITLE &&
    row.assigned_user_id === tradeId && row.status !== "cancelled"
  );
}

export type RestorationQuoteWorkOrderResult =
  | { state: "drafted" | "redrafted"; work_order_id: string; wo_number: string; hours: number; works_hours: number; return_hours: number }
  | { state: "already_approved"; work_order_id: string; wo_number: string }
  | { state: "skipped"; reason: string };

/**
 * WRITE. At quote save: the trade's one work order for the quoted works, as a
 * DRAFT. A draft already made from an earlier save is redrafted to the new
 * quote; an approved one is left alone. Never approves, never texts.
 */
export async function draftRestorationQuoteWorkOrder(
  client: any,
  jobId: string,
  quote: Pick<RestorationQuote, "quote_number" | "revision" | "lines">,
): Promise<RestorationQuoteWorkOrderResult> {
  const { data: job, error: jobError } = await client.from("jobs").select(JOB_COLUMNS_FOR_WO)
    .eq("id", jobId).maybeSingle();
  if (jobError || !job?.id) return { state: "skipped", reason: "the job could not be read" };
  if (!isRestorationCard(job)) return { state: "skipped", reason: "not a restoration job" };
  const trade = await readTrade(client);
  if (!trade) return { state: "skipped", reason: "the restoration trade's sign-in was not found" };
  const { data: detail } = await client.from("makesafe_job_details")
    .select("external_ref, requesting_company_name").eq("job_id", jobId).maybeSingle();
  const draft = buildRestorationQuoteWorkOrder({
    jobNumber: job.job_number || null,
    siteAddress: [text(job.site_address), text(job.site_suburb)].filter(Boolean).join(", ") || null,
    builderName: builderDisplayName(detail),
    claimRef: text(detail?.external_ref) || null,
    clientName: text(job.client_name) || null,
    clientPhone: text(job.client_phone) || null,
    quote,
  });
  const ours = await readQuoteWorkOrders(client, jobId, trade.id);
  const approved = ours.find((row) => row.status === "approved");
  if (approved) {
    return { state: "already_approved", work_order_id: approved.id, wo_number: approved.wo_number };
  }
  const fields = {
    agreed_labour_ex: draft.agreed_labour_ex,
    scope_items: draft.scope_items,
    special_instructions: draft.special_instructions,
    site_address: [text(job.site_address), text(job.site_suburb)].filter(Boolean).join(", ") || null,
    trade_name: trade.name,
    classification: "restoration",
  };
  let row: any = null;
  let state: "drafted" | "redrafted" = "drafted";
  const existing = ours.find((r) => r.status === "draft");
  if (existing) {
    const { data, error } = await client.from("work_orders").update(fields)
      .eq("id", existing.id).eq("status", "draft").select(WO_COLUMNS).maybeSingle();
    if (error || !data) return { state: "skipped", reason: `the draft could not be updated (${text(error?.message) || "it changed"})` };
    row = data;
    state = "redrafted";
  } else {
    const { data: all, error: allError } = await client.from("work_orders").select("kind, wo_number")
      .eq("job_id", jobId).in("kind", ["job", "additional"]);
    if (allError) return { state: "skipped", reason: "the job's work orders could not be read" };
    const { data, error } = await client.from("work_orders").insert({
      org_id: job.org_id,
      job_id: job.id,
      kind: "additional",
      status: "draft",
      wo_number: nextAdditionalWorkOrderNumber(job.job_number, all || []),
      title: draft.title,
      assigned_user_id: trade.id,
      origin: "manual",
      created_by: null,
      ...fields,
    }).select(WO_COLUMNS).single();
    if (error || !data) return { state: "skipped", reason: `the draft could not be saved (${text(error?.message) || "no row"})` };
    row = data;
  }
  try {
    // Ids and words only: job_events are read by trades.
    await client.from("job_events").insert({
      job_id: job.id,
      event_type: RESTORATION_QUOTE_WO_DRAFTED_EVENT,
      detail_json: {
        work_order_id: row.id,
        wo_number: row.wo_number,
        quote_number: quote.quote_number,
        revision: quote.revision,
        works_hours: draft.works_hours,
        return_hours: draft.return_hours,
        assigned_user_id: trade.id,
        state,
        via: RESTORATION_PO_ACTOR,
      },
    });
  } catch (_e) { /* the work order is the record; the event is the audit */ }
  return {
    state,
    work_order_id: row.id,
    wo_number: row.wo_number,
    hours: draft.hours,
    works_hours: draft.works_hours,
    return_hours: draft.return_hours,
  };
}

// ── When the order matches: approve, text the trade, text the owner ──────────

export interface RestorationPoFollowUpDeps {
  /** loadRestorationJob: the job, its builder detail and its plan with quote content. */
  loadJob: (jobId: string) => Promise<{ job: any; detail: any | null; plan: RestorationPlan }>;
  /** decideRestorationQuoteAction, bound to the server caller. */
  recordDecision: (body: Record<string, unknown>) => Promise<any>;
  /** advanceRestorationStageAfter(..., 'quote_approved', ...). */
  advanceStage: (jobId: string) => Promise<{ moved: boolean; stage?: string }>;
  sendSms: (
    phone: string,
    message: string,
    recipient: { role: "staff" | "crew"; aboutJobId: string },
  ) => Promise<{ accepted: boolean; messageId: string | null; failureReason: string | null }>;
}

export interface RestorationPoFollowUpResult {
  match: RestorationPoQuoteMatch["kind"];
  approval_recorded: boolean;
  moved_to_works: boolean;
  work_order: { id: string; wo_number: string; hours: number } | null;
  work_order_problem: string | null;
  trade_text: "sent" | "not_accepted" | "no_phone" | "not_due";
  owner_text: "sent" | "not_accepted" | "no_phone";
}

async function readOwnerPhone(client: any): Promise<string | null> {
  const { data, error } = await client.from("users").select("email, phone")
    .in("email", [...RESTORATION_PO_OWNER_EMAILS]);
  if (error) return null;
  const rows = Array.isArray(data) ? data : [];
  for (const email of RESTORATION_PO_OWNER_EMAILS) {
    const row = rows.find((r: any) => text(r?.email).toLowerCase() === email);
    if (text(row?.phone)) return text(row.phone);
  }
  return null;
}

/** WRITE. Approve the work order drafted from the quote, by the owner's standing rule. */
async function approveQuoteWorkOrder(
  client: any,
  job: any,
  trade: { id: string },
  reference: string,
): Promise<{ workOrder: { id: string; wo_number: string; hours: number; works_hours: number; return_hours: number } | null; problem: string | null }> {
  const ours = await readQuoteWorkOrders(client, job.id, trade.id);
  const draft = ours.find((row) => row.status === "draft");
  if (!draft) {
    return {
      workOrder: null,
      problem: ours.some((row) => row.status === "approved")
        ? "Jean's work order was already approved by hand"
        : "no work order was drafted with the quote",
    };
  }
  const { data: approver, error: approverError } = await client.from("users").select("id")
    .eq("email", RESTORATION_PO_APPROVER_EMAIL).maybeSingle();
  if (approverError || !approver?.id) return { workOrder: null, problem: "the approver's sign-in was not found" };
  const { error } = await client.rpc("approve_additional_work_order", {
    p_work_order_id: draft.id,
    p_approver: approver.id,
    p_via: "terminal",
    p_expected_updated_at: draft.updated_at,
    p_org_id: job.org_id,
  });
  if (error) {
    return { workOrder: null, problem: `${draft.wo_number} could not be approved (${text(error.message) || "refused"})` };
  }
  const { data: hoursEvent } = await client.from("job_events").select("detail_json")
    .eq("job_id", job.id).eq("event_type", RESTORATION_QUOTE_WO_DRAFTED_EVENT)
    .order("created_at", { ascending: false }).limit(1);
  const detail = record((hoursEvent || [])[0]?.detail_json);
  const worksHours = Number(detail.works_hours) || RESTORATION_WORKS_VISIT_MIN_HOURS;
  const returnHours = Number(detail.return_hours) || RESTORATION_RETURN_VISIT_HOURS;
  try {
    await client.from("job_events").insert({
      job_id: job.id,
      user_id: approver.id,
      event_type: "job_work_order_added",
      detail_json: {
        work_order_id: draft.id,
        wo_number: draft.wo_number,
        title: draft.title,
        assigned_user_id: trade.id,
        via: "terminal",
        approved_by_rule: "Owner's standing rule (9 Dec 2026): approve the trade's quoted work order when the builder approves the quote",
        approval_evidence: reference,
        actor: RESTORATION_PO_ACTOR,
      },
    });
  } catch (_e) { /* the work order is the record; the event is the audit */ }
  return {
    workOrder: { id: draft.id, wo_number: draft.wo_number, hours: worksHours + returnHours, works_hours: worksHours, return_hours: returnHours },
    problem: null,
  };
}

/**
 * WRITE. Everything after the landing: record the approval when the order
 * matches the quote, move the card to Works, approve the trade's drafted work
 * order and text him, then text the owner. Runs once per instruction (a job
 * event claims it before anything is written); a step that fails is reported
 * in the owner's text, never thrown.
 */
export async function followUpRestorationPurchaseOrder(
  client: any,
  landing: RestorationPoLanding,
  deps: RestorationPoFollowUpDeps,
): Promise<RestorationPoFollowUpResult | { skipped: "already_followed_up" | "claim_failed" }> {
  const { data: prior, error: priorError } = await client.from("job_events")
    .select("id,detail_json").eq("job_id", landing.jobId).eq("event_type", RESTORATION_PO_FOLLOW_UP_EVENT);
  if (priorError) return { skipped: "claim_failed" };
  if ((prior || []).some((row: any) => row?.detail_json?.instruction_key === landing.instructionKey)) {
    return { skipped: "already_followed_up" };
  }
  const { error: claimError } = await client.from("job_events").insert({
    job_id: landing.jobId,
    event_type: RESTORATION_PO_FOLLOW_UP_EVENT,
    detail_json: { instruction_key: landing.instructionKey, purchase_order: landing.purchaseOrder, state: "claimed" },
  });
  if (claimError) return { skipped: "claim_failed" };

  const loaded = await deps.loadJob(landing.jobId);
  const job = loaded.job;
  const match = restorationPoQuoteMatch(loaded.plan, landing.valueExGst);
  const builderName = builderDisplayName(loaded.detail);

  let approvalRecorded = false;
  if (match.kind === "approve") {
    try {
      const reference = landing.workOrderNumber && !landing.purchaseOrder.includes(landing.workOrderNumber)
        ? `${landing.workOrderNumber}${landing.purchaseOrder}`
        : landing.purchaseOrder;
      const result = await deps.recordDecision({
        job_id: landing.jobId,
        revision: match.quote.revision,
        decision: "approved",
        decided_by: landing.builderPerson
          ? `${landing.builderPerson}, ${builderName || "the builder"} (by purchase order)`
          : `${builderName || "The builder"} (by purchase order)`,
        decided_at: landing.receivedAt || undefined,
        evidence_kind: "purchase_order",
        evidence_ref: `Purchase order ${reference} emailed ${landing.receivedAt || ""}; subtotal ${dollars(landing.valueExGst || 0)} ex GST equals quote ${match.quote.quote_number}.`
          .replace(/\s+/g, " ").trim(),
        note: "Recorded automatically when the builder's purchase order arrived and matched the quote to the cent.",
      });
      approvalRecorded = result?.quote?.status === "approved";
    } catch (e) {
      console.error(`[restoration] PO approval record failed for ${landing.jobId}:`, e);
    }
  }
  let movedToWorks = false;
  if (approvalRecorded) {
    try {
      movedToWorks = (await deps.advanceStage(landing.jobId)).moved;
    } catch (e) {
      console.error(`[restoration] PO approval stage move failed for ${landing.jobId}:`, e);
    }
  }

  let workOrder: RestorationPoFollowUpResult["work_order"] = null;
  let workOrderProblem: string | null = null;
  let tradeText: RestorationPoFollowUpResult["trade_text"] = "not_due";
  if (approvalRecorded) {
    // The plan's job row carries no client phone; the trade's text needs it.
    const { data: woJob } = await client.from("jobs").select(JOB_COLUMNS_FOR_WO).eq("id", landing.jobId).maybeSingle();
    const done = await approveQuoteWorkOrderAndTextTrade(client, woJob || job, landing.purchaseOrder, landing.instructionKey, deps);
    workOrder = done.work_order;
    workOrderProblem = done.work_order_problem;
    tradeText = done.trade_text;
  }

  const message = buildRestorationPoOwnerText({
    jobNumber: job.job_number || null,
    suburb: text(job.site_suburb) || null,
    builderName,
    purchaseOrder: landing.purchaseOrder,
    orderValueExGst: landing.valueExGst,
    match,
    approvalRecorded,
    movedToWorks,
    workOrder,
    workOrderProblem,
    tradeTexted: tradeText === "sent",
  });
  let ownerText: RestorationPoFollowUpResult["owner_text"] = "no_phone";
  const phone = await readOwnerPhone(client);
  if (phone) {
    const sms = await deps.sendSms(phone, message, { role: "staff", aboutJobId: landing.jobId });
    ownerText = sms.accepted ? "sent" : "not_accepted";
    try {
      await client.from("job_events").insert({
        job_id: landing.jobId,
        event_type: RESTORATION_PO_OWNER_TEXT_EVENT,
        detail_json: {
          instruction_key: landing.instructionKey,
          accepted: sms.accepted,
          message_id: sms.messageId,
          failure_reason: sms.failureReason,
        },
      });
    } catch (_e) { /* best effort audit */ }
  }
  const result: RestorationPoFollowUpResult = {
    match: match.kind,
    approval_recorded: approvalRecorded,
    moved_to_works: movedToWorks,
    work_order: workOrder,
    work_order_problem: workOrderProblem,
    trade_text: tradeText,
    owner_text: ownerText,
  };
  try {
    await client.from("job_events").insert({
      job_id: landing.jobId,
      event_type: RESTORATION_PO_FOLLOW_UP_EVENT,
      detail_json: {
        instruction_key: landing.instructionKey,
        purchase_order: landing.purchaseOrder,
        state: "done",
        match: result.match,
        approval_recorded: approvalRecorded,
        moved_to_works: movedToWorks,
        work_order_id: workOrder?.id || null,
        work_order_problem: workOrderProblem,
        trade_text: tradeText,
        owner_text: ownerText,
      },
    });
  } catch (_e) { /* best effort audit */ }
  return result;
}

export interface RestorationApprovedWorkOrderResult {
  work_order: { id: string; wo_number: string; hours: number } | null;
  work_order_problem: string | null;
  trade_text: "sent" | "not_accepted" | "no_phone" | "not_due";
}

/**
 * WRITE. Once the builder's approval is recorded (by an order or by hand):
 * approve the trade's work order drafted with the quote and text him the job
 * and his hours. Never throws; a problem is returned for the owner's text.
 */
export async function approveQuoteWorkOrderAndTextTrade(
  client: any,
  job: any,
  reference: string,
  claimKey: string,
  deps: Pick<RestorationPoFollowUpDeps, "sendSms">,
): Promise<RestorationApprovedWorkOrderResult> {
  const trade = await readTrade(client);
  if (!trade) {
    return { work_order: null, work_order_problem: "the restoration trade's sign-in was not found", trade_text: "not_due" };
  }
  try {
    const approved = await approveQuoteWorkOrder(client, job, trade, reference);
    if (!approved.workOrder) {
      return { work_order: null, work_order_problem: approved.problem, trade_text: "not_due" };
    }
    const workOrder = { id: approved.workOrder.id, wo_number: approved.workOrder.wo_number, hours: approved.workOrder.hours };
    if (!trade.phone) return { work_order: workOrder, work_order_problem: null, trade_text: "no_phone" };
    const message = buildRestorationTradeText({
      tradeName: trade.name,
      jobNumber: job.job_number || null,
      jobId: job.id,
      siteAddress: [text(job.site_address), text(job.site_suburb)].filter(Boolean).join(", ") || null,
      clientName: text(job.client_name) || null,
      clientPhone: text(job.client_phone) || null,
      woNumber: approved.workOrder.wo_number,
      worksHours: approved.workOrder.works_hours,
      returnHours: approved.workOrder.return_hours,
    });
    const sms = await deps.sendSms(trade.phone, message, { role: "crew", aboutJobId: job.id });
    try {
      await client.from("job_events").insert({
        job_id: job.id,
        event_type: RESTORATION_PO_TRADE_TEXT_EVENT,
        detail_json: {
          claim_key: claimKey,
          trade_user_id: trade.id,
          work_order_id: approved.workOrder.id,
          accepted: sms.accepted,
          message_id: sms.messageId,
          failure_reason: sms.failureReason,
        },
      });
    } catch (_e) { /* best effort audit */ }
    return { work_order: workOrder, work_order_problem: null, trade_text: sms.accepted ? "sent" : "not_accepted" };
  } catch (e) {
    return {
      work_order: null,
      work_order_problem: `the work order step failed (${e instanceof Error ? e.message : String(e)})`,
      trade_text: "not_due",
    };
  }
}

/** Pure. The owner's text when an approval recorded by hand found no work order to approve. */
export function buildRestorationNoWorkOrderText(input: {
  jobNumber: string | null;
  suburb: string | null;
  quoteNumber: string | null;
  problem: string;
}): string {
  const where = [input.suburb, input.jobNumber && `(${input.jobNumber})`].filter(Boolean).join(" ");
  return `Quote ${input.quoteNumber || ""} on ${where} is recorded as approved, but no work order for Jean was approved: ${input.problem}. It needs you.`
    .replace(/\s+/g, " ").trim();
}

/** READ. The owner's phone, for the texts that need him. */
export async function restorationOwnerPhone(client: any): Promise<string | null> {
  return await readOwnerPhone(client);
}

/**
 * WRITE. After an approval recorded by hand (restoration_record_quote_decision):
 * the same work order approval and trade text as an order, and the owner is
 * texted only when there was no work order to approve.
 */
export async function afterRestorationQuoteApproved(
  client: any,
  jobId: string,
  quote: { quote_number?: string | null; revision?: number | null; decision?: { evidence_ref?: string | null } | null },
  deps: Pick<RestorationPoFollowUpDeps, "sendSms">,
): Promise<RestorationApprovedWorkOrderResult & { owner_text: "sent" | "not_accepted" | "no_phone" | "not_due" }> {
  const { data: job, error } = await client.from("jobs").select(JOB_COLUMNS_FOR_WO).eq("id", jobId).maybeSingle();
  if (error || !job?.id) {
    return { work_order: null, work_order_problem: "the job could not be read", trade_text: "not_due", owner_text: "not_due" };
  }
  const done = await approveQuoteWorkOrderAndTextTrade(
    client,
    job,
    text(quote?.decision?.evidence_ref) || `quote ${quote?.quote_number || ""} approval`,
    `quote:${quote?.quote_number || ""}:${quote?.revision ?? ""}`,
    deps,
  );
  if (done.work_order || !done.work_order_problem || /already approved by hand/.test(done.work_order_problem)) {
    return { ...done, owner_text: "not_due" };
  }
  const phone = await readOwnerPhone(client);
  if (!phone) return { ...done, owner_text: "no_phone" };
  const sms = await deps.sendSms(phone, buildRestorationNoWorkOrderText({
    jobNumber: job.job_number || null,
    suburb: text(job.site_suburb) || null,
    quoteNumber: quote?.quote_number || null,
    problem: done.work_order_problem,
  }), { role: "staff", aboutJobId: job.id });
  return { ...done, owner_text: sms.accepted ? "sent" : "not_accepted" };
}

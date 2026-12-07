// One work order system for every job type (owner, 7 Dec 2026;
// docs/work-orders-unified-v1.md). Every work order carries a classification,
// and the classification decides what its PDF shows besides the common parts.
//
// workOrderClassificationFor is the TypeScript twin of the SQL rule
// public.work_order_classification_for (20261207150000). The two share the
// example table in work_order_classification_test.ts; change both together.
//
// normaliseScopeLine is the one scope line shape: whatever door wrote a line
// (quote fill, patio day rates, make-safe "item and details", restoration
// hours, the quote builder), a reader gets description, quantity, unit and
// hours from it the same way. It reads; it never adds a figure the line did
// not carry, and never carries a price into the words.

export const WORK_ORDER_CLASSIFICATIONS = [
  "fencing",
  "patio",
  "restoration",
  "makesafe",
  "insurance_repair",
  "roof_report",
  "temporary_fencing",
  "labour_hire",
  "general",
] as const;

export type WorkOrderClassification = typeof WORK_ORDER_CLASSIFICATIONS[number];

export const WORK_ORDER_CLASSIFICATION_LABELS: Readonly<Record<WorkOrderClassification, string>> = {
  fencing: "Fencing",
  patio: "Patio",
  restoration: "Restoration",
  makesafe: "Make safe",
  insurance_repair: "Insurance repair",
  roof_report: "Roof report",
  temporary_fencing: "Temporary fencing",
  labour_hire: "Labour hire",
  general: "General",
};

/** Insurance and builder work: the PDF shows the builder's references. */
export const BUILDER_CLASSIFICATIONS: ReadonlySet<WorkOrderClassification> = new Set([
  "restoration",
  "makesafe",
  "insurance_repair",
  "roof_report",
  "temporary_fencing",
]);

function lower(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Pure. The SQL rule public.work_order_classification_for, in TypeScript. */
export function workOrderClassificationFor(type: unknown, metadata: unknown): WorkOrderClassification {
  const meta = record(metadata);
  const t = lower(type);
  const family = lower(meta.ses_family) || lower(meta.makesafe_job_family);
  if (lower(meta.insurance_job_type) === "restoration") return "restoration";
  if (t === "fencing" && family !== "repair") return "fencing";
  if (t === "patio") return "patio";
  if (t === "labour_hire") return "labour_hire";
  if (t === "repair") return "insurance_repair";
  if (family === "repair") return "insurance_repair";
  if (t === "makesafe" || t === "insurance") {
    if (family === "restoration") return "restoration";
    if (family === "roof_report") return "roof_report";
    if (family === "temp_fence_makesafe" || family === "temporary_fencing") return "temporary_fencing";
    return t === "insurance" ? "insurance_repair" : "makesafe";
  }
  return "general";
}

/** Pure. A stored classification when it is one we know, else the job's. */
export function resolveWorkOrderClassification(
  stored: unknown,
  job: { type?: unknown; metadata?: unknown } | null | undefined,
): WorkOrderClassification {
  const s = lower(stored);
  if ((WORK_ORDER_CLASSIFICATIONS as readonly string[]).includes(s)) return s as WorkOrderClassification;
  return workOrderClassificationFor(job?.type, job?.metadata);
}

export function workOrderClassificationLabel(value: unknown): string {
  const s = lower(value);
  return (WORK_ORDER_CLASSIFICATIONS as readonly string[]).includes(s)
    ? WORK_ORDER_CLASSIFICATION_LABELS[s as WorkOrderClassification]
    : WORK_ORDER_CLASSIFICATION_LABELS.general;
}

export type NormalisedScopeLine = {
  description: string;
  quantity: number | null;
  unit: string | null;
  hours: number | null;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const HOUR_UNIT = /^(h|hr|hrs|hour|hours)$/i;

/**
 * Pure. One scope line in the one shape. The words come from `description`,
 * else `task`, else `item`, with `details` added after a dash; quantity from
 * `quantity` or `qty`; hours from `hours`, else the quantity when the unit is
 * hours, else days x people x 8 is NOT worked out (a day is not always 8
 * hours, so it stays unknown). Null when the line has no words.
 */
export function normaliseScopeLine(raw: unknown): NormalisedScopeLine | null {
  const item = record(raw);
  const head = text(item.description) || text(item.task) || text(item.item);
  const details = text(item.details);
  const description = head && details && !head.includes(details)
    ? `${head} - ${details}`
    : head || details;
  if (!description) return null;
  const quantity = num(item.quantity ?? item.qty);
  const unit = text(item.unit) || null;
  let hours = num(item.hours);
  if (hours !== null && hours < 0) hours = null;
  if (hours === null && quantity !== null && quantity >= 0 && unit && HOUR_UNIT.test(unit)) hours = quantity;
  return { description, quantity, unit, hours };
}

/** Pure. Every line of a stored scope in the one shape, lines with no words left out. */
export function normaliseScopeItems(value: unknown): NormalisedScopeLine[] {
  if (!Array.isArray(value)) return [];
  const out: NormalisedScopeLine[] = [];
  for (const raw of value) {
    const line = normaliseScopeLine(raw);
    if (line) out.push(line);
  }
  return out;
}

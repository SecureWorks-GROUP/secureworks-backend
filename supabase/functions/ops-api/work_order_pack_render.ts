// Work order pack PDF (docs/work-order-pack-v1.md): one trade's work on one
// job, what they are paid, how much and why. TS/jsPDF on the shared report
// design (report_design.ts), so it reads as one family with the reports.
//
// Renders bytes only: uploads nothing, sends nothing, stores nothing. It
// draws only what buildWorkOrderPack returned; it never reads a price, a
// quote or another trade's work order.

import { REPORT_PAGE, ReportCanvas, type TableCell } from "./report_design.ts";
import { formatAud, formatQuoteDate, sanitiseText } from "./restoration_quote_render.ts";
import type { WorkOrderPack, WorkOrderPackOrder } from "./work_order_pack.ts";
import { workOrderClassificationLabel } from "./work_order_classification.ts";

export const WORK_ORDER_PACK_TITLE = "Work Order";

const CONTENT_W = REPORT_PAGE.CONTENT_W;

function slug(value: unknown): string {
  return String(value ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Stable per job and trade. */
export function workOrderPackFileName(pack: Pick<WorkOrderPack, "job_number" | "trade_name">): string {
  const trade = slug(pack.trade_name);
  return `Work Order - ${slug(pack.job_number) || "job"}${trade ? ` - ${trade}` : ""}.pdf`;
}

export function formatHours(hours: number | null): string {
  if (hours === null) return "-";
  const n = Math.round(hours * 100) / 100;
  return `${n} ${n === 1 ? "hour" : "hours"}`;
}

/** "sha256:abcd..." -> "abcd1234ef56" (the version printed on the pack). */
export function packVersion(contentHash: string): string {
  return String(contentHash || "").replace(/^sha256:/, "").slice(0, 12);
}

/** The one-line "what you are paid" summary at the top of the pack. */
export function packSummaryLine(pack: WorkOrderPack): string {
  const what = pack.work_orders.map((o) => o.label.replace(/[.\s]+$/, "")).join(", plus ");
  const hours = pack.total_hours === null ? "" : `, ${formatHours(pack.total_hours)}`;
  return `${what}${hours}: ${formatAud(pack.total_ex)} ex GST, super included.`;
}

export const WORK_ORDER_PACK_HOW_TO_INVOICE: readonly string[] = [
  "Invoice this job in the Trade app as a work order line. Each work order is billed once, at its agreed amount.",
  "The amounts are ex GST and include super. They are what the office approved for this work.",
  "If the work changed on site, report a variation in the app before you invoice. Do not change the amount yourself.",
];

function orderHeading(o: WorkOrderPackOrder, packClassification: string): string {
  // A work order of another kind than the pack's says so in its heading.
  const kind = o.classification && o.classification !== packClassification
    ? workOrderClassificationLabel(o.classification)
    : "";
  return sanitiseText([o.wo_number, o.label, kind].filter(Boolean).join("  |  "));
}

export async function renderWorkOrderPackPdf(
  pack: WorkOrderPack,
  options: { issuedOn: string },
): Promise<{ bytes: Uint8Array; fileName: string }> {
  if (!pack?.work_orders?.length) throw new Error("renderWorkOrderPackPdf: no work orders");

  // deno-lint-ignore no-import-prefix
  const { jsPDF } = await import("https://esm.sh/jspdf@2.5.1");
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const issued = formatQuoteDate(options.issuedOn);

  const canvas = new ReportCanvas(doc, {
    kind: WORK_ORDER_PACK_TITLE,
    title: sanitiseText(pack.site_address || pack.job_number),
    reference: sanitiseText(pack.job_number),
    referenceNote: `Issued ${issued}`,
    site: sanitiseText(pack.site_address || "").slice(0, 90),
  });
  canvas.hero();

  canvas.section("Job details", 30);
  const facts = [
    { label: "Job number", value: pack.job_number },
    { label: "Work type", value: pack.classification_label || "-" },
    { label: "Trade", value: pack.trade_name || "-" },
    { label: "Site address", value: pack.site_address || "-", wide: true },
  ];
  // Builder and insurance work (classification): the builder's own numbers,
  // so the trade can quote them on site and on the report.
  if (pack.builder_reference) facts.push({ label: "Builder reference", value: pack.builder_reference, wide: false });
  if (pack.builder_po) facts.push({ label: "Builder purchase order", value: pack.builder_po, wide: false });
  facts.push({ label: "Issued", value: issued, wide: false });
  canvas.facts(facts.map((f) => ({ ...f, value: sanitiseText(f.value) || "-" })), 4);

  canvas.section("What you are being paid for", 14);
  canvas.lead(sanitiseText(packSummaryLine(pack)));

  for (const order of pack.work_orders) {
    const widths = [CONTENT_W - 30, 30];
    const rows: TableCell[][] = [[
      { text: "Scope of works", bold: true, shade: true },
      { text: "Hours", bold: true, shade: true, align: "right" },
    ]];
    for (const line of order.lines) {
      rows.push([
        { text: sanitiseText(line.description) },
        { text: line.hours === null ? "-" : String(line.hours), align: "right" },
      ]);
    }
    if (order.lines.length === 0) rows.push([{ text: "See the instructions." }, { text: "-", align: "right" }]);
    rows.push([
      { text: "Agreed amount (ex GST, super included)", bold: true, shade: true },
      { text: formatAud(order.agreed_ex), bold: true, align: "right" },
    ]);
    canvas.section(
      orderHeading(order, pack.classification),
      Math.min(canvas.tableHeight(widths, rows) + 10, 60),
      order.scheduled_date ? `Scheduled ${formatQuoteDate(order.scheduled_date)}` : undefined,
    );
    if (order.instructions) canvas.paragraph(sanitiseText(order.instructions));
    canvas.table(widths, rows, { header: true });
    canvas.gap(2);
  }

  const summaryW = [44, CONTENT_W - 44 - 20 - 30, 20, 30];
  const summary: TableCell[][] = [
    [
      { text: "Work order", bold: true, shade: true },
      { text: "What", bold: true, shade: true },
      { text: "Hours", bold: true, shade: true, align: "right" },
      { text: "Amount ex GST", bold: true, shade: true, align: "right" },
    ],
    ...pack.work_orders.map((o) => [
      { text: sanitiseText(o.wo_number || "-") },
      { text: sanitiseText(o.label) },
      { text: o.hours === null ? "-" : String(o.hours), align: "right" as const },
      { text: formatAud(o.agreed_ex), align: "right" as const },
    ]),
    [
      { text: "Total", bold: true, shade: true },
      { text: "Super included", shade: true },
      { text: pack.total_hours === null ? "-" : String(pack.total_hours), bold: true, align: "right" },
      { text: formatAud(pack.total_ex), bold: true, align: "right" },
    ],
  ];
  canvas.section("Total for this job", canvas.tableHeight(summaryW, summary));
  canvas.table(summaryW, summary, { header: true });
  canvas.gap(2);

  canvas.section("How to invoice", WORK_ORDER_PACK_HOW_TO_INVOICE.length * 6.5);
  canvas.bullets([...WORK_ORDER_PACK_HOW_TO_INVOICE]);
  canvas.note(
    `Built from the approved work orders on ${issued}. Version ${packVersion(pack.content_hash)}. ` +
      "If the office changes a work order, this pack changes with it.",
  );

  canvas.finish({ endOfReport: false });
  const out = doc.output("arraybuffer") as ArrayBuffer;
  return { bytes: new Uint8Array(out), fileName: workOrderPackFileName(pack) };
}

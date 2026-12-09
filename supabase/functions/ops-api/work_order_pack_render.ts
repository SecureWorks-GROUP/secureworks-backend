// Work order pack PDF (docs/work-order-pack-v1.md): one trade's work on one
// job, what they are paid, how much and why. TS/jsPDF on the shared report
// design (report_design.ts), so it reads as one family with the reports.
//
// Renders bytes only: uploads nothing, sends nothing, stores nothing. It
// draws only what buildWorkOrderPack returned; it never reads a price, a
// quote or another trade's work order.

import { REPORT_PAGE, ReportCanvas, type TableCell } from "./report_design.ts";
import { formatAud, formatQuoteDate, sanitiseText } from "./restoration_quote_render.ts";
import type { WorkOrderPack, WorkOrderPackLine, WorkOrderPackOrder } from "./work_order_pack.ts";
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

/** Restoration: one work order for the whole job, made of parts (owner, 9
 *  Dec 2026: "for restoration just have one work order for the full job made
 *  up of little parts"). Each approved work order row is one part; the trade
 *  already bills them as one line (PR #1752). */
export function packIsOneWorkOrder(pack: Pick<WorkOrderPack, "classification">): boolean {
  return pack.classification === "restoration";
}

/** A part's name. A restoration main work order with no title is the
 *  intake's inspection visit. */
export function partLabel(o: WorkOrderPackOrder, pack: Pick<WorkOrderPack, "classification">): string {
  if (packIsOneWorkOrder(pack) && o.main && /^main work order$/i.test(o.label)) {
    return "Inspection for the report and quote";
  }
  return o.label;
}

export type PackPart = {
  n: number;
  label: string;
  wo_number: string | null;
  scheduled_date: string | null;
  instructions: string | null;
  lines: WorkOrderPackLine[];
  hours: number | null;
  /** The work order's agreed amount, on its last part only. */
  amount_ex: number | null;
  /** "Parts 2 and 3" when the amount covers more than this part. */
  amount_covers: string | null;
  /** The part whose amount covers this one (itself when it carries one). */
  amount_in_part: number;
};

function joinParts(ns: number[]): string {
  if (ns.length === 1) return `Part ${ns[0]}`;
  return `Parts ${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
}

/** Pure. Restoration: the parts of the one work order, in order. Each work
 *  order row is one part, unless its scope lines name parts (scope_items[].part,
 *  a visit), when each named part is its own. A row's one agreed amount is
 *  printed once, on its last part; it is never split between parts. */
export function packParts(pack: Pick<WorkOrderPack, "work_orders" | "classification">): PackPart[] {
  const out: PackPart[] = [];
  for (const order of pack.work_orders) {
    const groups: Array<{ label: string; lines: WorkOrderPackLine[] }> = [];
    const named = order.lines.some((l) => l.part);
    if (!named) {
      groups.push({ label: partLabel(order, pack), lines: order.lines });
    } else {
      for (const line of order.lines) {
        const label = line.part || partLabel(order, pack);
        let g = groups.find((x) => x.label.toLowerCase() === label.toLowerCase());
        if (!g) groups.push(g = { label, lines: [] });
        g.lines.push(line);
      }
    }
    const first = out.length + 1;
    groups.forEach((g, i) => {
      const known = g.lines.map((l) => l.hours).filter((h): h is number => h !== null);
      const last = i === groups.length - 1;
      out.push({
        n: out.length + 1,
        label: g.label,
        wo_number: order.wo_number,
        scheduled_date: order.scheduled_date,
        instructions: i === 0 ? order.instructions : null,
        lines: g.lines,
        hours: known.length ? Math.round(known.reduce((a, b) => a + b, 0) * 100) / 100 : null,
        amount_ex: last ? order.agreed_ex : null,
        amount_covers: last && groups.length > 1
          ? joinParts(groups.map((_, k) => first + k))
          : null,
        amount_in_part: first + groups.length - 1,
      });
    });
  }
  return out;
}

/** The "what you are paid" summary at the top of the pack. */
export function packSummaryLine(pack: WorkOrderPack): string {
  const hours = pack.total_hours === null ? "" : `, ${formatHours(pack.total_hours)}`;
  const money = `${formatAud(pack.total_ex)} ex GST, super included.`;
  if (packIsOneWorkOrder(pack)) {
    const n = packParts(pack).length;
    return `One work order for the whole job${n > 1 ? `, in ${n} parts` : ""}${hours}: ${money}`;
  }
  const what = pack.work_orders.map((o) => o.label.replace(/[.\s]+$/, "")).join(", plus ");
  return `${what}${hours}: ${money}`;
}

/** The work order's own number: the main work order's, else the job's. */
export function packWorkOrderNumber(pack: WorkOrderPack): string {
  return pack.work_orders.find((o) => o.main)?.wo_number || `WO-${pack.job_number}`;
}

export const WORK_ORDER_PACK_HOW_TO_INVOICE: readonly string[] = [
  "Invoice this job in the Trade app as a work order line. Each work order is billed once, at its agreed amount.",
  "The amounts are ex GST and include super. They are what the office approved for this work.",
  "If the work changed on site, report a variation in the app before you invoice. Do not change the amount yourself.",
];

export const ONE_WORK_ORDER_HOW_TO_INVOICE: readonly string[] = [
  "Invoice this job in the Trade app as one work order line. It bills every part of this work order together, at the agreed amounts.",
  "The amounts are ex GST and include super. They are what the office approved for this work.",
  "If the work changed on site, report a variation in the app before you invoice. Do not change the amount yourself.",
];

/** What the scope section says about the report pages at the back. */
export function reportPagesLines(pack: WorkOrderPack, attached: boolean): string[] {
  const r = pack.report_pages;
  if (!r) return [];
  if (!attached) {
    return [
      "Do the works exactly as our report to the builder shows: its drying plan, marked-up photos and floor plan. " +
      "Open the report on this job in the Trade app before you start.",
    ];
  }
  const headings = [...new Set(r.pages.map((p) => p.heading.toLowerCase()))];
  const list = headings.length > 1
    ? `${headings.slice(0, -1).join(", ")} and ${headings[headings.length - 1]}`
    : headings[0];
  return [
    `Do the works exactly as we told the builder. The pages at the back of this work order are copied from our report to the builder (${r.pages.length} ${r.pages.length === 1 ? "page" : "pages"}: ${list}).`,
    "They show where we strip out and which equipment goes where. Anything not shown there or in the parts below is not approved: call the office first.",
  ];
}

function orderHeading(o: WorkOrderPackOrder, packClassification: string): string {
  // A work order of another kind than the pack's says so in its heading.
  const kind = o.classification && o.classification !== packClassification
    ? workOrderClassificationLabel(o.classification)
    : "";
  return sanitiseText([o.wo_number, o.label, kind].filter(Boolean).join("  |  "));
}

export async function renderWorkOrderPackPdf(
  pack: WorkOrderPack,
  options: { issuedOn: string; reportAttached?: boolean },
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

  const one = packIsOneWorkOrder(pack);
  canvas.section(one ? "This work order" : "What you are being paid for", 14, one ? packWorkOrderNumber(pack) : undefined);
  canvas.lead(sanitiseText(packSummaryLine(pack)));

  const scopeLines = reportPagesLines(pack, options.reportAttached === true);
  if (scopeLines.length) {
    canvas.section("Scope of works: what we told the builder", 24);
    canvas.paragraph(sanitiseText(scopeLines.join("\n\n")));
  }

  const scopeTable = (lines: WorkOrderPackLine[], amountLabel: string | null, amount: number | null) => {
    const widths = [CONTENT_W - 30, 30];
    const rows: TableCell[][] = [[
      { text: "Scope of works", bold: true, shade: true },
      { text: "Hours", bold: true, shade: true, align: "right" },
    ]];
    for (const line of lines) {
      rows.push([
        { text: sanitiseText(line.description) },
        { text: line.hours === null ? "-" : String(line.hours), align: "right" },
      ]);
    }
    if (lines.length === 0) rows.push([{ text: "See the instructions." }, { text: "-", align: "right" }]);
    if (amountLabel !== null && amount !== null) {
      rows.push([
        { text: amountLabel, bold: true, shade: true },
        { text: formatAud(amount), bold: true, align: "right" },
      ]);
    }
    return { widths, rows };
  };

  const summaryW = [44, CONTENT_W - 44 - 20 - 30, 20, 30];
  const summary: TableCell[][] = [[
    { text: one ? "Part" : "Work order", bold: true, shade: true },
    { text: "What", bold: true, shade: true },
    { text: "Hours", bold: true, shade: true, align: "right" },
    { text: "Amount ex GST", bold: true, shade: true, align: "right" },
  ]];

  if (one) {
    const all = packParts(pack);
    for (const part of all) {
      const amountLabel = part.amount_ex === null
        ? null
        : part.amount_covers
        ? `Amount for ${part.amount_covers.toLowerCase()} (ex GST, super included)`
        : "Amount for this part (ex GST, super included)";
      const { widths, rows } = scopeTable(part.lines, amountLabel, part.amount_ex);
      if (part.amount_ex === null && part.hours !== null) {
        rows.push([
          { text: "Hours for this part", bold: true, shade: true },
          { text: String(part.hours), bold: true, align: "right" },
        ]);
      }
      const note = [
        sanitiseText(part.wo_number || ""),
        part.scheduled_date ? `Scheduled ${formatQuoteDate(part.scheduled_date)}` : "",
      ].filter(Boolean).join("  |  ");
      canvas.section(
        sanitiseText(`Part ${part.n}${all.length > 1 ? ` of ${all.length}` : ""}  |  ${part.label}`),
        Math.min(canvas.tableHeight(widths, rows) + 10, 60),
        note || undefined,
      );
      if (part.instructions) canvas.paragraph(sanitiseText(part.instructions));
      canvas.table(widths, rows, { header: true });
      canvas.gap(2);
      summary.push([
        { text: `Part ${part.n}` },
        { text: sanitiseText(part.label) },
        { text: part.hours === null ? "-" : String(part.hours), align: "right" },
        {
          text: part.amount_ex === null ? `in Part ${part.amount_in_part}` : formatAud(part.amount_ex),
          align: "right",
        },
      ]);
    }
  } else {
    for (const order of pack.work_orders) {
      const { widths, rows } = scopeTable(order.lines, "Agreed amount (ex GST, super included)", order.agreed_ex);
      canvas.section(
        orderHeading(order, pack.classification),
        Math.min(canvas.tableHeight(widths, rows) + 10, 60),
        order.scheduled_date ? `Scheduled ${formatQuoteDate(order.scheduled_date)}` : undefined,
      );
      if (order.instructions) canvas.paragraph(sanitiseText(order.instructions));
      canvas.table(widths, rows, { header: true });
      canvas.gap(2);
      summary.push([
        { text: sanitiseText(order.wo_number || "-") },
        { text: sanitiseText(order.label) },
        { text: order.hours === null ? "-" : String(order.hours), align: "right" },
        { text: formatAud(order.agreed_ex), align: "right" },
      ]);
    }
  }
  summary.push([
    { text: one ? "Whole work order" : "Total", bold: true, shade: true },
    { text: "Super included", shade: true },
    { text: pack.total_hours === null ? "-" : String(pack.total_hours), bold: true, align: "right" },
    { text: formatAud(pack.total_ex), bold: true, align: "right" },
  ]);
  canvas.section("Total for this job", canvas.tableHeight(summaryW, summary));
  canvas.table(summaryW, summary, { header: true });
  canvas.gap(2);

  const how = one ? ONE_WORK_ORDER_HOW_TO_INVOICE : WORK_ORDER_PACK_HOW_TO_INVOICE;
  canvas.section("How to invoice", how.length * 6.5);
  canvas.bullets([...how]);
  canvas.note(
    `Built from the approved work orders on ${issued}. Version ${packVersion(pack.content_hash)}. ` +
      "If the office changes a work order, this pack changes with it.",
  );

  canvas.finish({
    endOfReport: false,
    extraPages: options.reportAttached && pack.report_pages ? pack.report_pages.pages.length : 0,
  });
  const out = doc.output("arraybuffer") as ArrayBuffer;
  return { bytes: new Uint8Array(out), fileName: workOrderPackFileName(pack) };
}

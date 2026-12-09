// deno-lint-ignore-file no-explicit-any no-import-prefix
// The report's placement pages on a restoration work order (owner, 9 Dec
// 2026, Gwelup: "ensure the work order scope of works has the placement
// photos that we included in the report so he knows exactly what we told mlb
// we would do. Where we would strip out and what equipment we would put
// back", then "change our workflow so that whenever work orders go [out] they
// look really high quality like that").
//
// A restoration work order pack carries, at the back, the pages of the report
// we sent the builder that show the works: the recommendation and drying plan
// (what is stripped out, which equipment goes where), the marked-up photos and
// the marked-up floor plan. They are copied from the very PDF the builder got
// (the job's makesafe_report, picked the way the builder send picks it), so
// the trade sees exactly what we told the builder, not a redraw of it.
//
// Rules:
// - Restoration work orders only, and only when the job has a report PDF.
// - Pages are found by their heading (the report standard's page titles,
//   securescan-app tools/report/build-report.mjs). A report with none of them
//   attaches nothing and the pack is drawn as before.
// - A page whose text carries an amount or a rate is never attached: a trade
//   must not see what we charge the builder (the work order money rule).
// - Never blocks the work order: a report that cannot be read or copied leaves
//   the pack without the pages, and the pack says to open the report in the app.

import { extractText, getDocumentProxy } from "npm:unpdf@1.6.2";
import { PDFDocument, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";
import { MONEY_IN_TEXT } from "./job_additional_work_orders.ts";

/** The report standard's page titles that show the works, in report order. */
export const PLACEMENT_PAGE_HEADINGS: readonly string[] = [
  "Recommendation and drying plan",
  "Marked-up photos",
  "Marked-up floor plan",
];

/** Most report pages ever attached (a guard on an odd report). */
export const PLACEMENT_PAGES_MAX = 10;
/** A page's title is one of its first lines (running header, then title). */
const HEADING_LINES = 3;

export type ReportPlacementPage = {
  /** 1-based page number in the report. */
  page: number;
  heading: string;
};

export type ReportPlacementPages = {
  document_id: string;
  file_name: string;
  page_count: number;
  pages: ReportPlacementPage[];
};

function normalise(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Pure. The report's placement pages, from each page's text in order. A
 *  page's title is a line of its own at the top of the page (after the
 *  running header "Water Damage Assessment"): a title only mentioned in the
 *  body never picks a page. Money pages never. */
export function pickPlacementPages(pageTexts: readonly string[]): ReportPlacementPage[] {
  const out: ReportPlacementPage[] = [];
  pageTexts.forEach((raw, i) => {
    const text = typeof raw === "string" ? raw : "";
    const top = text.split(/\r?\n/).map(normalise).filter(Boolean).slice(0, HEADING_LINES);
    const heading = PLACEMENT_PAGE_HEADINGS.find((h) =>
      top.some((line) => line.startsWith(h.toLowerCase()))
    );
    if (!heading) return;
    if (MONEY_IN_TEXT.test(text)) return;
    out.push({ page: i + 1, heading });
  });
  return out.slice(0, PLACEMENT_PAGES_MAX);
}

/** Reads each page's text (unpdf, the same reader as make-safe intake). */
export async function reportPageTexts(bytes: Uint8Array): Promise<string[]> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: false });
  return Array.isArray(text) ? text.map((t) => String(t ?? "")) : [String(text ?? "")];
}

/** WinAnsi-safe text for the stamp (pdf-lib's standard fonts). */
function stampText(value: string): string {
  return value
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Copies the chosen report pages onto the back of the work order PDF, each
 *  stamped in its top margin so a loose page still says whose work order it
 *  belongs to. Returns new bytes; the inputs are not changed. */
export async function appendReportPages(
  packBytes: Uint8Array,
  reportBytes: Uint8Array,
  pages: readonly ReportPlacementPage[],
  stamp: { jobNumber: string; tradeName: string | null; pageCount: number },
): Promise<Uint8Array> {
  if (!pages.length) return packBytes;
  const out = await PDFDocument.load(packBytes);
  const report = await PDFDocument.load(reportBytes);
  const count = report.getPageCount();
  const indices = pages.map((p) => p.page - 1).filter((i) => i >= 0 && i < count);
  if (!indices.length) return packBytes;
  const copied = await out.copyPages(report, indices);
  const before = out.getPageCount();
  const total = before + copied.length;
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  copied.forEach((page, k) => {
    out.addPage(page);
    const { width, height } = page.getSize();
    const left = stampText(
      `Work Order ${stamp.jobNumber}${stamp.tradeName ? ` - ${stamp.tradeName}` : ""}  |  Page ${before + k + 1} of ${total}`,
    );
    const right = stampText(
      `From our report to the builder (report page ${indices[k] + 1} of ${stamp.pageCount || count}). Do the works as shown.`,
    );
    const size = 7;
    const y = height - 15;
    page.drawRectangle({ x: 0, y: height - 4, width, height: 4, color: rgb(0.89, 0.42, 0.15) });
    page.drawText(left, { x: 28, y, size, font: bold, color: rgb(0.17, 0.22, 0.27) });
    const rw = font.widthOfTextAtSize(right, size);
    page.drawText(right, { x: Math.max(28 + bold.widthOfTextAtSize(left, size) + 12, width - 28 - rw), y, size, font, color: rgb(0.35, 0.38, 0.42) });
  });
  return await out.save();
}

/** Reads the job's report (the one the builder send picks) and finds its
 *  placement pages. Null when there is no report or nothing to attach. Never
 *  throws: a report that cannot be read is logged and treated as none. */
export async function readReportPlacementPages(
  jobId: string,
  resolveReport: (jobId: string) => Promise<{ job_document_id: string; file_name: string; bytes: Uint8Array }>,
): Promise<{ meta: ReportPlacementPages; bytes: Uint8Array } | null> {
  let report;
  try {
    report = await resolveReport(jobId);
  } catch (error: any) {
    // No report on the job is the ordinary case; anything else is logged.
    const code = error?.body?.code || error?.refusal?.code || error?.code || "";
    if (!/report_missing/.test(String(code))) {
      console.warn("[ops-api] work order pack: report unreadable", jobId, String(code || error?.message || error).slice(0, 200));
    }
    return null;
  }
  try {
    const texts = await reportPageTexts(report.bytes);
    const pages = pickPlacementPages(texts);
    if (!pages.length) return null;
    return {
      meta: {
        document_id: String(report.job_document_id),
        file_name: String(report.file_name || "report.pdf"),
        page_count: texts.length,
        pages,
      },
      bytes: report.bytes,
    };
  } catch (error: any) {
    console.warn("[ops-api] work order pack: report pages unreadable", jobId, String(error?.message || error).slice(0, 200));
    return null;
  }
}

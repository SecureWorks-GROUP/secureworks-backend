// restoration_completion_claim_store.ts
//
// ops-api action `restoration_progress_claim` with `claim: "final"`
// (docs/restoration-setup-visit-v1.md, "Completion visit and the final claim").
// Reads the job's APPROVED restoration quote and the completion visit the trade
// recorded in SecureScan (scan_jobs.plan, markup.completion), and works out the
// final claim with restoration_completion_claim.ts.
//
// dry_run (the default) writes nothing. A live call needs the completion visit
// finished and complete, then writes only:
//   - jobs.metadata.restoration_completion  a price-free summary of the visit
//   - one job_events row                     restoration_completion_visit_recorded, no money
// It moves no board stage (the invoice being sent does that), never touches
// Xero, never sends anything and never writes a price where a trade can read it.

import { builderReference, loadRestorationJob, type RestorationCaller } from "./restoration_workflow_store.ts";
import { approvedQuote, RestorationWorkflowError } from "./restoration_workflow.ts";
import {
  completionClaim,
  completionVisitForStorage,
  readCompletionVisit,
  type CompletionVisitRecord,
} from "./restoration_completion_claim.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVOICE_RE = /^INV-\d{1,8}$/i;

function fail(code: string, message: string, status = 400): never {
  throw new RestorationWorkflowError(code, message, status);
}
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

const MISSING_WORDS: Record<string, string> = {
  equipment_not_collected: "equipment not marked collected or left on site",
  finished_work_photos: "no finished work photo",
  strip_out_not_finished: "strip-out not finished and not marked as left for others",
  no_account_of_the_work: "no spoken or typed account of the work",
  client_signoff: "no client sign-off",
};

async function loadCompletionScan(
  client: any,
  jobId: string,
  scanJobId: string,
): Promise<{ id: string; plan: unknown; completion: CompletionVisitRecord } | null> {
  let query = client.from("scan_jobs").select("id, job_id, plan, updated_at").eq("job_id", jobId).is("deleted_at", null);
  if (scanJobId) query = query.eq("id", scanJobId);
  const { data, error } = await query.order("updated_at", { ascending: false }).limit(10);
  if (error) {
    fail(
      "restoration_read_failed",
      `The job's SecureScan capture could not be read (${text(error.message) || "unknown database error"}). Nothing was changed.`,
      503,
    );
  }
  for (const row of Array.isArray(data) ? data : []) {
    const completion = readCompletionVisit(row?.plan);
    if (completion) return { id: String(row.id), plan: row.plan, completion };
  }
  return null;
}

export interface FinalClaimDeps {
  now?: () => string;
}

export async function restorationFinalClaimAction(
  client: any,
  body: any,
  caller: RestorationCaller,
  deps: FinalClaimDeps = {},
): Promise<Record<string, unknown>> {
  const dryRun = body?.dry_run !== false;
  const scanJobId = text(body?.scan_job_id);
  if (scanJobId && !UUID_RE.test(scanJobId)) fail("scan_job_id_invalid", "scan_job_id must be a UUID.");
  const claim1Invoice = text(body?.claim1_invoice).toUpperCase();
  if (claim1Invoice && !INVOICE_RE.test(claim1Invoice)) fail("claim1_invoice_invalid", "claim1_invoice must be a Xero invoice number such as INV-1928.");
  const { job, detail, plan } = await loadRestorationJob(client, body || {}, caller);
  const quote = approvedQuote(plan);
  if (!quote) {
    fail("quote_not_approved", `${job.job_number || "This job"} has no approved quote. The final claim is made against the quote the builder approved.`, 409);
  }
  const scan = await loadCompletionScan(client, String(job.id), scanJobId);
  if (!scan) {
    fail(
      "completion_visit_not_found",
      `No SecureScan capture on ${job.job_number || "this job"} has a completion visit yet. The trade records it in the app: Complete the job.`,
      409,
    );
  }
  const cv = scan.completion;
  const site = [text(job.site_address), text(job.site_suburb)].filter(Boolean).join(", ");
  const claim = completionClaim(quote, scan.plan, {
    job_number: text(job.job_number),
    builder_reference: builderReference(job, detail),
    site,
    claim1_invoice: claim1Invoice || null,
  })!;
  const ready = cv.complete && cv.missing.length === 0;
  const result: Record<string, unknown> = {
    success: true,
    dry_run: dryRun,
    claim: "final",
    job: { id: job.id, job_number: job.job_number, site_address: job.site_address, site_suburb: job.site_suburb },
    scan_job_id: scan.id,
    completion_visit: cv,
    ready,
    not_ready_because: cv.complete
      ? cv.missing.map((c) => MISSING_WORDS[c] || c)
      : ["the trade has not tapped Finish on the completion checklist yet", ...cv.missing.map((c) => MISSING_WORDS[c] || c)],
    final_claim: claim,
    next_step: ready
      ? "Raise a Xero DRAFT with the final claim's invoice lines and note, then send the completion report and the invoice to the builder on the owner's yes."
      : "The trade finishes the completion checklist in SecureScan, then run this again.",
  };
  if (dryRun) return result;
  if (!ready) {
    fail("completion_visit_incomplete", `The completion visit is not finished: ${(result.not_ready_because as string[]).join("; ")}. Nothing was written.`, 409);
  }
  const now = (deps.now || (() => new Date().toISOString()))();
  const label = text(caller.label) || "restoration action";
  const metadata = { ...record(job.metadata), restoration_completion: completionVisitForStorage(cv, scan.id, label, now) };
  const { data, error } = await client.from("jobs").update({ metadata }).eq("id", job.id).eq("updated_at", job.updated_at).select("id, updated_at");
  if (error) {
    fail("restoration_write_failed", `The completion visit could not be saved on the job (${text(error.message) || "unknown database error"}).`, 503);
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) fail("job_changed", `${job.job_number || "The job"} changed while this was being saved; nothing was written. Retry.`, 409);
  // A trade can read job_events: counts and names only, never money.
  try {
    const { error: eventError } = await client.from("job_events").insert({
      job_id: job.id,
      event_type: "restoration_completion_visit_recorded",
      detail_json: {
        scan_job_id: scan.id,
        visit_id: cv.visit_id,
        collected: cv.collected,
        left_on_site: cv.left_on_site,
        photos: cv.photos,
        signoff_method: cv.signoff?.method || null,
        strip_out_done: cv.strip_out_done,
        recorded_by: label,
      },
    });
    if (eventError) console.error(`[restoration] completion event not written for ${job.id}: ${eventError.message}`);
  } catch (e) {
    console.error(`[restoration] completion event not written for ${job.id}:`, e);
  }
  result.recorded = true;
  return result;
}

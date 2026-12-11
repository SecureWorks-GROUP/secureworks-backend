// restoration_setup_visit_store.ts
//
// ops-api action `restoration_progress_claim` (docs/restoration-setup-visit-v1.md).
// Reads the job's APPROVED restoration quote and the setup visit the trade
// recorded in SecureScan (scan_jobs.plan, markup.setup), and works out the
// progress claim with restoration_setup_visit.ts.
//
// dry_run (the default) writes nothing. A live call needs the setup visit
// finished and complete, then writes only:
//   - jobs.metadata.restoration_setup  a price-free summary of the visit
//   - one job_events row                restoration_setup_visit_recorded, no money
//   - the board stage, forward only     to Works in progress
// It never touches Xero, never sends anything and never writes a price where a
// trade can read it. The claim's invoice lines come back in the answer for the
// office to raise as a Xero DRAFT; sending it to the builder is the owner's call.

import {
  builderReference,
  loadRestorationJob,
  type RestorationCaller,
} from "./restoration_workflow_store.ts";
import { approvedQuote, RestorationWorkflowError } from "./restoration_workflow.ts";
import {
  readSetupVisit,
  setupProgressClaim,
  setupVisitForStorage,
  type SetupVisitRecord,
} from "./restoration_setup_visit.ts";
import { restorationFinalClaimAction } from "./restoration_completion_claim_store.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code: string, message: string, status = 400): never {
  throw new RestorationWorkflowError(code, message, status);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

const MISSING_WORDS: Record<string, string> = {
  arrival_photos: "no arrival photo",
  site_signoff: "no site sign-off",
  no_equipment_on_plan: "no equipment on the plan",
  equipment_to_go: "equipment still to put in place",
  equipment_without_photo: "equipment in place without a photo",
  strip_out_not_said: "the strip-out is not marked done or later",
};

export interface ProgressClaimDeps {
  now?: () => string;
  advanceStage?: (jobId: string, actorLabel: string) => Promise<unknown>;
}

/** The newest live scan on the job that has a setup visit (or the one named). */
async function loadSetupScan(
  client: any,
  jobId: string,
  scanJobId: string,
): Promise<{ id: string; setup: SetupVisitRecord } | null> {
  let query = client.from("scan_jobs")
    .select("id, job_id, plan, updated_at")
    .eq("job_id", jobId)
    .is("deleted_at", null);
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
    const setup = readSetupVisit(row?.plan);
    if (setup) return { id: String(row.id), setup };
  }
  return null;
}

export async function restorationProgressClaimAction(
  client: any,
  body: any,
  caller: RestorationCaller,
  deps: ProgressClaimDeps = {},
): Promise<Record<string, unknown>> {
  // claim "final" (or 2): the final claim at the completion visit.
  const which = text(body?.claim).toLowerCase() || String(body?.claim ?? "");
  if (which === "final" || which === "2") return await restorationFinalClaimAction(client, body, caller, { now: deps.now });
  if (which && which !== "1" && which !== "setup") fail("claim_invalid", 'claim must be "setup" (progress claim 1) or "final".');
  const dryRun = body?.dry_run !== false;
  const scanJobId = text(body?.scan_job_id);
  if (scanJobId && !UUID_RE.test(scanJobId)) fail("scan_job_id_invalid", "scan_job_id must be a UUID.");
  const loaded = await loadRestorationJob(client, body || {}, caller);
  const { job, detail, plan } = loaded;
  const quote = approvedQuote(plan);
  if (!quote) {
    fail(
      "quote_not_approved",
      `${job.job_number || "This job"} has no approved quote. A progress claim is made against the quote the builder approved.`,
      409,
    );
  }
  const scan = await loadSetupScan(client, String(job.id), scanJobId);
  if (!scan) {
    fail(
      "setup_visit_not_found",
      `No SecureScan capture on ${job.job_number || "this job"} has a setup visit yet. The trade records it in the app: Start setup visit.`,
      409,
    );
  }
  const { setup } = scan;
  const claim = setupProgressClaim(quote, setup, {
    job_number: text(job.job_number),
    builder_reference: builderReference(job, detail),
  });
  const ready = setup.complete && setup.missing.length === 0;
  const result: Record<string, unknown> = {
    success: true,
    dry_run: dryRun,
    job: { id: job.id, job_number: job.job_number, site_address: job.site_address, site_suburb: job.site_suburb },
    scan_job_id: scan.id,
    setup_visit: setup,
    ready,
    not_ready_because: setup.complete
      ? setup.missing.map((code) => MISSING_WORDS[code] || code)
      : ["the trade has not tapped Finish setup visit yet", ...setup.missing.map((code) => MISSING_WORDS[code] || code)],
    progress_claim: claim,
    next_step: ready
      ? "Raise a Xero DRAFT with the claim's invoice lines, then send the setup report and the invoice to the builder on the owner's yes."
      : "The trade finishes the setup visit in SecureScan, then run this again.",
  };
  if (dryRun) return result;
  if (!ready) {
    fail(
      "setup_visit_incomplete",
      `The setup visit is not finished: ${(result.not_ready_because as string[]).join("; ")}. Nothing was written.`,
      409,
    );
  }
  const now = (deps.now || (() => new Date().toISOString()))();
  const label = text(caller.label) || "restoration action";
  const metadata = {
    ...record(job.metadata),
    restoration_setup: setupVisitForStorage(setup, scan.id, label, now),
  };
  const { data, error } = await client.from("jobs")
    .update({ metadata })
    .eq("id", job.id)
    .eq("updated_at", job.updated_at)
    .select("id, updated_at");
  if (error) {
    fail(
      "restoration_write_failed",
      `The setup visit could not be saved on the job (${text(error.message) || "unknown database error"}).`,
      503,
    );
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    fail("job_changed", `${job.job_number || "The job"} changed while this was being saved; nothing was written. Retry.`, 409);
  }
  // A trade can read job_events: counts and names only, never money.
  try {
    const { error: eventError } = await client.from("job_events").insert({
      job_id: job.id,
      event_type: "restoration_setup_visit_recorded",
      detail_json: {
        scan_job_id: scan.id,
        visit_id: setup.visit_id,
        in_place: setup.in_place,
        not_needed: setup.not_needed,
        arrival_photos: setup.arrival_photos,
        signoff_method: setup.signoff?.method || null,
        strip_out: setup.strip_out,
        recorded_by: label,
      },
    });
    if (eventError) console.error(`[restoration] setup event not written for ${job.id}: ${eventError.message}`);
  } catch (e) {
    console.error(`[restoration] setup event not written for ${job.id}:`, e);
  }
  result.recorded = true;
  if (deps.advanceStage) result.board_stage = await deps.advanceStage(String(job.id), label);
  return result;
}

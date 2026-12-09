// DB-bound deterministic make-safe intake runtime.
// deno-lint-ignore-file no-explicit-any
//
// Reads a capped source window (a sweep half driven by a persisted received_at
// cursor plus a newest-first queue of sources without final durable fates)
// together with every allowlisted source by id before planning, so per-run cost
// is constant while every in-window source is still eventually read. Live and
// dry-run runs each advance their own sweep cursor, so that guarantee holds
// separately in both modes: a live run never moves the dark-observe position and
// vice versa. Dry-run's only write is that observe cursor - it creates no case,
// draft, job, storage object or health state, and cutover evidence therefore
// comes from observation that covers the whole window. Live mode is reachable
// only through the DB-backed cutover switch and never falls back to AI.

import {
  buildDeterministicIntakePlan,
  DETERMINISTIC_INTAKE_VERSION,
  type DeterministicAttachment,
  type DeterministicCasePlan,
  type DeterministicCompanyProfile,
  type DeterministicIntakePlan,
  type DeterministicIntakeQualityMeasure,
  type DeterministicPdfDocument,
  type DeterministicSourceItem,
  measureDeterministicIntakeQuality,
  selectIntakeMode,
} from "./makesafe_deterministic_intake.ts";
import { deriveFromDomain, isOwnDomain } from "./makesafe_compact_reads.ts";
import { stripEmailHtmlForTrade } from "./makesafe_email_links.ts";
import { isReportOnlyType } from "./makesafe_intake_gate.ts";
import { normaliseJobFamily } from "./makesafe_intake_dedup.ts";
import { isSelfGeneratedMakesafeWorkOrder } from "./makesafe_builder_work_order_identity.ts";
import { canonicalSesFamilyFromCard } from "./ses_family_matrix.ts";
import { isCanonicalSeedScopeJob } from "./makesafe_state_seed_scope.ts";
import {
  canonicalCompanyDedupeKey,
  canonicalExternalObligationRef,
  canonicalObligationPoCore,
  loadRefPrefixes,
} from "../_shared/makesafe_refs.ts";
import { extractPdfText, PDF_TEXT_MAX_BYTES } from "./makesafe_pdf_text.ts";
import {
  type IntakeSourceIssueReason,
  parseIntakeSourceIssueReason,
  persistIntakeSourceIssue,
} from "./makesafe_intake_source_issues.ts";
import {
  INTAKE_MISSING_SUBURB_REASON,
  intakeCommittedWithoutSiteSuburb,
} from "./makesafe_intake_suburb_backstop.ts";
import {
  stripSyntheticLivefireSignature,
  verifySyntheticLivefireMarker,
} from "./makesafe_synthetic_livefire.ts";
import { ensureIntakeWorkOrderEvidence } from "./makesafe_intake_settlement.ts";
import {
  decideRepairAutoIntake,
  landWorkOrderOnRepairJob,
  matchOpenRepairJob,
  noteMakeSafeRaisedOnRepairClaim,
  type OpenRepairJobMatch,
  openRepairJobsOnClaim,
  ORPHAN_LIFECYCLE_REVIEW_FIELD,
  orphanLifecycleOrderOpensReviewDraft,
  planWorkOrderValueExGst,
  type RepairAutoIntakeDecision,
  type RepairAutoIntakeStamp,
  type RepairWorkOrderLanding,
} from "./repair_intake_auto.ts";
import {
  builderAdminName,
  matchOpenRestorationJob,
  type OpenRestorationJobMatch,
  landPurchaseOrderOnRestorationJob,
  orderReadsAsRestoration,
  type RestorationPoLanding,
} from "./restoration_po_approval.ts";

const DEFAULT_ORG_ID = "00000000-0000-0000-0000-000000000001";
const SES_MAILBOX = "ses@secureworkswa.com.au";
const SYNTHETIC_LIVEFIRE_AUTH = Symbol("syntheticLivefireAuth");

export type DeterministicSelectionMode = "exact" | "full_open";

export interface DeterministicRuntimeOptions {
  dryRun?: boolean;
  selectionMode?: DeterministicSelectionMode;
  days?: number;
  onlyUnscanned?: boolean;
  nowIso?: string;
  maxCases?: number;
  allowSourcePostIds?: readonly string[];
  allowInstructionKeys?: readonly string[];
  includeSanitizedCases?: boolean;
  requireAllAllowlistMatches?: boolean;
  maxSources?: number;
  // Parsing/accounting stays live when this brake is false, but a clean draft is
  // parked for review instead of crossing the guarded approval boundary.
  advanceDrafts?: boolean;
  approveDraft?: (client: any, body: any) => Promise<any>;
  applyBuilderCancellation?: (
    args: BuilderCancellationCommand,
  ) => Promise<BuilderCancellationResult>;
  notifyPhysicalJob?: (
    client: any,
    input: {
      caseId: string;
      sourcePostIds: readonly string[];
      jobId: string;
      syntheticLivefireMarker?: string | null;
    },
  ) => Promise<{
    attempted: boolean;
    accepted: boolean;
    reason: string;
    auditId: string | null;
  }>;
  recoverSourcePersistenceFailure?: {
    externalRef: string;
    builderPurchaseOrder: string;
  };
  suppressPhysicalJobNotifications?: boolean;
  // Automatic repair intake (`feature_flags.repair_intake_auto_v1`, read once
  // per run by the caller). Absent or false is today's behaviour exactly: every
  // repair draft parks, repair jobs stay invisible to the obligation match and
  // an orphan collection order stays an exception. Rules: repair_intake_auto.ts.
  repairAutoIntake?: boolean;
  // A builder's order that approves a restoration quote
  // (`feature_flags.restoration_po_approval_auto_v1`, read once per run by the
  // caller; restoration_po_approval.ts). Absent is today's behaviour exactly:
  // a second order on a restoration claim opens a draft for a new job.
  restorationPoApproval?: {
    followUp: (landing: RestorationPoLanding) => Promise<unknown>;
  };
}

export interface BuilderCancellationCommand {
  caseId: string;
  sourcePostId: string;
  targetJobId: string;
  reasonCode: "builder_recalled";
  note: string;
  operator: string;
  idempotencyKey: string;
}

export interface BuilderCancellationResult {
  ok: boolean;
  code?: string;
  cancelled?: boolean;
  idempotent?: boolean;
  warnings?: readonly string[];
}

export interface DeterministicRolloutControls {
  mode: "legacy" | "deterministic";
  selectionMode: DeterministicSelectionMode;
  maxCases: number;
  sourcePostIds: readonly string[];
  instructionKeys: readonly string[];
}

export interface DeterministicIsolatedFailure {
  reason:
    | "fresh_multi_authority_merge"
    | "multiple_persisted_deliverables"
    | "state_mismatched_secondary_authority"
    | "persisted_authority_split_reconciliation_required"
    | "source_correction_identity_mismatch_reconciliation_required";
  source_post_ids: string[];
  persisted_case_ids: string[];
  planned_instruction_keys: string[];
}

// There is deliberately no backlog-sized runtime default. The DB starts at one,
// and both DB and runtime reject caps outside this explicit canary/batch bound.
const DEFAULT_MAX_CASES_PER_RUN = 1;
const MAX_CASES_PER_RUN = 10;
// Standing full-open cap that migration 20260724070000 writes to the singleton row.
// It is the cap synthesised for a pre-migration schema whose row has not yet been
// stamped, so deploy order cannot change the standing bound.
const STANDING_DEFAULT_MAX_CASES = MAX_CASES_PER_RUN;
const MAX_ALLOWLIST_ITEMS = 50;
// Repeat failures must not spend the commit budget, but they still cost time, so
// one run stops after this many attempts regardless of how many committed.
const MAX_ATTEMPT_MULTIPLIER = 4;
// PostgREST caps an unranged response at 1000 rows, so batched source reads page
// below that cap rather than silently truncating.
const SOURCE_PAGE_SIZE = 500;
// Recent selection pages only source coordinates. Long Graph ids keep the fate
// lookups chunked at 25 below, while a 100-row identifier page avoids rereading
// bodies or attachments merely to skip already-accounted head rows.
const RECENT_IDENTIFIER_PAGE_SIZE = 100;
// A scheduled run reads at most this many window rows regardless of how large the
// mailbox has grown. Allowlisted sources are read separately by id, so a named
// source is still proved on every run even once it has aged out of the newest
// rows, and already-scanned rows inside the bound are still revisited.
const DEFAULT_MAX_SOURCES_PER_RUN = 500;
const MAX_SOURCES_PER_RUN = 2000;
// The bounded read is split sweep-first / unfated-newest-last. The sweep half
// walks the window in received_at order from a cursor persisted across runs and
// restarts once it reaches the end. The recent half skips final case/exclusion
// fates through lightweight identifier pages, so dual-capture aliases at the head
// cannot pin current unfated work behind them.
const BACKLOG_READ_SHARE = 0.5;
const MAX_PDF_EXTRACTIONS_PER_RUN = 50;
const MAX_PDF_ATTACHMENTS_PER_SOURCE = 2;

export interface DeterministicRuntimeReport {
  ok: true;
  mode: "deterministic";
  completion_status: "completed" | "completed_degraded";
  dry_run: boolean;
  ai_enabled: false;
  ai_calls: 0;
  generated_at: string;
  days: number;
  totals: DeterministicIntakePlan["totals"] & {
    case_rows_created: number;
    source_rows_created: number;
    artifacts_created: number;
    drafts_created: number;
    jobs_created: number;
    resumed: number;
    write_failures: number;
    cases_attempted: number;
    cases_deferred: number;
    cases_failed: number;
    job_creation_deferred: number;
    // Jobs this run minted with no site suburb. Each one also carries an open
    // source issue; the counter makes the class visible in the run report.
    committed_without_site_suburb: number;
    components_failed: number;
    sources_quarantined: number;
    hugo_notifications_required: number;
    hugo_notifications_recorded: number;
    hugo_notifications_accepted: number;
    hugo_notifications_suppressed: number;
    hugo_notifications_failed: number;
  };
  // True when the run spent its attempt ceiling without committing a single case.
  // Repeat failures crowding out advanceable work is then visible, not silent.
  attempt_cap_reached_without_commit: boolean;
  // Present only on a run with automatic repair intake switched on.
  repair_intake?: {
    auto_approved: number;
    approval_refused: number;
    parked_for_review: Record<string, number>;
    landed_on_existing_job: number;
    orphan_lifecycle_drafts: number;
    make_safe_on_repair_claim: number;
  };
  // Present only on a run with the restoration order landing switched on.
  restoration_po_approval?: {
    landed_on_restoration_job: number;
    follow_up_failed: number;
  };
  selection: {
    mode: DeterministicSelectionMode;
    source_allowlist_count: number;
    instruction_allowlist_count: number;
    selected_cases: number;
    selected_sources: number;
    // Entries that genuinely did not resolve: every source id is read by id, and
    // every instruction key counted here either had its sources seeded by id or
    // came from an uncapped run that saw the whole window.
    unmatched_source_allowlist: number;
    unmatched_instruction_allowlist: number;
    // Instruction keys that a capped run could not have proved either way. These
    // are never reported as stale and never fail a run closed.
    cap_exposed_instruction_allowlist: number;
    quarantined_components: number;
    quarantined_sources: number;
  };
  // Per-run read bound. cap_reached means older rows in the window were not read
  // this run; allowlisted sources are read by id and are never dropped by it.
  source_read: {
    cap: number;
    backlog_cap: number;
    backlog_rows: number;
    recent_rows: number;
    window_rows: number;
    seed_rows: number;
    cap_reached: boolean;
    // Sweep timestamp this run started from and the one the next run starts from.
    // The internal post-id tie breaker is deliberately excluded: aggregate replay
    // responses must never disclose source identifiers.
    cursor_at: string | null;
    next_cursor_at: string | null;
  };
  // Evidence gates read this, not totals.unaccounted on its own. A capped run
  // only accounts for the rows it read, so its zero-unaccounted result is not a
  // statement about the window and must not count as clean dark-observe or
  // cutover evidence.
  evidence: {
    source_accounting_complete: boolean;
    zero_unaccounted_proved: boolean;
    durable_source_fates: {
      checked: number;
      final: number;
      transient: number;
    };
    caveats: string[];
  };
  quality_measure: DeterministicIntakeQualityMeasure;
  identity_floor: {
    unit: "canonical_case";
    known_builder_work_candidates: number;
    reached: number;
    shortfall: number;
    percentage: number | null;
    formula: "reached / known_builder_work_candidates * 100";
    by_builder: Record<
      string,
      { candidates: number; reached: number; shortfall: number }
    >;
  };
  proposed_cases?: Array<{
    case_key_sha256: string;
    outcome: DeterministicCasePlan["state"];
    reason_code: DeterministicCasePlan["reasonCode"];
    builder: string;
    job_family: string | null;
    source_count: number;
    blocked_reasons: readonly string[];
    missing_fields: readonly string[];
    conflicting_field_names: string[];
    parent_relation: DeterministicCasePlan["parentRelation"];
    identity_evidence: {
      known_company: boolean;
      external_reference: boolean;
      builder_work_order: boolean;
      builder_purchase_order: boolean;
      client_name: boolean;
      site_address: boolean;
      designated_pdf: boolean;
    };
  }>;
  by_builder_and_outcome: Record<string, Record<string, number>>;
  by_builder_and_reason: Record<string, Record<string, number>>;
  // Non-PII failure classification. Keys are message classes, never source content.
  write_failure_reasons: Record<string, number>;
  // Independent lineage components rejected before writes. Source and case ids
  // are structural coordinates only; no subject/body/address content is exposed.
  isolated_failures: DeterministicIsolatedFailure[];
  // Storage read/write blockers observed this run, in first-seen order. These are
  // bucket-level failures, not credential problems, and every distinct one is kept.
  storage_blockers: string[];
}

// Maps a thrown failure onto a small fixed vocabulary. Nothing derived from
// source bodies, subjects, or identity values is retained.
function classifyWriteFailure(error: unknown): string {
  const code = (error as any)?.code;
  const message = String((error as any)?.message || error || "");
  if (/attachment staging failed/i.test(message)) return "attachment_staging";
  if (/lineage parent is not persisted/i.test(message)) {
    return "lineage_parent_pending";
  }
  if (/approval prevalidation failed/i.test(message)) {
    return "approval_validation";
  }
  if (/approval returned no job id/i.test(message)) return "approval_no_job";
  if (/no job link; reconciliation required/i.test(message)) {
    return "approved_draft_unlinked";
  }
  if (/draft insert failed/i.test(message)) return "draft_insert";
  if (/case insert failed/i.test(message)) return "case_insert";
  if (/case update failed/i.test(message)) return "case_update";
  if (/transition is not allowed/i.test(message)) {
    return "case_transition_not_allowed";
  }
  if (/source accounting failed/i.test(message)) return "source_accounting";
  if (/lineage parent read failed/i.test(message)) return "lineage_parent_read";
  if (code) return `postgres_${String(code)}`;
  return "unclassified";
}

export async function loadDeterministicIntakeMode(
  client: any,
): Promise<"legacy" | "deterministic"> {
  const { data, error } = await client.from("makesafe_cron_settings")
    .select("intake_mode")
    .eq("id", true)
    .maybeSingle();
  if (error) {
    // A pre-migration database is still deterministic at the application boundary.
    // Any other read failure aborts rather than guessing at rollout controls.
    if (
      String(error.code || "") === "42703" ||
      /intake_mode.*(?:does not exist|schema cache|column)/i.test(
        error.message || "",
      )
    ) return "deterministic";
    throw new Error(`intake mode read failed: ${error.message || error}`);
  }
  return selectIntakeMode(data?.intake_mode);
}

function exactAllowlist(values: unknown, label: string): string[] {
  if (!Array.isArray(values) || values.length > MAX_ALLOWLIST_ITEMS) {
    throw new Error(
      `${label} must be an array of at most ${MAX_ALLOWLIST_ITEMS} exact values`,
    );
  }
  const result = values.map((value) => String(value));
  if (result.some((value) => !value.trim() || value !== value.trim())) {
    throw new Error(`${label} contains an empty or non-canonical value`);
  }
  if (new Set(result).size !== result.length) {
    throw new Error(`${label} contains duplicate values`);
  }
  return result;
}

// Standing full-open authority, synthesised when the DB row is still in the known
// pre-20260724070000 shape. Deploy order stays harmless: the runtime resolves the
// same bounded, zero-AI full-open behavior whether or not the migration has landed.
function standingFullOpenControls(
  maxCases = STANDING_DEFAULT_MAX_CASES,
): DeterministicRolloutControls {
  return {
    mode: "deterministic",
    selectionMode: "full_open",
    maxCases,
    sourcePostIds: [],
    instructionKeys: [],
  };
}

/** Reads bounded deterministic selection controls from the single DB settings row.
 * The permanent-standing migration (20260724070000) pins selection to full_open with
 * empty allowlists via CHECK constraints, so any full_open row is validated strictly
 * and genuinely contradictory post-migration state fails closed. The known
 * pre-migration legacy default (missing permanent-standing columns, or selection_mode
 * still holding its 'exact' column default with empty allowlists) resolves to the same
 * bounded full-open behavior rather than throwing, so deploy order never matters. */
export async function loadDeterministicRolloutControls(
  client: any,
): Promise<DeterministicRolloutControls> {
  const columns = [
    "intake_mode",
    "deterministic_selection_mode",
    "deterministic_max_cases_per_run",
    "deterministic_source_allowlist",
    "deterministic_instruction_allowlist",
  ].join(",");
  const { data, error } = await client.from("makesafe_cron_settings")
    .select(columns)
    .eq("id", true)
    .maybeSingle();
  if (error) {
    const missingControls = String(error.code || "") === "42703" ||
      /deterministic_(?:selection_mode|max_cases_per_run|source_allowlist|instruction_allowlist).*(?:does not exist|schema cache|column)/i
        .test(error.message || "");
    if (!missingControls) {
      throw new Error(
        `deterministic rollout controls read failed: ${error.message || error}`,
      );
    }
    return standingFullOpenControls();
  }
  const selectionMode = data?.deterministic_selection_mode;
  const sourcePostIds = exactAllowlist(
    data?.deterministic_source_allowlist,
    "deterministic source allowlist",
  );
  const instructionKeys = exactAllowlist(
    data?.deterministic_instruction_allowlist,
    "deterministic instruction allowlist",
  );
  const hasAllowlist = sourcePostIds.length > 0 || instructionKeys.length > 0;
  const maxCases = Number(data?.deterministic_max_cases_per_run);
  const capValid = Number.isInteger(maxCases) &&
    maxCases >= 1 && maxCases <= MAX_CASES_PER_RUN;
  // Pre-migration legacy default: selection_mode still holds its 'exact' column
  // default and both allowlists are empty. The migration's CHECK constraint makes
  // 'exact' unreachable once applied, so this shape can only be the not-yet-migrated
  // row; resolve it to the bounded standing full-open behavior.
  if (selectionMode === "exact" && !hasAllowlist) {
    return standingFullOpenControls(
      capValid ? maxCases : STANDING_DEFAULT_MAX_CASES,
    );
  }
  if (selectionMode !== "full_open") {
    throw new Error(
      "deterministic standing selection mode must be full_open",
    );
  }
  if (!capValid) {
    throw new Error(
      `deterministic rollout cap must be an integer between 1 and ${MAX_CASES_PER_RUN}`,
    );
  }
  if (hasAllowlist) {
    throw new Error(
      "deterministic standing full_open mode requires empty exact allowlists",
    );
  }
  return {
    mode: "deterministic",
    selectionMode: "full_open",
    maxCases,
    sourcePostIds,
    instructionKeys,
  };
}

// Pages like fetchAll but never reads more than `cap` rows, so a caller's read
// cost is a constant it chose rather than a function of how much history matches.
async function fetchCapped(
  cap: number,
  queryFactory: (from: number, to: number) => Promise<any>,
): Promise<any[]> {
  const rows: any[] = [];
  while (rows.length < cap) {
    const size = Math.min(SOURCE_PAGE_SIZE, cap - rows.length);
    const result = await queryFactory(rows.length, rows.length + size - 1);
    if (result.error) {
      throw new Error(result.error.message || String(result.error));
    }
    const page = result.data || [];
    rows.push(...page);
    if (page.length < size) break;
  }
  return rows.slice(0, cap);
}

// Graph post ids and deterministic instruction keys are long. Keep PostgREST
// .in() URLs comfortably below gateway limits rather than batching by a
// row-count that is safe only for UUIDs.
function chunk<T>(values: readonly T[], size = 25): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    result.push(values.slice(i, i + size) as T[]);
  }
  return result;
}

interface DurableSourceFateSnapshot {
  final: Set<string>;
  transient: Set<string>;
  unfated: Set<string>;
  invalid: Map<string, { final: number; issues: number }>;
}

async function readDurableSourceFates(
  client: any,
  postIds: readonly string[],
): Promise<DurableSourceFateSnapshot> {
  const unique = [...new Set(postIds)].filter(Boolean);
  const caseCounts = new Map<string, number>();
  const nonWork = new Set<string>();
  const issueCounts = new Map<string, number>();
  for (const ids of chunk(unique)) {
    const [sourcesResult, exclusionsResult, eventsResult] = await Promise.all([
      client.from("makesafe_intake_case_sources")
        .select("post_id")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("post_id", ids),
      client.from("email_classifier_exclusions")
        .select("post_id")
        .eq("mailbox", SES_MAILBOX)
        .in("post_id", ids),
      client.from("email_events_raw")
        .select("post_id,change_type")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("post_id", ids),
    ]);
    for (
      const [label, result] of [
        ["case source", sourcesResult],
        ["classifier exclusion", exclusionsResult],
        ["source event", eventsResult],
      ] as const
    ) {
      if (result.error) {
        throw new Error(
          `durable source fate ${label} read failed: ${
            result.error.message || result.error
          }`,
        );
      }
    }
    for (const row of sourcesResult.data || []) {
      caseCounts.set(row.post_id, (caseCounts.get(row.post_id) || 0) + 1);
    }
    for (const row of exclusionsResult.data || []) {
      nonWork.add(row.post_id);
    }
    for (const row of eventsResult.data || []) {
      if (row.change_type === "excluded") {
        nonWork.add(row.post_id);
      } else if (parseIntakeSourceIssueReason(row.change_type)) {
        issueCounts.set(row.post_id, (issueCounts.get(row.post_id) || 0) + 1);
      }
    }
  }

  const snapshot: DurableSourceFateSnapshot = {
    final: new Set(),
    transient: new Set(),
    unfated: new Set(),
    invalid: new Map(),
  };
  for (const postId of unique) {
    const finalCount = (caseCounts.get(postId) || 0) +
      (nonWork.has(postId) ? 1 : 0);
    const issueCount = issueCounts.get(postId) || 0;
    if (finalCount === 1) {
      snapshot.final.add(postId);
    } else if (finalCount === 0 && issueCount > 0) {
      snapshot.transient.add(postId);
    } else if (finalCount === 0 && issueCount === 0) {
      snapshot.unfated.add(postId);
    } else {
      snapshot.invalid.set(postId, {
        final: finalCount,
        issues: issueCount,
      });
    }
  }
  return snapshot;
}

function assertValidSourceFates(snapshot: DurableSourceFateSnapshot): void {
  const invalid = snapshot.invalid.entries().next().value as
    | [string, { final: number; issues: number }]
    | undefined;
  if (!invalid) return;
  const [postId, counts] = invalid;
  throw new Error(
    `source fate assertion failed for ${postId}: ${counts.final} final, ${counts.issues} open issues`,
  );
}

async function readRecentUnfatedIdentifiers(
  client: any,
  options: {
    since: string;
    cap: number;
    onlyUnscanned: boolean;
    excludedPostIds: ReadonlySet<string>;
  },
): Promise<{ rows: any[]; capReached: boolean }> {
  if (options.cap === 0) return { rows: [], capReached: true };
  const selected: any[] = [];
  let before: { receivedAt: string; postId: string } | null = null;
  let exhausted = false;
  while (selected.length < options.cap && !exhausted) {
    let query = client.from("emails").select("post_id,received_at")
      .eq("mailbox", SES_MAILBOX)
      .gte("received_at", options.since);
    if (before) {
      query = query.or(
        `received_at.lt."${before.receivedAt}",and(received_at.eq."${before.receivedAt}",post_id.lt."${before.postId}")`,
      );
    }
    if (options.onlyUnscanned) query = query.is("makesafe_scanned_at", null);
    const { data, error } = await query
      .order("received_at", { ascending: false })
      .order("post_id", { ascending: false })
      .limit(RECENT_IDENTIFIER_PAGE_SIZE);
    if (error) {
      throw new Error(
        `recent source identifier read failed: ${error.message || error}`,
      );
    }
    const page = data || [];
    exhausted = page.length < RECENT_IDENTIFIER_PAGE_SIZE;
    const last = page.at(-1);
    if (last?.post_id && last?.received_at) {
      before = {
        receivedAt: String(last.received_at),
        postId: String(last.post_id),
      };
    }
    const candidates = page.filter((row: any) =>
      row?.post_id && !options.excludedPostIds.has(String(row.post_id))
    );
    const fates = await readDurableSourceFates(
      client,
      candidates.map((row: any) => String(row.post_id)),
    );
    assertValidSourceFates(fates);
    for (const row of candidates) {
      const postId = String(row.post_id);
      if (fates.final.has(postId)) continue;
      selected.push(row);
      if (selected.length >= options.cap) break;
    }
    if (page.length === 0) exhausted = true;
  }
  return {
    rows: selected,
    // Reaching the physical-source allowance means more eligible rows may sit
    // behind it. Exhausting the identifier queue proves the opposite.
    capReached: selected.length >= options.cap,
  };
}

function linksFromBody(
  postId: string,
  body: string | null,
): Array<{ url: string; label: null; sourcePostId: string }> {
  const found = new Set<string>();
  for (const match of String(body || "").matchAll(/https:\/\/[^\s<>"']+/gi)) {
    found.add(match[0].replace(/[),.;]+$/, ""));
  }
  return [...found].map((url) => ({ url, label: null, sourcePostId: postId }));
}

interface SyntheticLivefireRowAuth {
  marker: string;
  subject: string;
  bodyContent: string;
  bodyPreview: string;
}

async function authoriseSyntheticLivefireRow(
  row: any,
  secret: string,
): Promise<void> {
  if (!secret || row[SYNTHETIC_LIVEFIRE_AUTH]) return;
  const receivedAtMs = Date.parse(String(row.received_at || ""));
  if (!Number.isFinite(receivedAtMs)) return;
  const combined = [
    row.subject || "",
    row.body_content || "",
    row.body_preview || "",
  ].join("\n");
  const verified = await verifySyntheticLivefireMarker({
    value: combined,
    sender: row.from_email,
    mailbox: SES_MAILBOX,
    // Admission is anchored to the immutable Graph receive time, not scan time.
    // A later deterministic replay must classify the same captured source the
    // same way after the short injection token itself has expired.
    nowMs: receivedAtMs,
    secret,
  });
  if (!verified) return;
  const subject = stripSyntheticLivefireSignature(row.subject);
  const bodyContent = stripSyntheticLivefireSignature(row.body_content);
  const bodyPreview = stripSyntheticLivefireSignature(row.body_preview);
  // A valid token authorises only the ref it signed. Requiring the same reserved
  // ref in the ordinary fixture content prevents a signed token from turning an
  // unrelated own-mail message into a synthetic work order.
  if (
    !`${subject}\n${bodyContent}\n${bodyPreview}`.toUpperCase().includes(
      verified.ref,
    )
  ) return;
  Object.defineProperty(row, SYNTHETIC_LIVEFIRE_AUTH, {
    value: {
      marker: verified.marker,
      subject,
      bodyContent,
      bodyPreview,
    } satisfies SyntheticLivefireRowAuth,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

async function authoriseSyntheticLivefireRows(
  rows: readonly any[],
): Promise<void> {
  // The sender and ops-api share this stable operator-owned secret. Do not bind
  // fixture admission to Supabase's database key format or rotation lifecycle.
  const secret = Deno.env.get("SW_API_KEY") || "";
  if (!secret) return;
  await Promise.all(
    rows.map((row) => authoriseSyntheticLivefireRow(row, secret)),
  );
}

function sourceItemFromEmailRow(
  row: any,
  attachments: readonly DeterministicAttachment[] = [],
): DeterministicSourceItem {
  const livefire = row[SYNTHETIC_LIVEFIRE_AUTH] as
    | SyntheticLivefireRowAuth
    | undefined;
  const rawBody = livefire?.bodyContent || livefire?.bodyPreview ||
    row.body_content || row.body_preview || "";
  // Match the proven legacy intake shape: regexes receive readable text, not a
  // newline-free HTML document whose tags hide labels and make address captures
  // consume the rest of a reply chain. Links still come from the raw body.
  const body = stripEmailHtmlForTrade(rawBody) ||
    livefire?.bodyPreview || row.body_preview || "";
  return {
    postId: row.post_id,
    internetMessageId: row.internet_message_id || null,
    conversationId: row.conversation_id || null,
    threadId: row.thread_id || null,
    fromEmail: row.from_email || null,
    fromName: row.from_name || null,
    subject: livefire?.subject || row.subject || null,
    body,
    receivedAt: row.received_at,
    attachments: [...attachments],
    links: linksFromBody(row.post_id, rawBody),
    direction: livefire
      ? "inbound"
      : isOwnDomain(deriveFromDomain(row.from_email))
      ? "own_outbound"
      : "inbound",
    syntheticLivefireMarker: livefire?.marker || null,
  };
}

async function recentExceptionClosureByInstruction(
  client: any,
  recentRows: readonly any[],
  profiles: readonly DeterministicCompanyProfile[],
): Promise<Map<string, Set<string>>> {
  if (!recentRows.length) return new Map();
  const preliminary = buildDeterministicIntakePlan(
    recentRows.map((row) => sourceItemFromEmailRow(row)),
    profiles,
  );
  const recentPostIds = new Set(
    recentRows.map((row) => String(row.post_id)).filter(Boolean),
  );
  const selectedCases = preliminary.cases.filter((intakeCase) =>
    intakeCase.sourcePostIds.some((postId) => recentPostIds.has(postId))
  );
  const persistedByInstruction = new Map<string, any>();
  for (const keys of chunk(selectedCases.map((item) => item.instructionKey))) {
    const { data, error } = await client.from("makesafe_intake_cases")
      .select("id,instruction_key,state")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("instruction_key", keys);
    if (error) {
      throw new Error(
        `recent exception closure case read failed: ${error.message || error}`,
      );
    }
    for (const row of data || []) {
      if (row?.id && row?.instruction_key && row.state === "exception") {
        persistedByInstruction.set(row.instruction_key, row);
      }
    }
  }
  const persistedSources = await readPersistedSourcePostIds(
    client,
    [...persistedByInstruction.values()].map((row) => String(row.id)),
  );
  const result = new Map<string, Set<string>>();
  for (const [instructionKey, row] of persistedByInstruction) {
    const direct = [...(persistedSources.get(String(row.id)) || [])];
    const authority = await resolvePersistedSourceAuthorities(client, direct);
    result.set(
      instructionKey,
      new Set([...direct, ...authority.seedPostIds]),
    );
  }
  return result;
}

function allocateRecentExceptionClosures(
  recentRows: readonly any[],
  profiles: readonly DeterministicCompanyProfile[],
  closureByInstruction: ReadonlyMap<string, ReadonlySet<string>>,
  excludedPostIds: ReadonlySet<string>,
  cap: number,
): {
  recentPostIds: Set<string>;
  closurePostIds: Set<string>;
  deferredPostIds: Set<string>;
} {
  const preliminary = buildDeterministicIntakePlan(
    recentRows.map((row) => sourceItemFromEmailRow(row)),
    profiles,
  );
  const order = new Map(
    recentRows.map((row, index) => [String(row.post_id), index]),
  );
  const groups = preliminary.cases.map((intakeCase) => ({
    instructionKey: intakeCase.instructionKey,
    recentPostIds: intakeCase.sourcePostIds.filter((postId) =>
      order.has(postId)
    ),
  })).filter((group) => group.recentPostIds.length).sort((left, right) =>
    Math.min(...left.recentPostIds.map((postId) => order.get(postId)!)) -
    Math.min(...right.recentPostIds.map((postId) => order.get(postId)!))
  );
  const grouped = new Set(groups.flatMap((group) => group.recentPostIds));
  for (const row of recentRows) {
    const postId = String(row.post_id);
    if (!grouped.has(postId)) {
      groups.push({ instructionKey: "", recentPostIds: [postId] });
    }
  }

  const allocated = new Set<string>();
  const selectedRecent = new Set<string>();
  const selectedClosure = new Set<string>();
  const deferred = new Set<string>();
  for (const group of groups) {
    const closure = [
      ...(closureByInstruction.get(group.instructionKey) || []),
    ].filter((postId) => !excludedPostIds.has(postId));
    const required = new Set([...group.recentPostIds, ...closure]);
    const next = new Set([...allocated, ...required]);
    if (next.size > cap) {
      for (const postId of group.recentPostIds) deferred.add(postId);
      continue;
    }
    for (const postId of required) allocated.add(postId);
    for (const postId of group.recentPostIds) selectedRecent.add(postId);
    for (const postId of closure) selectedClosure.add(postId);
  }
  return {
    recentPostIds: selectedRecent,
    closurePostIds: selectedClosure,
    deferredPostIds: deferred,
  };
}

// Resolves allowlisted instruction keys to the source ids their persisted case
// already accounts for, before the bounded window read. Those ids then seed the
// read by id exactly like the source allowlist, so an instruction key that has a
// case is cap-proof and a cap-induced miss can never be reported as a stale key.
// Keys with no persisted case (or a pre-migration DB) simply stay unresolved:
// they are then treated as cap-exposed rather than stale on a capped run.
async function resolveInstructionKeySeeds(
  client: any,
  instructionKeys: readonly string[],
): Promise<{ postIds: string[]; capProofKeys: Set<string> }> {
  const postIds: string[] = [];
  const capProofKeys = new Set<string>();
  if (!instructionKeys.length) return { postIds, capProofKeys };
  const keyByCaseId = new Map<string, string>();
  try {
    for (const keys of chunk(instructionKeys)) {
      const { data, error } = await client.from("makesafe_intake_cases")
        .select("id,instruction_key")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("instruction_key", keys);
      if (error) return { postIds: [], capProofKeys: new Set() };
      for (const row of (data || [])) {
        if (row?.id && row?.instruction_key) {
          keyByCaseId.set(row.id, row.instruction_key);
        }
      }
    }
    for (const ids of chunk([...keyByCaseId.keys()])) {
      const { data, error } = await client.from("makesafe_intake_case_sources")
        .select("post_id,case_id")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("case_id", ids);
      if (error) return { postIds: [], capProofKeys: new Set() };
      for (const row of (data || [])) {
        if (!row?.post_id) continue;
        postIds.push(row.post_id);
        const key = keyByCaseId.get(row.case_id);
        if (key) capProofKeys.add(key);
      }
    }
  } catch {
    return { postIds: [], capProofKeys: new Set() };
  }
  return { postIds, capProofKeys };
}

interface PersistedSourceAuthority {
  id: string;
  instruction_key: string;
  cycle: number;
  parent_relation: DeterministicCasePlan["parentRelation"];
  source_fingerprint: string | null;
  state: string;
  job_id: string | null;
}

interface SourceAuthorityCorrection {
  id: string;
  source_post_id: string;
  legacy_case_id: string | null;
  effective_case_id: string | null;
  target_job_id: string | null;
  expected_identity_key: string;
}

interface SourceAuthorityCorrectionSupersession {
  source_post_id: string;
  superseded_correction_id: string;
  prior_authority_case_id: string;
  effective_case_id: string;
  expected_identity_key: string | null;
}

// An exact source that is already canonical-accounted is stronger authority than
// whichever correlated neighbours happen to share this run's moving capped page.
// Seed its complete persisted source closure before planning, then bind the plan
// back to the persisted case below. Without both halves, a later cursor page can
// re-key the same source as a new sibling and defeat idempotency.
async function resolvePersistedSourceAuthorities(
  client: any,
  sourcePostIds: readonly string[],
): Promise<{
  byPostId: Map<string, PersistedSourceAuthority>;
  targetJobByPostId: Map<string, string>;
  expectedIdentityByPostId: Map<string, string>;
  seedPostIds: string[];
}> {
  const byPostId = new Map<string, PersistedSourceAuthority>();
  const targetJobByPostId = new Map<string, string>();
  const expectedIdentityByPostId = new Map<string, string>();
  if (!sourcePostIds.length) {
    return {
      byPostId,
      targetJobByPostId,
      expectedIdentityByPostId,
      seedPostIds: [],
    };
  }

  const caseIdByPostId = new Map<string, string>();
  const correctionIdByPostId = new Map<string, string>();
  for (const ids of chunk(sourcePostIds)) {
    const { data, error } = await client.from("makesafe_intake_case_sources")
      .select("post_id,case_id")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("post_id", ids);
    if (error) {
      throw new Error(
        `deterministic source authority read failed: ${error.message || error}`,
      );
    }
    for (const row of data || []) {
      if (row?.post_id && row?.case_id) {
        caseIdByPostId.set(row.post_id, row.case_id);
      }
    }
  }

  // The original source ledger is append-only. Parser corrections therefore
  // overlay effective authority here instead of rewriting historical ownership.
  // A target_job_id is a separately guarded instruction to account a fresh source
  // against an already-created operational job without drafting or minting again.
  for (const ids of chunk(sourcePostIds)) {
    const { data, error } = await client.from(
      "makesafe_intake_source_authority_corrections",
    )
      .select(
        "id,source_post_id,legacy_case_id,effective_case_id,target_job_id,expected_identity_key",
      )
      .eq("org_id", DEFAULT_ORG_ID)
      .in("source_post_id", ids);
    if (error) {
      throw new Error(
        `deterministic source correction read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of (data || []) as SourceAuthorityCorrection[]) {
      const actualLegacy = caseIdByPostId.get(row.source_post_id) || null;
      if (
        row.legacy_case_id && actualLegacy !== row.legacy_case_id
      ) {
        throw new Error(
          "deterministic source correction legacy authority mismatch; reconciliation required",
        );
      }
      if (row.effective_case_id) {
        caseIdByPostId.set(row.source_post_id, row.effective_case_id);
      }
      correctionIdByPostId.set(row.source_post_id, row.id);
      if (row.target_job_id) {
        targetJobByPostId.set(row.source_post_id, row.target_job_id);
      }
      expectedIdentityByPostId.set(
        row.source_post_id,
        row.expected_identity_key,
      );
    }
  }

  // The first correction ledger is deliberately one-row-per-source and
  // append-only. A reviewed second-round split therefore supersedes its
  // effective authority in a separate immutable ledger. Validate both the
  // correction row and its resulting authority before applying the overlay;
  // stale reconciliation data must fail loudly instead of silently rebinding.
  for (const ids of chunk(sourcePostIds)) {
    const { data, error } = await client.from(
      "makesafe_intake_source_authority_correction_supersessions",
    )
      .select(
        "source_post_id,superseded_correction_id,prior_authority_case_id,effective_case_id,expected_identity_key",
      )
      .eq("org_id", DEFAULT_ORG_ID)
      .in("source_post_id", ids);
    if (error) {
      throw new Error(
        `deterministic source correction supersession read failed: ${
          error.message || error
        }`,
      );
    }
    for (
      const row of (data || []) as SourceAuthorityCorrectionSupersession[]
    ) {
      if (
        correctionIdByPostId.get(row.source_post_id) !==
          row.superseded_correction_id
      ) {
        throw new Error(
          "deterministic source correction supersession target mismatch; reconciliation required",
        );
      }
      if (
        caseIdByPostId.get(row.source_post_id) !==
          row.prior_authority_case_id
      ) {
        throw new Error(
          "deterministic source correction supersession prior authority mismatch; reconciliation required",
        );
      }
      caseIdByPostId.set(row.source_post_id, row.effective_case_id);
      if (row.expected_identity_key) {
        expectedIdentityByPostId.set(
          row.source_post_id,
          row.expected_identity_key,
        );
      } else {
        expectedIdentityByPostId.delete(row.source_post_id);
      }
    }
  }

  const authorityByCaseId = new Map<string, PersistedSourceAuthority>();
  for (const ids of chunk([...new Set(caseIdByPostId.values())])) {
    const { data, error } = await client.from("makesafe_intake_cases")
      .select(
        "id,instruction_key,cycle,parent_relation,source_fingerprint,state,job_id",
      )
      .eq("org_id", DEFAULT_ORG_ID)
      .in("id", ids);
    if (error) {
      throw new Error(
        `deterministic source authority case read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of data || []) {
      if (row?.id && row?.instruction_key) authorityByCaseId.set(row.id, row);
    }
  }

  for (const [postId, caseId] of caseIdByPostId) {
    const authority = authorityByCaseId.get(caseId);
    if (!authority) {
      throw new Error(
        "deterministic source authority points to an unreadable canonical case",
      );
    }
    byPostId.set(postId, authority);
  }
  const persistedSources = await readPersistedSourcePostIds(
    client,
    [...authorityByCaseId.keys()],
  );
  const correctedSourcePostIds: string[] = [];
  for (const ids of chunk([...authorityByCaseId.keys()])) {
    const { data, error } = await client.from(
      "makesafe_intake_source_authority_corrections",
    )
      .select("source_post_id,effective_case_id")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("effective_case_id", ids);
    if (error) {
      throw new Error(
        `deterministic corrected source closure read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of data || []) {
      if (row?.source_post_id) correctedSourcePostIds.push(row.source_post_id);
    }
  }
  for (const ids of chunk([...authorityByCaseId.keys()])) {
    const { data, error } = await client.from(
      "makesafe_intake_source_authority_correction_supersessions",
    )
      .select("source_post_id,effective_case_id")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("effective_case_id", ids);
    if (error) {
      throw new Error(
        `deterministic superseded source closure read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of data || []) {
      if (row?.source_post_id) correctedSourcePostIds.push(row.source_post_id);
    }
  }
  const seedPostIds = [
    ...new Set([
      ...[...persistedSources.values()].flatMap((ids) => [...ids]),
      ...correctedSourcePostIds,
    ]),
  ];
  return {
    byPostId,
    targetJobByPostId,
    expectedIdentityByPostId,
    seedPostIds,
  };
}

export async function resolveDeterministicDraftMintAuthority(
  client: any,
  input: {
    deterministicKey?: string | null;
    sourcePostIds?: readonly string[];
  },
): Promise<{ caseId: string; sourcePostIds: string[] } | null> {
  let sourcePostIds = [
    ...new Set(
      (input.sourcePostIds || [])
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  ].sort();

  if (!sourcePostIds.length) {
    const deterministicKey = String(input.deterministicKey || "").trim();
    const instructionKeys = [
      ...new Set([
        deterministicKey,
        deterministicKey.startsWith("draft:")
          ? deterministicKey.slice("draft:".length)
          : "",
      ].filter(Boolean)),
    ];
    if (instructionKeys.length) {
      const { data, error } = await client.from("makesafe_intake_cases")
        .select("id,instruction_key")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("instruction_key", instructionKeys);
      if (error) {
        throw new Error(
          `deterministic draft authority case read failed: ${
            error.message || error
          }`,
        );
      }
      const preferredInstructionKey = deterministicKey.startsWith("draft:")
        ? deterministicKey.slice("draft:".length)
        : deterministicKey;
      const intakeCase = (data || []).find(
        (row: any) => row?.instruction_key === preferredInstructionKey,
      ) || (data || [])[0];
      if (intakeCase?.id) {
        const persistedSources = await readPersistedSourcePostIds(
          client,
          [intakeCase.id],
        );
        sourcePostIds = [
          ...new Set(persistedSources.get(intakeCase.id) || []),
        ].sort();
      }
    }
  }

  if (!sourcePostIds.length) return null;
  const resolved = await resolvePersistedSourceAuthorities(
    client,
    sourcePostIds,
  );
  const caseIds = new Set<string>();
  for (const sourcePostId of sourcePostIds) {
    const authority = resolved.byPostId.get(sourcePostId);
    if (!authority?.id) {
      throw new Error(
        "deterministic draft source does not have canonical case authority",
      );
    }
    caseIds.add(authority.id);
  }
  if (caseIds.size !== 1) {
    throw new Error(
      "deterministic draft sources resolve to multiple canonical cases",
    );
  }
  return {
    caseId: [...caseIds][0],
    sourcePostIds,
  };
}

// Live scanning and dark observation sweep the same window independently, so each
// owns its own position. Sharing one column would make a live run skip rows an
// observe run had already passed, and would make pre-cutover observation depend on
// live runs that do not exist yet.
const LIVE_CURSOR_COLUMNS: CursorColumns = {
  at: "deterministic_scan_cursor_at",
  postId: "deterministic_scan_cursor_post_id",
};
const OBSERVE_CURSOR_COLUMNS: CursorColumns = {
  at: "deterministic_observe_cursor_at",
  postId: "deterministic_observe_cursor_post_id",
};

// The sweep position is a (received_at, post_id) tuple, not a bare timestamp. A
// bare timestamp cursor advanced with `.gt(received_at)` skips every row sharing
// the boundary timestamp, so more rows at one received_at than the read cap could
// permanently strand the overflow. Pairing the tie-breaker post_id makes the
// completeness guarantee hold for any timestamp collision, not just probabilistically.
type CursorColumns = { at: string; postId: string };
type SweepCursor = { receivedAt: string; postId: string };

// The sweep cursor is deliberately tolerant on both ends. A pre-migration DB, or
// a health row that has never been written, simply sweeps from the oldest row
// every run; that is the old behaviour, not a new failure. Losing the cursor
// costs coverage, so the run says so through a caveat rather than throwing.
async function readScanCursor(
  client: any,
  columns: CursorColumns,
): Promise<SweepCursor | null> {
  try {
    const { data, error } = await client.from("makesafe_intake_health")
      .select(`${columns.at},${columns.postId}`)
      .eq("id", true)
      .maybeSingle();
    if (error) return null;
    const receivedAt = data?.[columns.at] ?? null;
    if (receivedAt == null) return null;
    // A legacy row that stored only the timestamp resolves to an empty post_id,
    // which the tuple filter treats as "the start of this timestamp" and re-reads
    // the boundary rows rather than skipping them - safe, and self-corrects on the
    // next persist.
    return {
      receivedAt: String(receivedAt),
      postId: String(data?.[columns.postId] ?? ""),
    };
  } catch {
    return null;
  }
}

async function persistScanCursor(
  client: any,
  columns: CursorColumns,
  cursor: SweepCursor | null,
): Promise<boolean> {
  try {
    const { error } = await client.from("makesafe_intake_health").upsert({
      id: true,
      [columns.at]: cursor?.receivedAt ?? null,
      [columns.postId]: cursor?.postId ?? null,
    }, { onConflict: "id" });
    return !error;
  } catch {
    return false;
  }
}

function allEligiblePdfAttachments(
  source: DeterministicSourceItem,
): DeterministicAttachment[] {
  return source.attachments.filter((attachment) =>
    attachment.status === "uploaded" && !!attachment.storagePath &&
    (/pdf/i.test(attachment.contentType || "") ||
      /\.pdf$/i.test(attachment.name || ""))
  ).sort((a, b) => {
    const score = (attachment: DeterministicAttachment) =>
      /work\s*order|works\s*order|(?:^|[^A-Z])WO(?:[^A-Z]|$)/i.test(
          attachment.name || "",
        )
        ? 0
        : 1;
    return score(a) - score(b) ||
      String(a.name || "").localeCompare(String(b.name || "")) ||
      a.id.localeCompare(b.id);
  });
}

function eligiblePdfAttachments(
  source: DeterministicSourceItem,
): DeterministicAttachment[] {
  return allEligiblePdfAttachments(source).slice(
    0,
    MAX_PDF_ATTACHMENTS_PER_SOURCE,
  );
}

function pdfDocument(
  source: DeterministicSourceItem,
  attachment: DeterministicAttachment,
  values: Partial<DeterministicPdfDocument>,
): DeterministicPdfDocument {
  return {
    sourcePostId: source.postId,
    attachmentId: attachment.id,
    attachmentName: attachment.name,
    status: "quarantined",
    text: null,
    charCount: 0,
    pageCount: null,
    extractor: null,
    truncated: false,
    reason: null,
    sha256: attachment.sha256 ?? null,
    ...values,
  };
}

function persistedPdfDocument(
  source: DeterministicSourceItem,
  attachment: DeterministicAttachment,
): DeterministicPdfDocument | null {
  const status = attachment.pdfExtractionStatus;
  if (status === "extracted" && attachment.pdfExtractionText) {
    return pdfDocument(source, attachment, {
      status: "extracted",
      text: attachment.pdfExtractionText,
      charCount: Number(
        attachment.pdfExtractionCharCount ||
          attachment.pdfExtractionText.length,
      ),
      pageCount: attachment.pdfExtractionPageCount ?? null,
      extractor: attachment.pdfExtractionExtractor || null,
      truncated: attachment.pdfExtractionTruncated === true,
      reason: null,
    });
  }
  if (status === "quarantined") {
    return pdfDocument(source, attachment, {
      status: "quarantined",
      text: null,
      charCount: Number(attachment.pdfExtractionCharCount || 0),
      pageCount: attachment.pdfExtractionPageCount ?? null,
      extractor: attachment.pdfExtractionExtractor || null,
      truncated: attachment.pdfExtractionTruncated === true,
      reason: attachment.pdfExtractionReason || "no_usable_text",
    });
  }
  if (["pending", "processing", "failed"].includes(status || "")) {
    return pdfDocument(source, attachment, {
      status: "deferred",
      reason: "pdf_extraction_pending",
    });
  }
  return null;
}

export async function enrichSourcesWithPdfText(
  client: any,
  sources: readonly DeterministicSourceItem[],
  priorityPostIds: readonly string[] = [],
  recentPostIds: readonly string[] = [],
): Promise<DeterministicSourceItem[]> {
  // Three strict tiers, never one flat set. Exact diagnostic seeds are by
  // construction old (operator allowlist, already-persisted case sources), so
  // folding them in with the bounded recent half would let a burst of newer mail
  // spend the whole extraction budget before an explicitly seeded re-plan.
  const priority = new Set(priorityPostIds);
  const recent = new Set(
    [...recentPostIds].filter((postId) => !priority.has(postId)),
  );
  const tierOf = (postId: string) =>
    priority.has(postId) ? 0 : recent.has(postId) ? 1 : 2;
  const ordered = [...sources].sort((a, b) => {
    const tierA = tierOf(a.postId);
    const tierB = tierOf(b.postId);
    if (tierA !== tierB) return tierA - tierB;
    // New builder work must reach the PDF budget before old replay traffic, so
    // the newest recent source wins inside a burst. Seeds and non-priority sweep
    // rows retain oldest-first ordering so backlog recovery makes forward progress.
    const timeDifference = tierA === 1
      ? b.receivedAt.localeCompare(a.receivedAt)
      : a.receivedAt.localeCompare(b.receivedAt);
    return timeDifference || a.postId.localeCompare(b.postId);
  });
  const documentsByPost = new Map<string, DeterministicPdfDocument[]>();
  // Dual-capture twins carry byte-identical PDFs under distinct attachment
  // rows. One deterministic outcome per content hash: the first carrier spends
  // the budget and every sha-identical copy reuses its result, so a twin can
  // never double-spend the extraction cap or end a run with one twin extracted
  // and the other deferred. Transient failures (download/extraction errors)
  // are deliberately not shared; a later copy may still succeed.
  const outcomeBySha = new Map<string, Partial<DeterministicPdfDocument>>();
  const transientPdfReasons = new Set(["download_failed", "extraction_failed"]);
  const shareablePdfOutcome = (document: DeterministicPdfDocument) =>
    document.status === "extracted" ||
    (document.status === "quarantined" &&
      !transientPdfReasons.has(document.reason || ""));
  let attempted = 0;
  for (const source of ordered) {
    if (source.direction === "own_outbound") continue;
    for (const attachment of eligiblePdfAttachments(source)) {
      let document: DeterministicPdfDocument;
      const contentSha = attachment.sha256 || null;
      const shared = contentSha ? outcomeBySha.get(contentSha) : undefined;
      if (shared) {
        documentsByPost.set(source.postId, [
          ...(documentsByPost.get(source.postId) || []),
          pdfDocument(source, attachment, shared),
        ]);
        continue;
      }
      const persisted = persistedPdfDocument(source, attachment);
      if (persisted) {
        // The dedicated belt has already paid the bounded read cost. Reusing its
        // exact deterministic result keeps standing scans cheap and preserves the
        // same classifier/provenance semantics as the former in-process path.
        document = persisted;
      } else if (attempted >= MAX_PDF_EXTRACTIONS_PER_RUN) {
        document = pdfDocument(source, attachment, {
          status: "deferred",
          reason: "pdf_extraction_cap",
        });
      } else if (
        Number(attachment.sizeBytes || 0) > PDF_TEXT_MAX_BYTES
      ) {
        attempted++;
        document = pdfDocument(source, attachment, {
          reason: "pdf_too_large",
        });
      } else {
        attempted++;
        try {
          const storage = client?.storage?.from?.("makesafe-emails");
          const { data: blob, error } = storage
            ? await storage.download(attachment.storagePath!)
            : { data: null, error: new Error("storage unavailable") };
          if (error || !blob) {
            document = pdfDocument(source, attachment, {
              reason: "download_failed",
            });
          } else {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const extracted = await extractPdfText(bytes);
            document = pdfDocument(source, attachment, {
              status: extracted.mode === "text" ? "extracted" : "quarantined",
              text: extracted.mode === "text" ? extracted.text : null,
              charCount: extracted.charCount,
              pageCount: extracted.pageCount ?? null,
              extractor: extracted.extractor ?? null,
              truncated: extracted.truncated === true,
              reason: extracted.mode === "text"
                ? null
                : extracted.note || "no_usable_text",
            });
          }
        } catch {
          document = pdfDocument(source, attachment, {
            reason: "extraction_failed",
          });
        }
      }
      if (
        contentSha && !outcomeBySha.has(contentSha) &&
        shareablePdfOutcome(document)
      ) {
        // Outcome fields only: the shared record must never carry the first
        // carrier's source/attachment identity into a twin's document.
        outcomeBySha.set(contentSha, {
          status: document.status,
          text: document.text,
          charCount: document.charCount,
          pageCount: document.pageCount,
          extractor: document.extractor,
          truncated: document.truncated,
          reason: document.reason,
        });
      }
      documentsByPost.set(source.postId, [
        ...(documentsByPost.get(source.postId) || []),
        document,
      ]);
    }
  }
  return sources.map((source) => ({
    ...source,
    pdfDocuments: documentsByPost.get(source.postId) || [],
  }));
}

async function readInputs(
  client: any,
  options:
    & Required<
      Pick<
        DeterministicRuntimeOptions,
        "days" | "onlyUnscanned" | "nowIso" | "maxSources"
      >
    >
    & { seedPostIds: readonly string[]; cursor: SweepCursor | null },
): Promise<
  {
    sources: DeterministicSourceItem[];
    profiles: DeterministicCompanyProfile[];
    read: DeterministicRuntimeReport["source_read"];
    closureDeferredSources: DeterministicSourceItem[];
    // Internal tuple used to persist sweep progress. Its source-id tie breaker is
    // never copied into the aggregate runtime report.
    nextCursor: SweepCursor | null;
  }
> {
  const since = new Date(Date.parse(options.nowIso) - options.days * 86_400_000)
    .toISOString();
  const columns = [
    "post_id",
    "internet_message_id",
    "conversation_id",
    "thread_id",
    "subject",
    "body_content",
    "body_preview",
    "from_email",
    "from_name",
    "received_at",
    "makesafe_scanned_at",
  ].join(",");
  // Two-part, hard-capped read. One run's cost is the cap, not the size of the
  // mailbox history inside the window, and the cursor-driven sweep half gives the
  // bound a progress guarantee: every in-window source is eventually planned,
  // whether or not anything ever stamps it as scanned.
  const backlogCap = Math.max(
    1,
    Math.floor(options.maxSources * BACKLOG_READ_SHARE),
  );
  const backlogRows = await fetchCapped(
    backlogCap,
    async (from, to) => {
      let query = client.from("emails").select(columns)
        .eq("mailbox", SES_MAILBOX)
        .gte("received_at", since);
      if (options.cursor) {
        const { receivedAt, postId } = options.cursor;
        // Keyset resume on the (received_at, post_id) tuple: strictly after the
        // cursor row, which keeps rows that merely share the boundary received_at.
        query = query
          .gte("received_at", receivedAt)
          .or(
            `received_at.gt."${receivedAt}",and(received_at.eq."${receivedAt}",post_id.gt."${postId}")`,
          );
      }
      return await query
        .order("received_at", { ascending: true })
        .order("post_id", { ascending: true })
        .range(from, to);
    },
  );
  const recentCap = Math.max(0, options.maxSources - backlogRows.length);
  const recentIdentifiers = await readRecentUnfatedIdentifiers(client, {
    since,
    cap: recentCap,
    onlyUnscanned: options.onlyUnscanned,
    excludedPostIds: new Set(
      backlogRows.map((row) => String(row.post_id)).filter(Boolean),
    ),
  });
  const recentByPostId = new Map<string, any>();
  for (
    const ids of chunk(
      recentIdentifiers.rows.map((row) => String(row.post_id)),
    )
  ) {
    const { data, error } = await client.from("emails").select(columns)
      .eq("mailbox", SES_MAILBOX)
      .in("post_id", ids);
    if (error) {
      throw new Error(
        `recent source body read failed: ${error.message || error}`,
      );
    }
    for (const row of data || []) {
      if (row?.post_id) recentByPostId.set(String(row.post_id), row);
    }
  }
  let recentRows = recentIdentifiers.rows.flatMap((identifier) => {
    const row = recentByPostId.get(String(identifier.post_id));
    return row ? [row] : [];
  });
  if (recentRows.length !== recentIdentifiers.rows.length) {
    throw new Error(
      "recent source body read did not resolve every selected identifier",
    );
  }
  const { data: companies, error: companyError } = await client.from(
    "makesafe_companies",
  )
    .select("id,slug,name,sender_patterns,parsing_rules")
    .eq("active", true);
  if (companyError) {
    throw new Error(
      `makesafe_companies read failed: ${companyError.message || companyError}`,
    );
  }
  const profiles = (companies || []).map((row: any) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    senderPatterns: Array.isArray(row.sender_patterns)
      ? row.sender_patterns
      : [],
    parsingRules: row.parsing_rules || null,
  }));
  await authoriseSyntheticLivefireRows([...backlogRows, ...recentRows]);

  // A fresh physical source can reopen an already-persisted exception. Preserve
  // the exact-selection rule: plan with the complete authoritative source
  // closure, never with whichever partial recent page happened to arrive. Unlike
  // operator seeds, this automatic closure consumes the recent physical-row
  // allowance; an oversized closure is deferred visibly instead of escaping the
  // four-source/eight-PDF standing bound.
  const backlogPostIds = new Set(
    backlogRows.map((row) => String(row.post_id)).filter(Boolean),
  );
  const closureByInstruction = await recentExceptionClosureByInstruction(
    client,
    recentRows,
    profiles,
  );
  const closureAllocation = allocateRecentExceptionClosures(
    recentRows,
    profiles,
    closureByInstruction,
    backlogPostIds,
    recentCap,
  );
  const deferredRows = recentRows.filter((row) =>
    closureAllocation.deferredPostIds.has(String(row.post_id))
  );
  recentRows = recentRows.filter((row) =>
    closureAllocation.recentPostIds.has(String(row.post_id))
  );
  const closureRowsByPostId = new Map<string, any>();
  const missingClosurePostIds = [...closureAllocation.closurePostIds].filter(
    (postId) =>
      !backlogPostIds.has(postId) &&
      !closureAllocation.recentPostIds.has(postId),
  );
  for (const ids of chunk(missingClosurePostIds)) {
    const { data, error } = await client.from("emails").select(columns)
      .eq("mailbox", SES_MAILBOX)
      .in("post_id", ids);
    if (error) {
      throw new Error(
        `recent exception closure source read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of data || []) {
      if (row?.post_id) closureRowsByPostId.set(String(row.post_id), row);
    }
  }
  if (closureRowsByPostId.size !== missingClosurePostIds.length) {
    throw new Error(
      "recent exception closure did not resolve every required source",
    );
  }
  const closureRows = missingClosurePostIds.map((postId) =>
    closureRowsByPostId.get(postId)
  );
  const byPostId = new Map<string, any>();
  for (const row of [...backlogRows, ...recentRows, ...closureRows]) {
    if (row?.post_id) byPostId.set(row.post_id, row);
  }
  const windowRows = byPostId.size;
  const missingSeeds = [...new Set(options.seedPostIds)].filter((postId) =>
    !byPostId.has(postId)
  );
  let seedRows = 0;
  for (const ids of chunk(missingSeeds)) {
    const { data, error } = await client.from("emails").select(columns)
      .eq("mailbox", SES_MAILBOX)
      .in("post_id", ids);
    if (error) {
      throw new Error(
        `emails allowlist read failed: ${error.message || error}`,
      );
    }
    for (const row of (data || [])) {
      if (row?.post_id && !byPostId.has(row.post_id)) {
        byPostId.set(row.post_id, row);
        seedRows++;
      }
    }
  }
  const emails = [...byPostId.values()].sort((a, b) =>
    String(a.received_at).localeCompare(String(b.received_at))
  );
  // Closure and allowlist rows may have been fetched after the first admission
  // pass. Re-run the pure verifier over the final bounded set before projection.
  await authoriseSyntheticLivefireRows(emails);
  const postIds = emails.map((row) => row.post_id).filter(Boolean);
  const attachmentRows: any[] = [];
  for (const ids of chunk(postIds)) {
    const { data, error } = await client.from("email_attachments")
      .select(
        "id,email_id,name,content_type,storage_path,status,size_bytes,sha256,pdf_extraction_status,pdf_extraction_text,pdf_extraction_char_count,pdf_extraction_page_count,pdf_extraction_extractor,pdf_extraction_truncated,pdf_extraction_reason",
      )
      .in("email_id", ids);
    if (error) {
      throw new Error(
        `email_attachments read failed: ${error.message || error}`,
      );
    }
    attachmentRows.push(...(data || []));
  }
  const attachmentsByPost = new Map<string, DeterministicAttachment[]>();
  for (const row of attachmentRows) {
    const attachment: DeterministicAttachment = {
      id: row.id,
      sourcePostId: row.email_id,
      name: row.name || null,
      contentType: row.content_type || null,
      storagePath: row.storage_path || null,
      status: row.status || null,
      sizeBytes: row.size_bytes || null,
      sha256: row.sha256 || null,
      pdfExtractionStatus: row.pdf_extraction_status || null,
      pdfExtractionText: row.pdf_extraction_text || null,
      pdfExtractionCharCount: row.pdf_extraction_char_count ?? null,
      pdfExtractionPageCount: row.pdf_extraction_page_count ?? null,
      pdfExtractionExtractor: row.pdf_extraction_extractor || null,
      pdfExtractionTruncated: row.pdf_extraction_truncated === true,
      pdfExtractionReason: row.pdf_extraction_reason || null,
    };
    attachmentsByPost.set(row.email_id, [
      ...(attachmentsByPost.get(row.email_id) || []),
      attachment,
    ]);
  }
  const sourceRows = emails.map((row: any) =>
    sourceItemFromEmailRow(row, attachmentsByPost.get(row.post_id) || [])
  );
  // Exact diagnostic seeds own the first PDF slots, then the bounded recent half.
  // Without the recent ids in a tier of their own, every full-open run spent all
  // 50 extractions on old sweep rows before it reached a newly-arrived clean
  // builder instruction, so the two-minute poll could not satisfy the five-minute
  // live-job law.
  const sources = await enrichSourcesWithPdfText(
    client,
    sourceRows,
    options.seedPostIds,
    recentRows.map((row) => String(row.post_id)).filter(Boolean),
  );
  const backlogPageFull = backlogRows.length >= backlogCap;
  const recentPageFull = recentIdentifiers.capReached;
  const nextCursor = backlogPageFull
    ? {
      receivedAt: String(backlogRows[backlogRows.length - 1].received_at),
      postId: String(backlogRows[backlogRows.length - 1].post_id),
    }
    : null;
  return {
    sources,
    profiles,
    closureDeferredSources: deferredRows.map((row) =>
      sourceItemFromEmailRow(row)
    ),
    read: {
      cap: options.maxSources,
      backlog_cap: backlogCap,
      backlog_rows: backlogRows.length,
      recent_rows: recentRows.length + closureRows.length,
      window_rows: windowRows,
      seed_rows: seedRows,
      // Either full sub-read leaves structural uncertainty. In particular, a
      // full sweep page means a non-null next cursor even when recent/backlog
      // overlap keeps their raw sum below maxSources. That was the gate report's
      // false clean-sweep shape (250 backlog + 194 recent, cursor still present).
      cap_reached: backlogPageFull || recentPageFull,
      cursor_at: options.cursor?.receivedAt ?? null,
      next_cursor_at: nextCursor?.receivedAt ?? null,
    },
    nextCursor,
  };
}

export const _readInputsForTest = readInputs;

async function persistIssueForSources(
  client: any,
  sources: readonly DeterministicSourceItem[],
  reason: IntakeSourceIssueReason,
  details: {
    instructionKey?: string | null;
    caseId?: string | null;
    isolatedFailureCode?: string | null;
    attachmentIds?: readonly string[];
    attachmentNames?: readonly string[];
    attachmentCount?: number | null;
  } = {},
): Promise<void> {
  for (const source of sources) {
    await persistIntakeSourceIssue(client, {
      orgId: DEFAULT_ORG_ID,
      mailbox: SES_MAILBOX,
      postId: source.postId,
      receivedAt: source.receivedAt,
      conversationId: source.conversationId,
      threadId: source.threadId,
      reason,
      instructionKey: details.instructionKey,
      caseId: details.caseId,
      isolatedFailureCode: details.isolatedFailureCode,
      attachmentIds: details.attachmentIds,
      attachmentNames: details.attachmentNames,
      attachmentCount: details.attachmentCount,
      syntheticLivefireMarker: source.syntheticLivefireMarker,
    });
  }
}

async function persistPdfSourceIssues(
  client: any,
  sources: readonly DeterministicSourceItem[],
): Promise<void> {
  for (const source of sources) {
    const eligible = allEligiblePdfAttachments(source);
    if (eligible.length > MAX_PDF_ATTACHMENTS_PER_SOURCE) {
      await persistIssueForSources(client, [source], "pdf_attachment_limit", {
        attachmentIds: eligible.map((item) => item.id),
        attachmentNames: eligible.map((item) => item.name || "unnamed"),
        attachmentCount: eligible.length,
      });
      continue;
    }
    const documents = source.pdfDocuments || [];
    if (
      documents.some((document) =>
        document.status === "deferred" &&
        ["pdf_extraction_cap", "pdf_extraction_pending"].includes(
          document.reason || "",
        )
      )
    ) {
      const reason = documents.some((document) =>
          document.reason === "pdf_extraction_pending"
        )
        ? "pdf_extraction_pending"
        : "pdf_extraction_cap";
      await persistIssueForSources(client, [source], reason, {
        attachmentIds: documents.map((item) =>
          item.attachmentId
        ),
        attachmentNames: documents.map((item) =>
          item.attachmentName || "unnamed"
        ),
        attachmentCount: documents.length,
      });
      continue;
    }
    const failed = documents.filter((document) =>
      document.status === "quarantined" && document.reason !== null
    );
    if (failed.length) {
      await persistIssueForSources(
        client,
        [source],
        "attachment_recovery_failed",
        {
          attachmentIds: failed.map((item) => item.attachmentId),
          attachmentNames: failed.map((item) =>
            item.attachmentName || "unnamed"
          ),
          attachmentCount: failed.length,
        },
      );
    }
  }
}

export interface DurableSourceFateAssertion {
  checked: number;
  final: number;
  transient: number;
}

export async function assertDurableSourceFates(
  client: any,
  postIds: readonly string[],
): Promise<DurableSourceFateAssertion> {
  const unique = [...new Set(postIds)].filter(Boolean);
  const snapshot = await readDurableSourceFates(client, unique);
  assertValidSourceFates(snapshot);
  const unfated = snapshot.unfated.values().next().value as string | undefined;
  if (unfated) {
    throw new Error(
      `source fate assertion failed for ${unfated}: 0 final, 0 open issues`,
    );
  }
  return {
    checked: unique.length,
    final: snapshot.final.size,
    transient: snapshot.transient.size,
  };
}

function byBuilderOutcome(
  plan: DeterministicIntakePlan,
): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  const caseByInstruction = new Map(
    plan.cases.map((c) => [c.instructionKey, c]),
  );
  for (const item of plan.sourceClassifications) {
    const builder =
      caseByInstruction.get(item.instructionKey)?.identity.builderSlug ||
      "unknown";
    result[builder] ||= {};
    result[builder][item.outcome] = (result[builder][item.outcome] || 0) + 1;
  }
  return result;
}

function byBuilderReason(
  plan: DeterministicIntakePlan,
): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  for (const intakeCase of plan.cases) {
    const builder = intakeCase.identity.builderSlug || "unknown";
    const reason = intakeCase.reasonCode ||
      (intakeCase.state === "blocked_live_job"
        ? intakeCase.blockedReasons.length
          ? intakeCase.blockedReasons.join("|")
          : "blocked_without_reason"
        : "confirmed");
    result[builder] ||= {};
    result[builder][reason] = (result[builder][reason] || 0) +
      intakeCase.sourcePostIds.length;
  }
  return result;
}

function selectedPlan(
  fullPlan: DeterministicIntakePlan,
  sourcePostIds: readonly string[],
  instructionKeys: readonly string[],
): DeterministicIntakePlan {
  const sourceSet = new Set(sourcePostIds);
  const selectedKeys = new Set(instructionKeys);
  for (const intakeCase of fullPlan.cases) {
    if (intakeCase.sourcePostIds.some((postId) => sourceSet.has(postId))) {
      selectedKeys.add(intakeCase.instructionKey);
    }
  }
  // Exact authority names the case to advance, but a child cannot be validated or
  // persisted without its complete semantic ancestry. Pull the transitive parent
  // chain from the already-bounded plan. A fresh review-exception `sibling_of`
  // remains the deliberate exception: sibling orientation is arbitrary, so exact
  // authority promotes it to its own root rather than writing an ambient sibling.
  // Semantic revision/cancellation/reopen parents and non-work sibling ancestry
  // are never dropped. This does not select descendants or unrelated siblings,
  // and the normal per-run case cap still bounds writes.
  const byInstructionKey = new Map(
    fullPlan.cases.map((intakeCase) => [intakeCase.instructionKey, intakeCase]),
  );
  const pending = [...selectedKeys];
  while (pending.length) {
    const intakeCase = byInstructionKey.get(pending.pop()!);
    if (
      intakeCase?.state === "exception" &&
      intakeCase.parentRelation === "sibling_of"
    ) {
      continue;
    }
    const parentKey = intakeCase?.parentInstructionKey;
    if (!parentKey || selectedKeys.has(parentKey)) continue;
    selectedKeys.add(parentKey);
    pending.push(parentKey);
  }
  const cases = fullPlan.cases.filter((intakeCase) =>
    selectedKeys.has(intakeCase.instructionKey)
  );
  return planWithCases(fullPlan, cases);
}

function planWithCases(
  fullPlan: DeterministicIntakePlan,
  cases: readonly DeterministicCasePlan[],
): DeterministicIntakePlan {
  const sourceClassifications = cases.flatMap((intakeCase) =>
    intakeCase.sourceClassifications
  );
  const uniqueSources = new Set(
    sourceClassifications.map((item) => item.postId),
  );
  return {
    ...fullPlan,
    cases,
    sourceClassifications,
    totals: {
      sources: uniqueSources.size,
      cases: cases.length,
      confirmed:
        sourceClassifications.filter((item) =>
          item.outcome === "confirmed_canonical_input"
        ).length,
      blocked:
        sourceClassifications.filter((item) =>
          item.outcome === "visible_blocked_with_recovery"
        ).length,
      exceptions:
        sourceClassifications.filter((item) =>
          item.outcome === "reason_coded_exception"
        ).length,
      nonWork:
        sourceClassifications.filter((item) =>
          item.outcome === "accounted_non_work"
        ).length,
      unaccounted: uniqueSources.size -
        new Set(sourceClassifications.map((item) => item.postId)).size,
    },
  };
}

function replaceInstructionKey(
  value: string,
  from: string,
  to: string,
): string {
  return value.split(from).join(to);
}

function instructionKeyForCycle(instructionKey: string, cycle: number): string {
  if (!/\/cycle:\d+$/.test(instructionKey)) {
    throw new Error("deterministic instruction key has no cycle suffix");
  }
  return instructionKey.replace(/\/cycle:\d+$/, `/cycle:${cycle}`);
}

function rekeyCasePlan(
  intakeCase: DeterministicCasePlan,
  instructionKey: string,
): DeterministicCasePlan {
  const oldKey = intakeCase.instructionKey;
  if (oldKey === instructionKey) return intakeCase;
  const rewrite = (value: string) =>
    replaceInstructionKey(value, oldKey, instructionKey);
  return {
    ...intakeCase,
    instructionKey,
    sourceClassifications: intakeCase.sourceClassifications.map((item) => ({
      ...item,
      instructionKey,
    })),
    recoveryCursor: {
      ...intakeCase.recoveryCursor,
      stagedArtifactKeys: intakeCase.recoveryCursor.stagedArtifactKeys.map(
        rewrite,
      ),
      sideEffectKeys: {
        ...intakeCase.recoveryCursor.sideEffectKeys,
        draft: rewrite(intakeCase.recoveryCursor.sideEffectKeys.draft),
        job: rewrite(intakeCase.recoveryCursor.sideEffectKeys.job),
        pdfs: intakeCase.recoveryCursor.sideEffectKeys.pdfs.map(rewrite),
        screenshots: intakeCase.recoveryCursor.sideEffectKeys.screenshots.map(
          rewrite,
        ),
        invoices: intakeCase.recoveryCursor.sideEffectKeys.invoices.map(
          rewrite,
        ),
        outboundMessages: intakeCase.recoveryCursor.sideEffectKeys
          .outboundMessages.map(rewrite),
        approvals: intakeCase.recoveryCursor.sideEffectKeys.approvals.map(
          rewrite,
        ),
      },
    },
  };
}

function deliverableSegment(instructionKey: string): string {
  const match = /\/deliverable:([^/]+)\//.exec(instructionKey);
  if (!match) {
    throw new Error("deterministic instruction key has no deliverable segment");
  }
  return match[1];
}

class PersistedAuthorityBindingError extends Error {
  constructor(
    readonly failure: DeterministicIsolatedFailure,
    message: string,
  ) {
    super(message);
    this.name = "PersistedAuthorityBindingError";
  }
}

function bindingFailure(
  reason: DeterministicIsolatedFailure["reason"],
  plan: DeterministicIntakePlan,
  authorityByPostId: Map<string, PersistedSourceAuthority>,
  message: string,
): PersistedAuthorityBindingError {
  return new PersistedAuthorityBindingError({
    reason,
    source_post_ids: [
      ...new Set(plan.cases.flatMap((item) => item.sourcePostIds)),
    ].sort(),
    persisted_case_ids: [
      ...new Set(
        plan.cases.flatMap((item) =>
          item.sourcePostIds.flatMap((postId) => {
            const authority = authorityByPostId.get(postId);
            return authority ? [authority.id] : [];
          })
        ),
      ),
    ].sort(),
    planned_instruction_keys: plan.cases.map((item) => item.instructionKey)
      .sort(),
  }, message);
}

function bindSelectedPlanToPersistedSourceAuthority(
  plan: DeterministicIntakePlan,
  authorityByPostId: Map<string, PersistedSourceAuthority>,
): DeterministicIntakePlan {
  // A moving partial page can compute a different this-run key for any canonical
  // source, not only an exact allowlist seed. Bind every selected node back to the
  // stable case owning its primary source (or its first owned source). Production
  // history can contain several older canonical cases that the current planner now
  // groups together; their sources stay where they are and the primary owner gives
  // the merged plan one deterministic orientation.
  //
  // Any in-plan child parented to the this-run key must follow that parent back to
  // its stable key, or the lineage guard would read the child as an orphan.
  const plannedKeysByAuthority = new Map<string, Set<string>>();
  for (const intakeCase of plan.cases) {
    for (const postId of intakeCase.sourcePostIds) {
      const authority = authorityByPostId.get(postId);
      if (!authority) continue;
      const keys = plannedKeysByAuthority.get(authority.id) ||
        new Set<string>();
      keys.add(intakeCase.instructionKey);
      plannedKeysByAuthority.set(authority.id, keys);
    }
  }
  if (
    [...plannedKeysByAuthority.values()].some((instructionKeys) =>
      instructionKeys.size > 1
    )
  ) {
    throw bindingFailure(
      "persisted_authority_split_reconciliation_required",
      plan,
      authorityByPostId,
      "one persisted source authority backs multiple corrected deterministic instructions; reconciliation required",
    );
  }

  const keyRemap = new Map<string, string>();
  const cases = plan.cases.map((intakeCase) => {
    // Grouped history is legitimate only when every source is already canonical,
    // every authority shares one deliverable, and each non-primary case is already
    // in the state this plan derives. Anything fresh or state-divergent is a real
    // cross-case merge: binding it silently could attribute new evidence to the
    // wrong primary row, so it must fail loudly.
    const ownedAuthorities = new Map<string, PersistedSourceAuthority>();
    for (const postId of intakeCase.sourcePostIds) {
      const owned = authorityByPostId.get(postId);
      if (owned) ownedAuthorities.set(owned.id, owned);
    }
    const authority = authorityByPostId.get(intakeCase.primarySourcePostId) ||
      [...ownedAuthorities.values()][0];
    if (!authority) return intakeCase;
    if (ownedAuthorities.size > 1) {
      const unownedSources = intakeCase.sourcePostIds.filter((postId) =>
        !authorityByPostId.has(postId)
      );
      if (unownedSources.length) {
        throw bindingFailure(
          "fresh_multi_authority_merge",
          plan,
          authorityByPostId,
          "one deterministic plan merged a fresh source across multiple persisted cases",
        );
      }
      const primaryDeliverable = deliverableSegment(authority.instruction_key);
      for (const candidate of ownedAuthorities.values()) {
        if (
          deliverableSegment(candidate.instruction_key) !== primaryDeliverable
        ) {
          throw bindingFailure(
            "multiple_persisted_deliverables",
            plan,
            authorityByPostId,
            "one deterministic plan merged canonical sources from multiple persisted deliverables",
          );
        }
        if (
          candidate.id !== authority.id &&
          candidate.state !== resolvedState(intakeCase, candidate.job_id)
        ) {
          throw bindingFailure(
            "state_mismatched_secondary_authority",
            plan,
            authorityByPostId,
            "one deterministic plan merged a state-mismatched secondary persisted case",
          );
        }
      }
    }
    const oldKey = intakeCase.instructionKey;
    const stableKey = authority.instruction_key;
    if (oldKey !== stableKey) keyRemap.set(oldKey, stableKey);
    const stableFingerprint = authority.source_fingerprint ||
      intakeCase.instructionFingerprint;
    const rebound = rekeyCasePlan(intakeCase, stableKey);
    return {
      ...rebound,
      instructionFingerprint: stableFingerprint,
      // The source already belongs to this row. Its persisted lineage is
      // authoritative; a partial page may enrich it but cannot re-parent it.
      parentInstructionKey: null,
      parentRelation: authority.parent_relation ?? null,
      cycle: authority.cycle,
    };
  });
  const relinked = keyRemap.size
    ? cases.map((intakeCase) => {
      const parentKey = intakeCase.parentInstructionKey;
      if (!parentKey) return intakeCase;
      const stableParent = keyRemap.get(parentKey);
      if (!stableParent || stableParent === parentKey) return intakeCase;
      return { ...intakeCase, parentInstructionKey: stableParent };
    })
    : cases;
  return {
    ...plan,
    cases: relinked,
    sourceClassifications: relinked.flatMap((intakeCase) =>
      intakeCase.sourceClassifications
    ),
  };
}

function bindPlanComponentsToPersistedAuthority(
  plan: DeterministicIntakePlan,
  authorityByPostId: Map<string, PersistedSourceAuthority>,
  expectedIdentityByPostId: ReadonlyMap<string, string>,
): {
  plan: DeterministicIntakePlan;
  isolatedFailures: DeterministicIsolatedFailure[];
} {
  const parent = plan.cases.map((_, index) => index);
  const find = (index: number): number =>
    parent[index] === index ? index : (parent[index] = find(parent[index]));
  const union = (left: number, right: number) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  const firstByLineage = new Map<string, number>();
  const firstByAuthority = new Map<string, number>();
  for (const [index, intakeCase] of plan.cases.entries()) {
    const lineageIndex = firstByLineage.get(intakeCase.lineageClusterKey);
    if (lineageIndex === undefined) {
      firstByLineage.set(intakeCase.lineageClusterKey, index);
    } else {
      union(lineageIndex, index);
    }
    for (const postId of intakeCase.sourcePostIds) {
      const authority = authorityByPostId.get(postId);
      if (!authority) continue;
      const authorityIndex = firstByAuthority.get(authority.id);
      if (authorityIndex === undefined) {
        firstByAuthority.set(authority.id, index);
      } else {
        // A parser correction can split one old authority across otherwise
        // independent lineage clusters. Keep those clusters in one validation
        // component so the inverse guard quarantines the entire ambiguity.
        union(authorityIndex, index);
      }
    }
  }
  const components = new Map<number, DeterministicCasePlan[]>();
  for (const [index, intakeCase] of plan.cases.entries()) {
    const root = find(index);
    const component = components.get(root) || [];
    component.push(intakeCase);
    components.set(root, component);
  }
  const accepted: DeterministicCasePlan[] = [];
  const isolatedFailures: DeterministicIsolatedFailure[] = [];
  for (const cases of components.values()) {
    const componentPlan = planWithCases(plan, cases);
    try {
      for (const intakeCase of componentPlan.cases) {
        const actualIdentity = intakeCase.identity.builderWoCanonical
          ? `wo:${intakeCase.identity.builderWoCanonical}`
          : intakeCase.identity.builderPoCanonical
          ? `po:${intakeCase.identity.builderPoCanonical}`
          : intakeCase.identity.externalRefCanonical
          ? `ref:${intakeCase.identity.externalRefCanonical}`
          : null;
        if (
          intakeCase.sourcePostIds.some((postId) => {
            const expected = expectedIdentityByPostId.get(postId);
            return expected && expected !== actualIdentity;
          })
        ) {
          throw bindingFailure(
            "source_correction_identity_mismatch_reconciliation_required",
            componentPlan,
            authorityByPostId,
            "source correction no longer matches deterministic identity; reconciliation required",
          );
        }
      }
      accepted.push(
        ...bindSelectedPlanToPersistedSourceAuthority(
          componentPlan,
          authorityByPostId,
        ).cases,
      );
    } catch (error) {
      if (!(error instanceof PersistedAuthorityBindingError)) throw error;
      isolatedFailures.push(error.failure);
    }
  }
  return {
    plan: planWithCases(plan, accepted),
    isolatedFailures,
  };
}

function identityFloorFacts(
  plan: DeterministicIntakePlan,
): DeterministicRuntimeReport["identity_floor"] {
  const excludedReasons = new Set([
    "cancellation",
    "duplicate",
    "revision",
    "non_makesafe",
  ]);
  const candidates = plan.cases.filter((intakeCase) =>
    Boolean(intakeCase.identity.companyId) &&
    intakeCase.state !== "accounted_non_wo" &&
    !excludedReasons.has(String(intakeCase.reasonCode || ""))
  );
  const byBuilder: DeterministicRuntimeReport["identity_floor"]["by_builder"] =
    {};
  let reached = 0;
  for (const intakeCase of candidates) {
    const builder = intakeCase.identity.builderSlug || "known";
    byBuilder[builder] ||= { candidates: 0, reached: 0, shortfall: 0 };
    byBuilder[builder].candidates++;
    // This gate measures canonical instruction identity, not whether every field
    // and artefact needed to create a new job is already available. Client name,
    // address, phone and WO PDF are recovery/job-readiness facts. Portal capture
    // is optional supporting evidence and must not affect the live-job gate.
    // Treating those as identity made 89 cases with builder WO/PO/ref evidence
    // report 0% merely because all recent MLB client names live in image-font PDFs.
    // Claim-only evidence remains below the floor and cannot create a live job.
    const reaches = Boolean(intakeCase.identity.woPoIdentityKey);
    if (reaches) {
      reached++;
      byBuilder[builder].reached++;
    } else byBuilder[builder].shortfall++;
  }
  return {
    unit: "canonical_case",
    known_builder_work_candidates: candidates.length,
    reached,
    shortfall: candidates.length - reached,
    percentage: candidates.length === 0
      ? null
      : Math.round((reached / candidates.length) * 10_000) / 100,
    formula: "reached / known_builder_work_candidates * 100",
    by_builder: byBuilder,
  };
}

async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as BufferSource,
  );
  return [...new Uint8Array(digest)].map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function sanitizedCases(
  plan: DeterministicIntakePlan,
): Promise<NonNullable<DeterministicRuntimeReport["proposed_cases"]>> {
  return await Promise.all(plan.cases.map(async (intakeCase) => ({
    case_key_sha256: await sha256Hex(intakeCase.instructionKey),
    outcome: intakeCase.state,
    reason_code: intakeCase.reasonCode,
    builder: intakeCase.identity.builderSlug || "unknown",
    job_family: intakeCase.identity.jobFamily || null,
    source_count: intakeCase.sourcePostIds.length,
    blocked_reasons: intakeCase.blockedReasons,
    missing_fields: intakeCase.missingFields,
    conflicting_field_names: Object.keys(intakeCase.conflictingFields).sort(),
    parent_relation: intakeCase.parentRelation,
    identity_evidence: {
      known_company: Boolean(intakeCase.identity.companyId),
      external_reference: Boolean(intakeCase.identity.externalRefCanonical),
      builder_work_order: Boolean(intakeCase.identity.builderWoCanonical),
      builder_purchase_order: Boolean(intakeCase.identity.builderPoCanonical),
      client_name: Boolean(intakeCase.identity.clientName),
      site_address: Boolean(intakeCase.identity.siteAddress),
      designated_pdf: intakeCase.recoveryCursor.sideEffectKeys.pdfs.length > 0,
    },
  })));
}

function sourceRole(plan: DeterministicCasePlan, postId: string): string {
  const eventKinds = plan.story.filter((event) => event.sourcePostId === postId)
    .map((event) => event.kind);
  if (eventKinds.includes("cancellation")) return "cancellation_notice";
  if (eventKinds.includes("revision")) return "revision_notice";
  if (postId !== plan.primarySourcePostId) return "resend";
  return "original";
}

function inferredParentRelation(
  plan: DeterministicCasePlan,
): DeterministicCasePlan["parentRelation"] {
  if (plan.parentRelation) return plan.parentRelation;
  if (plan.targetRelation === "cancellation_of") return "cancellation_of";
  if (plan.story.some((event) => event.kind === "reopen")) return "reopen_of";
  if (plan.story.some((event) => event.kind === "revision")) {
    return "revision_of";
  }
  return null;
}

function resolvedState(plan: DeterministicCasePlan, jobId: string | null) {
  return jobId
    ? plan.state
    : plan.state === "accounted_non_wo"
    ? "accounted_non_wo"
    : "exception";
}

function casePayload(
  plan: DeterministicCasePlan,
  jobId: string | null,
  parent: { id: string; lineage_id: string; cycle: number } | null,
): Record<string, any> {
  const state = resolvedState(plan, jobId);
  const reason = jobId
    ? plan.reasonCode
    : plan.reasonCode || (plan.state === "accounted_non_wo"
      ? "non_makesafe"
      : plan.state === "confirmed_live_job" || plan.state === "blocked_live_job"
      // The adapter parsed fine; the case is only accounted ahead of the guarded
      // job creation, so it must not be reported as an adapter failure.
      ? "awaiting_job_creation"
      : "adapter_parse_failure");
  return {
    org_id: DEFAULT_ORG_ID,
    instruction_key: plan.instructionKey,
    ...(parent
      ? {
        parent_case_id: parent.id,
        parent_relation: inferredParentRelation(plan),
      }
      : {}),
    company_id: plan.identity.companyId,
    company_slug_raw: plan.identity.builderSlug,
    company_key: plan.identity.companyKey,
    external_ref_raw: plan.identity.externalRefRaw,
    external_ref_canonical: plan.identity.externalRefCanonical,
    builder_wo_raw: plan.identity.builderWoRaw,
    builder_wo_canonical: plan.identity.builderWoCanonical,
    builder_po_raw: plan.identity.builderPoRaw,
    builder_po_canonical: plan.identity.builderPoCanonical,
    deliverable_ref_raw: plan.identity.deliverableRefRaw,
    deliverable_ref_canonical: plan.identity.deliverableRefCanonical,
    wo_po_identity_key: plan.identity.woPoIdentityKey,
    normaliser_version: plan.identity.normaliserVersion,
    raw_identity_json: {
      ...(plan.identity.syntheticLivefireMarker
        ? {
          synthetic_livefire_marker: plan.identity.syntheticLivefireMarker,
        }
        : {}),
      builder_slug: plan.identity.builderSlug,
      external_ref: plan.identity.externalRefRaw,
      builder_wo: plan.identity.builderWoRaw,
      builder_po: plan.identity.builderPoRaw,
      deliverable: plan.identity.deliverableRefRaw,
      description: plan.identity.description,
      work_order_pdf_text: plan.pdfDocuments.map((document) => ({
        source_post_id: document.sourcePostId,
        attachment_id: document.attachmentId,
        attachment_name: document.attachmentName,
        status: document.status,
        text: document.text,
        char_count: document.charCount,
        page_count: document.pageCount,
        extractor: document.extractor,
        truncated: document.truncated,
        reason: document.reason,
      })),
    },
    field_provenance: plan.identity.companyId
      ? {
        deterministic_adapter_v1: {
          method: "deterministic",
          rule: plan.adapterVersion,
          sourcePostId: plan.primarySourcePostId,
        },
        ...plan.fieldProvenance,
      }
      : { ...plan.fieldProvenance },
    client_name: plan.identity.clientName,
    client_phone: plan.identity.clientPhone,
    client_email: plan.identity.clientEmail,
    site_address: plan.identity.siteAddress,
    site_suburb: plan.identity.siteSuburb,
    missing_fields: plan.missingFields,
    conflicting_fields: plan.conflictingFields,
    state,
    reason_code: state === "exception" || state === "accounted_non_wo"
      ? reason
      : null,
    blocked_reasons: state === "blocked_live_job" ? plan.blockedReasons : [],
    job_id: jobId,
    target_relation: plan.targetRelation,
    target_job_id: plan.targetJobId,
    is_authoritative: true,
    // Guarded approval passes suppress_manager_notification for this provenance,
    // so the legacy manager SMS side effect is suppressed. The separate physical
    // Hugo notification runs only after board proof and its audit claim.
    side_effects_suppressed: true,
    last_decision_provenance: "deterministic",
    last_decision_actor: DETERMINISTIC_INTAKE_VERSION,
    last_decision_reason: `${
      jobId
        ? `deterministic ${state}${
          state === "blocked_live_job" && plan.blockedReasons.length
            ? ` ${plan.blockedReasons.join("|")}`
            : ""
        }`
        : `deterministic ${reason}`
    }${
      plan.identity.syntheticLivefireMarker
        ? ` ${plan.identity.syntheticLivefireMarker}`
        : ""
    }`,
    received_at: plan.story[0]?.occurredAt || new Date().toISOString(),
    adapter_id: plan.adapterId,
    adapter_version: plan.adapterVersion,
    manifest_version: plan.manifestVersion,
    story_json: plan.story,
    evidence_map: plan.evidenceMap,
    recovery_cursor: plan.recoveryCursor,
    source_fingerprint: plan.instructionFingerprint,
  };
}

function sourcePersistenceFailureCasePayload(
  plan: DeterministicCasePlan,
  parent: { id: string; lineage_id: string; cycle: number } | null,
): Record<string, any> {
  const payload = casePayload(plan, null, parent);
  return {
    ...payload,
    // A rejected authoritative payload must still produce one visible case.
    // Strip fields governed by identity/target/cutover constraints so the
    // fallback cannot claim authority, bind a job, or mint work. Raw builder
    // references and the operator-facing facts remain available for review.
    company_id: null,
    company_key: null,
    external_ref_canonical: null,
    builder_wo_canonical: null,
    builder_po_canonical: null,
    deliverable_ref_canonical: null,
    wo_po_identity_key: null,
    field_provenance: {},
    state: "exception",
    // Reuse the live-accepted deterministic failure bucket. The exact write
    // boundary remains in last_decision_reason and the typed source issue.
    reason_code: "adapter_parse_failure",
    blocked_reasons: [],
    job_id: null,
    target_relation: null,
    target_job_id: null,
    is_authoritative: false,
    side_effects_suppressed: true,
    last_decision_reason: "deterministic source_persist_failed case_insert",
    adapter_id: null,
    adapter_version: null,
    manifest_version: null,
    source_fingerprint: null,
    story_json: [],
    evidence_map: {},
    recovery_cursor: {},
    raw_identity_json: {
      builder_slug: plan.identity.builderSlug,
      external_ref: plan.identity.externalRefRaw,
      builder_wo: plan.identity.builderWoRaw,
      builder_po: plan.identity.builderPoRaw,
      deliverable: plan.identity.deliverableRefRaw,
    },
  };
}

type PersistedOutcome = "artifact" | "draft";

async function stageAttachments(
  client: any,
  caseId: string,
  plan: DeterministicCasePlan,
  sources: Map<string, DeterministicSourceItem>,
  onStorageBlocker: (blocker: string) => void,
  onPersistedOutcome: (outcome: PersistedOutcome) => void,
): Promise<any[]> {
  const result = new Map<string, any>();
  const attachments = plan.sourcePostIds.flatMap((id) =>
    sources.get(id)?.attachments || []
  )
    .filter((a) =>
      a.status === "uploaded" && a.storagePath &&
      (/pdf/i.test(a.contentType || "") || /\.pdf$/i.test(a.name || ""))
    );
  for (const attachment of attachments) {
    const { data: blob, error: downloadError } = await client.storage.from(
      "makesafe-emails",
    ).download(attachment.storagePath!);
    if (downloadError || !blob) {
      onStorageBlocker("makesafe-emails_download_failed");
      continue;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const contentSha256 = await sha256Hex(bytes);
    const artifactKey = `pdf:${plan.instructionKey}:sha256:${contentSha256}`;
    if (result.has(artifactKey)) continue;

    const { data: existing, error: existingError } = await client.from(
      "makesafe_intake_artifacts",
    )
      .select("case_id,artifact_key,status,storage_locator")
      .eq("org_id", DEFAULT_ORG_ID)
      .eq("artifact_key", artifactKey)
      .maybeSingle();
    if (existingError) {
      throw new Error(
        `artifact ledger read failed: ${
          existingError.message || existingError
        }`,
      );
    }
    let path = existing?.status === "completed"
      ? existing.storage_locator
      : null;
    if (existing && existing.case_id !== caseId) {
      throw new Error("artifact ledger case mismatch");
    }
    if (!path) {
      path = `makesafe-deterministic/${
        encodeURIComponent(plan.instructionFingerprint)
      }/sha256-${contentSha256}.pdf`;
      const { error: uploadError } = await client.storage.from("job-documents")
        .upload(path, bytes, {
          contentType: "application/pdf",
          upsert: true,
        });
      if (uploadError) {
        onStorageBlocker("job-documents_upload_failed");
        continue;
      }
      const { error: ledgerError } = await client.from(
        "makesafe_intake_artifacts",
      ).insert({
        org_id: DEFAULT_ORG_ID,
        case_id: caseId,
        artifact_key: artifactKey,
        artifact_kind: "pdf",
        status: "completed",
        storage_locator: path,
        evidence: {
          ...(plan.identity.syntheticLivefireMarker
            ? {
              synthetic_livefire_marker: plan.identity.syntheticLivefireMarker,
            }
            : {}),
          content_sha256: contentSha256,
          size_bytes: bytes.byteLength,
        },
        recovery_cursor: {
          version: DETERMINISTIC_INTAKE_VERSION,
          ...(plan.identity.syntheticLivefireMarker
            ? {
              synthetic_livefire_marker: plan.identity.syntheticLivefireMarker,
            }
            : {}),
        },
        completed_at: new Date().toISOString(),
      });
      if (ledgerError && String(ledgerError.code) !== "23505") {
        throw new Error(
          `artifact ledger insert failed: ${
            ledgerError.message || ledgerError
          }`,
        );
      }
      if (!ledgerError) onPersistedOutcome("artifact");
      if (ledgerError) {
        const { data: raced, error: racedError } = await client.from(
          "makesafe_intake_artifacts",
        )
          .select("case_id,artifact_key,status,storage_locator")
          .eq("org_id", DEFAULT_ORG_ID)
          .eq("artifact_key", artifactKey)
          .maybeSingle();
        if (
          racedError || raced?.case_id !== caseId ||
          raced?.status !== "completed"
        ) {
          throw new Error(
            "artifact ledger race did not resolve to the approved case",
          );
        }
        path = raced.storage_locator;
      }
    }
    const { data: publicUrl } = client.storage.from("job-documents")
      .getPublicUrl(path);
    result.set(artifactKey, {
      name: attachment.name,
      file_name: attachment.name,
      storage_url: path,
      pdf_url: publicUrl?.publicUrl || null,
      is_work_order: true,
      deterministic_artifact_key: artifactKey,
      content_sha256: contentSha256,
    });
  }
  return [...result.values()];
}

async function findCase(
  client: any,
  instructionKey: string,
): Promise<any | null> {
  const { data } = await client.from("makesafe_intake_cases")
    .select(
      "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id",
    )
    .eq("org_id", DEFAULT_ORG_ID)
    .eq("instruction_key", instructionKey)
    .maybeSingle();
  return data || null;
}

// Resolve the selected lineage once for both observation and live execution.
// Exact N=1 authority is case authority, not authority to persist an ambient
// sibling merely because the full mailbox plan happened to encounter it first.
// A fresh selected review-exception sibling may therefore become the root of its
// own authorised lineage. Live candidates and semantic parents
// (revision/cancellation/reopen) remain mandatory.
async function resolveSelectedLineage(
  client: any,
  plan: DeterministicIntakePlan,
  exactSourcePostIds: readonly string[],
): Promise<{
  plan: DeterministicIntakePlan;
  missingParents: DeterministicCasePlan[];
}> {
  const selectedKeys = new Set(plan.cases.map((item) => item.instructionKey));
  const parentKeys = [
    ...new Set(
      plan.cases.flatMap((item) =>
        item.parentInstructionKey ? [item.parentInstructionKey] : []
      ),
    ),
  ];

  // A parent can already be persisted while also appearing in the full-open
  // selected plan. Its database cycle is still authoritative, so read every
  // parent key rather than only dependencies outside the selected set.
  const persisted = new Map<string, { cycle: number }>();
  for (const keys of chunk(parentKeys)) {
    const { data, error } = await client.from("makesafe_intake_cases")
      .select("instruction_key,cycle")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("instruction_key", keys);
    if (error) {
      throw new Error(
        `deterministic lineage dependency read failed: ${
          error.message || error
        }`,
      );
    }
    for (const row of data || []) {
      if (
        row?.instruction_key && Number.isInteger(row.cycle) && row.cycle > 0
      ) {
        persisted.set(row.instruction_key, { cycle: row.cycle });
      }
    }
  }

  const exactSources = new Set(exactSourcePostIds);
  const promotionRemap = new Map<string, string>();
  const cases = plan.cases.map((item) => {
    const missingExternalParent = item.parentInstructionKey &&
      !selectedKeys.has(item.parentInstructionKey) &&
      !persisted.has(item.parentInstructionKey);
    const exactSelected = item.sourcePostIds.some((postId) =>
      exactSources.has(postId)
    );
    if (
      missingExternalParent && exactSelected && item.state === "exception" &&
      item.parentRelation === "sibling_of"
    ) {
      // Exact N=1 authority promotes this review exception to a real root while
      // semantic revision/cancellation/reopen dependencies remain mandatory.
      const rootKey = instructionKeyForCycle(item.instructionKey, 1);
      if (rootKey !== item.instructionKey) {
        promotionRemap.set(item.instructionKey, rootKey);
      }
      return {
        ...rekeyCasePlan(item, rootKey),
        parentInstructionKey: null,
        parentRelation: null,
        cycle: 1,
      };
    }
    return item;
  });

  // Normalize every selected node to the cycle the database trigger derives:
  // roots are cycle 1; reopen children are parent+1; every other relation
  // (sibling, revision, cancellation, duplicate) inherits the parent's cycle.
  // This preserves the typed ancestry and only aligns deterministic key identity
  // with the trigger before any write. Recursive resolution also rebases reopen
  // descendants when an earlier sibling/root collapses to its database cycle.
  const selectedByKey = new Map<string, DeterministicCasePlan>();
  for (const item of cases) selectedByKey.set(item.instructionKey, item);
  for (const [oldKey, newKey] of promotionRemap) {
    const item = selectedByKey.get(newKey);
    if (item) selectedByKey.set(oldKey, item);
  }
  const normalized = new Map<DeterministicCasePlan, DeterministicCasePlan>();
  const visiting = new Set<DeterministicCasePlan>();
  const normalize = (item: DeterministicCasePlan): DeterministicCasePlan => {
    const cached = normalized.get(item);
    if (cached) return cached;
    if (visiting.has(item)) {
      throw new Error("deterministic selected lineage contains a cycle");
    }
    visiting.add(item);

    let parentKey = item.parentInstructionKey;
    let parentCycle: number | null = null;
    if (parentKey) {
      const promotedParentKey = promotionRemap.get(parentKey) || parentKey;
      const selectedParent = selectedByKey.get(parentKey) ||
        selectedByKey.get(promotedParentKey);
      if (selectedParent) {
        const resolvedParent = normalize(selectedParent);
        parentKey = resolvedParent.instructionKey;
        parentCycle = resolvedParent.cycle;
      } else {
        const persistedParent = persisted.get(parentKey) ||
          persisted.get(promotedParentKey);
        if (persistedParent) parentCycle = persistedParent.cycle;
        parentKey = promotedParentKey;
      }
    }

    const expectedCycle = parentKey && parentCycle !== null
      ? item.parentRelation === "reopen_of" ? parentCycle + 1 : parentCycle
      : parentKey
      ? item.cycle
      : 1;
    const instructionKey = instructionKeyForCycle(
      item.instructionKey,
      expectedCycle,
    );
    const result = {
      ...rekeyCasePlan(item, instructionKey),
      parentInstructionKey: parentKey,
      cycle: expectedCycle,
    };
    visiting.delete(item);
    normalized.set(item, result);
    return result;
  };
  const relinked = cases.map(normalize);
  const selectedResolvedKeys = new Set(
    relinked.map((item) => item.instructionKey),
  );
  const resolvedPlan = {
    ...plan,
    cases: relinked,
    sourceClassifications: relinked.flatMap((item) =>
      item.sourceClassifications
    ),
  };
  const missingParents = relinked.filter((item) =>
    item.parentInstructionKey &&
    !selectedResolvedKeys.has(item.parentInstructionKey) &&
    !persisted.has(item.parentInstructionKey)
  );
  return { plan: resolvedPlan, missingParents };
}

// Terminal cards remain instruction authority. They are matched by the pre-mint
// boundary, then surfaced as a binding exception rather than silently revived or
// replaced by a second card.
const OBLIGATION_DEAD_STATUSES = new Set([
  "archive",
  "archived",
  "cancelled",
  "canceled",
  "closed",
  "complete",
  "completed",
  "deleted",
  "invoiced",
  "lost",
  "void",
  "voided",
  "superseded",
]);

function isDeadObligationJobStatus(status: unknown): boolean {
  return OBLIGATION_DEAD_STATUSES.has(
    String(status ?? "").trim().toLowerCase(),
  );
}

function obligationRefNumericCore(value: unknown): string | null {
  const matches = String(value ?? "").match(/\d{5,}/g);
  return matches?.[0] ?? null;
}

function obligationAddressKey(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\bwa\b/g, " ")
    .replace(/\b\d{4}\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function obligationAddressesMatch(left: unknown, right: unknown): boolean {
  const a = obligationAddressKey(left);
  const b = obligationAddressKey(right);
  if (!a || !b) return false;
  return a === b || (a.length >= 12 && b.length >= 12 &&
    (a.includes(b) || b.includes(a)));
}

function obligationCandidatePoMatches(
  targetPo: string | null,
  existingPo: string | null,
): boolean {
  // A proved incoming PO is the instruction grain. A legacy job with no PO is
  // not evidence that it owns that instruction, even when a weaker reference or
  // location fallback matches. Only the same proved PO may be reused.
  return !targetPo || existingPo === targetPo;
}

function existingObligationPoEvidence(
  row: any,
  metadata: Record<string, any>,
): string[] {
  return [
    canonicalObligationPoCore(metadata.builder_po_number),
    canonicalObligationPoCore(metadata.builder_work_order_number, true),
    canonicalObligationPoCore(row.external_ref, true),
  ].filter((value): value is string => !!value);
}

export interface CancellationTargetResolution {
  kind: "not_found" | "ambiguous" | "matched";
  targetJobId: string | null;
  targetJobStatus: string | null;
  candidateJobIds: string[];
  matchBasis: string[];
}

interface ObligationBindingException {
  kind:
    | "multiple_live_jobs"
    | "terminal_job_binding"
    | "multiple_corrected_targets"
    | "corrected_target_mismatch";
  candidateJobIds: string[];
  candidateJobNumbers: string[];
}

interface ExistingObligationIdentity {
  externalRefCanonical: string | null;
  builderWoCanonical: string | null;
  builderPoCanonical: string | null;
  builderCompany: string | null;
  siteAddress: string | null;
  jobFamily?: string | null;
}

interface ExistingObligationMatchOptions {
  requireExactReference?: boolean;
  requireEquivalentFamily?: boolean;
  requireProvenBuilderIdentity?: boolean;
}

export interface IntakeDraftObligationCandidate {
  draftId: string;
  externalRef: string | null;
  builderWorkOrderNumber: string | null;
  builderPoNumber: string | null;
  identityProved: boolean;
  requestingCompany: string | null;
  siteAddress: string | null;
  jobFamily: string | null;
}

export type IntakeDraftObligationDisposition =
  | {
    kind: "accounted";
    reason: "single_live_equivalent_obligation";
    jobId: string;
  }
  | {
    kind: "kept";
    reason:
      | "external_reference_unproved"
      | "requesting_company_unproved"
      | "builder_identity_unproved"
      | "family_unproved"
      | "no_equivalent_live_obligation"
      | "terminal_job_binding"
      | "multiple_live_jobs";
    candidateJobIds: string[];
  };

async function readExistingObligationRows(client: any): Promise<any[]> {
  // A truncated page would hide an existing obligation past the PostgREST
  // 1000-row cap and let either intake path create or present a duplicate. Page
  // this shared authority read to exhaustion for both deterministic intake and
  // the operator draft queue.
  const data: any[] = [];
  for (let from = 0;; from += SOURCE_PAGE_SIZE) {
    const { data: page, error } = await client.from("makesafe_job_details")
      .select(
        "job_id,external_ref,requesting_company_slug,requesting_company_name,report_type,jobs(job_number,metadata,status,site_address,type)",
      )
      .order("job_id", { ascending: true })
      .range(from, from + SOURCE_PAGE_SIZE - 1);
    if (error) {
      throw new Error(
        `deterministic external-obligation dedupe read failed: ${
          error.message || error
        }`,
      );
    }
    const rows = page || [];
    data.push(...rows);
    if (rows.length < SOURCE_PAGE_SIZE) break;
  }
  return data;
}

export function resolveConsistentObligationFamily(
  inputs: readonly {
    makesafe_job_family?: unknown;
    insurance_job_type?: unknown;
    strata?: unknown;
    own_template_requested?: unknown;
    report_delivery?: unknown;
  }[],
): string {
  const families = new Set<string>();
  for (const input of inputs) {
    let family = canonicalSesFamilyFromCard(input);
    const rawFamily = typeof input.makesafe_job_family === "string"
      ? input.makesafe_job_family.trim()
      : "";
    if (family === "unknown" && rawFamily) {
      const legacyFamily = normaliseJobFamily(rawFamily);
      if (!legacyFamily) return "unknown";
      family = canonicalSesFamilyFromCard({
        ...input,
        makesafe_job_family: legacyFamily,
      });
    }
    if (family !== "unknown") families.add(family);
  }
  return families.size === 1 ? [...families][0] : "unknown";
}

function matchingExistingObligationRows(
  candidate: ExistingObligationIdentity,
  data: readonly any[],
  prefixes: readonly string[],
  options: ExistingObligationMatchOptions = {},
): any[] {
  const targetRef = canonicalExternalObligationRef(
    candidate.externalRefCanonical,
    prefixes,
  );
  const targetCompany = canonicalCompanyDedupeKey(candidate.builderCompany);
  const targetAddress = candidate.siteAddress;
  const targetWo = canonicalExternalObligationRef(
    candidate.builderWoCanonical,
    prefixes,
  );
  const targetPo = canonicalObligationPoCore(candidate.builderPoCanonical) ||
    canonicalObligationPoCore(candidate.builderWoCanonical, true) ||
    canonicalObligationPoCore(candidate.externalRefCanonical, true);
  const targetFamily = resolveConsistentObligationFamily([{
    makesafe_job_family: candidate.jobFamily,
  }]);

  if (
    !targetCompany ||
    (!targetRef && !candidate.builderWoCanonical &&
      !candidate.builderPoCanonical) ||
    (options.requireExactReference && !targetRef) ||
    (options.requireProvenBuilderIdentity && !targetWo && !targetPo) ||
    (options.requireEquivalentFamily && targetFamily === "unknown")
  ) return [];

  const matchingRows = data.filter((row: any) => {
    if (!row?.job_id) return false;
    const existingCompany = canonicalCompanyDedupeKey(
      row.requesting_company_slug || row.requesting_company_name,
    );
    if (!existingCompany || existingCompany !== targetCompany) return false;
    const existingJob = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
    if (!isCanonicalSeedScopeJob(existingJob || {})) return false;
    const existingRef = canonicalExternalObligationRef(
      row.external_ref,
      prefixes,
    );
    const metadata = existingJob?.metadata &&
        typeof existingJob.metadata === "object"
      ? existingJob.metadata
      : {};
    const existingWo = canonicalExternalObligationRef(
      metadata.builder_work_order_number,
      prefixes,
    );
    const exactRefMatch = !!targetRef && existingRef === targetRef;
    // Preserve the deterministic runtime's established raw-WO presence gate.
    // Strict draft omission separately requires targetWo to canonicalise, so an
    // invalid/raw-only token can never become board-hiding proof.
    const exactWoMatch = !!candidate.builderWoCanonical &&
      existingWo === targetWo;
    const exactPoMatch = !!candidate.builderPoCanonical &&
      canonicalObligationPoCore(metadata.builder_po_number) ===
        canonicalObligationPoCore(candidate.builderPoCanonical);
    const targetRefCore = obligationRefNumericCore(targetRef);
    const builderScopedBareRefMatch = !!targetAddress &&
      targetRefCore !== null &&
      targetRefCore === obligationRefNumericCore(existingRef) &&
      obligationAddressesMatch(targetAddress, existingJob?.site_address);
    if (
      !exactRefMatch && !exactWoMatch && !exactPoMatch &&
      !builderScopedBareRefMatch
    ) return false;
    if (options.requireExactReference && !exactRefMatch) return false;

    const existingPoEvidence = [
      ...new Set(existingObligationPoEvidence(row, metadata)),
    ];
    if (existingPoEvidence.length > 1) return false;
    const existingPo = existingPoEvidence[0] || null;
    if (!obligationCandidatePoMatches(targetPo, existingPo)) return false;
    if (
      options.requireProvenBuilderIdentity &&
      !(targetPo ? existingPo === targetPo : exactWoMatch)
    ) return false;

    if (options.requireEquivalentFamily) {
      const familyContext = {
        insurance_job_type: metadata.insurance_job_type,
        strata: metadata.strata,
        own_template_requested: metadata.own_template_requested,
        report_delivery: metadata.report_delivery,
      };
      const existingFamily = resolveConsistentObligationFamily([
        {
          ...familyContext,
          makesafe_job_family: metadata.makesafe_job_family,
        },
        {
          ...familyContext,
          makesafe_job_family: row.report_type,
        },
        familyContext,
      ]);
      if (existingFamily === "unknown" || existingFamily !== targetFamily) {
        return false;
      }
    }
    return true;
  });

  return [
    ...new Map(
      matchingRows.map((row: any) => [String(row.job_id), row]),
    ).values(),
  ];
}

function matchingExistingObligationRowsWithUnprovedIdentity(
  candidate: ExistingObligationIdentity,
  data: readonly any[],
  prefixes: readonly string[],
  options: Pick<ExistingObligationMatchOptions, "requireExactReference"> = {},
): any[] {
  const targetRef = canonicalExternalObligationRef(
    candidate.externalRefCanonical,
    prefixes,
  );
  const targetCompany = canonicalCompanyDedupeKey(candidate.builderCompany);
  const targetAddress = candidate.siteAddress;
  const targetWo = canonicalExternalObligationRef(
    candidate.builderWoCanonical,
    prefixes,
  );
  const targetPo = canonicalObligationPoCore(candidate.builderPoCanonical) ||
    canonicalObligationPoCore(candidate.builderWoCanonical, true) ||
    canonicalObligationPoCore(candidate.externalRefCanonical, true);
  if (
    !targetCompany ||
    (!targetRef && !targetWo && !targetPo) ||
    (options.requireExactReference && !targetRef)
  ) return [];

  return [
    ...new Map(
      data.filter((row: any) => {
        if (!row?.job_id) return false;
        const existingCompany = canonicalCompanyDedupeKey(
          row.requesting_company_slug || row.requesting_company_name,
        );
        if (existingCompany && existingCompany !== targetCompany) return false;
        const existingJob = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
        if (!isCanonicalSeedScopeJob(existingJob || {})) return false;
        const existingRef = canonicalExternalObligationRef(
          row.external_ref,
          prefixes,
        );
        const metadata = existingJob?.metadata &&
            typeof existingJob.metadata === "object"
          ? existingJob.metadata
          : {};
        const existingWo = canonicalExternalObligationRef(
          metadata.builder_work_order_number,
          prefixes,
        );
        const existingPoEvidence = [
          ...new Set(existingObligationPoEvidence(row, metadata)),
        ];
        const exactRefMatch = !!targetRef && existingRef === targetRef;
        const exactWoMatch = !!targetWo && existingWo === targetWo;
        const exactPoMatch = !!targetPo &&
          canonicalObligationPoCore(metadata.builder_po_number) === targetPo;
        const targetRefCore = obligationRefNumericCore(targetRef);
        const builderScopedBareRefMatch = !!targetAddress &&
          targetRefCore !== null &&
          targetRefCore === obligationRefNumericCore(existingRef) &&
          obligationAddressesMatch(targetAddress, existingJob?.site_address);
        if (
          !exactRefMatch && !exactWoMatch && !exactPoMatch &&
          !builderScopedBareRefMatch
        ) return false;
        if (options.requireExactReference && !exactRefMatch) return false;

        // Conflicting identity sources can match on any established coordinate,
        // but may never be selected by precedence. Keep the row available for
        // the runtime's existing binding exception instead.
        if (existingPoEvidence.length > 1) return true;

        // Missing or one-sided evidence is only uncertainty at the exact
        // external-reference grain. Broader address/WO/PO fallbacks retain the
        // established matcher semantics for genuinely new instructions.
        if (!exactRefMatch) return false;
        if (!existingCompany) return true;
        const existingPo = existingPoEvidence[0] || null;
        if (targetPo) return !existingPo;
        if (targetWo) return !existingWo || existingWo !== targetWo;
        return !existingPo && !existingWo;
      }).map((row: any) => [String(row.job_id), row]),
    ).values(),
  ];
}

/**
 * Classify legacy operator drafts against the same obligation rows and identity
 * grammar used by deterministic intake. Omission is deliberately stricter than
 * mint dedupe: exact reference, proved builder WO/PO identity, and an equivalent
 * canonical family must all agree. Anything uncertain or terminal stays visible.
 */
export async function readAccountedIntakeDraftObligations(
  client: any,
  candidates: readonly IntakeDraftObligationCandidate[],
): Promise<Map<string, IntakeDraftObligationDisposition>> {
  const dispositions = new Map<string, IntakeDraftObligationDisposition>();
  if (!candidates.length) return dispositions;

  const prefixes = await loadRefPrefixes(client);
  const data = await readExistingObligationRows(client);
  for (const candidate of candidates) {
    const targetRef = canonicalExternalObligationRef(
      candidate.externalRef,
      prefixes,
    );
    const targetCompany = canonicalCompanyDedupeKey(
      candidate.requestingCompany,
    );
    const targetWo = canonicalExternalObligationRef(
      candidate.builderWorkOrderNumber,
      prefixes,
    );
    const targetPo = canonicalObligationPoCore(candidate.builderPoNumber) ||
      canonicalObligationPoCore(candidate.builderWorkOrderNumber, true) ||
      canonicalObligationPoCore(candidate.externalRef, true);
    const targetFamily = resolveConsistentObligationFamily([{
      makesafe_job_family: candidate.jobFamily,
    }]);
    if (!targetRef) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "external_reference_unproved",
        candidateJobIds: [],
      });
      continue;
    }
    if (!targetCompany) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "requesting_company_unproved",
        candidateJobIds: [],
      });
      continue;
    }
    if (!candidate.identityProved || (!targetWo && !targetPo)) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "builder_identity_unproved",
        candidateJobIds: [],
      });
      continue;
    }
    if (targetFamily === "unknown") {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "family_unproved",
        candidateJobIds: [],
      });
      continue;
    }

    const unprovedIdentityMatches =
      matchingExistingObligationRowsWithUnprovedIdentity(
        {
          externalRefCanonical: candidate.externalRef,
          builderWoCanonical: candidate.builderWorkOrderNumber,
          builderPoCanonical: candidate.builderPoNumber,
          builderCompany: candidate.requestingCompany,
          siteAddress: candidate.siteAddress,
          jobFamily: candidate.jobFamily,
        },
        data,
        prefixes,
        { requireExactReference: true },
      );
    if (unprovedIdentityMatches.length) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "builder_identity_unproved",
        candidateJobIds: unprovedIdentityMatches
          .map((row: any) => String(row.job_id))
          .sort(),
      });
      continue;
    }

    const identityMatches = matchingExistingObligationRows(
      {
        externalRefCanonical: candidate.externalRef,
        builderWoCanonical: candidate.builderWorkOrderNumber,
        builderPoCanonical: candidate.builderPoNumber,
        builderCompany: candidate.requestingCompany,
        siteAddress: candidate.siteAddress,
        jobFamily: candidate.jobFamily,
      },
      data,
      prefixes,
      {
        requireExactReference: true,
        requireProvenBuilderIdentity: true,
      },
    );
    const candidateJobIds = identityMatches
      .map((row: any) => String(row.job_id))
      .sort();
    const terminalMatches = identityMatches.filter((row: any) => {
      const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      return isDeadObligationJobStatus(job?.status);
    });
    if (terminalMatches.length) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "terminal_job_binding",
        candidateJobIds,
      });
      continue;
    }
    if (identityMatches.length > 1) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "multiple_live_jobs",
        candidateJobIds,
      });
      continue;
    }
    const unresolvedFamilyMatches = identityMatches.filter((row: any) => {
      const existingJob = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      const metadata = existingJob?.metadata &&
          typeof existingJob.metadata === "object"
        ? existingJob.metadata
        : {};
      const familyContext = {
        insurance_job_type: metadata.insurance_job_type,
        strata: metadata.strata,
        own_template_requested: metadata.own_template_requested,
        report_delivery: metadata.report_delivery,
      };
      return resolveConsistentObligationFamily([
        {
          ...familyContext,
          makesafe_job_family: metadata.makesafe_job_family,
        },
        {
          ...familyContext,
          makesafe_job_family: row.report_type,
        },
        familyContext,
      ]) === "unknown";
    });
    if (unresolvedFamilyMatches.length) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "family_unproved",
        candidateJobIds: unresolvedFamilyMatches
          .map((row: any) => String(row.job_id))
          .sort(),
      });
      continue;
    }
    const matches = matchingExistingObligationRows(
      {
        externalRefCanonical: candidate.externalRef,
        builderWoCanonical: candidate.builderWorkOrderNumber,
        builderPoCanonical: candidate.builderPoNumber,
        builderCompany: candidate.requestingCompany,
        siteAddress: candidate.siteAddress,
        jobFamily: candidate.jobFamily,
      },
      identityMatches,
      prefixes,
      {
        requireExactReference: true,
        requireEquivalentFamily: true,
        requireProvenBuilderIdentity: true,
      },
    );
    if (!matches.length) {
      dispositions.set(candidate.draftId, {
        kind: "kept",
        reason: "no_equivalent_live_obligation",
        candidateJobIds: [],
      });
      continue;
    }
    dispositions.set(candidate.draftId, {
      kind: "accounted",
      reason: "single_live_equivalent_obligation",
      jobId: String(matches[0].job_id),
    });
  }
  return dispositions;
}

async function readObligationMatches(
  client: any,
  cases: readonly DeterministicCasePlan[],
  targetJobByPostId: ReadonlyMap<string, string>,
): Promise<{
  existingJobs: Map<string, string>;
  cancellationTargets: Map<string, CancellationTargetResolution>;
  bindingExceptions: Map<string, ObligationBindingException>;
  // The rows and prefixes this read paged, so the repair-job match reads the
  // same snapshot instead of paging `makesafe_job_details` a second time.
  obligationRows: readonly any[];
  refPrefixes: readonly string[];
}> {
  if (
    !cases.some((item) =>
      item.identity.externalRefCanonical ||
      item.identity.builderWoCanonical ||
      item.identity.builderPoCanonical
    )
  ) {
    return {
      existingJobs: new Map(),
      bindingExceptions: new Map(),
      obligationRows: [],
      refPrefixes: [],
      cancellationTargets: new Map(
        cases.filter((item) => item.targetRelation === "cancellation_of").map(
          (item) => [
            item.instructionKey,
            {
              kind: "not_found",
              targetJobId: null,
              targetJobStatus: null,
              candidateJobIds: [],
              matchBasis: [],
            },
          ],
        ),
      ),
    };
  }
  const prefixes = await loadRefPrefixes(client);
  const data = await readExistingObligationRows(client);
  const existingJobs = new Map<string, string>();
  const cancellationTargets = new Map<
    string,
    CancellationTargetResolution
  >();
  const bindingExceptions = new Map<string, ObligationBindingException>();
  const jobNumberById = new Map(
    data.flatMap((row: any) => {
      if (!row?.job_id) return [];
      const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      return [
        [
          String(row.job_id),
          String(job?.job_number || row.job_id),
        ] as const,
      ];
    }),
  );
  const bindingException = (
    kind: ObligationBindingException["kind"],
    jobIds: readonly string[],
  ): ObligationBindingException => {
    const candidateJobIds = [...new Set(jobIds.map(String).filter(Boolean))]
      .sort();
    return {
      kind,
      candidateJobIds,
      candidateJobNumbers: [
        ...new Set(
          candidateJobIds.map((jobId) => jobNumberById.get(jobId) || jobId),
        ),
      ].sort(),
    };
  };
  for (const item of cases) {
    const cancellation = item.targetRelation === "cancellation_of";
    if (
      !cancellation &&
      item.state !== "confirmed_live_job" &&
      item.state !== "blocked_live_job"
    ) continue;
    const correctedTargetJobIds = new Set(
      item.sourcePostIds.flatMap((postId) => {
        const jobId = targetJobByPostId.get(postId);
        return jobId ? [jobId] : [];
      }),
    );
    if (correctedTargetJobIds.size > 1) {
      if (cancellation) {
        cancellationTargets.set(item.instructionKey, {
          kind: "ambiguous",
          targetJobId: null,
          targetJobStatus: null,
          candidateJobIds: [...correctedTargetJobIds].sort(),
          matchBasis: ["multiple_corrected_targets"],
        });
        continue;
      }
      bindingExceptions.set(
        item.instructionKey,
        bindingException(
          "multiple_corrected_targets",
          [...correctedTargetJobIds],
        ),
      );
      continue;
    }
    const correctedTargetJobId = [...correctedTargetJobIds][0] || null;
    const unprovedIdentityMatches = cancellation
      ? []
      : matchingExistingObligationRowsWithUnprovedIdentity(
        {
          externalRefCanonical: item.identity.externalRefCanonical,
          builderWoCanonical: item.identity.builderWoCanonical,
          builderPoCanonical: item.identity.builderPoCanonical,
          builderCompany: item.identity.builderSlug,
          siteAddress: item.identity.siteAddress,
          jobFamily: item.identity.jobFamily,
        },
        data,
        prefixes,
      );
    const uniqueMatches = matchingExistingObligationRows(
      {
        externalRefCanonical: item.identity.externalRefCanonical,
        builderWoCanonical: item.identity.builderWoCanonical,
        builderPoCanonical: item.identity.builderPoCanonical,
        builderCompany: item.identity.builderSlug,
        siteAddress: item.identity.siteAddress,
        jobFamily: item.identity.jobFamily,
      },
      data,
      prefixes,
    );
    if (cancellation) {
      if (
        correctedTargetJobId &&
        !uniqueMatches.some((row) =>
          String(row.job_id) === correctedTargetJobId
        )
      ) {
        cancellationTargets.set(item.instructionKey, {
          kind: "ambiguous",
          targetJobId: null,
          targetJobStatus: null,
          candidateJobIds: uniqueMatches.map((row) => String(row.job_id))
            .sort(),
          matchBasis: ["corrected_target_identity_mismatch"],
        });
        continue;
      }
      if (uniqueMatches.length !== 1) {
        cancellationTargets.set(item.instructionKey, {
          kind: uniqueMatches.length ? "ambiguous" : "not_found",
          targetJobId: null,
          targetJobStatus: null,
          candidateJobIds: uniqueMatches.map((row) => String(row.job_id))
            .sort(),
          matchBasis: uniqueMatches.length
            ? ["multiple_exact_obligation_matches"]
            : [],
        });
        continue;
      }
      const row = uniqueMatches[0];
      const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      cancellationTargets.set(item.instructionKey, {
        kind: "matched",
        targetJobId: String(row.job_id),
        targetJobStatus: String(job?.status || ""),
        candidateJobIds: [String(row.job_id)],
        matchBasis: ["builder", "deliverable", "exact_wo_po_or_reference"],
      });
      continue;
    }
    const unprovedTerminalMatches = unprovedIdentityMatches.filter((row) => {
      const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      return isDeadObligationJobStatus(job?.status);
    });
    if (unprovedTerminalMatches.length) {
      bindingExceptions.set(
        item.instructionKey,
        bindingException("terminal_job_binding", [
          ...unprovedIdentityMatches.map((row) => String(row.job_id)),
          ...uniqueMatches.map((row) => String(row.job_id)),
          ...(correctedTargetJobId ? [correctedTargetJobId] : []),
        ]),
      );
      continue;
    }
    if (unprovedIdentityMatches.length) {
      bindingExceptions.set(
        item.instructionKey,
        bindingException("multiple_live_jobs", [
          ...unprovedIdentityMatches.map((row) => String(row.job_id)),
          ...uniqueMatches.map((row) => String(row.job_id)),
          ...(correctedTargetJobId ? [correctedTargetJobId] : []),
        ]),
      );
      continue;
    }
    const correctedMatch = correctedTargetJobId
      ? uniqueMatches.find((row) =>
        String(row.job_id) === correctedTargetJobId
      ) || null
      : null;
    if (correctedMatch) {
      const correctedJob = Array.isArray(correctedMatch.jobs)
        ? correctedMatch.jobs[0]
        : correctedMatch.jobs;
      if (!isDeadObligationJobStatus(correctedJob?.status)) {
        existingJobs.set(item.instructionKey, correctedTargetJobId!);
        continue;
      }
    }
    const terminalMatches = uniqueMatches.filter((row) => {
      const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
      return isDeadObligationJobStatus(job?.status);
    });
    if (terminalMatches.length) {
      bindingExceptions.set(
        item.instructionKey,
        bindingException("terminal_job_binding", [
          ...uniqueMatches.map((row) => String(row.job_id)),
          ...(correctedTargetJobId ? [correctedTargetJobId] : []),
        ]),
      );
      continue;
    }
    if (uniqueMatches.length > 1) {
      // Ambiguity belongs to this instruction, not to the mailbox. Preserve every
      // candidate for human binding and let the per-case loop account the source
      // without ever selecting a job.
      bindingExceptions.set(
        item.instructionKey,
        bindingException("multiple_live_jobs", [
          ...uniqueMatches.map((row) => String(row.job_id)),
          ...(correctedTargetJobId ? [correctedTargetJobId] : []),
        ]),
      );
      continue;
    }
    const match = uniqueMatches[0] || null;
    if (
      correctedTargetJobId &&
      (!match || String(match.job_id) !== correctedTargetJobId)
    ) {
      // A stale correction is the same instruction-local decision shape: visible
      // and fail-closed, but never a reason to abort unrelated sources.
      bindingExceptions.set(
        item.instructionKey,
        bindingException("corrected_target_mismatch", [
          correctedTargetJobId,
          ...(match?.job_id ? [String(match.job_id)] : []),
        ]),
      );
      continue;
    }
    if (match) existingJobs.set(item.instructionKey, match.job_id);
  }
  return {
    existingJobs,
    cancellationTargets,
    bindingExceptions,
    obligationRows: data,
    refPrefixes: prefixes,
  };
}

// Retain the established write-boundary name: the result now also carries the
// cancellation target verdict so both ordinary dedupe and cancellation share
// one authoritative identity read.
async function readExistingObligationJobs(
  client: any,
  cases: readonly DeterministicCasePlan[],
  targetJobByPostId: ReadonlyMap<string, string>,
) {
  return await readObligationMatches(client, cases, targetJobByPostId);
}

export const _readExistingObligationJobsForTest = readExistingObligationJobs;

function obligationBindingExceptionPlan(
  plan: DeterministicCasePlan,
  resolution: ObligationBindingException,
): DeterministicCasePlan {
  // Reuse the deployed schema's typed conflict exception. Candidate job numbers
  // live in conflicting_fields so the PR 406 read model can render an honest,
  // non-PII review card without a migration or an automatic binding.
  const conflictField = resolution.kind === "multiple_live_jobs"
    ? "live_job_binding"
    : resolution.kind === "terminal_job_binding"
    ? "terminal_job_binding"
    : "corrected_target_job_binding";
  const candidates = resolution.candidateJobNumbers.length
    ? resolution.candidateJobNumbers
    : resolution.candidateJobIds;
  return {
    ...plan,
    state: "exception",
    reasonCode: "conflicting_fields",
    blockedReasons: [],
    conflictingFields: {
      ...plan.conflictingFields,
      [conflictField]: candidates,
    },
    sourceClassifications: plan.sourceClassifications.map((classification) => ({
      ...classification,
      outcome: "reason_coded_exception",
      reasonCode: "conflicting_fields",
    })),
  };
}

async function readPersistedCases(
  client: any,
  cases: readonly DeterministicCasePlan[],
): Promise<Map<string, any>> {
  const rows = new Map<string, any>();
  for (const keys of chunk(cases.map((c) => c.instructionKey))) {
    const { data, error } = await client.from("makesafe_intake_cases")
      .select(
        "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_provenance,last_decision_reason,normaliser_version",
      )
      .eq("org_id", DEFAULT_ORG_ID)
      .in("instruction_key", keys);
    // Failing open would silently degrade the run ordering back to a plain
    // head-of-list slice, so a partial read aborts instead.
    if (error) {
      throw new Error(
        `deterministic case state read failed: ${error.message || error}`,
      );
    }
    for (const row of data || []) rows.set(row.instruction_key, row);
  }
  return rows;
}

// Which sources a case has already accounted. New evidence arriving on a case is
// the only reason a previously stuck case can advance, so it is the signal that
// keeps repeat failures from re-occupying the priority head of every run.
async function readPersistedSourcePostIds(
  client: any,
  caseIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const byCase = new Map<string, Set<string>>();
  for (const ids of chunk(caseIds)) {
    // A truncated page would look like unaccounted evidence and put stuck cases
    // back at the head of every run, so the read is paged to exhaustion.
    for (let from = 0;; from += SOURCE_PAGE_SIZE) {
      const { data, error } = await client.from("makesafe_intake_case_sources")
        .select("case_id,post_id")
        .eq("org_id", DEFAULT_ORG_ID)
        .in("case_id", ids)
        .order("case_id", { ascending: true })
        .order("post_id", { ascending: true })
        .range(from, from + SOURCE_PAGE_SIZE - 1);
      if (error) {
        throw new Error(
          `deterministic case source read failed: ${error.message || error}`,
        );
      }
      const rows = data || [];
      for (const row of rows) {
        const set = byCase.get(row.case_id) || new Set<string>();
        set.add(row.post_id);
        byCase.set(row.case_id, set);
      }
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
  }
  return byCase;
}

async function findIdentityParent(
  client: any,
  plan: DeterministicCasePlan,
): Promise<any | null> {
  if (!inferredParentRelation(plan) || !plan.identity.companyKey) return null;
  let query = client.from("makesafe_intake_cases")
    .select("id,instruction_key,lineage_id,cycle,state,job_id")
    .eq("org_id", DEFAULT_ORG_ID)
    .eq("company_key", plan.identity.companyKey)
    .in("state", ["confirmed_live_job", "blocked_live_job"])
    .order("received_at", { ascending: false })
    .limit(1);
  if (plan.identity.woPoIdentityKey) {
    query = query.eq("wo_po_identity_key", plan.identity.woPoIdentityKey);
  } else if (plan.identity.externalRefCanonical) {
    query = query.eq(
      "external_ref_canonical",
      plan.identity.externalRefCanonical,
    );
  } else return null;
  const { data, error } = await query.maybeSingle();
  if (error) {
    throw new Error(`lineage parent read failed: ${error.message || error}`);
  }
  return data || null;
}

async function findDraft(
  client: any,
  deterministicKey: string,
): Promise<any | null> {
  const { data } = await client.from("makesafe_intake_drafts")
    .select("id,status,approved_job_id")
    .eq("org_id", DEFAULT_ORG_ID)
    .eq("deterministic_key", deterministicKey)
    .maybeSingle();
  return data || null;
}

// Parity with approveIntakeDraft's combinedSplitObligation: a report-family plan
// whose primary is a combined make-safe + report keeps a physical WO on the
// primary card, so the split report type belongs to the secondary card only.
const COMBINED_OBLIGATION_MISSING_FIELD = "combined_makesafe_and_report";

function deterministicSplitObligation(
  plan: DeterministicCasePlan,
): { reportType: string } | null {
  const so = plan.secondaryObligation;
  if (!so || typeof so !== "object") return null;
  if (so.reason !== COMBINED_OBLIGATION_MISSING_FIELD) return null;
  return isReportOnlyType(so.type) ? { reportType: so.type } : null;
}

function approvalPrevalidationMissingFields(
  plan: DeterministicCasePlan,
  sourceMap: Map<string, DeterministicSourceItem>,
): string[] {
  const missing: string[] = [];
  if (!plan.identity.builderSlug) missing.push("requesting_company");
  if (
    !plan.identity.builderWoCanonical &&
    !plan.identity.externalRefCanonical
  ) missing.push("external_ref");
  if (!plan.identity.clientName) missing.push("client_name");
  if (!plan.identity.siteAddress) missing.push("site_address");
  const hasWorkOrderPdf = plan.sourcePostIds.some((postId) =>
    (sourceMap.get(postId)?.attachments || []).some((attachment) =>
      attachment.status === "uploaded" && Boolean(attachment.storagePath) &&
      !isSelfGeneratedMakesafeWorkOrder(attachment.name) &&
      (/pdf/i.test(attachment.contentType || "") ||
        /\.pdf$/i.test(attachment.name || ""))
    )
  );
  if (!hasWorkOrderPdf) missing.push("work_order_pdf");
  return missing;
}

/**
 * Ruled 2026-08-28: the repair lane runs SUPERVISED. An SWR- mint is
 * irreversible (`update_makesafe_job_family` refuses non-makesafe types and can
 * never change `jobs.type` or the number), so a human taps every one.
 *
 * That brake lives in `shouldAutoApproveCleanIntake` (index.ts), which ONLY the
 * sweep/board lane calls. The deterministic lane reaches `approveIntakeDraft`
 * directly with its own `reviewed_fields.makesafe_job_family`, so without this
 * second reading of the same rule a repair-family plan auto-mints an SWR- card
 * with nobody's tick on it. The family the deterministic lane would HAND to
 * approval is the exact input to judge: a combined-split plan sends no family
 * at all (its primary is physical work) and is unaffected.
 */
export function deterministicPlanNeedsSupervisedRepairReview(
  reviewedFields: { makesafe_job_family?: string | null },
): boolean {
  return String(reviewedFields?.makesafe_job_family ?? "").trim()
    .toLowerCase() === "repair";
}

async function ensureDraftAndJob(
  client: any,
  caseId: string,
  plan: DeterministicCasePlan,
  sourceMap: Map<string, DeterministicSourceItem>,
  approveDraft: ((client: any, body: any) => Promise<any>) | undefined,
  onStorageBlocker: (blocker: string) => void,
  onPersistedOutcome: (outcome: PersistedOutcome) => void,
  advanceDrafts = true,
  // Automatic repair intake. `auto` is the stamp a clean builder-declared
  // repair plan earned on a run with the flag on; `review` marks a draft that
  // must wait for a person whatever the brakes say. Both absent is today.
  repairIntake: {
    auto?: RepairAutoIntakeStamp | null;
    review?: { missingField: string; reason: string } | null;
  } = {},
): Promise<
  {
    jobId: string | null;
    draftCreated: boolean;
    jobCreated: boolean;
    notificationJobIds: string[];
    resumed: boolean;
    parked: boolean;
    repairAuto?: "approved" | "refused";
  }
> {
  // Run the same required-field gate as approval before storage, artifact-ledger
  // or draft writes. A validation rejection must leave no persisted side effects.
  const prevalidationMissing = approvalPrevalidationMissingFields(
    plan,
    sourceMap,
  );
  if (prevalidationMissing.length) {
    throw new Error(
      `deterministic approval prevalidation failed: ${
        prevalidationMissing.join(", ")
      }`,
    );
  }
  const key = plan.recoveryCursor.sideEffectKeys.draft;
  const reviewedFields = deterministicSplitObligation(plan)
    ? {}
    : { makesafe_job_family: plan.identity.jobFamily };
  let draft = await findDraft(client, key);
  let draftCreated = false;
  if (!draft) {
    const primary = sourceMap.get(plan.primarySourcePostId)!;
    const attachments = await stageAttachments(
      client,
      caseId,
      plan,
      sourceMap,
      onStorageBlocker,
      onPersistedOutcome,
    );
    if (!attachments.length) {
      throw new Error("deterministic work-order attachment staging failed");
    }
    const splitObligation = deterministicSplitObligation(plan);
    const markedDescription = [
      plan.identity.description,
      plan.identity.syntheticLivefireMarker,
    ].filter(Boolean).join("\n") || plan.identity.jobFamily;
    const extraction = {
      deterministic_intake: true,
      deterministic_version: DETERMINISTIC_INTAKE_VERSION,
      ...(plan.identity.syntheticLivefireMarker
        ? {
          synthetic_livefire_marker: plan.identity.syntheticLivefireMarker,
        }
        : {}),
      makesafe_job_family: plan.identity.jobFamily,
      intake_source_post_ids: plan.sourcePostIds,
      builder_claim_ref: plan.identity.externalRefCanonical,
      builder_work_order_number: plan.identity.builderWoCanonical,
      builder_po_number: plan.identity.builderPoCanonical,
      portal_links: primary.links,
      story: plan.story,
      evidence_map: plan.evidenceMap,
      recovery_cursor: plan.recoveryCursor,
      builder_email_subject: primary.subject,
      builder_email_received_at: primary.receivedAt,
      description: markedDescription,
      work_order_pdf_text: plan.pdfDocuments.map((document) => ({
        source_post_id: document.sourcePostId,
        attachment_id: document.attachmentId,
        attachment_name: document.attachmentName,
        status: document.status,
        text: document.text,
        char_count: document.charCount,
        page_count: document.pageCount,
        extractor: document.extractor,
        truncated: document.truncated,
        reason: document.reason,
      })),
      pdf_field_provenance: plan.pdfFieldProvenance,
      pdf_sourced_fields: Object.keys(plan.pdfFieldProvenance),
      ...(plan.secondaryObligation
        ? { secondary_obligation: plan.secondaryObligation }
        : {}),
      ...(repairIntake.auto ? { repair_auto_intake: repairIntake.auto } : {}),
      ...(repairIntake.review
        ? { review_reason: repairIntake.review.reason }
        : {}),
    };
    const { data, error } = await client.from("makesafe_intake_drafts").insert({
      org_id: DEFAULT_ORG_ID,
      mailbox: SES_MAILBOX,
      graph_message_id: `deterministic:${plan.instructionFingerprint}`,
      received_at: primary.receivedAt,
      from_email: primary.fromEmail,
      from_name: primary.fromName || null,
      subject: primary.subject,
      body_preview: null,
      requesting_company_slug: plan.identity.builderSlug,
      requesting_company_name: plan.identity.builderSlug,
      external_ref: plan.identity.builderWoCanonical ||
        plan.identity.externalRefCanonical,
      client_name: plan.identity.clientName,
      client_phone: plan.identity.clientPhone,
      client_email: plan.identity.clientEmail,
      site_address: plan.identity.siteAddress,
      site_suburb: plan.identity.siteSuburb,
      description: markedDescription,
      confidence: "high",
      missing_fields: repairIntake.review
        ? [...plan.blockedReasons, repairIntake.review.missingField]
        : plan.blockedReasons,
      extraction_json: extraction,
      attachments_json: attachments,
      report_type: splitObligation
        ? null
        : plan.identity.jobFamily === "roof_report"
        ? "roof_report"
        : plan.identity.jobFamily === "assessment_report_quote"
        ? "assessment_report"
        : null,
      status: "needs_review",
      deterministic_key: key,
    }).select("id,status,approved_job_id").single();
    if (error) {
      draft = await findDraft(client, key);
      if (!draft) {
        throw new Error(
          `deterministic draft insert failed: ${error.message || error}`,
        );
      }
    } else {
      draft = data;
      draftCreated = true;
      onPersistedOutcome("draft");
    }
  }
  if (draft.approved_job_id) {
    if (approveDraft) {
      const approved = await approveDraft(client, {
        draft_id: draft.id,
        intake_case_id: caseId,
        approved_by: DETERMINISTIC_INTAKE_VERSION,
        reviewed_fields: reviewedFields,
        review_notes:
          "Deterministic intake settlement retry for work-order evidence and post-board notification.",
      });
      const jobId = approved?.job?.id || draft.approved_job_id;
      return {
        jobId,
        draftCreated,
        jobCreated: approved?.job_created === true,
        notificationJobIds: Array.isArray(approved?.notification_job_ids)
          ? approved.notification_job_ids
          : [],
        resumed: true,
        parked: false,
      };
    }
    return {
      jobId: draft.approved_job_id,
      draftCreated,
      jobCreated: false,
      notificationJobIds: [],
      resumed: true,
      parked: false,
    };
  }
  if (draft.status === "approved") {
    const refreshed = await findDraft(client, key);
    if (refreshed?.approved_job_id) {
      return {
        jobId: refreshed.approved_job_id,
        draftCreated,
        jobCreated: false,
        notificationJobIds: [],
        resumed: true,
        parked: false,
      };
    }
    throw new Error(
      "approved deterministic draft has no job link; reconciliation required",
    );
  }
  // The draft above is written and left `needs_review` either way; only the
  // guarded approval call is withheld. A parked repair card is picked up from
  // the review queue by a human, which is the whole of the 2026-08-28 ruling.
  //
  // Narrowed 13 Oct 2026 (repair_intake_auto.ts): a repair plan that earned the
  // automatic stamp crosses the same guarded approval a make-safe does. The
  // stamp must be on the DRAFT, so a draft that was already waiting when the
  // flag was switched on (it carries none) still waits for a person.
  const supervisedRepair = deterministicPlanNeedsSupervisedRepairReview(
    reviewedFields,
  );
  const repairAuto = supervisedRepair && advanceDrafts &&
    !repairIntake.review && Boolean(repairIntake.auto) &&
    (draftCreated || await draftCarriesRepairAutoStamp(client, draft.id));
  if (
    !advanceDrafts || Boolean(repairIntake.review) ||
    (supervisedRepair && !repairAuto)
  ) {
    return {
      jobId: null,
      draftCreated,
      jobCreated: false,
      notificationJobIds: [],
      resumed: !draftCreated,
      parked: true,
    };
  }
  if (!approveDraft) {
    throw new Error(
      "deterministic live mode requires the guarded approval callback",
    );
  }
  let approved: any;
  try {
    approved = await approveDraft(client, {
      draft_id: draft.id,
      intake_case_id: caseId,
      approved_by: DETERMINISTIC_INTAKE_VERSION,
      reviewed_fields: reviewedFields,
      review_notes: repairAuto
        ? "Automatic repair intake: builder-declared repair work order, approved through the existing guarded intake gate. No allocation, invoice, send or money action."
        : "Deterministic adapter approval through the existing guarded intake gate. No allocation, invoice, send or money action.",
      ...(repairAuto ? { repair_auto_intake: true } : {}),
    });
  } catch (error) {
    // The guarded gate refusing a repair (a possible duplicate, an identity
    // conflict, the flag switched off mid-run) is the gate working: the draft
    // stays in the review queue, exactly as a supervised repair does, instead
    // of failing the case on every sweep.
    if (
      repairAuto &&
      (Number((error as any)?.status) === 409 ||
        /^Possible duplicate\b/.test(String((error as any)?.message || "")))
    ) {
      return {
        jobId: null,
        draftCreated,
        jobCreated: false,
        notificationJobIds: [],
        resumed: !draftCreated,
        parked: true,
        repairAuto: "refused",
      };
    }
    throw error;
  }
  const jobId = approved?.job?.id;
  if (!jobId) throw new Error("guarded approval returned no job id");
  return {
    jobId,
    draftCreated,
    jobCreated: approved?.job_created !== false,
    notificationJobIds: Array.isArray(approved?.notification_job_ids)
      ? approved.notification_job_ids
      : [],
    resumed: !draftCreated,
    parked: false,
    ...(repairAuto ? { repairAuto: "approved" as const } : {}),
  };
}

async function draftCarriesRepairAutoStamp(
  client: any,
  draftId: string,
): Promise<boolean> {
  const { data, error } = await client.from("makesafe_intake_drafts")
    .select("extraction_json")
    .eq("id", draftId)
    .maybeSingle();
  // Unreadable is "no stamp": the draft parks for a person.
  if (error || !data) return false;
  const stamp = data.extraction_json?.repair_auto_intake;
  return Boolean(stamp) && typeof stamp === "object";
}

export const _ensureDraftAndJobForTest = ensureDraftAndJob;

// A stripped persistence-failure fallback is normally stuck: its cause is
// unknown, so replaying it could loop or mint past an unresolved fault. For an
// adapter listed here the cause is known and fixed by a reviewed migration, so
// the ordinary scan may take its fallbacks through the same fenced upgrade the
// exact recovery uses.
//
//   ambrose: every Ambrose case was rejected because the database's adapter list
//   (makesafe_intake_cases_deterministic_shapes_check) did not yet admit the
//   adapter. Admitted by 20261012043000_makesafe_intake_cases_admit_ambrose_adapter.
const RELEASED_SOURCE_PERSIST_FALLBACK_ADAPTERS: ReadonlySet<string> = new Set([
  "ambrose",
]);

function isSourcePersistFallbackRow(row: any | null | undefined): boolean {
  return Boolean(row) &&
    row.last_decision_reason ===
      "deterministic source_persist_failed case_insert" &&
    row.is_authoritative === false && !row.job_id;
}

// A case holds its purchase order only when it really holds work: a job, a
// live work state, or a draft waiting on its job. An exception or non-work case
// that opened nothing holds nothing, whatever identity it carries.
function holdsBuilderObligation(row: any): boolean {
  return Boolean(row.job_id) || row.state === "confirmed_live_job" ||
    row.state === "blocked_live_job" ||
    row.reason_code === "awaiting_job_creation";
}

// The builder's later email of a purchase order carries the current scope. A
// stranded email therefore waits while a later email of the same purchase
// order, carrying its own PDF, is still a stripped fallback outside this plan:
// the sweep reaches that one next and it becomes the purchase order's case.
async function newerStrandedPurchaseOrderEmailWaits(
  client: any,
  plan: DeterministicCasePlan,
  sourceMap: ReadonlyMap<string, DeterministicSourceItem>,
): Promise<boolean> {
  const builderSlug = plan.identity.builderSlug;
  const purchaseOrder = plan.identity.builderPoRaw;
  if (!builderSlug || !purchaseOrder) return false;
  const { data: stranded, error } = await client.from("makesafe_intake_cases")
    .select("id")
    .eq("org_id", DEFAULT_ORG_ID)
    .eq(
      "last_decision_reason",
      "deterministic source_persist_failed case_insert",
    )
    .eq("is_authoritative", false)
    .eq("company_slug_raw", builderSlug)
    .eq("builder_po_raw", purchaseOrder);
  if (error) {
    throw new Error(
      `source-persistence fallback version read failed: ${
        error.message || error
      }`,
    );
  }
  const newestHere = Math.max(
    0,
    ...plan.sourcePostIds.map((postId) =>
      Date.parse(sourceMap.get(postId)?.receivedAt || "") || 0
    ),
  );
  for (const ids of chunk((stranded || []).map((row: any) => row.id))) {
    const { data: sources, error: sourceError } = await client.from(
      "makesafe_intake_case_sources",
    )
      .select("post_id,received_at,evidence")
      .eq("org_id", DEFAULT_ORG_ID)
      .in("case_id", ids);
    if (sourceError) {
      throw new Error(
        `source-persistence fallback version read failed: ${
          sourceError.message || sourceError
        }`,
      );
    }
    if (
      (sources || []).some((source: any) =>
        !plan.sourcePostIds.includes(source.post_id) &&
        Date.parse(source.received_at) > newestHere &&
        Array.isArray(source.evidence?.pdf_extraction) &&
        source.evidence.pdf_extraction.length > 0
      )
    ) return true;
  }
  return false;
}

// Which planned cases of a released adapter may open work in this ordinary run.
//
// While the fault lasted, each email of one purchase order was planned on its
// own and got its own fallback row (the stripped row carries no identity for a
// later email to bind to). Those rows cannot be merged or deleted, so exactly
// one case may hold the purchase order's draft or job:
//
//   released  a stripped fallback that recovers through the fenced upgrade. A
//             plan that opens nothing (non-work, or an exception) is always
//             released: it only records its fate and holds nothing. A plan that
//             would open a draft or a job is released only while no other case
//             holds its builder obligation, here or earlier in this same run,
//             and no later email of the purchase order is still stranded.
//   withheld  a plan that would open work on a purchase order another case
//             holds, or must wait for. It keeps the fate its row already has:
//             its sources stay accounted and it never opens a second draft or
//             job. This covers an email recovered as an exception whose later
//             evidence would now make it work.
async function readSourcePersistRecoveryGate(
  client: any,
  cases: readonly DeterministicCasePlan[],
  persisted: ReadonlyMap<string, any>,
  bindingExceptions: ReadonlyMap<string, unknown>,
  sourceMap: ReadonlyMap<string, DeterministicSourceItem>,
): Promise<{ released: Set<string>; withheld: Set<string> }> {
  const released = new Set<string>();
  const withheld = new Set<string>();
  const obligationsClaimed = new Set<string>();
  for (const plan of cases) {
    const row = persisted.get(plan.instructionKey);
    if (
      !row || row.job_id ||
      !RELEASED_SOURCE_PERSIST_FALLBACK_ADAPTERS.has(
        String(plan.adapterId || ""),
      ) ||
      plan.targetRelation === "cancellation_of" ||
      bindingExceptions.has(plan.instructionKey)
    ) continue;
    const stranded = isSourcePersistFallbackRow(row);
    const opensWork = plan.state === "confirmed_live_job" ||
      plan.state === "blocked_live_job";
    if (!opensWork) {
      if (stranded) released.add(plan.instructionKey);
      continue;
    }
    // A reattendance is a cycle on the original obligation and binds its job.
    if (!stranded && inferredParentRelation(plan) === "reopen_of") continue;
    const companyKey = plan.identity.companyKey;
    const obligation = plan.identity.woPoIdentityKey;
    // No purchase-order identity to compare siblings on: fail closed.
    if (!companyKey || !obligation) continue;
    const obligationKey = `${companyKey}|${obligation}`;
    if (obligationsClaimed.has(obligationKey)) {
      withheld.add(plan.instructionKey);
      continue;
    }
    const { data, error } = await client.from("makesafe_intake_cases")
      .select("id,state,reason_code,job_id")
      .eq("org_id", DEFAULT_ORG_ID)
      .eq("company_key", companyKey)
      .eq("wo_po_identity_key", obligation);
    if (error) {
      throw new Error(
        `source-persistence fallback sibling read failed: ${
          error.message || error
        }`,
      );
    }
    const heldElsewhere = (data || []).some((sibling: any) =>
      sibling.id !== row.id && holdsBuilderObligation(sibling)
    );
    if (
      heldElsewhere ||
      (stranded &&
        await newerStrandedPurchaseOrderEmailWaits(client, plan, sourceMap))
    ) {
      withheld.add(plan.instructionKey);
      continue;
    }
    obligationsClaimed.add(obligationKey);
    if (stranded) released.add(plan.instructionKey);
  }
  return { released, withheld };
}

function withheldCasePlan(
  plan: DeterministicCasePlan,
  row: any,
): DeterministicCasePlan {
  return {
    ...plan,
    state: row.state,
    reasonCode: row.reason_code,
    blockedReasons: [],
  };
}

// A work order recorded on the repair job its claim already has is accounted
// WITHOUT taking that job's case slot: `uq_makesafe_intake_cases_job` allows
// one case per job, and the job's own order already holds it. The landed case
// is a non-work fate (`accounted_non_wo`, reason `revision`: a change to work a
// job already holds), which sits outside both live-identity indexes, carries
// no `job_id`, and names the job in `recovery_cursor.landedOnRepairJob`.
const LANDED_ON_REPAIR_JOB_DECISION =
  "deterministic landed_on_existing_repair_job";
// The same fate for a builder's order landed on the claim's restoration job
// (restoration_po_approval.ts); the job is in `recovery_cursor.landedOnRepairJob`
// too, so every reader of that key reads both.
const LANDED_ON_RESTORATION_JOB_DECISION =
  "deterministic landed_on_existing_restoration_job";

function isLandedOnRepairJobRow(row: any): boolean {
  const reason = String(row?.last_decision_reason || "");
  return Boolean(row) && !row.job_id && row.state === "accounted_non_wo" &&
    (reason.startsWith(LANDED_ON_REPAIR_JOB_DECISION) ||
      reason.startsWith(LANDED_ON_RESTORATION_JOB_DECISION));
}

async function accountCaseLandedOnRepairJob(
  client: any,
  plan: DeterministicCasePlan,
  target: {
    jobId: string;
    jobNumber: string | null;
    relation: string;
  },
  decision: string = LANDED_ON_REPAIR_JOB_DECISION,
): Promise<any> {
  const { data, error } = await client.from("makesafe_intake_cases")
    .update({
      state: "accounted_non_wo",
      reason_code: "revision",
      blocked_reasons: [],
      last_decision_provenance: "deterministic",
      last_decision_actor: DETERMINISTIC_INTAKE_VERSION,
      last_decision_reason: `${decision} ${target.jobId}`,
      recovery_cursor: {
        ...plan.recoveryCursor,
        nextStage: null,
        landedOnRepairJob: {
          jobId: target.jobId,
          jobNumber: target.jobNumber,
          purchaseOrder: plan.identity.builderPoCanonical,
          purchaseOrderRelation: target.relation,
        },
      },
    })
    .eq("org_id", DEFAULT_ORG_ID)
    .eq("instruction_key", plan.instructionKey)
    .is("job_id", null)
    .select(
      "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_reason",
    )
    .single();
  if (error || !data?.id) {
    throw new Error(
      `deterministic case update failed: ${
        error?.message || error || "landed case not found"
      }`,
    );
  }
  return data;
}

// Mirrors makesafe_intake_case_transition_allowed in migration 20260720000001.
// An upgrade is attempted only along an edge the database already accepts.
const ALLOWED_TRANSITIONS: Record<string, readonly string[]> = {
  confirmed_live_job: ["blocked_live_job"],
  blocked_live_job: ["confirmed_live_job", "exception"],
  exception: ["confirmed_live_job", "blocked_live_job", "accounted_non_wo"],
  accounted_non_wo: ["exception"],
};

async function insertCaseAndSources(
  client: any,
  plan: DeterministicCasePlan,
  jobId: string | null,
  sourceMap: Map<string, DeterministicSourceItem>,
  knownExisting?: any | null,
  skipSources = false,
  recoverSourcePersistenceFailure = false,
): Promise<
  {
    caseRow: any;
    caseCreated: boolean;
    caseUpgraded: boolean;
    caseInsertRecovered: boolean;
    sourceCreated: number;
    resumed: boolean;
  }
> {
  let existing = knownExisting !== undefined
    ? knownExisting
    : await findCase(client, plan.instructionKey);
  let caseCreated = false;
  let caseUpgraded = false;
  let caseInsertRecovered = false;
  if (!existing) {
    const parent = plan.parentInstructionKey
      ? await findCase(client, plan.parentInstructionKey)
      : await findIdentityParent(client, plan);
    if (plan.parentInstructionKey && !parent) {
      throw new Error("lineage parent is not persisted yet; retry child later");
    }
    const { data, error } = await client.from("makesafe_intake_cases")
      .insert(casePayload(plan, jobId, parent))
      .select(
        "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_reason",
      )
      .single();
    if (error) {
      existing = await findCase(client, plan.instructionKey);
      if (!existing) {
        const { data: fallbackData, error: fallbackError } = await client.from(
          "makesafe_intake_cases",
        )
          .insert(sourcePersistenceFailureCasePayload(plan, parent))
          .select(
            "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_reason",
          )
          .single();
        if (fallbackError) {
          existing = await findCase(client, plan.instructionKey);
          if (!existing) {
            throw new Error(
              `deterministic case insert failed: ${error.message || error}`,
            );
          }
        } else {
          existing = fallbackData;
          caseCreated = true;
          caseInsertRecovered = true;
        }
      }
    } else {
      existing = data;
      caseCreated = true;
    }
  } else if (
    recoverSourcePersistenceFailure &&
    existing.last_decision_reason ===
      "deterministic source_persist_failed case_insert" &&
    existing.is_authoritative === false && !existing.job_id
  ) {
    const desired = casePayload(plan, null, null);
    const { data, error } = await client.from("makesafe_intake_cases")
      .update({
        company_id: desired.company_id,
        company_key: desired.company_key,
        external_ref_canonical: desired.external_ref_canonical,
        builder_wo_canonical: desired.builder_wo_canonical,
        builder_po_canonical: desired.builder_po_canonical,
        deliverable_ref_canonical: desired.deliverable_ref_canonical,
        wo_po_identity_key: desired.wo_po_identity_key,
        normaliser_version: desired.normaliser_version,
        field_provenance: desired.field_provenance,
        client_name: desired.client_name,
        client_phone: desired.client_phone,
        client_email: desired.client_email,
        site_address: desired.site_address,
        site_suburb: desired.site_suburb,
        missing_fields: desired.missing_fields,
        conflicting_fields: desired.conflicting_fields,
        state: desired.state,
        reason_code: desired.reason_code,
        blocked_reasons: desired.blocked_reasons,
        target_relation: desired.target_relation,
        target_job_id: desired.target_job_id,
        is_authoritative: true,
        side_effects_suppressed: true,
        last_decision_provenance: "deterministic",
        last_decision_actor: DETERMINISTIC_INTAKE_VERSION,
        last_decision_reason: `deterministic source_persist_recovered ${
          desired.reason_code || "awaiting_job_creation"
        }`,
        adapter_id: desired.adapter_id,
        adapter_version: desired.adapter_version,
        manifest_version: desired.manifest_version,
        story_json: desired.story_json,
        evidence_map: desired.evidence_map,
        recovery_cursor: desired.recovery_cursor,
        source_fingerprint: desired.source_fingerprint,
      })
      .eq("org_id", DEFAULT_ORG_ID)
      .eq("instruction_key", plan.instructionKey)
      .eq(
        "last_decision_reason",
        "deterministic source_persist_failed case_insert",
      )
      .eq("is_authoritative", false)
      .is("job_id", null)
      .select(
        "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_reason",
      )
      .maybeSingle();
    if (error || !data?.id) {
      throw new Error(
        `source-persistence recovery fence failed: ${
          error?.message || error || "fallback no longer eligible"
        }`,
      );
    }
    existing = data;
    caseUpgraded = true;
  } else {
    // A resumed case is re-decided against the current plan. Late evidence (a work
    // order PDF that landed after the instruction email) must be able to promote a
    // reason-coded exception into a live job rather than staying stuck forever.
    const desired = casePayload(plan, jobId, null);
    const nextState = desired.state as string;
    const decisionChanged = nextState !== existing.state ||
      desired.reason_code !== existing.reason_code ||
      desired.target_relation !== existing.target_relation ||
      desired.target_job_id !== existing.target_job_id;
    if (
      decisionChanged &&
      (nextState === existing.state ||
        (ALLOWED_TRANSITIONS[existing.state as string] || []).includes(
          nextState,
        ))
    ) {
      // Persisted instruction/lineage/identity fields are authority. Resuming a
      // case may enrich its operational facts and state, but a moving page must
      // never restamp immutable identity (especially after a correction overlay).
      const mutable = {
        client_name: desired.client_name,
        client_phone: desired.client_phone,
        client_email: desired.client_email,
        site_address: desired.site_address,
        site_suburb: desired.site_suburb,
        missing_fields: desired.missing_fields,
        conflicting_fields: desired.conflicting_fields,
        state: desired.state,
        reason_code: desired.reason_code,
        blocked_reasons: desired.blocked_reasons,
        target_relation: desired.target_relation,
        target_job_id: desired.target_job_id,
        is_authoritative: desired.is_authoritative,
        side_effects_suppressed: desired.side_effects_suppressed,
        last_decision_provenance: desired.last_decision_provenance,
        last_decision_actor: desired.last_decision_actor,
        last_decision_reason: desired.last_decision_reason,
        story_json: desired.story_json,
        evidence_map: desired.evidence_map,
        recovery_cursor: desired.recovery_cursor,
      };
      const { data, error } = await client.from("makesafe_intake_cases")
        .update({ ...mutable, job_id: jobId ?? existing.job_id ?? null })
        .eq("org_id", DEFAULT_ORG_ID)
        .eq("instruction_key", plan.instructionKey)
        .select(
          "id,instruction_key,lineage_id,cycle,state,state_version,reason_code,job_id,target_relation,target_job_id,is_authoritative,field_provenance,last_decision_reason",
        )
        .single();
      if (error) {
        throw new Error(
          `deterministic case update failed: ${error.message || error}`,
        );
      }
      existing = data;
      caseUpgraded = true;
    }
  }
  let sourceCreated = 0;
  for (const postId of skipSources ? [] : plan.sourcePostIds) {
    const source = sourceMap.get(postId)!;
    const refs = source.attachments.map((a) => a.id);
    const { error } = await client.from("makesafe_intake_case_sources").insert({
      org_id: DEFAULT_ORG_ID,
      case_id: existing.id,
      post_id: postId,
      role: sourceRole(plan, postId),
      internet_message_id: source.internetMessageId || null,
      conversation_id: source.conversationId || null,
      thread_id: source.threadId || null,
      attachment_refs: refs,
      raw_identity_json: {
        ...(source.syntheticLivefireMarker
          ? {
            synthetic_livefire_marker: source.syntheticLivefireMarker,
          }
          : {}),
      },
      evidence: {
        ...(source.syntheticLivefireMarker
          ? {
            synthetic_livefire_marker: source.syntheticLivefireMarker,
          }
          : {}),
        adapter_id: plan.adapterId,
        instruction_key: plan.instructionKey,
        pdf_extraction: (source.pdfDocuments || []).map((document) => ({
          attachment_id: document.attachmentId,
          attachment_name: document.attachmentName,
          status: document.status,
          text: document.text,
          char_count: document.charCount,
          page_count: document.pageCount,
          extractor: document.extractor,
          truncated: document.truncated,
          reason: document.reason,
        })),
      },
      provenance: "deterministic",
      received_at: source.receivedAt,
    });
    if (!error) sourceCreated++;
    else if (
      String(error.code) !== "23505" &&
      !/duplicate|unique/i.test(error.message || "")
    ) {
      throw new Error(
        `deterministic source accounting failed: ${error.message || error}`,
      );
    }
  }
  return {
    caseRow: existing,
    caseCreated,
    caseUpgraded,
    caseInsertRecovered,
    sourceCreated,
    resumed: !caseCreated,
  };
}

const CANCELLATION_TERMINAL_CONFLICT_STATUSES = new Set([
  "archived",
  "lost",
  "deleted",
  "void",
  "voided",
  "duplicate",
  "duplicated",
]);

function cancellationPlan(
  plan: DeterministicCasePlan,
  reasonCode: DeterministicCasePlan["reasonCode"],
  targetJobId: string | null,
): DeterministicCasePlan {
  return {
    ...plan,
    state: "exception",
    reasonCode,
    targetRelation: "cancellation_of",
    targetJobId,
  };
}

async function appendCancellationCaseEvent(
  client: any,
  row: any,
  plan: DeterministicCasePlan,
  resolution: CancellationTargetResolution,
  evidence: Record<string, unknown>,
): Promise<void> {
  const { error } = await client.from("makesafe_intake_case_events").insert({
    org_id: DEFAULT_ORG_ID,
    case_id: row.id,
    event_kind: "case_update",
    state_version: row.state_version || 1,
    from_state: "exception",
    to_state: "exception",
    reason_code: plan.reasonCode,
    decision_provenance: "deterministic",
    decision_actor: DETERMINISTIC_INTAKE_VERSION,
    decision_reason: `cancellation disposition ${plan.reasonCode}${
      plan.identity.syntheticLivefireMarker
        ? ` ${plan.identity.syntheticLivefireMarker}`
        : ""
    }`,
    missing_fields_snapshot: plan.missingFields,
    conflicting_fields_snapshot: plan.conflictingFields,
    blocked_reasons_snapshot: [],
    side_effects_suppressed: true,
    evidence: {
      ...(plan.identity.syntheticLivefireMarker
        ? {
          synthetic_livefire_marker: plan.identity.syntheticLivefireMarker,
        }
        : {}),
      target_relation: "cancellation_of",
      target_job_id: plan.targetJobId,
      candidate_job_ids: resolution.candidateJobIds,
      match_basis: resolution.matchBasis,
      ...evidence,
    },
  });
  if (error) {
    throw new Error(
      `cancellation case event persistence failed: ${error.message || error}`,
    );
  }
}

async function accountCancellationCase(
  client: any,
  plan: DeterministicCasePlan,
  resolution: CancellationTargetResolution,
  sourceMap: Map<string, DeterministicSourceItem>,
  existing: any | null,
  applyBuilderCancellation:
    | DeterministicRuntimeOptions["applyBuilderCancellation"]
    | undefined,
): Promise<Awaited<ReturnType<typeof insertCaseAndSources>>> {
  let stagedPlan = resolution.kind === "not_found"
    ? cancellationPlan(plan, "cancellation_target_not_found", null)
    : resolution.kind === "ambiguous"
    ? cancellationPlan(plan, "cancellation_target_ambiguous", null)
    : CANCELLATION_TERMINAL_CONFLICT_STATUSES.has(
        String(resolution.targetJobStatus || "").toLowerCase(),
      )
    ? cancellationPlan(
      plan,
      "cancellation_target_terminal_conflict",
      resolution.targetJobId,
    )
    : ["cancelled", "canceled"].includes(
        String(resolution.targetJobStatus || "").toLowerCase(),
      )
    ? cancellationPlan(plan, "cancellation", resolution.targetJobId)
    : cancellationPlan(
      plan,
      "cancellation_apply_failed",
      resolution.targetJobId,
    );

  let saved = await insertCaseAndSources(
    client,
    stagedPlan,
    null,
    sourceMap,
    existing,
  );
  if (
    resolution.kind !== "matched" ||
    stagedPlan.reasonCode === "cancellation" ||
    stagedPlan.reasonCode === "cancellation_target_terminal_conflict"
  ) {
    await appendCancellationCaseEvent(
      client,
      saved.caseRow,
      stagedPlan,
      resolution,
      { command_result: "not_called" },
    );
    return saved;
  }

  let commandCode = applyBuilderCancellation
    ? "called"
    : "callback_unavailable";
  if (applyBuilderCancellation) {
    try {
      const command = await applyBuilderCancellation({
        caseId: saved.caseRow.id,
        sourcePostId: plan.primarySourcePostId,
        targetJobId: resolution.targetJobId!,
        reasonCode: "builder_recalled",
        note:
          `Builder cancellation instruction accounted by deterministic intake case ${saved.caseRow.id}`,
        operator: `deterministic-intake:${saved.caseRow.id}`,
        idempotencyKey: saved.caseRow.id,
      });
      commandCode = command.code || (command.ok ? "ok" : "failed");
      if (!command.ok && command.code === "live_invoice") {
        stagedPlan = cancellationPlan(
          plan,
          "cancellation_live_invoice_review",
          resolution.targetJobId,
        );
      }
    } catch (error) {
      commandCode = classifyWriteFailure(error);
    }
  }

  const { data: readBack, error: readBackError } = await client.from("jobs")
    .select("id,status")
    .eq("id", resolution.targetJobId)
    .maybeSingle();
  const readBackStatus = String(readBack?.status || "").toLowerCase();
  if (
    !readBackError &&
    (readBackStatus === "cancelled" || readBackStatus === "canceled")
  ) {
    stagedPlan = cancellationPlan(
      plan,
      "cancellation",
      resolution.targetJobId,
    );
  } else if (stagedPlan.reasonCode !== "cancellation_live_invoice_review") {
    stagedPlan = cancellationPlan(
      plan,
      "cancellation_apply_failed",
      resolution.targetJobId,
    );
  }

  saved = await insertCaseAndSources(
    client,
    stagedPlan,
    null,
    sourceMap,
    saved.caseRow,
    true,
  );
  await appendCancellationCaseEvent(
    client,
    saved.caseRow,
    stagedPlan,
    resolution,
    {
      command_result: commandCode,
      read_back_status: readBackError ? "read_failed" : readBackStatus,
    },
  );
  return saved;
}

const FRESH_SOURCE_SLA_SECONDS = 5 * 60;

interface FreshSourceHealthFacts {
  latestIngestedReceivedAt: string | null;
  latestFinalFateReceivedAt: string | null;
  unfatedSourceCount: number;
  oldestUnfatedReceivedAt: string | null;
  freshSourceLagSeconds: number;
}

async function readFreshSourceHealth(
  client: any,
  since: string,
  nowIso: string,
): Promise<FreshSourceHealthFacts> {
  const { data, error } = await client.rpc(
    "makesafe_intake_fresh_source_health",
    {
      p_org_id: DEFAULT_ORG_ID,
      p_mailbox: SES_MAILBOX,
      p_since: since,
      p_now: nowIso,
    },
  );
  if (error) {
    throw new Error(
      `deterministic fresh-source health read failed: ${
        error.message || error
      }`,
    );
  }
  const row = Array.isArray(data) ? data[0] : data;
  const unfatedSourceCount = Number(row?.unfated_source_count ?? NaN);
  const freshSourceLagSeconds = Number(
    row?.fresh_source_lag_seconds ?? NaN,
  );
  if (
    !Number.isSafeInteger(unfatedSourceCount) || unfatedSourceCount < 0 ||
    !Number.isSafeInteger(freshSourceLagSeconds) ||
    freshSourceLagSeconds < 0
  ) {
    throw new Error(
      "deterministic fresh-source health returned invalid counters",
    );
  }
  return {
    latestIngestedReceivedAt: row?.latest_ingested_received_at ?? null,
    latestFinalFateReceivedAt: row?.latest_final_fate_received_at ?? null,
    unfatedSourceCount,
    oldestUnfatedReceivedAt: row?.oldest_unfated_received_at ?? null,
    freshSourceLagSeconds,
  };
}

// A run that filed nothing because its configuration sat outside the read cap is
// not a successful extraction. Freshness is independently authoritative: a
// function invocation cannot report ok once any eligible source has remained
// without a final case/exclusion fate beyond the five-minute SLA.
async function writeHealth(
  client: any,
  nowIso: string,
  writeFailures: number,
  draftsCreated: number,
  jobsCreated: number,
  freshness: FreshSourceHealthFacts,
  freshSourceAccounted: boolean,
  degradedReason?: string,
): Promise<void> {
  const reason = writeFailures > 0
    ? "deterministic_write_failure"
    : degradedReason ??
      (freshness.freshSourceLagSeconds > FRESH_SOURCE_SLA_SECONDS
        ? "deterministic_fresh_source_lag"
        : null);
  const { data: previous, error: previousError } = await client.from(
    "makesafe_intake_health",
  )
    .select("degraded_reason,degraded_since")
    .eq("id", true)
    .maybeSingle();
  if (previousError) {
    throw new Error(
      `deterministic health prior-state read failed: ${
        previousError.message || previousError
      }`,
    );
  }
  const degradedSince = reason
    ? previous?.degraded_reason === reason && previous?.degraded_since
      ? previous.degraded_since
      : nowIso
    : null;
  const coverageProved = freshSourceAccounted ||
    freshness.unfatedSourceCount === 0;
  const { error } = await client.from("makesafe_intake_health").upsert({
    id: true,
    extraction_status: reason ? "degraded" : "ok",
    degraded_reason: reason,
    degraded_since: degradedSince,
    last_scan_at: nowIso,
    ...(coverageProved ? { last_successful_extraction_at: nowIso } : {}),
    ...(freshSourceAccounted ? { last_fresh_source_accounted_at: nowIso } : {}),
    latest_ingested_received_at: freshness.latestIngestedReceivedAt,
    latest_final_fate_received_at: freshness.latestFinalFateReceivedAt,
    unfated_source_count: freshness.unfatedSourceCount,
    oldest_unfated_received_at: freshness.oldestUnfatedReceivedAt,
    fresh_source_lag_seconds: freshness.freshSourceLagSeconds,
    last_scan_drafts_created: draftsCreated,
    last_scan_auto_filed: jobsCreated,
    intake_mode: "deterministic",
    last_scan_model_calls: 0,
    updated_at: nowIso,
  }, { onConflict: "id" });
  if (error) {
    throw new Error(
      `deterministic health write failed: ${error.message || error}`,
    );
  }
}

export async function runDeterministicIntake(
  client: any,
  options: DeterministicRuntimeOptions = {},
): Promise<DeterministicRuntimeReport> {
  const dryRun = options.dryRun !== false;
  const selectionMode = options.selectionMode ?? "exact";
  if (selectionMode !== "exact" && selectionMode !== "full_open") {
    throw new Error("deterministic selection mode must be exact or full_open");
  }
  const days = Math.max(1, Math.min(options.days ?? 60, 180));
  const nowIso = options.nowIso || new Date().toISOString();
  const onlyUnscanned = options.onlyUnscanned === true;
  const allowSourcePostIds = exactAllowlist(
    options.allowSourcePostIds ?? [],
    "source allowlist",
  );
  const allowInstructionKeys = exactAllowlist(
    options.allowInstructionKeys ?? [],
    "instruction allowlist",
  );
  const hasAllowlist = allowSourcePostIds.length > 0 ||
    allowInstructionKeys.length > 0;
  if (!dryRun && selectionMode === "exact" && !hasAllowlist) {
    throw new Error(
      "deterministic exact mode requires a non-empty exact DB allowlist",
    );
  }
  if (selectionMode === "full_open" && hasAllowlist) {
    throw new Error(
      "deterministic full_open mode requires empty exact allowlists",
    );
  }
  if (options.includeSanitizedCases && !hasAllowlist) {
    throw new Error(
      "case-level dark observe requires a non-empty exact allowlist",
    );
  }
  const maxSources = Number(options.maxSources ?? DEFAULT_MAX_SOURCES_PER_RUN);
  if (
    !Number.isInteger(maxSources) || maxSources < 1 ||
    maxSources > MAX_SOURCES_PER_RUN
  ) {
    throw new Error(
      `deterministic source read cap must be an integer between 1 and ${MAX_SOURCES_PER_RUN}`,
    );
  }
  const recoveryTarget = options.recoverSourcePersistenceFailure;
  if (
    recoveryTarget &&
    (
      dryRun || selectionMode !== "exact" || allowSourcePostIds.length !== 0 ||
      allowInstructionKeys.length !== 1 || options.maxCases !== 1 ||
      maxSources > 4 || options.advanceDrafts !== true ||
      !options.approveDraft ||
      options.suppressPhysicalJobNotifications !== true ||
      options.notifyPhysicalJob !== undefined ||
      !String(recoveryTarget.externalRef || "").trim() ||
      !String(recoveryTarget.builderPurchaseOrder || "").trim()
    )
  ) {
    throw new Error(
      "source-persistence recovery requires one exact instruction, maxCases=1, maxSources<=4, guarded approval, and both notification paths suppressed",
    );
  }
  const instructionSeeds = await resolveInstructionKeySeeds(
    client,
    allowInstructionKeys,
  );
  const exactSourceAuthorities = await resolvePersistedSourceAuthorities(
    client,
    allowSourcePostIds,
  );
  const cursorColumns = dryRun ? OBSERVE_CURSOR_COLUMNS : LIVE_CURSOR_COLUMNS;
  const cursor = await readScanCursor(client, cursorColumns);
  const input = await readInputs(client, {
    days,
    onlyUnscanned,
    nowIso,
    maxSources,
    cursor,
    seedPostIds: [
      ...allowSourcePostIds,
      ...instructionSeeds.postIds,
      ...exactSourceAuthorities.seedPostIds,
    ],
  });
  const freshnessSince = new Date(
    Date.parse(nowIso) - days * 86_400_000,
  ).toISOString();
  // Schema-dependent health must be available before any business write. The
  // deploy preflight enforces the migration in production; this read also makes
  // a misordered manual deploy fail before it accounts a source or creates a job.
  if (!dryRun) {
    await readFreshSourceHealth(client, freshnessSince, nowIso);
  }
  // Selection and ranking must use canonical ownership for every bounded source.
  // Otherwise a moving page can regroup an already-accounted source under another
  // case, classify it as fresh, and spend the whole case cap on duplicate inserts
  // while genuinely unaccounted tail sources starve.
  const sourceAuthorities = await resolvePersistedSourceAuthorities(
    client,
    input.sources.map((source) => source.postId),
  );
  // The cursor is a completion checkpoint, not a read-ahead marker. Persisting it
  // here used to let a caller timeout after the read but before accounting/health,
  // temporarily hiding an entire page behind unproved progress. Commit it only
  // after the run has completed its writes and truthful health update. A failed or
  // cancelled request therefore rereads the same page; deterministic natural keys
  // make that retry safe.
  const fullPlan = buildDeterministicIntakePlan(input.sources, input.profiles);
  // Canonical source ownership is part of selection, not a repair after it. Full
  // open binds its whole bounded plan. Exact mode must not validate or fail on an
  // unrelated case merely because that case shares the ambient 500-source page:
  // close the raw selected ancestry, bind only that closure, then select/close it
  // again. The second pass prunes a page-only ambient ancestor when a persisted
  // exact source binds back to its authoritative root; a genuinely fresh child
  // keeps its edge and therefore keeps its required parent closure.
  // Instruction allowlists seed their persisted sources before the bounded read;
  // include those ids as internal selection coordinates so a moving raw key can
  // still reach the case that binding restores to the allowlisted stable key.
  const exactSelectionSourcePostIds = [
    ...allowSourcePostIds,
    ...instructionSeeds.postIds,
  ];
  const rawSelected = selectionMode === "full_open"
    ? fullPlan
    : hasAllowlist
    ? selectedPlan(
      fullPlan,
      exactSelectionSourcePostIds,
      allowInstructionKeys,
    )
    : fullPlan;
  const boundSelection = bindPlanComponentsToPersistedAuthority(
    rawSelected,
    sourceAuthorities.byPostId,
    sourceAuthorities.expectedIdentityByPostId,
  );
  const selected = selectionMode === "exact" && hasAllowlist
    ? selectedPlan(
      boundSelection.plan,
      exactSelectionSourcePostIds,
      allowInstructionKeys,
    )
    : boundSelection.plan;
  const isolatedFailures = boundSelection.isolatedFailures;
  const requireAllAllowlistMatches =
    options.requireAllAllowlistMatches === true ||
    options.includeSanitizedCases === true;
  const lineage = await resolveSelectedLineage(
    client,
    selected,
    allowSourcePostIds,
  );
  const plan = lineage.plan;
  const missingParents = lineage.missingParents;
  const beltPendingPostIds = new Set(
    input.sources.filter((source) =>
      (source.pdfDocuments || []).some((document) =>
        document.status === "deferred" &&
        document.reason === "pdf_extraction_pending"
      )
    ).map((source) => source.postId),
  );
  const beltPendingCases = plan.cases.filter((intakeCase) =>
    intakeCase.sourcePostIds.some((postId) => beltPendingPostIds.has(postId))
  );
  const actionableCases = plan.cases.filter((intakeCase) =>
    !intakeCase.sourcePostIds.some((postId) => beltPendingPostIds.has(postId))
  );
  if (recoveryTarget) {
    const selectedCase = actionableCases[0];
    if (
      plan.cases.length !== 1 || actionableCases.length !== 1 ||
      selectedCase.instructionKey !== allowInstructionKeys[0] ||
      String(selectedCase.identity.externalRefCanonical || "") !==
        recoveryTarget.externalRef ||
      String(selectedCase.identity.builderPoCanonical || "") !==
        recoveryTarget.builderPurchaseOrder
    ) {
      throw new Error(
        "source-persistence recovery target did not resolve to one extracted exact obligation",
      );
    }
  }
  const matchedCaseSources = new Set(
    [
      ...plan.cases.flatMap((intakeCase) => intakeCase.sourcePostIds),
      ...isolatedFailures.flatMap((failure) => failure.source_post_ids),
    ],
  );
  const matchedCaseKeys = new Set(
    [
      ...plan.cases.map((intakeCase) => intakeCase.instructionKey),
      ...isolatedFailures.flatMap((failure) =>
        failure.planned_instruction_keys
      ),
    ],
  );
  // Source ids are always read by id, so an unmatched one is always genuinely
  // stale. An instruction key is only a fair test when its sources were seeded by
  // id or the run read the whole window; otherwise the cap, not the key, is the
  // reason it missed.
  const unmatchedSourceAllowlist = allowSourcePostIds.filter((postId) =>
    !matchedCaseSources.has(postId)
  );
  const unresolvedInstructionKeys = allowInstructionKeys.filter((key) =>
    !matchedCaseKeys.has(key)
  );
  const capExposedInstructionKeys = input.read.cap_reached
    ? unresolvedInstructionKeys.filter((key) =>
      !instructionSeeds.capProofKeys.has(key)
    )
    : [];
  const capExposedSet = new Set(capExposedInstructionKeys);
  const unmatchedInstructionAllowlist = unresolvedInstructionKeys.filter((
    key,
  ) => !capExposedSet.has(key));
  if (
    requireAllAllowlistMatches &&
    (unmatchedSourceAllowlist.length || unmatchedInstructionAllowlist.length)
  ) {
    throw new Error(
      `exact deterministic allowlist did not resolve (${unmatchedSourceAllowlist.length} source ids, ${unmatchedInstructionAllowlist.length} instruction keys)`,
    );
  }
  const caveats: string[] = [];
  if (input.read.cap_reached || input.read.next_cursor_at !== null) {
    caveats.push("source_read_capped");
  }
  if (input.read.cursor_at !== null) caveats.push("source_sweep_partial");
  if (capExposedInstructionKeys.length) {
    caveats.push("instruction_allowlist_cap_exposed");
  }
  if (missingParents.length) caveats.push("lineage_parent_unselected");
  if (isolatedFailures.length) {
    caveats.push("lineage_components_quarantined");
  }
  if (input.closureDeferredSources.length) {
    caveats.push("source_closure_cap_deferred");
  }
  if (beltPendingCases.length) caveats.push("pdf_extraction_pending");
  // Nothing this run could act on was inside the cap, and every unresolved
  // allowlist entry was cap-exposed rather than stale. That is a no-op the sweep
  // will resolve on a later run, so it is reported loudly instead of throwing.
  const capExposedNoOp = !plan.cases.length &&
    capExposedInstructionKeys.length > 0 &&
    !unmatchedSourceAllowlist.length &&
    !unmatchedInstructionAllowlist.length;
  if (capExposedNoOp) caveats.push("no_cases_readable_within_cap");
  const isolatedNoOp = !plan.cases.length && isolatedFailures.length > 0;
  const sourceAccountingComplete = !input.read.cap_reached &&
    input.read.cursor_at === null && input.read.next_cursor_at === null;
  const report: DeterministicRuntimeReport = {
    ok: true,
    mode: "deterministic",
    completion_status: missingParents.length || isolatedFailures.length ||
        input.closureDeferredSources.length
      ? "completed_degraded"
      : "completed",
    dry_run: dryRun,
    ai_enabled: false,
    ai_calls: 0,
    generated_at: nowIso,
    days,
    totals: {
      ...plan.totals,
      case_rows_created: 0,
      source_rows_created: 0,
      artifacts_created: 0,
      drafts_created: 0,
      jobs_created: 0,
      resumed: 0,
      write_failures: missingParents.length,
      cases_attempted: 0,
      cases_deferred: 0,
      cases_failed: missingParents.length,
      job_creation_deferred: 0,
      committed_without_site_suburb: 0,
      components_failed: isolatedFailures.length,
      sources_quarantined: new Set(
        isolatedFailures.flatMap((failure) => failure.source_post_ids),
      ).size,
      hugo_notifications_required: 0,
      hugo_notifications_recorded: 0,
      hugo_notifications_accepted: 0,
      hugo_notifications_suppressed: 0,
      hugo_notifications_failed: 0,
    },
    attempt_cap_reached_without_commit: false,
    selection: {
      mode: selectionMode,
      source_allowlist_count: allowSourcePostIds.length,
      instruction_allowlist_count: allowInstructionKeys.length,
      selected_cases: plan.cases.length,
      selected_sources: plan.totals.sources,
      unmatched_source_allowlist: unmatchedSourceAllowlist.length,
      unmatched_instruction_allowlist: unmatchedInstructionAllowlist.length,
      cap_exposed_instruction_allowlist: capExposedInstructionKeys.length,
      quarantined_components: isolatedFailures.length,
      quarantined_sources: new Set(
        isolatedFailures.flatMap((failure) => failure.source_post_ids),
      ).size,
    },
    source_read: input.read,
    evidence: {
      source_accounting_complete: sourceAccountingComplete,
      zero_unaccounted_proved: sourceAccountingComplete &&
        plan.totals.unaccounted === 0,
      durable_source_fates: { checked: 0, final: 0, transient: 0 },
      caveats,
    },
    quality_measure: measureDeterministicIntakeQuality(plan),
    identity_floor: identityFloorFacts(plan),
    by_builder_and_outcome: byBuilderOutcome(plan),
    by_builder_and_reason: byBuilderReason(plan),
    write_failure_reasons: missingParents.length
      ? { lineage_parent_unselected: missingParents.length }
      : {},
    isolated_failures: isolatedFailures,
    storage_blockers: [],
  };
  for (const failure of isolatedFailures) {
    report.write_failure_reasons[failure.reason] =
      (report.write_failure_reasons[failure.reason] || 0) + 1;
    report.totals.write_failures++;
    report.totals.cases_failed++;
  }
  if (options.includeSanitizedCases) {
    report.proposed_cases = await sanitizedCases(plan);
  }
  const commitCompletedCursor = async (): Promise<void> => {
    if (!(await persistScanCursor(client, cursorColumns, input.nextCursor))) {
      report.evidence.caveats.push("scan_cursor_unavailable");
    }
  };
  if (dryRun) {
    await commitCompletedCursor();
    return report;
  }

  const sourceByPostId = new Map(
    input.sources.map((source) => [source.postId, source]),
  );
  const accountingPostIds = selectionMode === "full_open"
    ? input.sources.map((source) => source.postId)
    : [
      ...plan.cases.flatMap((item) => item.sourcePostIds),
      ...isolatedFailures.flatMap((item) => item.source_post_ids),
    ];
  const initialFates = await readDurableSourceFates(
    client,
    accountingPostIds,
  );
  assertValidSourceFates(initialFates);
  const initiallyNonFinal = new Set([
    ...initialFates.transient,
    ...initialFates.unfated,
  ]);
  const proveDurableFates = async (): Promise<DurableSourceFateSnapshot> => {
    const snapshot = await readDurableSourceFates(client, accountingPostIds);
    assertValidSourceFates(snapshot);
    const unfated = snapshot.unfated.values().next().value as
      | string
      | undefined;
    if (unfated) {
      throw new Error(
        `source fate assertion failed for ${unfated}: 0 final, 0 open issues`,
      );
    }
    report.evidence.durable_source_fates = {
      checked: new Set(accountingPostIds).size,
      final: snapshot.final.size,
      transient: snapshot.transient.size,
    };
    return snapshot;
  };
  const finishHealth = async (degradedReason?: string): Promise<void> => {
    const finalFates = await proveDurableFates();
    const freshSourceAccounted = [...initiallyNonFinal].some((postId) =>
      finalFates.final.has(postId)
    );
    const freshness = await readFreshSourceHealth(
      client,
      freshnessSince,
      nowIso,
    );
    await writeHealth(
      client,
      nowIso,
      report.totals.write_failures,
      report.totals.drafts_created,
      report.totals.jobs_created,
      freshness,
      freshSourceAccounted,
      degradedReason,
    );
  };

  await persistIssueForSources(
    client,
    input.closureDeferredSources,
    "source_closure_cap",
  );
  await persistPdfSourceIssues(client, input.sources);
  report.totals.cases_deferred += beltPendingCases.length;
  for (const failed of isolatedFailures) {
    const sources = failed.source_post_ids.flatMap((postId) => {
      const source = sourceByPostId.get(postId);
      return source ? [source] : [];
    });
    await persistIssueForSources(client, sources, "lineage_quarantine", {
      isolatedFailureCode: failed.reason,
    });
  }
  for (const missing of missingParents) {
    const sources = missing.sourcePostIds.flatMap((postId) => {
      const source = sourceByPostId.get(postId);
      return source ? [source] : [];
    });
    await persistIssueForSources(client, sources, "awaiting_parent", {
      instructionKey: missing.instructionKey,
    });
  }

  if (missingParents.length || isolatedNoOp) {
    report.evidence.caveats.push(
      "scan_page_completed_degraded_retry_next_sweep",
    );
    await finishHealth();
    await commitCompletedCursor();
    return report;
  }
  // A stale entry (aged out, deleted, or no longer grouping into a case) is
  // reported through selection.unmatched_* and the run continues on whatever the
  // allowlist did resolve. Only a fully unresolved allowlist fails closed, so a
  // missing key is never mistaken for a successful empty scan.
  // Volume meeting configuration must never poison the cron. When the only reason
  // nothing resolved is that the sources sit outside this run's cap, the run ends
  // as a reported no-op and the sweep brings them inside the cap on a later run.
  if (capExposedNoOp) {
    const capSources = input.sources.filter((source) =>
      instructionSeeds.postIds.includes(source.postId)
    );
    await persistIssueForSources(client, capSources, "run_cap_deferred");
    await finishHealth(
      "deterministic_no_cases_readable_within_cap",
    );
    await commitCompletedCursor();
    return report;
  }
  if (plan.cases.length && !actionableCases.length) {
    await finishHealth("pdf_extraction_pending");
    await commitCompletedCursor();
    return report;
  }
  if (!plan.cases.length) {
    // A standing full-open scan over a quiet mailbox is a successful bounded no-op,
    // not the exact-allowlist configuration error below.
    if (selectionMode === "full_open") {
      await finishHealth();
      await commitCompletedCursor();
      return report;
    }
    throw new Error(
      `exact deterministic allowlist resolved no cases (${report.selection.unmatched_source_allowlist} source ids, ${report.selection.unmatched_instruction_allowlist} instruction keys unmatched, ${report.selection.cap_exposed_instruction_allowlist} instruction keys unread inside the per-run cap)`,
    );
  }
  if (options.advanceDrafts !== false && !options.approveDraft) {
    throw new Error(
      "deterministic live mode requires the guarded approval callback",
    );
  }
  const sourceMap = sourceByPostId;
  const onStorageBlocker = (blocker: string) => {
    if (!report.storage_blockers.includes(blocker)) {
      report.storage_blockers.push(blocker);
    }
  };
  const maxCases = Number(options.maxCases ?? DEFAULT_MAX_CASES_PER_RUN);
  if (
    !Number.isInteger(maxCases) || maxCases < 1 || maxCases > MAX_CASES_PER_RUN
  ) {
    throw new Error(
      `deterministic runtime cap must be an integer between 1 and ${MAX_CASES_PER_RUN}`,
    );
  }
  // A case can only advance if it is new, if it carries evidence the case row has
  // not accounted yet, or if its persisted state no longer matches what this plan
  // would write for the job it already has. Everything else is stuck until more
  // evidence arrives, including a case whose job creation failed on an earlier run:
  // its sources were accounted before that attempt, so it is not mistaken for
  // fresh work and cannot re-occupy the priority head of every subsequent run.
  const obligationMatches = await readExistingObligationJobs(
    client,
    actionableCases,
    sourceAuthorities.targetJobByPostId,
  );
  const existingObligationJobs = obligationMatches.existingJobs;
  const cancellationTargets = obligationMatches.cancellationTargets;
  const bindingExceptions = obligationMatches.bindingExceptions;
  const repairAutoIntake = options.repairAutoIntake === true;
  const repairIntakeReport = {
    auto_approved: 0,
    approval_refused: 0,
    parked_for_review: {} as Record<string, number>,
    landed_on_existing_job: 0,
    orphan_lifecycle_drafts: 0,
    make_safe_on_repair_claim: 0,
  };
  if (repairAutoIntake) report.repair_intake = repairIntakeReport;
  const restorationPoReport = {
    landed_on_restoration_job: 0,
    follow_up_failed: 0,
  };
  if (options.restorationPoApproval) {
    report.restoration_po_approval = restorationPoReport;
  }
  // The snapshot the repair-job match reads, plus every repair job this run
  // mints: two purchase orders on one claim often arrive in the same minute,
  // and the second must see the job the first one just became.
  const repairJobRows: any[] = [...obligationMatches.obligationRows];
  const persisted = await readPersistedCases(client, actionableCases);
  const persistedSources = await readPersistedSourcePostIds(
    client,
    [...persisted.values()].map((row) => row.id),
  );
  const canonicallyAccountedSources = new Set(
    sourceAuthorities.byPostId.keys(),
  );
  const recoveryGate = recoveryTarget
    ? { released: new Set<string>(), withheld: new Set<string>() }
    : await readSourcePersistRecoveryGate(
      client,
      actionableCases,
      persisted,
      bindingExceptions,
      sourceMap,
    );
  const releasedFallbacks = recoveryGate.released;
  for (const key of recoveryGate.withheld) existingObligationJobs.delete(key);
  // An order already recorded on its claim's repair job keeps that fate: it is
  // never re-planned into a job, a draft or a binding review card.
  const landedOnRepairJob = new Set(
    actionableCases.map((casePlan) => casePlan.instructionKey).filter((key) =>
      isLandedOnRepairJobRow(persisted.get(key))
    ),
  );
  for (const key of landedOnRepairJob) {
    existingObligationJobs.delete(key);
    bindingExceptions.delete(key);
  }
  const runCases = actionableCases.map((casePlan) =>
    recoveryGate.withheld.has(casePlan.instructionKey) ||
      landedOnRepairJob.has(casePlan.instructionKey)
      ? withheldCasePlan(casePlan, persisted.get(casePlan.instructionKey))
      : casePlan
  );
  type CaseRank = "fresh" | "job_retry" | "stuck";
  const rankCase = (casePlan: DeterministicCasePlan): CaseRank => {
    const row = persisted.get(casePlan.instructionKey);
    if (!row) return "fresh";
    if (bindingExceptions.has(casePlan.instructionKey)) return "fresh";
    const known = persistedSources.get(row.id) || new Set<string>();
    if (
      casePlan.sourcePostIds.some((postId) =>
        !known.has(postId) && !canonicallyAccountedSources.has(postId)
      )
    ) {
      return "fresh";
    }
    // The stripped fallback is visible and source-accounted but deliberately
    // non-authoritative. Exact/manual replay must not turn the same unresolved
    // persistence failure into a job mint; a reviewed correction must clear or
    // replace this decision before the obligation can advance. The two such
    // corrections are the exact recovery target and a fallback released by
    // readSourcePersistRecoveryGate.
    if (
      row.last_decision_reason ===
        "deterministic source_persist_failed case_insert"
    ) {
      return recoveryTarget ||
          releasedFallbacks.has(casePlan.instructionKey)
        ? "fresh"
        : "stuck";
    }
    // The BOX reconciliation migration creates corrected authorities solely to
    // replace a false shared PO identity. They are deliberately non-operational:
    // an ordinary catch-up sweep must not turn reconciled history into hundreds
    // of jobs. Genuinely new, unaccounted evidence still takes the branch above
    // and can advance the corrected authority normally.
    if (
      row.last_decision_provenance === "backfill" &&
      String(row.normaliser_version || "").includes(
        "po_box_reconciliation@v1",
      )
    ) {
      return "stuck";
    }
    const obligationJobId = existingObligationJobs.get(
      casePlan.instructionKey,
    );
    const effectiveJobId = row.job_id || obligationJobId || null;
    if (row.state !== resolvedState(casePlan, effectiveJobId)) {
      return "fresh";
    }
    if (
      casePlan.targetRelation === "cancellation_of" &&
      [
        "cancellation_apply_failed",
        "cancellation_live_invoice_review",
      ].includes(String(row.reason_code || ""))
    ) {
      return "job_retry";
    }
    if (!row.job_id && obligationJobId) return "fresh";
    // Accounted case whose job creation was deferred or failed earlier. It can
    // still advance, but a systematically failing one must never crowd out work
    // that has never been attempted, so it only gets a bounded share of the run.
    if (
      !row.job_id &&
      (casePlan.state === "confirmed_live_job" ||
        casePlan.state === "blocked_live_job")
    ) {
      return "job_retry";
    }
    return "stuck";
  };
  const ranked = new Map<DeterministicCasePlan, CaseRank>();
  for (const c of runCases) ranked.set(c, rankCase(c));
  const fresh = runCases.filter((c) => ranked.get(c) === "fresh");
  const jobRetries = runCases.filter((c) => ranked.get(c) === "job_retry");
  const retryHead = Math.max(1, Math.floor(maxCases / 2));
  const ordered = [
    ...jobRetries.slice(0, retryHead),
    ...fresh,
    ...jobRetries.slice(retryHead),
  ];
  // The budget counts cases that actually committed, so a failure never spends a
  // commit slot. Attempts still carry their own ceiling so one run stays bounded.
  const maxAttempts = maxCases * MAX_ATTEMPT_MULTIPLIER;
  let attempted = 0;
  let committed = 0;
  for (const casePlan of ordered) {
    if (committed >= maxCases || attempted >= maxAttempts) break;
    attempted++;
    try {
      const existing = persisted.get(casePlan.instructionKey) || null;
      const stateBeforeRun: string | null = existing?.state ?? null;
      if (casePlan.targetRelation === "cancellation_of") {
        const resolution = cancellationTargets.get(casePlan.instructionKey) || {
          kind: "not_found",
          targetJobId: null,
          targetJobStatus: null,
          candidateJobIds: [],
          matchBasis: [],
        };
        const saved = await accountCancellationCase(
          client,
          casePlan,
          resolution,
          sourceMap,
          existing,
          options.applyBuilderCancellation,
        );
        if (saved.caseCreated) report.totals.case_rows_created++;
        report.totals.source_rows_created += saved.sourceCreated;
        if (saved.resumed) report.totals.resumed++;
        committed++;
        if (saved.caseRow.reason_code === "cancellation") {
          for (const ids of chunk(casePlan.sourcePostIds)) {
            const { error } = await client.from("emails")
              .update({ makesafe_scanned_at: nowIso })
              .in("post_id", ids);
            if (error) report.totals.write_failures++;
          }
        }
        continue;
      }
      let bindingException = bindingExceptions.get(casePlan.instructionKey) ||
        null;
      // Automatic repair intake, rule 2: a REPAIR order for a claim that already
      // has an open repair job lands on that job instead of opening a second
      // job or a blank draft. An order that reads as a make-safe is never
      // diverted here: it mints as it always has, and leaves a notice on the
      // repair job below. The obligation match above cannot see a repair job,
      // and a dead make-safe twin of the same claim (the usual leftover when a
      // make-safe was cancelled in favour of the repair) must not outrank the
      // live repair job. An order that already has a draft is left to the
      // person holding that draft. The auto-file brakes hold the landing too:
      // with a brake on the order falls through to the waiting draft below and
      // nothing is written to the live job. Whenever the claim has an open
      // repair job and the order is not landed, its draft is a person's to
      // decide: it never earns the automatic stamp, so releasing the brake
      // cannot mint a second repair job on the claim.
      let repairLandingTarget:
        | Extract<OpenRepairJobMatch, { kind: "one" }>
        | null = null;
      let claimHasOpenRepairJob = false;
      if (
        repairAutoIntake &&
        !existing?.job_id &&
        !existingObligationJobs.get(casePlan.instructionKey) &&
        (!bindingException ||
          bindingException.kind === "terminal_job_binding") &&
        inferredParentRelation(casePlan) !== "reopen_of" &&
        (casePlan.state === "confirmed_live_job" ||
          casePlan.state === "blocked_live_job") &&
        !casePlan.identity.syntheticLivefireMarker &&
        casePlan.identity.jobFamily === "repair"
      ) {
        const repairMatch = matchOpenRepairJob(
          casePlan.identity,
          repairJobRows,
          obligationMatches.refPrefixes,
        );
        claimHasOpenRepairJob = repairMatch.kind !== "none";
        if (
          repairMatch.kind !== "none" && options.advanceDrafts !== false &&
          !await findDraft(client, casePlan.recoveryCursor.sideEffectKeys.draft)
        ) {
          if (repairMatch.kind === "one") {
            repairLandingTarget = repairMatch;
            bindingException = null;
          } else {
            // Several open repair jobs on one claim: a person picks. The
            // existing binding review card names every candidate.
            bindingException = {
              kind: "multiple_live_jobs",
              candidateJobIds: repairMatch.jobIds,
              candidateJobNumbers: repairMatch.jobNumbers,
            };
          }
        }
      }
      // A builder's order on a claim whose restoration job is already open
      // (ML Builders approves a quote with a NEW purchase order on the same
      // claim, its email reading exactly like a first work order) lands on
      // that job instead of opening a draft for a second one, and its
      // follow-up records the approval when the order matches the quote
      // (restoration_po_approval.ts). Same guards as the repair landing: no
      // job or draft already holds the order, and the auto-file brakes hold it.
      let restorationLandingTarget:
        | Extract<OpenRestorationJobMatch, { kind: "one" }>
        | null = null;
      if (
        options.restorationPoApproval &&
        !repairLandingTarget &&
        !existing?.job_id &&
        !existingObligationJobs.get(casePlan.instructionKey) &&
        (!bindingException ||
          bindingException.kind === "terminal_job_binding") &&
        inferredParentRelation(casePlan) !== "reopen_of" &&
        (casePlan.state === "confirmed_live_job" ||
          casePlan.state === "blocked_live_job") &&
        !casePlan.identity.syntheticLivefireMarker &&
        options.advanceDrafts !== false &&
        orderReadsAsRestoration(casePlan)
      ) {
        const restorationMatch = matchOpenRestorationJob(
          casePlan.identity,
          repairJobRows,
          obligationMatches.refPrefixes,
        );
        if (
          restorationMatch.kind === "one" &&
          restorationMatch.relation !== "same" &&
          !await findDraft(client, casePlan.recoveryCursor.sideEffectKeys.draft)
        ) {
          restorationLandingTarget = restorationMatch;
          bindingException = null;
        }
      }
      let effectivePlan = bindingException
        ? obligationBindingExceptionPlan(casePlan, bindingException)
        : casePlan;
      let jobId: string | null = bindingException ? null : existing?.job_id ||
        existingObligationJobs.get(casePlan.instructionKey) || null;
      // D3 (TRACK-A / Ruling 12): collection, rectification and "-R"
      // reattendance mail is a cycle on the ORIGINAL obligation, never a fresh
      // mint. When the exact obligation match did not already bind a job, bind
      // the persisted lineage parent's job; when no original job is findable,
      // the case parks for human binding instead of minting a duplicate.
      const lifecycleReopen = !bindingException &&
        effectivePlan.targetRelation !== "cancellation_of" &&
        inferredParentRelation(effectivePlan) === "reopen_of";
      let orphanLifecycleReview = false;
      if (
        lifecycleReopen && !jobId &&
        (effectivePlan.state === "confirmed_live_job" ||
          effectivePlan.state === "blocked_live_job")
      ) {
        const lineageParent = await findIdentityParent(client, effectivePlan);
        if (lineageParent?.job_id) {
          jobId = String(lineageParent.job_id);
        } else if (
          // Automatic repair intake, rule 3: a first-issue purchase order
          // carries real work, so it opens a review draft a person can act on
          // rather than an exception with nothing on it. A case already parked
          // as an exception before the flag was on keeps that fate.
          repairAutoIntake &&
          existing?.reason_code !== "reattendance_target_not_found" &&
          orphanLifecycleOrderOpensReviewDraft(effectivePlan) &&
          !approvalPrevalidationMissingFields(effectivePlan, sourceMap).length
        ) {
          orphanLifecycleReview = true;
        } else {
          effectivePlan = {
            ...effectivePlan,
            state: "exception",
            reasonCode: "reattendance_target_not_found",
            blockedReasons: [],
          };
        }
      }
      // Account the case and its sources before any job-creating work. Nothing is
      // left outside the accounting invariant when the job attempt fails, and the
      // failed attempt becomes visible to the next run's ordering.
      let saved = await insertCaseAndSources(
        client,
        effectivePlan,
        jobId,
        sourceMap,
        existing,
        false,
        Boolean(recoveryTarget) ||
          releasedFallbacks.has(casePlan.instructionKey),
      );
      let resumedCase = saved.resumed;
      if (saved.caseCreated) report.totals.case_rows_created++;
      report.totals.source_rows_created += saved.sourceCreated;
      if (saved.caseInsertRecovered) {
        report.write_failure_reasons.case_insert =
          (report.write_failure_reasons.case_insert || 0) + 1;
        report.totals.write_failures++;
        report.totals.cases_failed++;
        const sources = effectivePlan.sourcePostIds.flatMap((postId) => {
          const source = sourceMap.get(postId);
          return source ? [source] : [];
        });
        await persistIssueForSources(
          client,
          sources,
          "source_persist_failed",
          {
            instructionKey: effectivePlan.instructionKey,
            caseId: saved.caseRow.id,
          },
        );
        committed++;
        continue;
      }
      let notificationSettlementComplete = true;
      const wantsJob = !jobId && (!lifecycleReopen || orphanLifecycleReview) &&
        (effectivePlan.state === "confirmed_live_job" ||
          effectivePlan.state === "blocked_live_job");
      // Never create a guarded job the case row cannot then be moved to: the
      // update would be skipped and the job left with no case linkage. This is a
      // deferral, not a write failure - the case itself committed. The edge is
      // judged against the state the case held before this run, so accounting it
      // through the permitted exception hop cannot launder a forbidden edge into
      // an allowed one.
      const transitionAllowed = !stateBeforeRun ||
        stateBeforeRun === effectivePlan.state ||
        (ALLOWED_TRANSITIONS[stateBeforeRun] || []).includes(
          effectivePlan.state,
        );
      if (wantsJob && !transitionAllowed) {
        report.totals.job_creation_deferred++;
      }
      if (wantsJob && transitionAllowed && repairLandingTarget) {
        // The case row was saved above as awaiting job creation, before any
        // job work, and takes its landed fate only at the end, so a landing
        // that fails part way is retried on the next run; every step can run
        // twice.
        const landingSources = effectivePlan.sourcePostIds.flatMap((postId) => {
          const source = sourceMap.get(postId);
          return source ? [source] : [];
        });
        const stagedWorkOrders = await stageAttachments(
          client,
          saved.caseRow.id,
          effectivePlan,
          sourceMap,
          onStorageBlocker,
          (outcome) => {
            if (outcome === "artifact") report.totals.artifacts_created++;
          },
        );
        const landing: RepairWorkOrderLanding = {
          jobId: repairLandingTarget.jobId,
          jobExternalRef: repairLandingTarget.externalRef,
          caseId: saved.caseRow.id,
          instructionKey: effectivePlan.instructionKey,
          claimRef: effectivePlan.identity.externalRefCanonical,
          workOrderNumber: effectivePlan.identity.builderWoCanonical,
          purchaseOrder: effectivePlan.identity.builderPoCanonical!,
          jobFamily: effectivePlan.identity.jobFamily,
          valueExGst: planWorkOrderValueExGst(effectivePlan),
          sourcePostIds: effectivePlan.sourcePostIds,
          receivedAt: sourceMap.get(effectivePlan.primarySourcePostId)
            ?.receivedAt || null,
          attachments: stagedWorkOrders,
        };
        const landed = await landWorkOrderOnRepairJob(client, landing, {
          // The purchase order is recorded on the job explicitly above, so
          // the attach-time identity refresh has nothing left to decide; run
          // here it would only log a false conflict against the claim key.
          attachEvidence: (evidenceClient, jobIds, attachments) =>
            ensureIntakeWorkOrderEvidence(
              evidenceClient,
              jobIds,
              attachments,
              {},
              { refreshIdentity: () => Promise.resolve(null) },
            ),
        });
        // The "new work order on existing job" notice: an open item on the
        // intake desk, beside the job event the landing wrote. No message. It
        // is written BEFORE the case takes its landed fate, so a notice that
        // fails leaves the case awaiting and the whole landing is retried.
        await persistIssueForSources(
          client,
          landingSources,
          "new_work_order_on_existing_job",
          {
            instructionKey: effectivePlan.instructionKey,
            caseId: saved.caseRow.id,
          },
        );
        saved = {
          ...saved,
          caseRow: await accountCaseLandedOnRepairJob(
            client,
            effectivePlan,
            { ...repairLandingTarget, relation: landed.relation },
          ),
        };
        repairIntakeReport.landed_on_existing_job++;
      } else if (
        wantsJob && transitionAllowed && restorationLandingTarget &&
        options.restorationPoApproval
      ) {
        // As the repair landing: the case was saved above as awaiting job
        // creation and takes its landed fate only at the end, so a landing
        // that fails part way is retried on the next run.
        const stagedWorkOrders = await stageAttachments(
          client,
          saved.caseRow.id,
          effectivePlan,
          sourceMap,
          onStorageBlocker,
          (outcome) => {
            if (outcome === "artifact") report.totals.artifacts_created++;
          },
        );
        const pdfText = (effectivePlan.pdfDocuments || [])
          .find((document) => document.status === "extracted" && document.text)
          ?.text || null;
        const landing: RestorationPoLanding = {
          jobId: restorationLandingTarget.jobId,
          jobExternalRef: restorationLandingTarget.externalRef,
          caseId: saved.caseRow.id,
          instructionKey: effectivePlan.instructionKey,
          claimRef: effectivePlan.identity.externalRefCanonical,
          workOrderNumber: effectivePlan.identity.builderWoCanonical,
          purchaseOrder: effectivePlan.identity.builderPoCanonical!,
          valueExGst: planWorkOrderValueExGst(effectivePlan),
          builderPerson: builderAdminName(pdfText),
          sourcePostIds: effectivePlan.sourcePostIds,
          receivedAt: sourceMap.get(effectivePlan.primarySourcePostId)
            ?.receivedAt || null,
          attachments: stagedWorkOrders,
        };
        await landPurchaseOrderOnRestorationJob(client, landing, {
          attachEvidence: (evidenceClient, jobIds, attachments) =>
            ensureIntakeWorkOrderEvidence(
              evidenceClient,
              jobIds,
              attachments,
              {},
              { refreshIdentity: () => Promise.resolve(null) },
            ),
        });
        saved = {
          ...saved,
          caseRow: await accountCaseLandedOnRepairJob(
            client,
            effectivePlan,
            {
              jobId: restorationLandingTarget.jobId,
              jobNumber: restorationLandingTarget.jobNumber,
              relation: restorationLandingTarget.relation,
            },
            LANDED_ON_RESTORATION_JOB_DECISION,
          ),
        };
        restorationPoReport.landed_on_restoration_job++;
        // The follow-up runs once per order (a job event claims it) and never
        // fails the landing: the order is on the job either way.
        try {
          await options.restorationPoApproval.followUp(landing);
        } catch (error) {
          restorationPoReport.follow_up_failed++;
          console.error(
            "[makesafe-intake] restoration order follow-up failed:",
            error instanceof Error ? error.message : String(error),
          );
        }
      } else if (wantsJob && transitionAllowed) {
        const repairDecision: RepairAutoIntakeDecision | null =
          !repairAutoIntake || orphanLifecycleReview
            ? null
            : claimHasOpenRepairJob
            ? { auto: false, reason: "claim_has_open_repair_job" }
            : decideRepairAutoIntake(effectivePlan);
        const live = await ensureDraftAndJob(
          client,
          saved.caseRow.id,
          effectivePlan,
          sourceMap,
          options.approveDraft,
          onStorageBlocker,
          (outcome) => {
            if (outcome === "artifact") report.totals.artifacts_created++;
            if (outcome === "draft") report.totals.drafts_created++;
          },
          options.advanceDrafts !== false,
          {
            auto: repairDecision?.auto ? repairDecision.stamp : null,
            review: orphanLifecycleReview
              ? {
                missingField: ORPHAN_LIFECYCLE_REVIEW_FIELD,
                reason: "collection_or_reattendance_without_original_job",
              }
              : null,
          },
        );
        jobId = live.jobId;
        if (live.jobCreated) report.totals.jobs_created++;
        if (live.parked) report.totals.job_creation_deferred++;
        if (orphanLifecycleReview && live.draftCreated) {
          repairIntakeReport.orphan_lifecycle_drafts++;
        }
        if (live.repairAuto === "approved" && live.jobCreated) {
          repairIntakeReport.auto_approved++;
        }
        // A make-safe job just raised on a claim that has an open repair job:
        // the make-safe is live and nothing waits, and the repair job gets one
        // plain job event saying so. The event is informational, so its own
        // failure is recorded as a caveat and a write-failure REASON only and
        // never fails the mint (the same contract as the suburb backstop
        // below).
        if (
          repairAutoIntake && live.jobCreated && jobId &&
          effectivePlan.identity.jobFamily !== "repair" &&
          !effectivePlan.identity.syntheticLivefireMarker
        ) {
          try {
            const claimRepairJobs = openRepairJobsOnClaim(
              effectivePlan.identity,
              repairJobRows,
              obligationMatches.refPrefixes,
            );
            for (const repairJob of claimRepairJobs) {
              await noteMakeSafeRaisedOnRepairClaim(client, {
                repairJobId: repairJob.jobId,
                makeSafeJobId: jobId,
                caseId: saved.caseRow.id,
                instructionKey: effectivePlan.instructionKey,
                claimRef: effectivePlan.identity.externalRefCanonical,
                purchaseOrder: effectivePlan.identity.builderPoCanonical,
                jobFamily: effectivePlan.identity.jobFamily,
                sourcePostIds: effectivePlan.sourcePostIds,
                receivedAt: sourceMap.get(effectivePlan.primarySourcePostId)
                  ?.receivedAt || null,
              });
            }
            if (claimRepairJobs.length) {
              repairIntakeReport.make_safe_on_repair_claim++;
            }
          } catch (noticeError) {
            report.write_failure_reasons.make_safe_raised_on_repair_claim =
              (report.write_failure_reasons.make_safe_raised_on_repair_claim ||
                0) + 1;
            if (
              !report.evidence.caveats.includes(
                "make_safe_on_repair_claim_notice_unwritten",
              )
            ) {
              report.evidence.caveats.push(
                "make_safe_on_repair_claim_notice_unwritten",
              );
            }
            console.error(
              `[ops-api] deterministic intake: make-safe on repair claim notice failed for job ${jobId}: ${
                (noticeError as Error)?.message || noticeError
              }`,
            );
          }
        }
        if (
          repairAutoIntake && live.jobCreated && jobId &&
          effectivePlan.identity.jobFamily === "repair"
        ) {
          repairJobRows.push({
            job_id: jobId,
            external_ref: effectivePlan.identity.builderWoCanonical ||
              effectivePlan.identity.externalRefCanonical,
            requesting_company_slug: effectivePlan.identity.builderSlug,
            jobs: {
              job_number: null,
              type: "repair",
              status: "accepted",
              metadata: {
                repair_stage: "wo_in",
                builder_claim_ref: effectivePlan.identity.externalRefCanonical,
                builder_po_number: effectivePlan.identity.builderPoCanonical,
              },
            },
          });
        }
        if (live.repairAuto === "refused") {
          repairIntakeReport.approval_refused++;
        }
        if (
          repairDecision && !repairDecision.auto &&
          repairDecision.reason !== "not_repair_family" && live.draftCreated
        ) {
          repairIntakeReport.parked_for_review[repairDecision.reason] =
            (repairIntakeReport.parked_for_review[repairDecision.reason] ||
              0) + 1;
        }
        resumedCase = resumedCase || live.resumed;
        if (jobId) {
          // Sources were already accounted by the pre-job hop above, so this call
          // only moves the case onto its job. The row is RE-READ first: the
          // guarded approval runs the shared settlement seam, which may already
          // have bound this case, and re-deciding against the stale
          // pre-approval row would compute decisionChanged=true and issue an
          // UPDATE whose only difference is the decision metadata — which
          // `enforce_makesafe_intake_case_write` refuses ("decision metadata
          // may change only with an audited case decision"), failing the case
          // and skipping its post-board notification.
          //
          // The re-read is done HERE, never by passing `undefined` through.
          // `findCase` reads `{ data }` only, so a degraded PostgREST read is
          // indistinguishable from "no such case", and `insertCaseAndSources`
          // treats an absent row as "create it" — which would collide with
          // `UNIQUE (org_id, instruction_key)` and cost the post-board
          // notification for a card that minted correctly. The case provably
          // exists (we wrote it moments ago), so a null here is a fault or a
          // race, never a real absence.
          //
          // On a null read this call is SKIPPED outright. Its only effect is the
          // case-onto-job move (`skipSources` is true), and the settlement seam
          // already performs that on every lane — while deciding against the
          // stale pre-approval row we still hold would issue an UPDATE whose
          // only real difference is the decision metadata, which the trigger
          // refuses. Doing nothing is the safe answer to "I could not read it".
          const currentCaseRow = await findCase(
            client,
            effectivePlan.instructionKey,
          );
          if (currentCaseRow) {
            saved = await insertCaseAndSources(
              client,
              effectivePlan,
              jobId,
              sourceMap,
              currentCaseRow,
              true,
            );
          }
          // Backstop: a card minted without a suburb is invisible to every
          // suburb-keyed view. Flag it rather than refuse it - the job is
          // already live and must stay actionable; the point is that a human
          // is told. Never widen this to another field.
          if (
            intakeCommittedWithoutSiteSuburb({
              jobCreated: live.jobCreated,
              jobId,
              siteSuburb: effectivePlan.identity.siteSuburb,
            })
          ) {
            // The flag is informational, so its own write must never turn a
            // successful mint into a failed case: a throw here would skip the
            // post-board notification and the settlement stamp below, and the
            // notification is never retried once the case carries its job. A
            // failure is recorded as a caveat and a write-failure REASON only -
            // never `totals.write_failures`, which degrades the run and reads to
            // `assertFreshMakesafeSourceSettled` as a source that never settled,
            // so an informational flag would become blocking. The counter only
            // moves once the write has actually landed.
            try {
              await persistIssueForSources(
                client,
                effectivePlan.sourcePostIds.flatMap((postId) => {
                  const source = sourceMap.get(postId);
                  return source ? [source] : [];
                }),
                INTAKE_MISSING_SUBURB_REASON,
                {
                  instructionKey: effectivePlan.instructionKey,
                  caseId: saved.caseRow.id,
                },
              );
              report.totals.committed_without_site_suburb++;
            } catch (suburbFlagError) {
              report.write_failure_reasons[INTAKE_MISSING_SUBURB_REASON] =
                (report.write_failure_reasons[INTAKE_MISSING_SUBURB_REASON] ||
                  0) + 1;
              report.evidence.caveats.push(
                "committed_without_site_suburb_flag_unwritten",
              );
              console.error(
                `[ops-api] deterministic intake: suburb backstop flag write failed for job ${jobId}: ${
                  (suburbFlagError as Error)?.message || suburbFlagError
                }`,
              );
            }
          }
        }
        // Job-keyed post-board notification makes newly live SES/insurance work consistently queryable across every family; source retries and later lifecycle updates never create another notification.
        for (
          const notificationJobId of effectivePlan.identity
              .syntheticLivefireMarker
            ? []
            : live.notificationJobIds
        ) {
          report.totals.hugo_notifications_required++;
          if (options.suppressPhysicalJobNotifications === true) {
            report.totals.hugo_notifications_suppressed++;
            continue;
          }
          if (!options.notifyPhysicalJob) {
            notificationSettlementComplete = false;
            report.totals.hugo_notifications_failed++;
            report.write_failure_reasons.hugo_notification_callback_missing =
              (report.write_failure_reasons
                .hugo_notification_callback_missing ||
                0) + 1;
            continue;
          }
          try {
            const notification = await options.notifyPhysicalJob(client, {
              caseId: saved.caseRow.id,
              sourcePostIds: effectivePlan.sourcePostIds,
              jobId: notificationJobId,
              syntheticLivefireMarker:
                effectivePlan.identity.syntheticLivefireMarker,
            });
            if (notification.auditId) {
              report.totals.hugo_notifications_recorded++;
            }
            if (notification.accepted) {
              report.totals.hugo_notifications_accepted++;
            } else {
              notificationSettlementComplete = false;
              report.totals.hugo_notifications_failed++;
              report.write_failure_reasons.hugo_notification_failed =
                (report.write_failure_reasons.hugo_notification_failed || 0) +
                1;
              if (
                !report.evidence.caveats.includes("hugo_notification_failed")
              ) {
                report.evidence.caveats.push("hugo_notification_failed");
              }
            }
          } catch {
            notificationSettlementComplete = false;
            report.totals.hugo_notifications_failed++;
            report.write_failure_reasons.hugo_notification_callback_failed =
              (report.write_failure_reasons.hugo_notification_callback_failed ||
                0) + 1;
            if (
              !report.evidence.caveats.includes(
                "hugo_notification_callback_failed",
              )
            ) {
              report.evidence.caveats.push(
                "hugo_notification_callback_failed",
              );
            }
          }
        }
      }
      committed++;
      // One case counts once, however many of its artefacts already existed.
      if (resumedCase) report.totals.resumed++;
      // Stamp per case, not once at the end, so a wall-clock timeout keeps the
      // accounting for every case this run already committed.
      //
      // Sources of a case still awaiting evidence stay unstamped: the next run must
      // be able to re-read the original instruction alongside the late work order in
      // order to promote the case. A case that already produced a live job is not
      // awaiting anything, so it settles even when downgraded to an exception.
      const settled = (saved.caseRow.state !== "exception" || Boolean(jobId)) &&
        notificationSettlementComplete;
      if (!settled) continue;
      for (const ids of chunk(effectivePlan.sourcePostIds)) {
        const { error } = await client.from("emails")
          .update({ makesafe_scanned_at: nowIso })
          .in("post_id", ids);
        if (error) report.totals.write_failures++;
      }
    } catch (error) {
      // No source contents or PII are logged; only a fixed failure class. The
      // exception/case remains visible on replay and the deterministic natural keys
      // make the next run resumable.
      const reason = classifyWriteFailure(error);
      report.write_failure_reasons[reason] =
        (report.write_failure_reasons[reason] || 0) + 1;
      report.totals.write_failures++;
      report.totals.cases_failed++;
      const sources = casePlan.sourcePostIds.flatMap((postId) => {
        const source = sourceMap.get(postId);
        return source ? [source] : [];
      });
      await persistIssueForSources(
        client,
        sources,
        "source_persist_failed",
        { instructionKey: casePlan.instructionKey },
      );
    }
  }
  report.totals.cases_attempted = attempted;
  const deferred = ordered.slice(attempted);
  report.totals.cases_deferred += deferred.length;
  for (const casePlan of deferred) {
    const sources = casePlan.sourcePostIds.flatMap((postId) => {
      const source = sourceMap.get(postId);
      return source ? [source] : [];
    });
    await persistIssueForSources(client, sources, "run_cap_deferred", {
      instructionKey: casePlan.instructionKey,
    });
  }
  report.attempt_cap_reached_without_commit = attempted >= maxAttempts &&
    committed === 0;
  if (
    report.totals.write_failures > 0 ||
    report.totals.cases_failed > 0 ||
    report.totals.hugo_notifications_failed > 0
  ) {
    report.completion_status = "completed_degraded";
    // This invocation completed and wrote truthful degraded health, so advance
    // rather than letting one poison case pin every older page. The full sweep
    // resets to the window head and retries it on the next cycle; the caveat keeps
    // that delayed retry explicit. Cancellation/throws never reach this checkpoint
    // and therefore retain the prior cursor for immediate idempotent reread.
    report.evidence.caveats.push(
      "scan_page_completed_degraded_retry_next_sweep",
    );
  }
  await finishHealth();
  await commitCompletedCursor();
  return report;
}

#!/usr/bin/env -S deno run --allow-env --allow-net --allow-read --allow-write
/**
 * Backfill `jobs.site_suburb` on the repair cards that show no suburb on the
 * Repairs board because their one-line address ("188A Eighth Avenue Inglewood
 * WA") was minted before intake could read a suburb from that shape.
 *
 * Owner, 30 Nov 2026: "yes fix it".
 *
 * Scope is a CLOSED, hand-checked fixture (`FIXTURE` below), the pattern of
 * `apply-ses-c3-suburb-backfill-v1.ts`: no discovery step. A read-only count
 * on production on 30 Nov 2026 found exactly two repair cards with an empty
 * suburb, both typed `repair`; family-tagged repair cards (`jobs.type`
 * makesafe with `metadata.ses_family` / `makesafe_job_family` = repair) were
 * counted too and none had an empty suburb, so the fixture is the two.
 *
 * The suburb is re-derived from the live address with the intake's own
 * `deriveSuburbFromAddress`, never restated here, and written only where the
 * suburb is blank, through the typed ops-api `update_job_field` action.
 *
 * Modes:
 *   dry-run  read-only plan: card | current value | new suburb | source quote
 *   apply    re-reads live state, refuses on any drift, writes, ledgers each card
 *   verify   re-reads and proves the ledger against production
 *
 * Environment: `SUPABASE_ACCESS_TOKEN` (read-only Management API) for every
 * mode; `SW_API_KEY` additionally for `apply`.
 */

import { deriveSuburbFromAddress } from "../supabase/functions/ops-api/makesafe_pdf_gap_fill.ts";

const PROJECT_REF = "kevgrhcjxspbxgovpmfl";
const MANAGEMENT_QUERY_URL =
  `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`;
const FUNCTIONS_BASE = `https://${PROJECT_REF}.supabase.co/functions/v1`;

export const RUN_LABEL = "repair-suburb-backfill-v1";

const MODES = ["dry-run", "apply", "verify"] as const;
export type Mode = (typeof MODES)[number];

export class UsageError extends Error {}

// ---------------------------------------------------------------------------
// The closed fixture
// ---------------------------------------------------------------------------

export interface FixtureRow {
  card: string;
  jobId: string;
  /**
   * The source quote: the suburb-and-state tail of the card's own
   * `site_address`, verbatim. Street number and street name are deliberately
   * NOT reproduced here — this file is committed.
   */
  sourceTail: string;
  /** The suburb to write. */
  suburb: string;
}

/** The two blank-suburb repair cards as at 30 Nov 2026 (Ambrose, 29 Nov). */
export const FIXTURE: readonly FixtureRow[] = [
  {
    card: "SWR-261775",
    jobId: "76b572b0-7143-4894-9c8a-175b202aabaf",
    sourceTail: "Burns Beach WA",
    suburb: "Burns Beach",
  },
  {
    card: "SWR-261776",
    jobId: "49875b3f-dc6e-4c64-80b7-772b6b758007",
    sourceTail: "Inglewood WA",
    suburb: "Inglewood",
  },
];

// ---------------------------------------------------------------------------
// Eligibility (pure)
// ---------------------------------------------------------------------------

/** Board-shape facts captured before and after, so a write can be proven inert. */
export interface CardStage {
  job_status: string | null;
  repair_stage: string | null;
}

export interface LiveCard {
  card: string;
  jobId: string;
  jobType: string | null;
  jobFamily: string | null;
  siteAddress: string | null;
  siteSuburb: string | null;
  stage: CardStage;
}

export type Decision =
  | { action: "fill"; suburb: string; sourceTail: string }
  | { action: "skip"; reason: string }
  | { action: "refuse"; reason: string };

/**
 * Decide one card from live state alone, then check it against the fixture.
 * The fixture is the authorisation list, not the data source: any identity or
 * data disagreement is a refusal, never a silent overwrite.
 */
export function evaluateCard(row: FixtureRow, live: LiveCard | null): Decision {
  if (!live) return { action: "refuse", reason: "card_not_found" };
  if (live.jobId !== row.jobId) {
    return { action: "refuse", reason: "job_id_drift" };
  }
  if (live.jobType !== "repair" && live.jobFamily !== "repair") {
    return { action: "refuse", reason: "not_a_repair_card" };
  }
  if ((live.siteSuburb ?? "").trim() !== "") {
    return { action: "skip", reason: `already_populated:${live.siteSuburb}` };
  }
  const address = (live.siteAddress ?? "").trim();
  const derived = deriveSuburbFromAddress(address);
  if (!derived) {
    return { action: "refuse", reason: "fixture_expected_a_suburb" };
  }
  if (derived !== row.suburb) {
    return {
      action: "refuse",
      reason: `derived_${derived}_but_fixture_${row.suburb}`,
    };
  }
  if (!address.endsWith(` ${row.sourceTail}`)) {
    return { action: "refuse", reason: "source_quote_drift" };
  }
  return { action: "fill", suburb: derived, sourceTail: row.sourceTail };
}

export function stageUnchanged(before: CardStage, after: CardStage): boolean {
  return before.job_status === after.job_status &&
    before.repair_stage === after.repair_stage;
}

// ---------------------------------------------------------------------------
// Production access
// ---------------------------------------------------------------------------

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function managementQuery(
  query: string,
): Promise<Record<string, unknown>[]> {
  const response = await fetch(MANAGEMENT_QUERY_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requiredEnv("SUPABASE_ACCESS_TOKEN")}`,
      "Content-Type": "application/json",
      "User-Agent": "SecureWorks-Repair-Suburb-Backfill/1.0",
    },
    // Every statement this script issues is a SELECT; the write path is the
    // typed ops-api action, never this endpoint.
    body: JSON.stringify({ query, read_only: true }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `management query HTTP ${response.status}: ${JSON.stringify(payload)}`,
    );
  }
  if (!Array.isArray(payload)) {
    throw new Error("management query returned a non-row payload");
  }
  return payload as Record<string, unknown>[];
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

async function loadLiveCards(): Promise<Map<string, LiveCard>> {
  const ids = FIXTURE.map((row) => `${sqlText(row.jobId)}::uuid`).join(",");
  const rows = await managementQuery(`
    SELECT j.id::text AS job_id,
           j.job_number,
           j.type AS job_type,
           coalesce(j.metadata->>'ses_family',
                    j.metadata->>'makesafe_job_family') AS job_family,
           j.site_address,
           j.site_suburb,
           j.status AS job_status,
           j.metadata->>'repair_stage' AS repair_stage
      FROM jobs j
     WHERE j.id IN (${ids})`);

  const live = new Map<string, LiveCard>();
  for (const row of rows) {
    const card = String(row.job_number);
    live.set(card, {
      card,
      jobId: String(row.job_id),
      jobType: text(row.job_type),
      jobFamily: text(row.job_family),
      siteAddress: text(row.site_address),
      siteSuburb: text(row.site_suburb),
      stage: {
        job_status: text(row.job_status),
        repair_stage: text(row.repair_stage),
      },
    });
  }
  return live;
}

async function writeSuburb(row: FixtureRow, suburb: string): Promise<void> {
  const response = await fetch(
    `${FUNCTIONS_BASE}/ops-api?action=update_job_field`,
    {
      method: "POST",
      headers: {
        "x-api-key": requiredEnv("SW_API_KEY"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        job_id: row.jobId,
        field: "site_suburb",
        value: suburb,
        operator_email: RUN_LABEL,
      }),
    },
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok || !(payload as { success?: boolean })?.success) {
    throw new Error(
      `${row.card} update_job_field HTTP ${response.status}: ${
        JSON.stringify(payload)
      }`,
    );
  }
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

interface PlanCard {
  card: string;
  job_id: string;
  current_site_suburb: string | null;
  new_site_suburb: string | null;
  source_quote: string | null;
  decision: Decision;
  stage_before: CardStage;
}

interface Plan {
  run: string;
  mode: string;
  ruling: string;
  cards: PlanCard[];
}

async function buildPlan(): Promise<Plan> {
  const live = await loadLiveCards();
  const cards: PlanCard[] = FIXTURE.map((row) => {
    const found = live.get(row.card) ?? null;
    const decision = evaluateCard(row, found);
    return {
      card: row.card,
      job_id: row.jobId,
      current_site_suburb: found?.siteSuburb ?? null,
      new_site_suburb: decision.action === "fill" ? decision.suburb : null,
      source_quote: decision.action === "fill" ? decision.sourceTail : null,
      decision,
      stage_before: found?.stage ?? { job_status: null, repair_stage: null },
    };
  });
  return {
    run: RUN_LABEL,
    mode: "dry-run",
    ruling: "Owner 2026-11-30: yes fix it",
    cards,
  };
}

function printPlan(plan: Plan): void {
  console.log(
    `${"card".padEnd(12)} ${"current".padEnd(9)} ${
      "new suburb".padEnd(18)
    } source quote`,
  );
  console.log("-".repeat(80));
  for (const card of plan.cards) {
    const current = card.current_site_suburb === null
      ? "NULL"
      : `"${card.current_site_suburb}"`;
    const next = card.decision.action === "fill"
      ? card.new_site_suburb!
      : `(${card.decision.action}: ${card.decision.reason})`;
    console.log(
      `${card.card.padEnd(12)} ${current.padEnd(9)} ${next.padEnd(18)} ${
        card.source_quote ?? "-"
      }`,
    );
  }
  const count = (action: Decision["action"]) =>
    plan.cards.filter((c) => c.decision.action === action).length;
  console.log("-".repeat(80));
  console.log(
    `fill=${count("fill")} skip=${count("skip")} refuse=${count("refuse")}`,
  );
}

interface LedgerEntry {
  card: string;
  job_id: string;
  before: { site_suburb: string | null };
  after: { site_suburb: string | null };
  source_quote: string;
  written_at: string;
  written_by: string;
}

async function runApply(planPath: string, ledgerPath: string): Promise<void> {
  const plan = JSON.parse(await Deno.readTextFile(planPath)) as Plan;
  const refused = plan.cards.filter((c) => c.decision.action === "refuse");
  if (refused.length > 0) {
    throw new Error(
      `plan has ${refused.length} refused card(s); resolve before applying`,
    );
  }

  // Re-read immediately before writing: the plan authorises, production decides.
  const live = await loadLiveCards();
  const ledger: LedgerEntry[] = [];
  const skipped: { card: string; reason: string }[] = [];
  const writeLedger = () =>
    Deno.writeTextFile(
      ledgerPath,
      JSON.stringify(
        { run: RUN_LABEL, applied: ledger, skipped, plan: planPath },
        null,
        2,
      ),
    );

  for (const row of FIXTURE) {
    const planned = plan.cards.find((c) => c.card === row.card);
    if (!planned) throw new Error(`${row.card} missing from the plan`);
    const found = live.get(row.card) ?? null;
    const decision = evaluateCard(row, found);
    if (decision.action === "refuse") {
      throw new Error(`${row.card} refused at apply time: ${decision.reason}`);
    }
    if (decision.action === "skip") {
      if (planned.decision.action === "fill") {
        throw new Error(
          `${row.card} was planned as a fill but is now ${decision.reason}`,
        );
      }
      skipped.push({ card: row.card, reason: decision.reason });
      continue;
    }
    if (planned.decision.action !== "fill") {
      throw new Error(`${row.card} became fillable after the plan; re-plan`);
    }
    if (planned.new_site_suburb !== decision.suburb) {
      throw new Error(`${row.card} suburb drifted from the plan`);
    }

    const before = found!.siteSuburb;
    await writeSuburb(row, decision.suburb);
    ledger.push({
      card: row.card,
      job_id: row.jobId,
      before: { site_suburb: before },
      after: { site_suburb: decision.suburb },
      source_quote: decision.sourceTail,
      written_at: new Date().toISOString(),
      written_by: RUN_LABEL,
    });
    // Written one card at a time so an interruption leaves a truthful ledger.
    await writeLedger();
    console.log(`applied ${row.card} -> ${decision.suburb}`);
  }

  await writeLedger();
  console.log(`applied=${ledger.length} skipped=${skipped.length}`);
}

async function runVerify(
  planPath: string,
  ledgerPath: string,
  outputPath: string | null,
): Promise<void> {
  const plan = JSON.parse(await Deno.readTextFile(planPath)) as Plan;
  const ledgerFile = JSON.parse(await Deno.readTextFile(ledgerPath)) as {
    applied: LedgerEntry[];
    skipped: { card: string; reason: string }[];
  };
  const live = await loadLiveCards();

  const failures: string[] = [];
  const verified: Record<string, unknown>[] = [];

  for (const entry of ledgerFile.applied) {
    const found = live.get(entry.card);
    const planned = plan.cards.find((c) => c.card === entry.card)!;
    if (!found) {
      failures.push(`${entry.card}: no longer readable`);
      continue;
    }
    if (found.siteSuburb !== entry.after.site_suburb) {
      failures.push(
        `${entry.card}: expected "${entry.after.site_suburb}", read "${found.siteSuburb}"`,
      );
    }
    const unchanged = stageUnchanged(planned.stage_before, found.stage);
    if (!unchanged) failures.push(`${entry.card}: board stage changed`);
    verified.push({
      card: entry.card,
      site_suburb: found.siteSuburb,
      stage_unchanged: unchanged,
      source_quote: entry.source_quote,
    });
  }

  for (const skip of ledgerFile.skipped) {
    const found = live.get(skip.card);
    const planned = plan.cards.find((c) => c.card === skip.card)!;
    const unchanged = found
      ? stageUnchanged(planned.stage_before, found.stage)
      : null;
    if (unchanged === false) failures.push(`${skip.card}: board stage changed`);
    verified.push({
      card: skip.card,
      site_suburb: found?.siteSuburb ?? null,
      skipped_reason: skip.reason,
      stage_unchanged: unchanged,
    });
  }

  const result = {
    run: RUN_LABEL,
    applied: ledgerFile.applied.length,
    skipped: ledgerFile.skipped.length,
    failures,
    cards: verified,
  };
  if (outputPath) {
    await Deno.writeTextFile(outputPath, JSON.stringify(result, null, 2));
  }
  console.log(
    `verified applied=${result.applied} skipped=${result.skipped} failures=${failures.length}`,
  );
  for (const failure of failures) console.error(`  FAIL ${failure}`);
  if (failures.length > 0) throw new Error("verification failed");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseMode(value: string | null): Mode {
  const mode = (value ?? "").trim() as Mode;
  if (!MODES.includes(mode)) {
    throw new UsageError(`--mode must be one of ${MODES.join(", ")}`);
  }
  return mode;
}

function option(args: string[], name: string): string | null {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

function printHelp(): void {
  console.log(`${RUN_LABEL} — backfill jobs.site_suburb on two repair cards.

usage,"scripts/apply-repair-suburb-backfill-v1.ts --mode <mode> [options]"
--mode,"dry-run, apply, or verify"
--plan,"plan JSON path (written by dry-run, read by apply/verify)"
--ledger,"apply ledger JSON path"
--output,"verify result JSON path"

env,SUPABASE_ACCESS_TOKEN,"all modes (read-only Management API)"
env,SW_API_KEY,"apply only"

example,"--mode dry-run --plan plan.json"
example,"--mode apply --plan plan.json --ledger ledger.json"
example,"--mode verify --plan plan.json --ledger ledger.json --output verify.json"`);
}

export async function run(args: string[] = Deno.args): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }
  const mode = parseMode(option(args, "--mode"));
  const planPath = option(args, "--plan");
  const ledgerPath = option(args, "--ledger");

  if (mode === "dry-run") {
    const plan = await buildPlan();
    printPlan(plan);
    if (planPath) {
      await Deno.writeTextFile(planPath, JSON.stringify(plan, null, 2));
      console.log(`wrote ${planPath}`);
    }
    return;
  }
  if (!planPath) throw new UsageError(`--plan is required for --mode ${mode}`);
  if (!ledgerPath) {
    throw new UsageError(`--ledger is required for --mode ${mode}`);
  }
  if (mode === "apply") {
    await runApply(planPath, ledgerPath);
    return;
  }
  await runVerify(planPath, ledgerPath, option(args, "--output"));
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(String(error.message));
      printHelp();
      Deno.exit(2);
    }
    console.error(String(error instanceof Error ? error.message : error));
    Deno.exit(1);
  }
}

// restoration_visit_stages.ts
//
// The visits on a restoration job, in order, and what the office owes after
// each one (owner, 11 Dec 2026). Contract: docs/restoration-visit-notify-v1.md.
//
// When the trade finishes a visit in SecureScan, the owner gets a text and an
// email naming the job, the stage and a one-line summary. The owner then tells
// the AI to run that stage. The tracker below says, for every job, which
// stages are done, which visit is in and still owed by the office, and what
// comes next, so nothing is skipped.
//
// THE STAGE LIST IS RESTORATION_VISIT_STAGES, AND ONLY THAT. To add, drop,
// reorder or reword a stage, change that one array (and its tests). Each stage
// says:
//   marker   how a finished visit shows in the SecureScan plan (scan_jobs.plan)
//   summary  the one line for the text
//   doneWhen which job fact shows the office has run the stage
//   output   what the office makes for it (the words the AI and the owner read)
//
// Pure rules only: no reads, no writes. The store is restoration_visit_store.ts.

import { composeSiteAddress } from "./site_address.ts";

export const RESTORATION_VISIT_VERSION = "restoration-visit/v1" as const;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ── What a stage reads ──────────────────────────────────────────────────────

/** A finished visit, as the plan shows it. `ref` tells two of the same stage apart. */
export interface VisitMarker {
  /** When the trade finished it (ISO). */
  at: string;
  /** Unique per finished visit of this stage on this scan (a re-finish gets a new one). */
  ref: string;
  /** The SecureScan visit id, when the plan names one. */
  visit_id: string | null;
}

/** Job facts the office's side of a stage is read from. Price-free. */
export interface RestorationVisitJobFacts {
  /** restorationPhase(plan): assess, quote_drafted, awaiting_approval, approved_works, declined, attend_and_charge. */
  phase: string | null;
  /** jobs.metadata.restoration_setup is present (the setup claim was recorded). */
  setup_recorded: boolean;
  /** jobs.metadata.restoration_completion is present (the final claim was recorded). */
  completion_recorded: boolean;
}

export interface RestorationVisitStage {
  key: string;
  /** The visit, as the owner says it. */
  label: string;
  /** What the office makes once the visit is in. */
  output: string;
  /** Does an invoice go out at this stage? */
  invoice: boolean;
  /** A stage that may not happen on every job (a check-up the pick-up replaces). */
  optional: boolean;
  /** Can it happen more than once (a second check-up after an extension)? */
  repeats: boolean;
  /** The finished visits of this stage in a plan, oldest first. */
  marker: (plan: Record<string, any>) => VisitMarker[];
  /** One line for the text, from the plan. Never a price. */
  summary: (plan: Record<string, any>, marker: VisitMarker) => string;
  /** The office has run it, read from the job. A stage with none is done only when marked. */
  doneWhen?: (facts: RestorationVisitJobFacts) => string | null;
}

/** The plan's visits, in order, with the editor's default for an old plan. */
export function planVisits(
  plan: Record<string, any>,
): Array<{ id: string; type: string; n: number }> {
  const raw = list(record(plan.markup).visits).map(record);
  return raw.map((v, i) => ({
    id: text(v.id) || `v${i + 1}`,
    type: text(v.type) || (i ? "monitoring" : "initial"),
    n: num(v.n) ?? i + 1,
  }));
}

/** The newest visit (the one a "Submit to office" press is about). */
function newestVisit(plan: Record<string, any>) {
  const visits = planVisits(plan);
  return visits.length
    ? visits[visits.length - 1]
    : { id: "v1", type: "initial", n: 1 };
}

/** plan.submittedAt, when the newest visit is one of `types`. */
function submittedWhileNewest(types: string[]) {
  return (plan: Record<string, any>): VisitMarker[] => {
    const at = text(plan.submittedAt);
    if (!at) return [];
    const visit = newestVisit(plan);
    if (!types.includes(visit.type)) return [];
    return [{ at, ref: `${visit.id}@${at}`, visit_id: visit.id }];
  };
}

/** A completedAt stamp on markup.<key> (the setup and completion checklists). */
function completedStamp(key: string) {
  return (plan: Record<string, any>): VisitMarker[] => {
    const block = record(record(plan.markup)[key]);
    const at = text(block.completedAt);
    if (!at) return [];
    const visitId = text(block.visit) || null;
    return [{ at, ref: `${visitId || key}@${at}`, visit_id: visitId }];
  };
}

function assessSummary(plan: Record<string, any>): string {
  const markup = record(plan.markup);
  const readings = list(markup.readings).filter((r) => {
    const kind = text(record(r).kind);
    return !kind || kind === "reading";
  }).length;
  const photos =
    list(markup.readings).filter((r) => text(record(r).kind) === "photo")
      .length;
  const parts = [
    readings ? plural(readings, "reading") : "",
    photos ? plural(photos, "photo") : "",
    count(markup.affected) ? plural(count(markup.affected), "wet area") : "",
    count(markup.equipment)
      ? plural(count(markup.equipment), "unit") + " planned"
      : "",
  ].filter(Boolean);
  return parts.length ? `Scoped: ${parts.join(", ")}.` : "Scoped.";
}

function setupSummary(plan: Record<string, any>): string {
  const s = record(record(plan.markup).setup);
  const c = record(s.counts);
  const placed = num(c.installed);
  const skipped = num(c.notNeeded);
  const strip = text(c.stripOut) || text(s.stripOut);
  const signoff = text(record(s.signoff).method);
  const parts = [
    placed != null ? `${plural(placed, "unit")} placed` : "",
    skipped ? `${skipped} not needed` : "",
    strip === "done"
      ? "strip-out done"
      : strip === "later"
      ? "strip-out left for later"
      : "",
    signoff === "signed"
      ? "client signed"
      : signoff === "phone"
      ? "client OK'd by phone"
      : signoff
      ? "no client sign-off"
      : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join(", ")}.` : "Setup finished.";
}

function checkupSummary(
  plan: Record<string, any>,
  marker: VisitMarker,
): string {
  const markup = record(plan.markup);
  const onVisit = list(markup.readings).filter((r) => {
    const row = record(r);
    return text(row.visit) === marker.visit_id &&
      (!text(row.kind) || text(row.kind) === "reading");
  }).length;
  return onVisit
    ? `${plural(onVisit, "reading")} taken.`
    : "Check-up readings in.";
}

function completionSummary(plan: Record<string, any>): string {
  const c = record(record(record(plan.markup).completion).counts);
  const answered = num(c.answered);
  const questions = num(c.questions);
  const before = num(c.before);
  const after = num(c.after);
  const parts = [
    answered != null
      ? `${answered}${
        questions != null ? ` of ${questions}` : ""
      } questions answered`
      : "",
    before != null || after != null
      ? `${before ?? 0} before and ${after ?? 0} after photos`
      : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join(", ")}.` : "Pick-up finished.";
}

const QUOTE_SENT_PHASES = new Set([
  "awaiting_approval",
  "approved_works",
  "declined",
]);

/**
 * THE STAGE LIST (owner, 11 Dec 2026). Order is the order of the job.
 * There is no routine check-up (owner, 11 Dec 2026: "5 days is fine"): the
 * trade goes back about day 5 for readings. Dry: that visit is the pick-up and
 * final. Still wet: he leaves the gear, the hire is extended, and that visit is
 * a check-up, followed by a later pick-up. Quotes keep their check-up line for
 * that case.
 */
export const RESTORATION_VISIT_STAGES: readonly RestorationVisitStage[] = [
  {
    key: "assess",
    label: "Assess and quote",
    output: "Restoration report and quote to the builder",
    invoice: false,
    optional: false,
    repeats: false,
    marker: submittedWhileNewest(["initial"]),
    summary: (plan) => assessSummary(plan),
    doneWhen: (
      f,
    ) => (f.phase && QUOTE_SENT_PHASES.has(f.phase)
      ? "quote sent to the builder"
      : null),
  },
  {
    key: "setup",
    label: "Setup and demo",
    output:
      "Setup report and progress claim 1 (plus a variation invoice only when the builder sent a variation order), then the photos email (the Gwelup 11 Dec pack)",
    invoice: true,
    optional: false,
    repeats: false,
    marker: completedStamp("setup"),
    summary: (plan) => setupSummary(plan),
    doneWhen: (f) => (f.setup_recorded ? "setup claim recorded" : null),
  },
  {
    key: "checkup",
    label: "Check-up",
    output:
      "Short check-up report, no invoice. Still wet, so the gear stays and the hire is extended (the extra days go on the final claim); book the pick-up",
    invoice: false,
    optional: true,
    repeats: true,
    marker: submittedWhileNewest(["monitoring"]),
    summary: (plan, marker) => checkupSummary(plan, marker),
  },
  {
    key: "final",
    label: "Pick-up and final",
    output:
      "Final report and the final claim (hire for the days used, check-ups, removal)",
    invoice: true,
    optional: false,
    repeats: false,
    marker: (plan) =>
      [
        ...completedStamp("completion")(plan),
        ...submittedWhileNewest(["final"])(plan),
      ].slice(0, 1),
    summary: (plan) => completionSummary(plan),
    doneWhen: (f) => (f.completion_recorded ? "final claim recorded" : null),
  },
];

/** Days after the setup visit the trade goes back for readings and pick-up (owner, 11 Dec 2026). */
export const RESTORATION_RETURN_VISIT_DAYS = 5;

export function restorationVisitStage(
  key: string,
): RestorationVisitStage | null {
  return RESTORATION_VISIT_STAGES.find((s) => s.key === key) || null;
}

// ── Finished visits in a plan ───────────────────────────────────────────────

export interface FinishedVisit {
  stage: string;
  marker: VisitMarker;
  summary: string;
}

/** Every finished visit a plan shows, in stage order. */
export function finishedVisits(planRaw: unknown): FinishedVisit[] {
  const plan = record(planRaw);
  const out: FinishedVisit[] = [];
  for (const stage of RESTORATION_VISIT_STAGES) {
    for (const marker of stage.marker(plan)) {
      let summary = "";
      try {
        summary = stage.summary(plan, marker);
      } catch {
        summary = "";
      }
      out.push({ stage: stage.key, marker, summary });
    }
  }
  return out;
}

// ── The tracker ─────────────────────────────────────────────────────────────

/** A visit the watcher saw (restoration_visit_notices). */
export interface SeenVisit {
  stage: string;
  ref: string;
  finished_at: string;
  summary: string | null;
  notified: boolean;
}

/** The office marked a stage done (restoration_visit_marks). */
export interface VisitMark {
  stage: string;
  /** The visit ref it is for, or null for the stage as a whole. */
  ref: string | null;
  /** done/skipped close the stage; drafted means the AI drafted it for the owner's yes (still owed). */
  status: "done" | "skipped" | "drafted";
  at: string;
  by: string | null;
  note: string | null;
}

export type StageStatus = "not_started" | "visit_in" | "done" | "skipped";

export interface TrackedStage {
  key: string;
  label: string;
  status: StageStatus;
  optional: boolean;
  invoice: boolean;
  output: string;
  /** The newest finished visit of this stage. */
  visit_finished_at: string | null;
  visits: number;
  summary: string | null;
  /** Why it reads done or skipped. */
  done_because: string | null;
  /** The AI drafted this stage's documents; waiting on the owner's yes. */
  drafted: { at: string; by: string | null; note: string | null } | null;
}

export interface RestorationVisitTracker {
  version: typeof RESTORATION_VISIT_VERSION;
  stages: TrackedStage[];
  /** Visits that are in and the office has not run yet, oldest first. */
  office_owes: Array<{
    stage: string;
    label: string;
    output: string;
    visit_finished_at: string;
    drafted: { at: string; by: string | null; note: string | null } | null;
  }>;
  /** One plain line: what happens next and who does it. */
  next: {
    stage: string | null;
    who: "office" | "trade" | "nobody";
    line: string;
  };
  /** A later visit came in while an earlier stage was never done. */
  out_of_order: string[];
}

function newer(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function perthDay(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t + 8 * 3600_000).toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t + days * 86400_000).toISOString();
}

/**
 * Pure. Where a job is in its visits. A stage is done when the office marked
 * it, or its doneWhen fact holds; skipped when marked skipped, or (optional
 * stages only) when a later stage's visit is already in.
 */
export function restorationVisitTracker(
  seen: readonly SeenVisit[],
  marks: readonly VisitMark[],
  facts: RestorationVisitJobFacts,
): RestorationVisitTracker {
  const stages: TrackedStage[] = [];
  for (const stage of RESTORATION_VISIT_STAGES) {
    const mine = seen.filter((v) => v.stage === stage.key)
      .sort((a, b) => Date.parse(a.finished_at) - Date.parse(b.finished_at));
    const latest = mine.length ? mine[mine.length - 1] : null;
    const allMine = marks.filter((m) => m.stage === stage.key);
    const myMarks = allMine.filter((m) => m.status !== "drafted");
    const draftMark = allMine.filter((m) =>
      m.status === "drafted" && (!m.ref || (latest && m.ref === latest.ref))
    )
      .filter((m) =>
        !latest || Date.parse(m.at) >= Date.parse(latest.finished_at)
      )
      .sort((a, b) =>
        Date.parse(b.at) - Date.parse(a.at)
      )[0] || null;
    // A mark for a visit covers that visit; a stage-wide mark covers all of them
    // up to its time. A repeating stage is owed again when a newer visit comes in.
    const coveringMark = myMarks
      .filter((m) => !m.ref || (latest && m.ref === latest.ref))
      .filter((m) =>
        m.ref || !latest ||
        Date.parse(m.at) >= Date.parse(latest.finished_at) || !stage.repeats
      )
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] || null;
    const fact = stage.doneWhen ? stage.doneWhen(facts) : null;
    let status: StageStatus = latest ? "visit_in" : "not_started";
    let because: string | null = null;
    if (coveringMark) {
      status = coveringMark.status as StageStatus;
      because = `${
        coveringMark.status === "done" ? "marked done" : "marked skipped"
      }${coveringMark.by ? ` by ${coveringMark.by}` : ""}${
        coveringMark.note ? `: ${coveringMark.note}` : ""
      }`;
    } else if (fact) {
      status = "done";
      because = fact;
    }
    stages.push({
      key: stage.key,
      label: stage.label,
      status,
      optional: stage.optional,
      invoice: stage.invoice,
      output: stage.output,
      visit_finished_at: latest?.finished_at || null,
      visits: mine.length,
      summary: latest?.summary || null,
      done_because: because,
      drafted: status === "visit_in" && draftMark
        ? { at: draftMark.at, by: draftMark.by, note: draftMark.note }
        : null,
    });
  }

  // An optional stage nobody did is skipped once a later stage has started.
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (!s.optional || s.status !== "not_started") continue;
    if (stages.slice(i + 1).some((l) => l.status !== "not_started")) {
      s.status = "skipped";
      s.done_because = "a later visit came first";
    }
  }

  const outOfOrder: string[] = [];
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (s.status !== "visit_in" && s.status !== "done") continue;
    for (const earlier of stages.slice(0, i)) {
      if (earlier.optional) continue;
      if (earlier.status === "not_started") {
        outOfOrder.push(
          `${s.label} is in but ${earlier.label} never came in or was marked done.`,
        );
      }
    }
  }

  const owes = stages
    .filter((s) => s.status === "visit_in" && s.visit_finished_at)
    .map((s) => ({
      stage: s.key,
      label: s.label,
      output: s.output,
      visit_finished_at: s.visit_finished_at!,
      drafted: s.drafted,
    }))
    .sort((a, b) =>
      Date.parse(a.visit_finished_at) - Date.parse(b.visit_finished_at)
    );

  let next: RestorationVisitTracker["next"];
  if (owes.length) {
    const o = owes[0];
    next = {
      stage: o.stage,
      who: "office",
      line: o.drafted
        ? `Office: ${o.label.toLowerCase()} is drafted, waiting on the owner's yes to send. ${o.output}.`
        : `Office: run ${o.label.toLowerCase()}. ${o.output}.`,
    };
  } else {
    const todo = stages.find((s) => s.status === "not_started" && !s.optional);
    const setupAt = stages.find((s) => s.key === "setup")?.visit_finished_at ||
      null;
    const checkupAt = stages.find((s) =>
      s.key === "checkup"
    )?.visit_finished_at || null;
    if (!todo) {
      next = { stage: null, who: "nobody", line: "Every visit is done." };
    } else if (todo.key === "final") {
      // The return visit: dry means pick up; wet means a check-up and an extension.
      const from = newer(setupAt, checkupAt);
      const due = from && !checkupAt
        ? perthDay(addDays(from, RESTORATION_RETURN_VISIT_DAYS))
        : null;
      next = {
        stage: todo.key,
        who: "trade",
        line: checkupAt
          ? "Trade: pick-up visit once dry (the hire was extended at the check-up)."
          : `Trade: return visit${
            due ? ` about ${due}` : ""
          }. Readings decide: dry, pick up the gear (pick-up and final); still wet, leave it and extend (that visit is a check-up).`,
      };
    } else {
      next = {
        stage: todo.key,
        who: "trade",
        line: `Trade: ${todo.label.toLowerCase()} visit in SecureScan.`,
      };
    }
  }

  return {
    version: RESTORATION_VISIT_VERSION,
    stages,
    office_owes: owes,
    next,
    out_of_order: outOfOrder,
  };
}

// ── The owner's text and email ──────────────────────────────────────────────

export interface VisitNoticeJob {
  job_number: string | null;
  client_name: string | null;
  site_address: string | null;
  site_suburb: string | null;
}

export interface VisitNotice {
  sms: string;
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(
    />/g,
    "&gt;",
  ).replace(/"/g, "&quot;");
}

function perthClock(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t + 8 * 3600_000);
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  const day = d.toISOString().slice(0, 10);
  return `${h % 12 || 12}:${m}${h < 12 ? "am" : "pm"} ${day}`;
}

/** Pure. The owner's text and email for one finished visit. Never a price. */
export function buildVisitNotice(
  job: VisitNoticeJob,
  visit: {
    stage: string;
    finished_at: string;
    summary: string;
    repeat: boolean;
  },
  tracker: RestorationVisitTracker | null,
): VisitNotice {
  const stage = restorationVisitStage(visit.stage);
  const label = stage?.label || visit.stage;
  const number = text(job.job_number) || "a restoration job";
  const where = text(job.site_suburb) || text(job.site_address) ||
    text(job.client_name);
  const head = `${number}${where ? ` ${where}` : ""}`;
  const verb = visit.repeat ? "sent again" : "submitted";
  const ask = `Tell Claude in RESTO: "${visit.stage} ${number}".`;
  const sms = [
    `Restoration: ${label} visit ${verb} on ${head}.`,
    visit.summary,
    stage ? `Next: ${stage.output}.` : "",
    ask,
  ].filter(Boolean).join(" ");
  const subject = `${head}: ${label.toLowerCase()} visit ${verb}`;
  const trackLines = tracker
    ? tracker.stages.map((s) =>
      `- ${s.label}: ${
        s.status === "done"
          ? "done"
          : s.status === "skipped"
          ? "skipped"
          : s.status === "visit_in"
          ? "visit in, office to run"
          : "not yet"
      }`
    )
    : [];
  const lines = [
    `${label} visit ${verb} on ${head}${
      perthClock(visit.finished_at)
        ? ` at ${perthClock(visit.finished_at)} Perth`
        : ""
    }.`,
    "",
    visit.summary,
    "",
    stage ? `What the office makes now: ${stage.output}.` : "",
    "",
    ...(trackLines.length ? ["Where the job is:", ...trackLines, ""] : []),
    ...(tracker?.out_of_order.length
      ? ["Check:", ...tracker.out_of_order.map((l) => `- ${l}`), ""]
      : []),
    ask,
  ];
  const plain = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${
      plain.split("\n").map((l) => (l ? escapeHtml(l) : "&nbsp;")).join("<br>")
    }</div>`;
  return { sms, subject, text: plain, html };
}

// ── The return visit: booked at setup, reminded the day before ─────────────

/** Days after setup the trade is reminded (the day before the return visit). */
export const RESTORATION_RETURN_REMINDER_DAYS = RESTORATION_RETURN_VISIT_DAYS -
  1;
/** No reminder text before this Perth hour. */
export const RESTORATION_REMINDER_EARLIEST_HOUR = 8;

/** Pure. The Perth day a time falls on (YYYY-MM-DD). */
export function perthDayOf(iso: string): string {
  return perthDay(iso);
}

/** Pure. YYYY-MM-DD plus n days. */
export function addIsoDays(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00.000Z`);
  return new Date(t + n * 86400_000).toISOString().slice(0, 10);
}

/** Pure. The return visit's Perth day and the reminder's, from the setup finish time. */
export function returnVisitDays(
  setupFinishedAt: string,
): { return_day: string; remind_day: string } {
  const setupDay = perthDay(setupFinishedAt);
  return {
    return_day: addIsoDays(setupDay, RESTORATION_RETURN_VISIT_DAYS),
    remind_day: addIsoDays(setupDay, RESTORATION_RETURN_REMINDER_DAYS),
  };
}

/** Pure. Is the reminder due now? On the remind day from 8am Perth, or the return day itself if missed. */
export function returnReminderDue(
  setupFinishedAt: string,
  now: string,
): boolean {
  const { return_day, remind_day } = returnVisitDays(setupFinishedAt);
  const today = perthDay(now);
  const hour = new Date(Date.parse(now) + 8 * 3600_000).getUTCHours();
  if (today === remind_day) return hour >= RESTORATION_REMINDER_EARLIEST_HOUR;
  // A run that missed the remind day still reminds on the return morning, never later.
  return today === return_day && hour < 12;
}

export function dayWords(day: string): string {
  const t = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(t)) return day;
  const d = new Date(t);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
  const mo = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ][d.getUTCMonth()];
  return `${wd} ${d.getUTCDate()} ${mo}`;
}

/** The booking's own words (shown in the trade's app). No amount. */
export const RETURN_VISIT_NOTES =
  "Day-5 moisture readings. Dry: collect all the gear and do the pick-up in SecureScan. " +
  "Still wet: leave the gear and submit a check-up visit in SecureScan; the hire is extended.";

/** Pure. The trade's reminder text. Never an amount. */
export function returnVisitReminderText(
  job: VisitNoticeJob,
  returnDay: string,
  today: string,
): string {
  const number = text(job.job_number) || "your restoration job";
  const site = composeSiteAddress(job.site_address, job.site_suburb);
  const when = returnDay === today
    ? "today"
    : `tomorrow (${dayWords(returnDay)})`;
  return [
    `SecureWorks reminder: ${number}${
      site ? `, ${site}` : ""
    }. Day-5 readings and equipment pick-up is ${when}.`,
    "If it's dry, collect all the gear and do the pick-up in SecureScan.",
    "If it's still wet, leave the gear and submit a check-up visit instead.",
  ].join(" ");
}

/**
 * Pure. Who did the setup: the live crew bookings on the setup day, else the
 * one trade booked on the job. Several on the job and none on the day: null,
 * so the owner is told instead of the wrong person being texted.
 */
export function setupTrades(
  bookings: Array<{ user_id: string | null; scheduled_date: string | null }>,
  setupDay: string,
): string[] {
  const ids = (
    rows: typeof bookings,
  ) => [...new Set(rows.map((r) => text(r.user_id)).filter(Boolean))];
  const onDay = ids(
    bookings.filter((b) => text(b.scheduled_date).slice(0, 10) === setupDay),
  );
  if (onDay.length) return onDay;
  const all = ids(bookings);
  return all.length === 1 ? all : [];
}

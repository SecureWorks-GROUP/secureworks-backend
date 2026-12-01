// deno-lint-ignore-file no-explicit-any
// Dispatch v2, slice 8: supplier replies and suggested moves. The engine.
// Contract: replies.md (the build contract for this slice).
//
// What it does:
//   * The scan (dispatch_v2_replies_scan, every five minutes from pg_cron):
//     reads the inbound emails the capture reader saved since last time,
//     keeps only the ones from a supplier, matches each to a Dispatch order by
//     the four rungs (dispatch_v2_replies_rules.ts) and, when a matched email
//     gives a delivery date, adds a suggestion "Stratco WA: delivery Tue 3 Nov".
//     Emails that are not from a supplier are left exactly as they were.
//   * The screen's reads: a job's supplier emails and suggestions, and the
//     Unmatched supplier emails tray.
//   * The presses: assign an email to a job (and order), confirm or reject a
//     best guess, hide tray noise, Accept or Dismiss a suggestion.
//
// What it never does: send anything, move a job's stage or status (Accept
// only sets the order's confirmed delivery date; the screen may then offer
// update_job_status with its own confirm), write suppliers.email, or touch
// Xero. No paid AI read: dates are read by written-down rules.
//
// The database is behind RepliesStore (dispatch_v2_replies_store.ts) and the
// other slices' tables behind DispatchRepliesSources
// (dispatch_v2_replies_sources.ts), so the tests run on in-memory copies.

import {
  type DispatchMaterialsActor,
  DispatchMaterialsError,
} from "./dispatch_materials_store.ts";
import {
  type ApprovedSupplierSender,
  dayLabel,
  identifySender,
  isAutoReply,
  type JobHint,
  jobNumbersIn,
  learnableSupplierRefs,
  looksLikeAccountsMail,
  matchEmail,
  type MatchResult,
  type RefLinkHint,
  normaliseJobNumber,
  perthDay,
  readDeliveryDate,
  rungLabel,
  type SenderIdentity,
  stageMoveOffer,
  suggestionLabel,
  supplierRefsIn,
  type V2Order,
} from "./dispatch_v2_replies_rules.ts";
import {
  dispatchV2ReplyFlagged,
  type EmailRow,
  type RefLinkRow,
  type RepliesStore,
  RepliesStoreError,
  type SuggestionRow,
} from "./dispatch_v2_replies_store.ts";
import {
  type DispatchRepliesSources,
  SourceReadError,
} from "./dispatch_v2_replies_sources.ts";
import { dispatchV2MentionsPickup } from "./dispatch_v2_emails.ts";
import {
  type OnSendStore,
  OUR_SENT_ORDER_VIA,
  scanSentOrderEmails,
  type SentPassCounts,
} from "./dispatch_v2_outlook_on_send.ts";
import {
  PDF_EMAILS_PER_RUN,
  pdfMatch,
  pickPdfJob,
  type ReplyPdfReader,
} from "./dispatch_v2_reply_pdf.ts";
import { emailProviderKey } from "../_shared/evidence/outlook_mail.ts";

export const DISPATCH_V2_REPLIES_READ_ACTIONS = [
  "dispatch_v2_replies",
  "dispatch_v2_replies_unmatched",
] as const;

export const DISPATCH_V2_REPLIES_WRITE_ACTIONS = [
  "dispatch_v2_replies_assign",
  "dispatch_v2_replies_confirm_guess",
  "dispatch_v2_replies_reject_guess",
  "dispatch_v2_replies_hide",
  "dispatch_v2_replies_clear",
  "dispatch_v2_suggestion_accept",
  "dispatch_v2_suggestion_dismiss",
  "dispatch_v2_replies_dismiss",
] as const;

export const DISPATCH_V2_REPLIES_SCAN_ACTION = "dispatch_v2_replies_scan";

export type DispatchV2RepliesContext = {
  orgId: string;
  actor: DispatchMaterialsActor;
  // 'screen' for a signed-in session, 'terminal' for the ops key.
  via: "screen" | "terminal";
  store: RepliesStore;
  sources: DispatchRepliesSources;
  // Contract section 3g (6 Nov): orders sent from Outlook become Dispatch
  // orders when they are sent. The scan only; without it the scan reads
  // supplier replies and nothing else. (This replaces the 5 Nov rule, which
  // recorded an Outlook order only once the supplier replied.)
  onSend?: OnSendStore;
  // Tweak 2 piece 2 (contract section 3f.2): the job number in a supplier's
  // stored PDF. The scan only; without it an email the words cannot place
  // stays as it is.
  pdfs?: ReplyPdfReader;
  now?: () => string;
};

// The scan reads at most this many captured emails per run (and up to 500
// when asked). Five minutes of admin@ is far fewer.
const SCAN_LIMIT_DEFAULT = 200;
const SCAN_LIMIT_MAX = 500;
// A captured row is read only once it is two minutes old, so a row saved a
// moment late (a lower sequence number committed after a higher one) is not
// stepped over.
const SCAN_LAG_MS = 2 * 60_000;
// Orders sent this long ago or less are matched; older orders still match by
// job number.
const ORDER_WINDOW_DAYS = 180;
const SNIPPET_CHARS = 280;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Operator = { userId: string | null; email: string };

function refuse(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new DispatchMaterialsError(status, code, message, extra);
}

function nowIso(ctx: DispatchV2RepliesContext): string {
  return ctx.now ? ctx.now() : new Date().toISOString();
}

function uuidParam(
  value: unknown,
  name: string,
  required = true,
): string | null {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) {
    if (required) refuse(400, "invalid_request", `${name} is required`);
    return null;
  }
  if (!UUID_RE.test(v)) {
    refuse(400, "invalid_request", `${name} must be a uuid`);
  }
  return v.toLowerCase();
}

function intParam(value: unknown, fallback: number, min: number, max: number) {
  const n = typeof value === "number" ? value : Number(String(value ?? ""));
  if (
    value === undefined || value === null || value === "" || !Number.isFinite(n)
  ) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Every press names a person: the signed-in user, or for the ops key the
// operator_email in the body matching a row in users (as Dispatch slice 6).
async function resolveOperator(
  body: any,
  ctx: DispatchV2RepliesContext,
): Promise<Operator> {
  if (ctx.via === "screen") {
    if (!ctx.actor.userId || !ctx.actor.email) {
      refuse(400, "operator_required", "A named person is required");
    }
    return { userId: ctx.actor.userId, email: ctx.actor.email };
  }
  const raw = typeof body?.operator_email === "string"
    ? body.operator_email.trim()
    : "";
  if (!raw) {
    refuse(
      400,
      "operator_required",
      "operator_email naming a person is required",
    );
  }
  const user = await ctx.store.userByEmail(ctx.orgId, raw);
  if (!user) {
    refuse(
      400,
      "operator_required",
      "operator_email does not name a person in users",
    );
  }
  // The key is not that person: the by-id stays null and the email names them.
  return { userId: null, email: user.email };
}

// ── What the screen gets ──────────────────────────────────────────────────

export function projectSuggestion(s: SuggestionRow) {
  return {
    id: s.id,
    job_id: s.job_id,
    order_id: s.order_id,
    email_id: s.email_id,
    supplier_name: s.supplier_name,
    delivery_date: s.delivery_date,
    delivery_label: dayLabel(s.delivery_date),
    label: s.label,
    quote: s.quote,
    weekday_mismatch: s.flags?.weekday_mismatch === true,
    day_word_only: s.flags?.day_word_only === true,
    other_dates: Array.isArray(s.flags?.other_dates) ? s.flags.other_dates : [],
    state: s.state,
    can_accept: s.state === "open",
    // No single order was matched: Accept needs order_id from the screen.
    needs_order_pick: s.state === "open" && !s.order_id,
    accepted_order_id: s.accepted_order_id,
    acted_at: s.acted_at,
    acted_by_email: s.acted_by_email,
    created_at: s.created_at,
  };
}

export function projectEmail(
  e: EmailRow,
  jobNumbers: Map<string, string | null>,
  suggestionByEmail: Map<string, SuggestionRow>,
) {
  const suggestion = suggestionByEmail.get(e.id) ?? null;
  return {
    id: e.id,
    business_event_id: e.business_event_id,
    received_at: e.received_at,
    from_email: e.from_email,
    subject: e.subject,
    snippet: e.snippet,
    supplier_name: e.supplier_name,
    order_desk: e.order_desk,
    state: e.state,
    rung: e.rung,
    rung_label: rungLabel(e.rung),
    match_reason: e.match_reason,
    needs_confirmation: e.state === "needs_confirmation",
    job_id: e.job_id,
    job_number: e.job_id ? jobNumbers.get(e.job_id) ?? null : null,
    order_id: e.order_id,
    candidates: e.candidates ?? [],
    job_numbers: e.job_numbers ?? [],
    supplier_refs: e.supplier_refs ?? [],
    delivery_date: e.delivery_date,
    delivery_label: e.delivery_date ? dayLabel(e.delivery_date) : null,
    suggestion_id: suggestion?.id ?? null,
    suggestion_state: suggestion?.state ?? null,
    decision: e.decision,
    decided_at: e.decided_at,
    decided_by_email: e.decided_by_email,
    // Items 17 and 5: true while it shows under Supplier replied, until a
    // person dismisses it.
    flagged: dispatchV2ReplyFlagged(e),
    dismissed_at: e.dismissed_at ?? null,
    dismissed_by_email: e.dismissed_by_email ?? null,
    dismissed_source: e.dismissed_source ?? null,
  };
}

async function projectEmails(ctx: DispatchV2RepliesContext, rows: EmailRow[]) {
  const jobs = await ctx.store.jobsByIds(
    ctx.orgId,
    rows.map((r) => r.job_id).filter((x): x is string => !!x),
  );
  const jobNumbers = new Map(jobs.map((j) => [j.job_id, j.job_number]));
  const suggestions = await ctx.store.suggestionsForEmails(
    ctx.orgId,
    rows.map((r) => r.id),
  );
  const byEmail = new Map(suggestions.map((s) => [s.email_id, s]));
  return rows.map((r) => projectEmail(r, jobNumbers, byEmail));
}

async function projectOne(ctx: DispatchV2RepliesContext, row: EmailRow) {
  return (await projectEmails(ctx, [row]))[0];
}

// ── Shared steps ──────────────────────────────────────────────────────────

/** Remember the email's supplier numbers against the job and order it was
 * tied to (Tweak 2 piece 3, contract section 3f.3). `target.order_id` null:
 * the job had no order for it, so the number is kept against the job alone.
 *
 * Only numbers worth learning (learnableSupplierRefs: no short numbers,
 * never our own job number). A number already seen on this job (on any of
 * its orders, or on the job alone) is left as it is. A number seen on a
 * different job is linked here too, so the matching knows it is on two jobs
 * and stops using it. */
async function linkRefs(
  ctx: DispatchV2RepliesContext,
  email: EmailRow,
  target: {
    order_id: string | null;
    job_id: string;
    supplier_name: string | null;
    job_number?: string | null;
  },
  via: RefLinkRow["linked_via"],
  operator: Operator | null,
  known?: Map<string, RefLinkHint[]>,
): Promise<string[]> {
  const refs = learnableSupplierRefs(email.supplier_refs ?? [], [
    ...(email.job_numbers ?? []),
    target.job_number,
  ]);
  if (refs.length === 0) return [];
  const existing = known ?? new Map<string, RefLinkHint[]>();
  if (!known) {
    for (const l of await ctx.store.refLinks(ctx.orgId, refs)) {
      existing.set(l.ref, [...(existing.get(l.ref) ?? []), l]);
    }
  }
  const fresh = refs.filter((ref) =>
    !(existing.get(ref) ?? []).some((l) => l.job_id === target.job_id)
  );
  if (fresh.length === 0) return [];
  await ctx.store.insertRefLinks(
    ctx.orgId,
    fresh.map((ref) => ({
      order_id: target.order_id,
      job_id: target.job_id,
      supplier_key: email.supplier_key,
      supplier_name: target.supplier_name ?? email.supplier_name,
      ref,
      source_email_id: email.id,
      linked_via: via,
      linked_by: operator?.userId ?? null,
      linked_by_email: operator?.email ?? null,
    })),
  );
  for (const ref of fresh) {
    existing.set(ref, [
      ...(existing.get(ref) ?? []),
      {
        order_id: target.order_id,
        job_id: target.job_id,
        supplier_key: email.supplier_key,
      },
    ]);
  }
  return fresh;
}

/** The suggestion for a matched email, when it gives a delivery date that
 * is not in the past and is not already the order's confirmed date. If the
 * email already has an open suggestion (it was assigned again), that one is
 * moved to the new job and order instead. */
async function suggestFor(
  ctx: DispatchV2RepliesContext,
  email: EmailRow,
  order: V2Order | null,
  now: string,
): Promise<SuggestionRow | null> {
  if (!email.delivery_date || !email.job_id) return null;
  const today = perthDay(now)!;
  if (email.delivery_date < today) return null;
  if (order && order.confirmed_delivery_date === email.delivery_date) {
    return null;
  }
  const supplierName = order?.supplier_name ?? email.supplier_name;
  // A pickup when our order said pickup, or the supplier's own words do
  // ("you can collect on 02/11"): Shaun, 29 Oct 2026.
  const quote = (email.delivery_read as any)?.quote;
  const pickup = order?.fulfilment === "pickup" ||
    dispatchV2MentionsPickup(quote);
  const label = suggestionLabel(
    supplierName,
    email.delivery_date,
    pickup ? "pickup" : "delivery",
  );

  const [prior] = await ctx.store.suggestionsForEmails(ctx.orgId, [email.id]);
  let row: SuggestionRow | null;
  if (prior) {
    if (prior.state !== "open") return null;
    row = await ctx.store.updateSuggestion(ctx.orgId, prior.id, "open", {
      job_id: email.job_id,
      order_id: order?.order_id ?? null,
      supplier_name: supplierName,
      label,
      updated_at: now,
    });
  } else {
    const read = (email.delivery_read ?? {}) as Record<string, unknown>;
    row = await ctx.store.insertSuggestion({
      org_id: ctx.orgId,
      job_id: email.job_id,
      order_id: order?.order_id ?? null,
      email_id: email.id,
      supplier_key: email.supplier_key,
      supplier_name: supplierName,
      delivery_date: email.delivery_date,
      label,
      quote: typeof read.quote === "string" ? read.quote : null,
      flags: {
        weekday_mismatch: read.weekday_mismatch === true,
        day_word_only: read.day_word_only === true,
        other_dates: Array.isArray(read.other_dates) ? read.other_dates : [],
      },
      state: "open",
      accepted_order_id: null,
      acted_at: null,
      acted_by: null,
      acted_by_email: null,
    });
  }
  // A newer date for the same order replaces the older open one.
  if (row && order) {
    await ctx.store.supersedeOpenForOrder(
      ctx.orgId,
      order.order_id,
      row.id,
      now,
    );
  }
  return row;
}

async function orderOnJob(
  ctx: DispatchV2RepliesContext,
  orderId: string,
  jobId: string,
): Promise<V2Order> {
  const read = await ctx.sources.getOrder(ctx.orgId, orderId);
  if (!read.available) {
    refuse(
      503,
      "orders_not_wired",
      "Dispatch orders are not in the database yet",
    );
  }
  const order = read.rows[0];
  if (!order || order.job_id !== jobId) {
    refuse(409, "order_not_on_job", "That order is not on this job");
  }
  return order;
}

async function loadEmail(ctx: DispatchV2RepliesContext, body: any) {
  const id = uuidParam(body?.email_id, "email_id")!;
  const email = await ctx.store.getEmail(ctx.orgId, id);
  if (!email) refuse(404, "email_not_found", "No such supplier email");
  return email;
}

async function loadJob(
  ctx: DispatchV2RepliesContext,
  jobId: string,
): Promise<JobHint> {
  const [job] = await ctx.store.jobsByIds(ctx.orgId, [jobId]);
  if (!job) refuse(404, "job_not_found", "No such job");
  return job;
}

/** The dismissed fields a person's press stamps (items 17 and 5). */
function dismissedBy(
  operator: Operator,
  source: "button" | "suggestion" | "tray",
  now: string,
) {
  return {
    dismissed_at: now,
    dismissed_by: operator.userId,
    dismissed_by_email: operator.email,
    dismissed_source: source,
  };
}

/** Accept or Dismiss on a reply's date also dismisses that reply. Never
 * fails the press it rides on: false when nothing changed or it could not be
 * written. */
async function dismissedWithSuggestion(
  ctx: DispatchV2RepliesContext,
  emailId: string | null,
  operator: Operator,
  now: string,
): Promise<boolean> {
  if (!emailId) return false;
  try {
    const changed = await ctx.store.markDismissed(
      ctx.orgId,
      [emailId],
      dismissedBy(operator, "suggestion", now),
    );
    return changed.length > 0;
  } catch (e) {
    console.error("[dispatch_v2_replies] dismiss with suggestion failed:", e);
    return false;
  }
}

function decided(operator: Operator, decision: string, now: string) {
  return {
    decision,
    decided_at: now,
    decided_by: operator.userId,
    decided_by_email: operator.email,
    updated_at: now,
  };
}

// ── The scan ──────────────────────────────────────────────────────────────

type ScanCounts = {
  read: number;
  stored: number;
  matched: number;
  needs_confirmation: number;
  unmatched: number;
  not_supplier: number;
  auto_reply: number;
  deep_history: number;
  already_stored: number;
  suggestions: number;
  refs_linked: number;
  // Section 3g: our sent emails read, orders recorded from Outlook,
  // emails put under Emails to sort, and stored replies tied to an order.
  sent: SentPassCounts | null;
  // Tweak 2 piece 2: emails whose stored PDFs were read, and those the job
  // number in a PDF matched.
  pdf_read: number;
  pdf_matched: number;
};

function zeroCounts(): ScanCounts {
  return {
    read: 0,
    stored: 0,
    matched: 0,
    needs_confirmation: 0,
    unmatched: 0,
    not_supplier: 0,
    auto_reply: 0,
    deep_history: 0,
    already_stored: 0,
    suggestions: 0,
    refs_linked: 0,
    sent: null,
    pdf_read: 0,
    pdf_matched: 0,
  };
}

/** The leading rows (they come in sequence order) saved before `before`.
 * A row with no recorded_at is treated as not settled. */
export function settledPrefix<T extends { recorded_at?: string | null }>(
  rows: T[],
  before: string,
): T[] {
  const cut = Date.parse(before);
  let n = 0;
  while (n < rows.length) {
    const at = Date.parse(rows[n].recorded_at ?? "");
    if (!Number.isFinite(at) || at >= cut) break;
    n++;
  }
  return rows.slice(0, n);
}

/** One run of the scan. Body (all optional): from_sequence (start after this
 * business_events.sequence_number instead of the saved cursor), limit, force
 * (run while the flag is off, for a supervised test), peek (Read now, contract
 * section 3j: also read the rows saved in the last two minutes, but move the
 * cursor only over the rows older than that, so a row committed a moment late
 * is still read by the next run; the rows read early are skipped then as
 * already stored). */
export async function scanDispatchV2Replies(
  body: any,
  ctx: DispatchV2RepliesContext,
) {
  const now = nowIso(ctx);
  const { store, sources, orgId } = ctx;
  if (!(await store.flagEnabled()) && body?.force !== true) {
    return { ok: true, skipped: "flag_off", flag: "dispatch_v2_replies_v1" };
  }
  const state = await store.getScanState();
  const from = Number.isInteger(body?.from_sequence) && body.from_sequence >= 0
    ? Number(body.from_sequence)
    : null;
  const cursor = from ?? state.cursor_sequence;
  const counts = zeroCounts();

  // Section 3g: first record the orders sent from Outlook, so a supplier's
  // reply read below finds its order the normal way. Never throws.
  if (ctx.onSend) {
    counts.sent = await scanSentOrderEmails({
      orgId,
      store: ctx.onSend,
      replies: store,
      now,
    });
  }

  if (cursor == null) {
    // First run: start from now. Older mail is read only when asked
    // (from_sequence), so switching on never floods the tray.
    const head = (await store.headSequence()) ?? 0;
    await store.saveScanState({
      cursor_sequence: head,
      last_scan_at: now,
      last_result: { first_run: true, ...counts },
    });
    return { ok: true, first_run: true, cursor_sequence: head, ...counts };
  }

  const limit = intParam(body?.limit, SCAN_LIMIT_DEFAULT, 1, SCAN_LIMIT_MAX);
  const settledBefore = new Date(Date.parse(now) - SCAN_LAG_MS).toISOString();
  const peek = body?.peek === true;
  const rows = await store.readInboundEmails(
    cursor,
    peek ? now : settledBefore,
    limit,
  );
  // The rows the cursor may pass: all of them, or under peek only the run of
  // rows (in sequence order) saved before the lag.
  const settled = peek ? settledPrefix(rows, settledBefore) : rows;
  counts.read = rows.length;
  if (rows.length === 0) {
    await store.saveScanState({
      cursor_sequence: cursor,
      last_scan_at: now,
      last_result: counts,
    });
    return { ok: true, cursor_sequence: cursor, ...counts };
  }

  // Who each email is from. Most mail is not from a supplier: it stops here.
  const approvedRead = await sources.listApprovedSenders(orgId);
  const approved: ApprovedSupplierSender[] = approvedRead.rows;
  const contacts = await store.supplierContacts(orgId);
  const stored = await store.storedEventIds(
    rows.map((r) => r.business_event_id),
  );
  const work: { row: (typeof rows)[number]; sender: SenderIdentity }[] = [];
  for (const row of rows) {
    if (row.history_tier === "deep") {
      counts.deep_history++;
      continue;
    }
    const sender = identifySender(
      row.from_email,
      approved,
      contacts,
      row.sender_kind,
      row.subject,
    );
    if (!sender.is_supplier) {
      counts.not_supplier++;
      continue;
    }
    if (isAutoReply(row.subject, row.body)) {
      counts.auto_reply++;
      continue;
    }
    if (stored.has(row.business_event_id)) {
      counts.already_stored++;
      continue;
    }
    work.push({ row, sender });
  }

  let ordersWired = true;
  if (work.length > 0) {
    // Everything the rungs need, read once for the whole run.
    const numbers = [
      ...new Set(work.flatMap((w) => jobNumbersIn(w.row.subject, w.row.body))),
    ];
    const numberedJobs = await store.jobsByNumbers(orgId, numbers);
    const jobsByNumber = new Map(
      numberedJobs.map((j) => [normaliseJobNumber(j.job_number), j]),
    );
    const sinceIso = new Date(
      Date.parse(now) - ORDER_WINDOW_DAYS * 86_400_000,
    ).toISOString();
    const ordersRead = await sources.listOrders(orgId, {
      sentSince: sinceIso,
      jobIds: numberedJobs.map((j) => j.job_id),
    });
    ordersWired = ordersRead.available;
    const orders = ordersRead.rows;
    const orderById = new Map(orders.map((o) => [o.order_id, o]));

    const keyByOrder = new Map<string, string>();
    for (const o of orders) {
      const key = emailProviderKey(o.sent_internet_message_id);
      if (key) keyByOrder.set(o.order_id, key);
    }
    const capturedConv = await store.conversationIdsFor([
      ...keyByOrder.values(),
    ]);
    const orderConversationIds = new Map<string, string[]>();
    for (const o of orders) {
      const ids = [
        o.sent_conversation_id,
        capturedConv.get(keyByOrder.get(o.order_id) ?? "") ?? null,
      ].filter((x): x is string => !!x);
      orderConversationIds.set(o.order_id, [...new Set(ids)]);
    }

    const refs = [
      ...new Set(
        work.flatMap((w) => supplierRefsIn(w.row.subject, w.row.body)),
      ),
    ];
    const refLinks = new Map<string, RefLinkHint[]>();
    for (const l of await store.refLinks(orgId, refs)) {
      refLinks.set(l.ref, [...(refLinks.get(l.ref) ?? []), l]);
    }
    // The jobs of the orders, and of numbers seen on a job alone (piece 3).
    const linkJobIds = [...refLinks.values()].flat().map((l) => l.job_id)
      .filter((id): id is string => !!id);
    const jobsById = new Map(
      (await store.jobsByIds(orgId, [
        ...orders.map((o) => o.job_id),
        ...linkJobIds,
      ])).map((j) => [j.job_id, j]),
    );
    for (const j of numberedJobs) jobsById.set(j.job_id, j);

    let pdfBudget = PDF_EMAILS_PER_RUN;
    for (const { row, sender } of work) {
      let result: MatchResult = matchEmail(
        {
          email: row,
          sender,
          orders,
          orderConversationIds,
          jobsByNumber,
          refLinks,
          jobsById,
          rejectedOrderIds: [],
        },
        approved,
        now,
      );

      // Tweak 2 piece 2 (contract section 3f.2): not matched by its words,
      // and its words name none of our jobs. Read the PDFs the capture kept
      // for it: exactly one of our jobs there matches it to that job (a job
      // number beats a best guess). None, several, or a file that cannot be
      // read: it keeps what its words gave it.
      if (
        result.state !== "matched" && ctx.pdfs && row.has_attachments &&
        row.provider_message_id && pdfBudget > 0 &&
        !jobNumbersIn(row.subject, row.body).some((n) => jobsByNumber.has(n))
      ) {
        pdfBudget--;
        counts.pdf_read++;
        try {
          const pdf = await ctx.pdfs.jobNumbersInPdfs(row.provider_message_id);
          const unknown = pdf.job_numbers.filter((n) => !jobsByNumber.has(n));
          if (unknown.length > 0) {
            for (const j of await store.jobsByNumbers(orgId, unknown)) {
              jobsByNumber.set(normaliseJobNumber(j.job_number), j);
              jobsById.set(j.job_id, j);
            }
          }
          const pick = pickPdfJob(pdf.job_numbers, jobsByNumber);
          if (pick.kind === "one") {
            // The job's orders, when the run's list does not hold them (a
            // job no email in this run named, its order sent long ago).
            if (!orders.some((o) => o.job_id === pick.job.job_id)) {
              const more = await sources.listOrders(orgId, {
                sentSince: now,
                jobIds: [pick.job.job_id],
              });
              for (const o of more.rows) {
                if (orderById.has(o.order_id)) continue;
                orders.push(o);
                orderById.set(o.order_id, o);
                orderConversationIds.set(
                  o.order_id,
                  o.sent_conversation_id ? [o.sent_conversation_id] : [],
                );
              }
            }
            result = pdfMatch(
              pick.job,
              pick.job_number,
              orders,
              sender,
              approved,
              pdf.files.length === 1 ? pdf.files[0] : null,
            );
            counts.pdf_matched++;
          }
        } catch (e) {
          console.error("[dispatch_v2_replies] pdf job number read failed:", e);
        }
      }

      const delivery = readDeliveryDate(row.body, row.received_at);
      const placed = result.state !== "unmatched";
      const inserted = await store.insertEmail({
        org_id: orgId,
        business_event_id: row.business_event_id,
        sequence_number: row.sequence_number,
        provider_message_id: row.provider_message_id,
        conversation_id: row.conversation_id,
        received_at: row.received_at,
        from_email: row.from_email ?? "",
        subject: row.subject,
        snippet: row.body.replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS),
        supplier_key: sender.supplier_key,
        supplier_name: sender.supplier_name,
        sender_via: sender.via,
        // Option B (12 Nov 2026): accounts and marketing mail from an order
        // desk's domain never counts in the tray.
        order_desk: sender.order_desk &&
          !looksLikeAccountsMail(row.from_email, row.subject),
        job_numbers: jobNumbersIn(row.subject, row.body),
        supplier_refs: supplierRefsIn(row.subject, row.body),
        delivery_date: delivery?.date ?? null,
        delivery_read: delivery ? { ...delivery } : null,
        state: result.state,
        rung: result.rung,
        match_reason: result.reason,
        job_id: result.state !== "unmatched" ? result.job_id : null,
        order_id: result.state !== "unmatched" ? result.order_id : null,
        candidates: result.state === "matched" ? [] : result.candidates,
        rejected_order_ids: [],
        decision: null,
        decided_at: null,
        decided_by: null,
        decided_by_email: null,
        matched_at: placed ? now : null,
      });
      if (!inserted) {
        counts.already_stored++;
        continue;
      }
      counts.stored++;
      counts[result.state]++;
      if (result.state !== "matched") continue;
      const email = inserted;
      const order = result.order_id
        ? orderById.get(result.order_id) ?? null
        : null;

      // (The 5 Nov step that recorded an Outlook order here, once the
      // supplier replied, is gone: section 3g records it when it is sent.)

      // Tweak 2 piece 3 (contract section 3f.3): the supplier's own numbers
      // in it are remembered against its order, or against the job alone
      // when it has no order, so a later email quoting them matches.
      if (email.job_id) {
        counts.refs_linked += (await linkRefs(
          ctx,
          email,
          {
            order_id: order?.order_id ?? null,
            job_id: email.job_id,
            supplier_name: order?.supplier_name ?? null,
            job_number: jobsById.get(email.job_id)?.job_number ?? null,
          },
          "certain_match",
          null,
          refLinks,
        )).length;
      }
      if (await suggestFor(ctx, email, order, now)) counts.suggestions++;
    }
  }

  const next = settled.length > 0
    ? settled[settled.length - 1].sequence_number
    : cursor;
  await store.saveScanState({
    cursor_sequence: next,
    last_scan_at: now,
    last_result: {
      ...counts,
      orders_wired: ordersWired,
      approved_wired: approvedRead.available,
    },
  });
  return {
    ok: true,
    cursor_sequence: next,
    ...counts,
    orders_wired: ordersWired,
    approved_wired: approvedRead.available,
  };
}

// ── The reads ─────────────────────────────────────────────────────────────

/** GET ?action=dispatch_v2_replies&job_id=... */
export async function listJobReplies(
  params: URLSearchParams,
  ctx: DispatchV2RepliesContext,
) {
  const jobId = uuidParam(params.get("job_id"), "job_id")!;
  const job = await loadJob(ctx, jobId);
  const now = nowIso(ctx);
  const rows = await ctx.store.emailsForJob(ctx.orgId, jobId, 100);
  const emails = await projectEmails(ctx, rows);
  const suggestions = (await ctx.store.suggestionsForJob(ctx.orgId, jobId))
    .sort((a, b) =>
      Number(b.state === "open") - Number(a.state === "open") ||
      b.created_at.localeCompare(a.created_at)
    )
    .map(projectSuggestion);
  const ordersRead = await ctx.sources.listOrders(ctx.orgId, {
    sentSince: new Date(Date.parse(now) - ORDER_WINDOW_DAYS * 86_400_000)
      .toISOString(),
    jobIds: [jobId],
  });
  const scan = await ctx.store.getScanState();
  return {
    ok: true,
    job_id: job.job_id,
    job_number: job.job_number,
    emails,
    suggestions,
    orders: ordersRead.rows
      .filter((o) => o.job_id === jobId)
      .map((o) => ({
        order_id: o.order_id,
        supplier_name: o.supplier_name,
        status: o.status,
        sent_at: o.sent_at,
        confirmed_delivery_date: o.confirmed_delivery_date,
      })),
    orders_wired: ordersRead.available,
    scan: {
      enabled: await ctx.store.flagEnabled(),
      last_scan_at: scan.last_scan_at,
    },
  };
}

/** GET ?action=dispatch_v2_replies_unmatched[&include_other=1][&limit=100] */
export async function listUnmatchedReplies(
  params: URLSearchParams,
  ctx: DispatchV2RepliesContext,
) {
  const includeOther = ["1", "true", "yes"].includes(
    String(params.get("include_other") ?? "").toLowerCase(),
  );
  const limit = intParam(params.get("limit"), 100, 1, 200);
  const { rows, counts } = await ctx.store.tray(ctx.orgId, {
    includeOther,
    limit,
  });
  return {
    ok: true,
    include_other: includeOther,
    emails: await projectEmails(ctx, rows),
    counts,
  };
}

// ── The presses ───────────────────────────────────────────────────────────

/** POST {email_id, job_id, order_id?}: this email is for that job (order). */
export async function assignReply(body: any, ctx: DispatchV2RepliesContext) {
  const operator = await resolveOperator(body, ctx);
  const email = await loadEmail(ctx, body);
  const jobId = uuidParam(body?.job_id, "job_id")!;
  const orderId = uuidParam(body?.order_id, "order_id", false);
  const job = await loadJob(ctx, jobId);
  // Section 3g: one of our own sent order emails (one Dispatch could not
  // place) is put on the job only, never on an order. Tied to an order it
  // would read as the supplier's reply and move the box.
  const ourOwn = email.sender_via === OUR_SENT_ORDER_VIA;
  const order = orderId && !ourOwn
    ? await orderOnJob(ctx, orderId, jobId)
    : null;
  const now = nowIso(ctx);
  const updated = await ctx.store.updateEmail(
    ctx.orgId,
    email.id,
    email.state,
    {
      state: "matched",
      rung: "manual",
      match_reason: "Picked by hand",
      job_id: jobId,
      order_id: order?.order_id ?? null,
      candidates: [],
      matched_at: now,
      ...decided(operator, "assigned", now),
      // Put on the job from the tray: read there, so it is dismissed.
      ...dismissedBy(operator, "tray", now),
    },
  );
  if (!updated) {
    refuse(409, "email_changed", "Someone else changed this email first");
  }
  // Tweak 2 piece 3: with no order picked, the numbers are remembered
  // against the job alone.
  const linked = await linkRefs(ctx, updated, {
    order_id: order?.order_id ?? null,
    job_id: jobId,
    supplier_name: order?.supplier_name ?? null,
    job_number: job.job_number,
  }, "assigned", operator);
  const suggestion = ourOwn ? null : await suggestFor(ctx, updated, order, now);
  await ctx.store.logJobEvent(
    jobId,
    operator.userId,
    "dispatch_v2_reply_assigned",
    {
      email_id: updated.id,
      order_id: order?.order_id ?? null,
      supplier: order?.supplier_name ?? updated.supplier_name,
      subject: updated.subject,
      supplier_refs_linked: linked,
      operator_email: operator.email,
      via: ctx.via,
    },
  );
  return {
    ok: true,
    email: await projectOne(ctx, updated),
    job_number: job.job_number,
    supplier_refs_linked: linked,
    suggestion: suggestion ? projectSuggestion(suggestion) : null,
  };
}

/** POST {email_id}: yes, the best guess is right. Links the supplier's own
 * numbers in the email to the order, so the next email quoting one matches by
 * itself. */
export async function confirmGuess(body: any, ctx: DispatchV2RepliesContext) {
  const operator = await resolveOperator(body, ctx);
  const email = await loadEmail(ctx, body);
  if (
    email.state !== "needs_confirmation" || !email.order_id || !email.job_id
  ) {
    refuse(
      409,
      "not_a_best_guess",
      "This email is not waiting on a best guess",
      {
        state: email.state,
      },
    );
  }
  const order = await orderOnJob(ctx, email.order_id, email.job_id);
  const now = nowIso(ctx);
  const updated = await ctx.store.updateEmail(
    ctx.orgId,
    email.id,
    "needs_confirmation",
    {
      state: "matched",
      candidates: [],
      matched_at: now,
      ...decided(operator, "confirmed", now),
      ...dismissedBy(operator, "tray", now),
    },
  );
  if (!updated) {
    refuse(409, "email_changed", "Someone else changed this email first");
  }
  const linked = await linkRefs(
    ctx,
    updated,
    order,
    "confirmed_guess",
    operator,
  );
  const suggestion = await suggestFor(ctx, updated, order, now);
  await ctx.store.logJobEvent(
    order.job_id,
    operator.userId,
    "dispatch_v2_reply_guess_confirmed",
    {
      email_id: updated.id,
      order_id: order.order_id,
      supplier: order.supplier_name,
      subject: updated.subject,
      supplier_refs_linked: linked,
      operator_email: operator.email,
      via: ctx.via,
    },
  );
  return {
    ok: true,
    email: await projectOne(ctx, updated),
    supplier_refs_linked: linked,
    suggestion: suggestion ? projectSuggestion(suggestion) : null,
  };
}

/** POST {email_id}: no, the best guess is wrong. The email goes to the
 * Unmatched tray, and that order is never guessed for it again. */
export async function rejectGuess(body: any, ctx: DispatchV2RepliesContext) {
  const operator = await resolveOperator(body, ctx);
  const email = await loadEmail(ctx, body);
  if (email.state !== "needs_confirmation" || !email.order_id) {
    refuse(
      409,
      "not_a_best_guess",
      "This email is not waiting on a best guess",
      {
        state: email.state,
      },
    );
  }
  const updated = await ctx.store.updateEmail(
    ctx.orgId,
    email.id,
    "needs_confirmation",
    turnDownPatch(email, operator, nowIso(ctx)),
  );
  if (!updated) {
    refuse(409, "email_changed", "Someone else changed this email first");
  }
  return { ok: true, email: await projectOne(ctx, updated) };
}

// A best guess turned down: back to unmatched, and its order remembered as
// wrong so the scan never guesses it again. Shared by Not this one and Clear all.
function turnDownPatch(email: EmailRow, operator: Operator, now: string) {
  const rejected = [
    ...new Set([
      ...(email.rejected_order_ids ?? []),
      ...(email.order_id ? [email.order_id] : []),
    ]),
  ];
  return {
    state: "unmatched" as const,
    rung: null,
    match_reason: "Best guess turned down",
    job_id: null,
    order_id: null,
    matched_at: null,
    rejected_order_ids: rejected,
    candidates: (email.candidates ?? []).filter((c: any) =>
      !rejected.includes(c?.order_id)
    ),
    ...decided(operator, "rejected", now),
  };
}

/** POST {email_id}: take an unmatched email out of the tray (marketing,
 * statements). The email itself stays in the capture record. */
export async function hideReply(body: any, ctx: DispatchV2RepliesContext) {
  const operator = await resolveOperator(body, ctx);
  const email = await loadEmail(ctx, body);
  if (email.state !== "unmatched") {
    refuse(409, "not_unmatched", "Only an unmatched email can be hidden", {
      state: email.state,
    });
  }
  const now = nowIso(ctx);
  const updated = await ctx.store.updateEmail(
    ctx.orgId,
    email.id,
    "unmatched",
    {
      state: "hidden",
      ...decided(operator, "hidden", now),
    },
  );
  if (!updated) {
    refuse(409, "email_changed", "Someone else changed this email first");
  }
  return { ok: true, email: await projectOne(ctx, updated) };
}

/** POST {email_ids: [...]}: Clear all (Shaun, 12 Nov 2026). Takes every
 * listed email out of the tray in one press. A best guess is turned down
 * first, exactly as Not this one, then each is hidden, exactly as Hide. The
 * screen names the emails it shows, so one that arrives after the list was
 * read stays in the tray. One already decided elsewhere is skipped, never an
 * error. Emails stay in the capture record; nothing is sent. */
export async function clearTray(body: any, ctx: DispatchV2RepliesContext) {
  const operator = await resolveOperator(body, ctx);
  const raw = Array.isArray(body?.email_ids) ? body.email_ids : null;
  if (!raw || raw.length === 0) {
    refuse(400, "invalid_request", "email_ids is required");
  }
  if (raw.length > CLEAR_MAX) {
    refuse(400, "invalid_request", `At most ${CLEAR_MAX} emails at once`);
  }
  const ids: string[] = [
    ...new Set<string>(raw.map((v: unknown) => uuidParam(v, "email_ids")!)),
  ];
  let cleared = 0;
  let skipped = 0;
  for (const id of ids) {
    const email = await ctx.store.getEmail(ctx.orgId, id);
    if (
      !email ||
      (email.state !== "unmatched" && email.state !== "needs_confirmation")
    ) {
      skipped++;
      continue;
    }
    const now = nowIso(ctx);
    if (email.state === "needs_confirmation") {
      const down = await ctx.store.updateEmail(
        ctx.orgId,
        id,
        "needs_confirmation",
        turnDownPatch(email, operator, now),
      );
      if (!down) {
        skipped++;
        continue;
      }
    }
    const hidden = await ctx.store.updateEmail(ctx.orgId, id, "unmatched", {
      state: "hidden",
      ...decided(operator, "hidden", now),
    });
    if (hidden) cleared++;
    else skipped++;
  }
  return { ok: true, cleared, skipped };
}

// The tray reads at most 200 emails, so one Clear all names at most that.
const CLEAR_MAX = 200;

async function loadOpenSuggestion(ctx: DispatchV2RepliesContext, body: any) {
  const id = uuidParam(body?.suggestion_id, "suggestion_id")!;
  const s = await ctx.store.getSuggestion(ctx.orgId, id);
  if (!s) refuse(404, "suggestion_not_found", "No such suggestion");
  if (s.state !== "open") {
    refuse(
      409,
      "suggestion_not_open",
      `This suggestion is already ${s.state}`,
      {
        state: s.state,
      },
    );
  }
  return s;
}

/** POST {suggestion_id, order_id?}: Accept. Sets the order's confirmed
 * delivery date. Never the job's stage or status: the answer carries
 * stage_move_offer for the screen to ASK about (update_job_status).
 *
 * The payment step (contract section 3c, rule 8): that offer moves the whole
 * job and texts the fencing or patio manager, so it is withheld while any
 * pay-first box on the job is unpaid (stage_move_held reason "unpaid"), or
 * while that cannot be read (reason "payment_unknown"). The answer also
 * carries payment_hold and the accepted box's payment (box_payment). */
export async function acceptSuggestion(
  body: any,
  ctx: DispatchV2RepliesContext,
) {
  const operator = await resolveOperator(body, ctx);
  const s = await loadOpenSuggestion(ctx, body);
  const picked = uuidParam(body?.order_id, "order_id", false);
  if (s.order_id && picked && picked !== s.order_id) {
    refuse(409, "order_mismatch", "This suggestion is for a different order", {
      order_id: s.order_id,
    });
  }
  const orderId = s.order_id ?? picked;
  if (!orderId) {
    refuse(400, "order_required", "Pick which order this delivery date is for");
  }
  const order = await orderOnJob(ctx, orderId, s.job_id);
  const now = nowIso(ctx);
  const write = await ctx.sources.setConfirmedDeliveryDate({
    orgId: ctx.orgId,
    order,
    date: s.delivery_date,
    now,
    suggestionId: s.id,
    operator,
  });
  if (!write.ok) refuse(write.status, write.code, write.message);
  const updated = await ctx.store.updateSuggestion(ctx.orgId, s.id, "open", {
    state: "accepted",
    order_id: order.order_id,
    accepted_order_id: order.order_id,
    acted_at: now,
    acted_by: operator.userId,
    acted_by_email: operator.email,
    updated_at: now,
  });
  if (!updated) {
    refuse(
      409,
      "suggestion_changed",
      "Someone else acted on this suggestion first",
      {
        confirmed_delivery_date: s.delivery_date,
      },
    );
  }
  await ctx.store.supersedeOpenForOrder(ctx.orgId, order.order_id, s.id, now);
  const [job] = await ctx.store.jobsByIds(ctx.orgId, [s.job_id]);
  const payment = ctx.sources.paymentHold
    ? await ctx.sources.paymentHold({
      orgId: ctx.orgId,
      jobId: s.job_id,
      supplierId: order.supplier_id,
      now,
    })
    : null;
  let offer = stageMoveOffer(job ?? null);
  let held: { reason: "unpaid" | "payment_unknown"; suppliers: string[] } |
    null = null;
  if (offer && payment && payment.hold !== false) {
    held = payment.hold === true
      ? { reason: "unpaid", suppliers: payment.suppliers }
      : { reason: "payment_unknown", suppliers: [] };
    offer = null;
  }
  // Items 17 and 5: accepting the reply's date dismisses the reply.
  const replyDismissed = await dismissedWithSuggestion(ctx, s.email_id, operator, now);
  await ctx.store.logJobEvent(
    s.job_id,
    operator.userId,
    "dispatch_v2_delivery_accepted",
    {
      suggestion_id: s.id,
      email_id: s.email_id,
      order_id: order.order_id,
      supplier: order.supplier_name,
      delivery_date: s.delivery_date,
      previous_confirmed_delivery_date: order.confirmed_delivery_date,
      reply_dismissed: replyDismissed,
      operator_email: operator.email,
      via: ctx.via,
    },
  );
  // The order is confirmed (Tweak 1, contract section 3e): the crew pickup
  // line and the supplier's documents, once per order. Never undoes Accept.
  let orderConfirmed: unknown = null;
  if (ctx.sources.orderConfirmed) {
    try {
      orderConfirmed = await ctx.sources.orderConfirmed({
        orgId: ctx.orgId,
        jobId: s.job_id,
        supplierId: order.supplier_id,
        orderId: order.order_id,
        emailId: s.email_id ?? null,
        operator,
      });
    } catch (e) {
      console.error("[dispatch_v2_replies] order confirmed failed:", e);
      orderConfirmed = null;
    }
  }
  return {
    ok: true,
    suggestion: projectSuggestion(updated),
    order: {
      order_id: order.order_id,
      supplier_name: order.supplier_name,
      confirmed_delivery_date: write.confirmed_delivery_date,
      previous_confirmed_delivery_date: order.confirmed_delivery_date,
    },
    job_status_changed: false,
    stage_move_offer: offer
      ? { ...offer, job_id: s.job_id, action: "update_job_status" }
      : null,
    // Why the offer was withheld (rule 8); null when it was not.
    stage_move_held: held,
    // True while any pay-first box on the job is unpaid; null when unknown.
    payment_hold: payment ? payment.hold : null,
    // The accepted box's payment object (dispatch_v2_payment.ts).
    box_payment: payment ? payment.box_payment : null,
    // The crew pickup line and the documents saved (contract section 3e);
    // null when not run.
    order_confirmed: orderConfirmed,
    // True when this press dismissed the reply (items 17 and 5).
    reply_dismissed: replyDismissed,
  };
}

/** POST {suggestion_id}: Dismiss. The suggestion is hidden; nothing else. */
export async function dismissSuggestion(
  body: any,
  ctx: DispatchV2RepliesContext,
) {
  const operator = await resolveOperator(body, ctx);
  const s = await loadOpenSuggestion(ctx, body);
  const now = nowIso(ctx);
  const updated = await ctx.store.updateSuggestion(ctx.orgId, s.id, "open", {
    state: "dismissed",
    acted_at: now,
    acted_by: operator.userId,
    acted_by_email: operator.email,
    updated_at: now,
  });
  if (!updated) {
    refuse(
      409,
      "suggestion_changed",
      "Someone else acted on this suggestion first",
    );
  }
  // Items 17 and 5: dismissing the reply's date dismisses the reply too.
  const replyDismissed = await dismissedWithSuggestion(ctx, s.email_id, operator, now);
  await ctx.store.logJobEvent(
    s.job_id,
    operator.userId,
    "dispatch_v2_delivery_dismissed",
    {
      suggestion_id: s.id,
      email_id: s.email_id,
      order_id: s.order_id,
      supplier: s.supplier_name,
      delivery_date: s.delivery_date,
      reply_dismissed: replyDismissed,
      operator_email: operator.email,
      via: ctx.via,
    },
  );
  return {
    ok: true,
    suggestion: projectSuggestion(updated),
    reply_dismissed: replyDismissed,
  };
}

// One Dismiss press names at most this many replies ("Dismiss all" on a job).
const DISMISS_MAX = 50;

/** POST {email_id} or {email_ids: [...]}: Dismiss (items 17 and 5, Shaun 18
 * Nov 2026). Each reply must be matched to a job. A reply already dismissed
 * is left as it was and listed in already_dismissed. Stamps who and when, and writes one
 * job_events row per job. Nothing else changes: no box, no date, no stage. */
export async function dismissReplies(
  body: any,
  ctx: DispatchV2RepliesContext,
) {
  const operator = await resolveOperator(body, ctx);
  const raw: unknown[] = Array.isArray(body?.email_ids)
    ? body.email_ids
    : body?.email_id !== undefined && body?.email_id !== null
    ? [body.email_id]
    : [];
  if (!raw.length) {
    refuse(400, "invalid_request", "email_id or email_ids is required");
  }
  if (raw.length > DISMISS_MAX) {
    refuse(
      400,
      "invalid_request",
      `At most ${DISMISS_MAX} emails can be dismissed at once`,
    );
  }
  const ids = [...new Set(raw.map((v) => uuidParam(v, "email_ids")!))];
  const rows = await Promise.all(
    ids.map((id) => ctx.store.getEmail(ctx.orgId, id)),
  );
  const missing = ids.filter((_, i) => !rows[i]);
  if (missing.length) {
    refuse(404, "email_not_found", "No such email", { email_ids: missing });
  }
  const offJob = rows.filter((r) => r!.state !== "matched" || !r!.job_id)
    .map((r) => r!.id);
  if (offJob.length) {
    refuse(
      409,
      "not_on_a_job",
      "Only a supplier reply on a job can be dismissed",
      { email_ids: offJob },
    );
  }
  const now = nowIso(ctx);
  const changed = await ctx.store.markDismissed(
    ctx.orgId,
    ids,
    dismissedBy(operator, "button", now),
  );
  const byJob = new Map<string, EmailRow[]>();
  for (const r of changed) {
    const list = byJob.get(r.job_id!) ?? [];
    list.push(r);
    byJob.set(r.job_id!, list);
  }
  for (const [jobId, list] of byJob) {
    await ctx.store.logJobEvent(
      jobId,
      operator.userId,
      "dispatch_v2_reply_dismissed",
      {
        email_ids: list.map((r) => r.id),
        suppliers: [
          ...new Set(list.map((r) => r.supplier_name || "a supplier")),
        ],
        subjects: list.map((r) => r.subject),
        operator_email: operator.email,
        via: ctx.via,
      },
    );
  }
  const changedIds = new Set(changed.map((r) => r.id));
  return {
    ok: true,
    dismissed: await projectEmails(ctx, changed),
    already_dismissed: ids.filter((id) => !changedIds.has(id)),
  };
}

// ── The router's one entry ────────────────────────────────────────────────

export async function runDispatchV2RepliesAction(
  action: string,
  params: URLSearchParams,
  body: any,
  ctx: DispatchV2RepliesContext,
) {
  try {
    switch (action) {
      case "dispatch_v2_replies":
        return await listJobReplies(params, ctx);
      case "dispatch_v2_replies_unmatched":
        return await listUnmatchedReplies(params, ctx);
      case "dispatch_v2_replies_assign":
        return await assignReply(body, ctx);
      case "dispatch_v2_replies_confirm_guess":
        return await confirmGuess(body, ctx);
      case "dispatch_v2_replies_reject_guess":
        return await rejectGuess(body, ctx);
      case "dispatch_v2_replies_hide":
        return await hideReply(body, ctx);
      case "dispatch_v2_replies_clear":
        return await clearTray(body, ctx);
      case "dispatch_v2_suggestion_accept":
        return await acceptSuggestion(body, ctx);
      case "dispatch_v2_suggestion_dismiss":
        return await dismissSuggestion(body, ctx);
      case "dispatch_v2_replies_dismiss":
        return await dismissReplies(body, ctx);
      case DISPATCH_V2_REPLIES_SCAN_ACTION:
        return await scanDispatchV2Replies(body, ctx);
      default:
        refuse(400, "unknown_action", `Unknown action ${action}`);
    }
  } catch (e) {
    if (e instanceof RepliesStoreError || e instanceof SourceReadError) {
      console.error("[dispatch_v2_replies]", e.message, e.detail);
      refuse(500, "replies_read_failed", e.message);
    }
    throw e;
  }
}

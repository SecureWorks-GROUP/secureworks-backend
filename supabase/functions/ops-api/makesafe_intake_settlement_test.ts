// deno-lint-ignore-file no-import-prefix no-explicit-any require-await

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  ensureIntakeWorkOrderEvidence,
  settleApprovedIntakeDraft,
  SOURCE_PERSIST_RECOVERY_NOTIFICATION_SUPPRESSION,
} from "./makesafe_intake_settlement.ts";
import { notifyDeterministicPhysicalJob } from "./makesafe_hugo_notification.ts";
import {
  auditClient,
  MAKESAFE_TEXT_RECIPIENT,
  REPAIR_TEXT_RECIPIENT,
} from "./makesafe_hugo_notification_test_fakes.ts";

const noIdentityRefresh = async () => null;

function client(existing: any[] = [], insertError: any = null) {
  const inserts: any[] = [];
  let nextId = 1;
  const query: any = {
    select() {
      return query;
    },
    in() {
      return query;
    },
    eq() {
      return query;
    },
    is() {
      return query;
    },
    limit() {
      return Promise.resolve({ data: existing, error: null });
    },
    // The job read behind the builder-order visibility rule: not restoration.
    maybeSingle() {
      return Promise.resolve({
        data: { id: "job-2", type: "makesafe", metadata: {} },
        error: null,
      });
    },
    then(resolve: (value: any) => unknown) {
      return resolve({ data: existing, error: null });
    },
  };
  return {
    inserts,
    client: {
      from() {
        return {
          select() {
            return query;
          },
          insert(row: any) {
            inserts.push(row);
            const inserted = { id: `doc-${nextId++}`, ...row };
            return {
              select() {
                return {
                  single() {
                    if (insertError) {
                      return Promise.resolve({
                        data: null,
                        error: insertError,
                      });
                    }
                    existing.push(inserted);
                    return Promise.resolve({ data: inserted, error: null });
                  },
                };
              },
            };
          },
        };
      },
    },
  };
}

Deno.test("work-order evidence continuation fans every source PDF to every minted job idempotently", async () => {
  const db = client([
    {
      job_id: "job-1",
      storage_url: "storage/work-order.pdf",
      pdf_url: "storage/work-order.pdf",
    },
  ]);
  await ensureIntakeWorkOrderEvidence(
    db.client,
    ["job-1", "job-2", "job-2"],
    [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    {},
    { refreshIdentity: noIdentityRefresh as any },
  );

  assertEquals(db.inserts, [{
    job_id: "job-2",
    type: "work_order",
    file_name: "work-order.pdf",
    storage_url: "storage/work-order.pdf",
    pdf_url: "storage/work-order.pdf",
    visible_to_trades: true,
  }]);
});

Deno.test("work-order evidence continuation remains retryable after an insert failure", async () => {
  const db = client([], { message: "storage write failed" });
  await assertRejects(
    () =>
      ensureIntakeWorkOrderEvidence(
        db.client,
        ["job-1"],
        [{ pdf_url: "storage/work-order.pdf" }],
        {},
      ),
    Error,
    "work-order evidence attach failed",
  );
});

Deno.test("work-order evidence continuation adopts a concurrent insert winner", async () => {
  const winner = {
    id: "doc-winner",
    job_id: "job-1",
    type: "work_order",
    file_name: "work-order.pdf",
    storage_url: "storage/work-order.pdf",
    pdf_url: "storage/work-order.pdf",
  };
  let refreshes = 0;
  const makeRead = (initial: boolean) => {
    const query: any = {
      select() {
        return query;
      },
      in() {
        return query;
      },
      eq() {
        return query;
      },
      is() {
        return query;
      },
      limit() {
        return Promise.resolve({ data: [winner], error: null });
      },
      then(resolve: (value: any) => unknown) {
        return resolve({ data: initial ? [] : [winner], error: null });
      },
    };
    return query;
  };
  let reads = 0;
  const raceClient = {
    from(table: string) {
      assertEquals(table, "job_documents");
      return {
        select() {
          reads += 1;
          return makeRead(reads === 1);
        },
        insert() {
          return {
            select() {
              return {
                single() {
                  return Promise.resolve({
                    data: null,
                    error: {
                      code: "23505",
                      message:
                        'duplicate key value violates unique constraint "ux_job_documents_makesafe_attach_key"',
                    },
                  });
                },
              };
            },
          };
        },
      };
    },
  };

  await ensureIntakeWorkOrderEvidence(
    raceClient,
    ["job-1"],
    [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    {},
    {
      refreshIdentity: async () => {
        refreshes += 1;
        return null;
      },
    },
  );

  assertEquals(refreshes, 1);
});

Deno.test("settlement repairs legacy evidence but only explicit mint authority can notify", async () => {
  const notifications: string[] = [];
  const mintRows: any[] = [];
  const db = client([]);
  const settlementClient: any = db.client;
  const originalFrom = settlementClient.from;
  settlementClient.from = (table: string) => {
    if (table === "makesafe_intake_job_mints") {
      const query: any = {
        select() {
          return query;
        },
        eq() {
          return query;
        },
        order() {
          return Promise.resolve({ data: mintRows, error: null });
        },
      };
      return query;
    }
    return originalFrom(table);
  };

  const result = await settleApprovedIntakeDraft(settlementClient, {
    draftId: "draft-legacy",
    approvedJobId: "legacy-job",
    attachments: [{ pdf_url: "storage/work-order.pdf" }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    notify: async (input) => {
      notifications.push(input.jobId);
      return { accepted: true, reason: "accepted", auditId: "audit-1" };
    },
  });

  assertEquals(result.jobIds, ["legacy-job"]);
  assertEquals(result.notificationJobIds, []);
  assertEquals(notifications, []);
  assertEquals(db.inserts[0].job_id, "legacy-job");
});

Deno.test("an explicit no-send settlement records suppression without calling the notifier", async () => {
  const mint = {
    id: "mint-no-send",
    draft_id: "draft-no-send",
    mint_role: "primary",
    case_id: "case-no-send",
    source_post_ids: ["source-no-send"],
    job_id: "job-no-send",
    state: "minted",
    evidence_attached_at: "2026-08-04T00:00:00.000Z",
    board_observed_at: "2026-08-04T00:00:00.000Z",
    notification_accepted_at: null,
    last_error: null,
  };
  let notifications = 0;
  let boardProofs = 0;
  const settlementClient: any = {
    from(table: string) {
      if (table === "job_documents") {
        const query: any = {
          select() {
            return query;
          },
          in() {
            return query;
          },
          eq() {
            return query;
          },
          is() {
            return Promise.resolve({
              data: [{
                job_id: "job-no-send",
                storage_url: "fixture-object",
                pdf_url: null,
              }],
              error: null,
            });
          },
        };
        return query;
      }
      if (table === "makesafe_intake_cases") {
        const query: any = {
          select() {
            return query;
          },
          in() {
            return Promise.resolve({
              data: [{
                id: "case-no-send",
                state: "confirmed_live_job",
                job_id: "job-no-send",
                blocked_reasons: [],
              }],
              error: null,
            });
          },
        };
        return query;
      }
      if (table !== "makesafe_intake_job_mints") {
        throw new Error(`unexpected table ${table}`);
      }
      const query: any = {
        payload: null as any,
        select() {
          return query;
        },
        eq() {
          return query;
        },
        neq() {
          return query;
        },
        is() {
          return query;
        },
        order() {
          return Promise.resolve({ data: [mint], error: null });
        },
        update(payload: any) {
          query.payload = payload;
          return query;
        },
        maybeSingle() {
          Object.assign(mint, query.payload);
          return Promise.resolve({ data: { id: mint.id }, error: null });
        },
      };
      return query;
    },
  };

  const result = await settleApprovedIntakeDraft(settlementClient, {
    draftId: "draft-no-send",
    approvedJobId: "job-no-send",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "fixture-object",
    }],
    extraction: { deterministic_intake: true },
    notificationSuppressionReason:
      SOURCE_PERSIST_RECOVERY_NOTIFICATION_SUPPRESSION,
    verifyNotificationSuppression: async () => {
      boardProofs++;
      return true;
    },
    notify: async () => {
      notifications++;
      return { accepted: true, reason: "accepted", auditId: "must-not-exist" };
    },
  });

  assertEquals(notifications, 0);
  assertEquals(boardProofs, 1);
  assertEquals(result.notificationJobIds, ["job-no-send"]);
  assertEquals(result.notificationsAccepted, 0);
  assertEquals(mint.state, "settled");
  assertEquals(mint.notification_accepted_at, null);
  assertEquals(
    mint.last_error,
    `notification_suppressed:${SOURCE_PERSIST_RECOVERY_NOTIFICATION_SUPPRESSION}`,
  );

  Object.assign(mint, {
    state: "minted",
    notification_accepted_at: null,
    last_error: null,
  });
  await assertRejects(
    () =>
      settleApprovedIntakeDraft(settlementClient, {
        draftId: "draft-no-send",
        approvedJobId: "job-no-send",
        attachments: [{
          file_name: "work-order.pdf",
          storage_url: "fixture-object",
        }],
        extraction: { deterministic_intake: true },
        notificationSuppressionReason:
          SOURCE_PERSIST_RECOVERY_NOTIFICATION_SUPPRESSION,
        notify: async () => {
          notifications++;
          return {
            accepted: true,
            reason: "accepted",
            auditId: "must-not-exist",
          };
        },
      }),
    Error,
    "requires canonical board proof",
  );
  assertEquals(notifications, 0);
});

Deno.test("settlement refuses missing or unbound required mint roles", async () => {
  const mintRows: any[] = [{
    id: "mint-primary",
    draft_id: "draft-split",
    mint_role: "primary",
    case_id: "case-1",
    source_post_ids: ["post-1"],
    job_id: "job-1",
    state: "minted",
    evidence_attached_at: null,
    board_observed_at: null,
    notification_accepted_at: null,
  }];
  const settlementClient: any = {
    from(table: string) {
      if (table !== "makesafe_intake_job_mints") {
        throw new Error(`unexpected table ${table}`);
      }
      const query: any = {
        select() {
          return query;
        },
        eq() {
          return query;
        },
        order() {
          return Promise.resolve({ data: mintRows, error: null });
        },
      };
      return query;
    },
  };

  await assertRejects(
    () =>
      settleApprovedIntakeDraft(settlementClient, {
        draftId: "draft-split",
        approvedJobId: "job-1",
        attachments: [{ pdf_url: "storage/work-order.pdf" }],
        extraction: { deterministic_intake: true },
        requiredMintRoles: ["primary", "secondary_report"],
        notify: async () => ({
          accepted: true,
          reason: "accepted",
          auditId: "audit-1",
        }),
      }),
    Error,
    "lacks required mint authority: secondary_report",
  );

  mintRows.push({
    ...mintRows[0],
    id: "mint-secondary",
    mint_role: "secondary_report",
    job_id: null,
  });
  await assertRejects(
    () =>
      settleApprovedIntakeDraft(settlementClient, {
        draftId: "draft-split",
        approvedJobId: "job-1",
        attachments: [{ pdf_url: "storage/work-order.pdf" }],
        extraction: { deterministic_intake: true },
        requiredMintRoles: ["primary", "secondary_report"],
        notify: async () => ({
          accepted: true,
          reason: "accepted",
          auditId: "audit-1",
        }),
      }),
    Error,
    "unbound mint authority: secondary_report",
  );
});

Deno.test("a stale failed settlement cannot regress accepted authority", async () => {
  const pendingMint = {
    id: "mint-1",
    draft_id: "draft-1",
    mint_role: "primary",
    case_id: "case-1",
    source_post_ids: ["post-1"],
    job_id: "job-1",
    state: "minted",
    evidence_attached_at: null,
    board_observed_at: null,
    notification_accepted_at: null,
  };
  const settledMint = {
    ...pendingMint,
    state: "settled",
    notification_accepted_at: "2026-07-31T00:00:00.000Z",
  };
  let mintReads = 0;
  const evidence = client([]);
  const originalFrom: any = evidence.client.from;
  const settlementClient: any = evidence.client;
  settlementClient.from = (table: string) => {
    if (table !== "makesafe_intake_job_mints") return originalFrom(table);
    let updating = false;
    const query: any = {
      update() {
        updating = true;
        return query;
      },
      select() {
        return query;
      },
      eq() {
        return query;
      },
      neq() {
        return query;
      },
      is() {
        return query;
      },
      order() {
        mintReads++;
        return Promise.resolve({
          data: mintReads === 1 ? [pendingMint] : [settledMint],
          error: null,
        });
      },
      maybeSingle() {
        assertEquals(updating, true);
        return Promise.resolve({ data: null, error: null });
      },
    };
    return query;
  };

  const result = await settleApprovedIntakeDraft(settlementClient, {
    draftId: "draft-1",
    approvedJobId: "job-1",
    attachments: [{ pdf_url: "storage/work-order.pdf" }],
    extraction: { deterministic_intake: true },
    requiredMintRoles: ["primary"],
    refreshIdentity: noIdentityRefresh as any,
    notify: async () => ({
      accepted: false,
      reason: "stale transport failure",
      auditId: "audit-1",
    }),
  });

  assertEquals(result.notificationsAccepted, 1);
  assertEquals(mintReads, 2);
});

// ── Intake case → job binding at the shared settlement seam ─────────────────
//
// The deterministic runtime binds `makesafe_intake_cases.job_id` only on the
// runs it advances itself. Every draft a HUMAN approves from the review queue —
// which since the 2026-08-28 supervised-repair ruling is every repair-family
// draft — reaches its job through `settleApprovedIntakeDraft` instead, and a
// case left unbound is a caseless card that `prepare_ses_docket_revision`
// refuses with `spine_missing_source` / `spine_missing_lineage`.

function caseBindingClient(input: {
  mints: any[];
  cases: any[];
  jobs: any[];
  draftMissingFields?: string[];
  /** Models a CHECK/unique refusal on the case-bind UPDATE. */
  caseUpdateError?: any;
  /** Models a PostgREST fault on the case-bind READ. */
  caseReadError?: any;
  /** Models a PostgREST refusal of the durable failure marker INSERT. */
  jobEventError?: any;
}) {
  const updates: any[] = [];
  const jobEvents: any[] = [];
  return {
    updates,
    jobEvents,
    client: {
      from(table: string) {
        if (table === "makesafe_intake_job_mints") {
          let payload: any = null;
          const query: any = {
            select: () => query,
            eq: () => query,
            neq: () => query,
            is: () => query,
            update(next: any) {
              payload = next;
              return query;
            },
            maybeSingle() {
              Object.assign(input.mints[0], payload);
              return Promise.resolve({
                data: { id: input.mints[0].id },
                error: null,
              });
            },
            order: () => Promise.resolve({ data: input.mints, error: null }),
          };
          return query;
        }
        if (table === "job_documents") {
          const query: any = {
            select: () => query,
            in: () => query,
            eq: () => query,
            is: () =>
              Promise.resolve({
                data: input.mints.map((mint: any) => ({
                  job_id: mint.job_id,
                  storage_url: "storage/work-order.pdf",
                  pdf_url: "storage/work-order.pdf",
                })),
                error: null,
              }),
          };
          return query;
        }
        if (table === "jobs") {
          const query: any = {
            select: () => query,
            in: () => Promise.resolve({ data: input.jobs, error: null }),
          };
          return query;
        }
        if (table === "makesafe_intake_drafts") {
          const query: any = {
            select: () => query,
            eq: () => query,
            maybeSingle: () =>
              Promise.resolve({
                data: { missing_fields: input.draftMissingFields || [] },
                error: null,
              }),
          };
          return query;
        }
        if (table === "job_events") {
          return {
            insert(row: any) {
              jobEvents.push(row);
              // PostgREST RETURNS errors; it does not throw.
              return Promise.resolve({
                data: input.jobEventError ? null : [row],
                error: input.jobEventError || null,
              });
            },
          } as any;
        }
        if (table === "makesafe_intake_cases") {
          let payload: any = null;
          let targetId: string | null = null;
          let requireUnbound = false;
          const query: any = {
            select: () => query,
            in: () =>
              Promise.resolve({
                data: input.caseReadError ? null : input.cases,
                error: input.caseReadError || null,
              }),
            update(next: any) {
              payload = next;
              return query;
            },
            eq(_column: string, value: string) {
              targetId = value;
              return query;
            },
            is() {
              requireUnbound = true;
              return query;
            },
            maybeSingle() {
              const row = input.cases.find((c: any) => c.id === targetId);
              if (!row || (requireUnbound && row.job_id)) {
                return Promise.resolve({ data: null, error: null });
              }
              if (input.caseUpdateError) {
                return Promise.resolve({
                  data: null,
                  error: input.caseUpdateError,
                });
              }
              Object.assign(row, payload);
              updates.push({ id: targetId, ...payload });
              return Promise.resolve({ data: { id: targetId }, error: null });
            },
          };
          return query;
        }
        throw new Error(`unexpected table ${table}`);
      },
    },
  };
}

function repairMint(overrides: Record<string, unknown> = {}) {
  return {
    id: "mint-repair",
    draft_id: "draft-repair",
    mint_role: "primary",
    case_id: "case-repair",
    source_post_ids: ["post-repair"],
    job_id: "job-repair",
    state: "minted",
    evidence_attached_at: null,
    board_observed_at: null,
    notification_accepted_at: null,
    ...overrides,
  };
}

const settleRepair = (
  client: any,
  approval: { actor?: string; provenance?: "deterministic" | "human" } = {},
) =>
  settleApprovedIntakeDraft(client, {
    draftId: "draft-repair",
    approvedJobId: "job-repair",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    ...(approval.actor ? { caseBindingActor: approval.actor } : {}),
    ...(approval.provenance
      ? { caseBindingProvenance: approval.provenance }
      : {}),
    notify: async () => ({
      accepted: true,
      reason: "accepted",
      auditId: "audit-repair",
    }),
  });

Deno.test("a parked repair draft approved by a human leaves its intake case bound to the minted job", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates.length, 1);
  assertEquals(db.updates[0].job_id, "job-repair");
  // exception -> confirmed_live_job is the one promotion direction the census
  // invariants and the case transition table both allow.
  assertEquals(db.updates[0].state, "confirmed_live_job");
  assertEquals(db.updates[0].reason_code, null);
});

// The REAL parked shape: `makesafe_intake_cases_exception_shape_check` forces
// `cardinality(blocked_reasons) = 0` on an unbound case, so a parked row can
// never carry them however blocked its plan was. The coordinate that survives
// the park is the draft's `missing_fields`, which the deterministic runtime
// writes from `plan.blockedReasons` — losing it would silently promote a
// blocked_live_job plan to confirmed and drop the card off the gap-fill queue
// and the intake exception desk.
Deno.test("a parked blocked_live_job plan binds as blocked, with its reasons recovered from the draft", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
    draftMissingFields: ["missing:portal_evidence", "missing:report_pdf"],
  });

  await settleRepair(db.client);

  assertEquals(db.updates.length, 1);
  assertEquals(db.updates[0].job_id, "job-repair");
  assertEquals(db.updates[0].state, "blocked_live_job");
  assertEquals(db.updates[0].blocked_reasons, [
    "missing:portal_evidence",
    "missing:report_pdf",
  ]);
  assertEquals(db.updates[0].reason_code, null);
});

Deno.test("draft field names the case CHECK would reject never reach the blocked set", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
    draftMissingFields: ["Missing Portal Evidence", "  "],
  });

  await settleRepair(db.client);

  assertEquals(db.updates.length, 1);
  assertEquals(db.updates[0].state, "confirmed_live_job");
  assertEquals(db.updates[0].blocked_reasons, []);
});

Deno.test("a Captain approval is attributed to the human in the case-event ledger", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client, {
    actor: "captain@secureworkswa.com.au",
    provenance: "human",
  });

  assertEquals(db.updates.length, 1);
  assertEquals(db.updates[0].last_decision_provenance, "human");
  assertEquals(
    db.updates[0].last_decision_actor,
    "captain@secureworkswa.com.au",
  );
});

Deno.test("settlement never re-points an already bound intake case", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "confirmed_live_job",
      job_id: "job-earlier",
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
});

Deno.test("a restoration job is left unbound: the case-write trigger admits make-safe and repair only", async () => {
  // `enforce_makesafe_intake_case_write` RAISES for any other job type, so
  // attempting the link would fail the whole settlement for that family.
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "insurance" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
});

// A repair draft can now wait days in the review queue for its human tick, and
// the case can move to a different reason-coded exception in that window. This
// binding was written only for the `awaiting_job_creation` park; promoting any
// other reason clears an exception nobody resolved, and a `cancellation` case
// gaining a job_id RAISES `makesafe_intake_cases_cancellation_no_job_check`
// AFTER the job has already minted, which every re-approval then reproduces.
Deno.test("a case that became a cancellation while the draft waited is skipped, not promoted", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "cancellation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
});

Deno.test("a case carrying any other exception reason keeps that reason", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "ambiguous_scope",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
});

// Ordering, pinned rather than incidental. The case bind runs LAST because it is
// the least critical step and is idempotent on retry, while the post-board
// notification is never retried once the case carries its job. A case that
// cannot legally go live — two clusters on one `wo_po_identity_key`, refused by
// `uq_makesafe_intake_cases_live_identity` — must therefore cost the binding
// alone, never the notification, for a card that minted correctly.
Deno.test("a refused case bind still leaves the mint settled and the notification sent", async () => {
  const notified: string[] = [];
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
    caseUpdateError: {
      code: "23505",
      message:
        'duplicate key value violates unique constraint "uq_makesafe_intake_cases_live_identity"',
    },
  });

  const result = await settleApprovedIntakeDraft(db.client, {
    draftId: "draft-repair",
    approvedJobId: "job-repair",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    notify: async (input) => {
      notified.push(input.jobId);
      return {
        accepted: true,
        reason: "accepted",
        auditId: "audit-repair",
      };
    },
  });

  // Settlement COMPLETES: the job is already live, so a refusal here must not
  // strand a correctly minted card in a draft loop that can never be approved.
  assertEquals(result.notificationJobIds, ["job-repair"]);
  assertEquals(notified, ["job-repair"]);
  assertEquals(mint.state, "settled");
  assertEquals(db.updates, []);
  // ...and the gap is AUDIBLE: a durable marker names the case, the job and the
  // underlying constraint.
  assertEquals(db.jobEvents.length, 1);
  assertEquals(
    db.jobEvents[0].event_type,
    "makesafe_intake_case_bind_failed",
  );
  assertEquals(db.jobEvents[0].job_id, "job-repair");
  assertEquals(db.jobEvents[0].detail_json.case_id, "case-repair");
  assertEquals(db.jobEvents[0].detail_json.stage, "case_bind");
  assertStringIncludes(
    db.jobEvents[0].detail_json.error,
    "uq_makesafe_intake_cases_live_identity",
  );
});

Deno.test("a case-bind READ fault is recorded and the approval still settles", async () => {
  const notified: string[] = [];
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [],
    jobs: [{ id: "job-repair", type: "repair" }],
    caseReadError: { code: "42703", message: "column does not exist" },
  });

  await settleApprovedIntakeDraft(db.client, {
    draftId: "draft-repair",
    approvedJobId: "job-repair",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    notify: async (input) => {
      notified.push(input.jobId);
      return { accepted: true, reason: "accepted", auditId: "audit-repair" };
    },
  });

  assertEquals(notified, ["job-repair"]);
  assertEquals(mint.state, "settled");
  assertEquals(db.jobEvents.length, 1);
  assertEquals(db.jobEvents[0].detail_json.stage, "case_read");
});

Deno.test("a combined split binds the case to the PHYSICAL primary, not the report card", async () => {
  // Both mints carry the same `case_id`; the primary must win by stated rule,
  // not because `mint_role` collation puts 'primary' before 'secondary_report'.
  const db = caseBindingClient({
    mints: [
      repairMint({
        id: "mint-secondary",
        mint_role: "secondary_report",
        job_id: "job-report",
        notification_accepted_at: "2026-08-31T00:00:00.000Z",
      }),
      repairMint({
        id: "mint-primary",
        mint_role: "primary",
        job_id: "job-repair",
        notification_accepted_at: "2026-08-31T00:00:00.000Z",
      }),
    ],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [
      { id: "job-repair", type: "repair" },
      { id: "job-report", type: "makesafe" },
    ],
  });

  await settleRepair(db.client);

  assertEquals(db.updates.length, 1);
  assertEquals(db.updates[0].job_id, "job-repair");
});

// The durable marker is the load-bearing half of the record-and-continue
// contract, and PostgREST REFUSES an insert by returning `error` rather than
// throwing — so a refused marker must still be visible in the edge log and must
// still never fail the approval. Without the destructure the refusal is silent.
Deno.test("a REFUSED failure marker is logged and still never fails the approval", async () => {
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map((value) => String(value)).join(" "));
  };
  try {
    const notified: string[] = [];
    const mint = repairMint();
    const db = caseBindingClient({
      mints: [mint],
      cases: [{
        id: "case-repair",
        state: "exception",
        reason_code: "awaiting_job_creation",
        job_id: null,
        blocked_reasons: [],
      }],
      jobs: [{ id: "job-repair", type: "repair" }],
      caseUpdateError: {
        code: "23505",
        message:
          'duplicate key value violates unique constraint "uq_makesafe_intake_cases_live_identity"',
      },
      jobEventError: { code: "42501", message: "permission denied" },
    });

    const result = await settleApprovedIntakeDraft(db.client, {
      draftId: "draft-repair",
      approvedJobId: "job-repair",
      attachments: [{
        file_name: "work-order.pdf",
        storage_url: "storage/work-order.pdf",
      }],
      extraction: { deterministic_intake: true },
      refreshIdentity: noIdentityRefresh as any,
      notify: async (input) => {
        notified.push(input.jobId);
        return { accepted: true, reason: "accepted", auditId: "audit-repair" };
      },
    });

    assertEquals(result.notificationJobIds, ["job-repair"]);
    assertEquals(notified, ["job-repair"]);
    assertEquals(mint.state, "settled");
    assertEquals(db.updates, []);
    assert(
      logged.some((line) =>
        line.includes("marker unwritten") && line.includes("permission denied")
      ),
      `a refused marker insert must be logged, got: ${logged.join(" | ")}`,
    );
  } finally {
    console.error = originalError;
  }
});

// A deliberate SKIP leaves exactly the outcome the marker exists to make
// diagnosable — a caseless card refused later at `prepare_ses_docket_revision`.
// For a parked repair card this seam is the ONLY binder, so a silent skip is an
// unrecorded permanent gap.
Deno.test("a case whose reason moved on records a not-bindable marker and still settles", async () => {
  const notified: string[] = [];
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "cancellation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleApprovedIntakeDraft(db.client, {
    draftId: "draft-repair",
    approvedJobId: "job-repair",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    notify: async (input) => {
      notified.push(input.jobId);
      return { accepted: true, reason: "accepted", auditId: "audit-repair" };
    },
  });

  // The skip stays a skip: no case row is written.
  assertEquals(db.updates, []);
  assertEquals(notified, ["job-repair"]);
  assertEquals(mint.state, "settled");
  // ...but it is audible, and it names the reason that made it unbindable.
  assertEquals(db.jobEvents.length, 1);
  assertEquals(
    db.jobEvents[0].event_type,
    "makesafe_intake_case_not_bindable",
  );
  assertEquals(db.jobEvents[0].detail_json.case_id, "case-repair");
  assertEquals(db.jobEvents[0].detail_json.reason_code, "cancellation");
});

Deno.test("a non-linkable job type records a not-bindable marker naming the type", async () => {
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "exception",
      reason_code: "awaiting_job_creation",
      job_id: null,
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "insurance" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
  assertEquals(db.jobEvents.length, 1);
  assertEquals(
    db.jobEvents[0].event_type,
    "makesafe_intake_case_not_bindable",
  );
  assertEquals(db.jobEvents[0].detail_json.job_type, "insurance");
});

Deno.test("an already-bound case is a silent no-op, not a recorded gap", async () => {
  // The ordinary deterministic-lane shape: the runtime bound the case first.
  // Recording a marker here would alarm on every healthy run.
  const db = caseBindingClient({
    mints: [repairMint()],
    cases: [{
      id: "case-repair",
      state: "confirmed_live_job",
      reason_code: null,
      job_id: "job-repair",
      blocked_reasons: [],
    }],
    jobs: [{ id: "job-repair", type: "repair" }],
  });

  await settleRepair(db.client);

  assertEquals(db.updates, []);
  assertEquals(db.jobEvents, []);
});

// ── The one staff text for a repair draft a person approves ─────────────────
//
// The approval path's text is sent from here: approveIntakeDraft settles the
// draft through settleApprovedIntakeDraft with the notifier as `notify`. These
// two tests run that seam with the real notifier over a fake board and a fake
// SMS transport, so they prove who is texted and in what words.

function approvalTextHarness(
  board: {
    jobNumber: string;
    sesFamily: string;
    jobType: string;
    siteSuburb: string | null;
  },
) {
  const audit = auditClient({ duplicateAfterFirst: true });
  const sends: Array<{ phone: string; message: string }> = [];
  const notify = (input: any) =>
    notifyDeterministicPhysicalJob(audit.client, input, {
      loadBoardJob: async (_client, jobId) => ({
        jobId,
        canonicalStage: "new",
        ...board,
      }),
      loadConfig: async () => ({
        enabled: true,
        fromNumber: "+61000000000",
        recipient: MAKESAFE_TEXT_RECIPIENT,
        failureReason: null,
      }),
      loadRepairConfig: async () => ({
        enabled: true,
        fromNumber: "+61000000000",
        recipient: REPAIR_TEXT_RECIPIENT,
        failureReason: null,
      }),
      sendSms: async (phone, message) => {
        sends.push({ phone, message });
        return {
          accepted: true,
          messageId: `ghl-message-${sends.length}`,
          failureReason: null,
        };
      },
    });
  return { audit, sends, notify };
}

function approvedByPerson(client: any, notify: (input: any) => Promise<any>) {
  return settleApprovedIntakeDraft(client, {
    draftId: "draft-repair",
    approvedJobId: "job-repair",
    attachments: [{
      file_name: "work-order.pdf",
      storage_url: "storage/work-order.pdf",
    }],
    extraction: { deterministic_intake: true },
    refreshIdentity: noIdentityRefresh as any,
    caseBindingProvenance: "human",
    caseBindingActor: "operator@example.test",
    notify,
  });
}

function awaitingCase() {
  return {
    id: "case-repair",
    state: "exception",
    reason_code: "awaiting_job_creation",
    job_id: null,
    blocked_reasons: [],
  };
}

Deno.test("a repair draft a person approves sends one text to the repair recipient, worded as a repair, and a retry sends no second", async () => {
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [awaitingCase()],
    jobs: [{ id: "job-repair", type: "repair" }],
  });
  const text = approvalTextHarness({
    jobNumber: "SWR-270010",
    sesFamily: "repair",
    jobType: "repair",
    siteSuburb: "Testville",
  });

  const result = await approvedByPerson(db.client, text.notify);

  assertEquals(result.notificationJobIds, ["job-repair"]);
  assertEquals(mint.state, "settled");
  assertEquals(text.sends, [{
    phone: REPAIR_TEXT_RECIPIENT.phone,
    message:
      "SecureWorks: New repair job SWR-270010, Testville. Open in Ops: " +
      "https://secureworks-group.github.io/secureworks-ux/ops.html#job/job-repair",
  }]);
  assertEquals(text.audit.inserts.length, 1);
  assertEquals(text.audit.inserts[0].job_id, "job-repair");
  assertEquals(text.audit.inserts[0].case_id, "case-repair");
  assertEquals(text.audit.inserts[0].recipient_set, [{
    user_id: REPAIR_TEXT_RECIPIENT.userId,
    name: REPAIR_TEXT_RECIPIENT.name,
    phone: REPAIR_TEXT_RECIPIENT.phone,
  }]);

  // The scan asks again for the same job after the approval returns. The
  // once-per-job claim answers it: recorded, and nothing is sent.
  const again = await text.notify({
    caseId: "case-repair",
    sourcePostIds: ["post-repair"],
    jobId: "job-repair",
  });
  assertEquals(again.reason, "already_recorded");
  assertEquals(text.sends.length, 1);
});

Deno.test("CONTROL: a make-safe draft a person approves still sends today's make-safe text to the make-safe recipient", async () => {
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [awaitingCase()],
    jobs: [{ id: "job-repair", type: "makesafe" }],
  });
  const text = approvalTextHarness({
    jobNumber: "SWMS-270001",
    sesFamily: "physical_makesafe",
    jobType: "makesafe",
    siteSuburb: "Testville",
  });

  await approvedByPerson(db.client, text.notify);

  assertEquals(text.sends, [{
    phone: MAKESAFE_TEXT_RECIPIENT.phone,
    message: "SecureWorks: New make-safe SWMS-270001 (job-repair)\n" +
      "Assign in Trade: https://secureworks-group.github.io/secureworks-ux/trade.html#job/job-repair",
  }]);
});

Deno.test("a repair draft approved while no repair recipient is set sends nothing, records why, and leaves the mint marked for a retry", async () => {
  const mint = repairMint();
  const db = caseBindingClient({
    mints: [mint],
    cases: [awaitingCase()],
    jobs: [{ id: "job-repair", type: "repair" }],
  });
  const audit = auditClient();
  let sends = 0;
  const notify = (input: any) =>
    notifyDeterministicPhysicalJob(audit.client, input, {
      loadBoardJob: async (_client, jobId) => ({
        jobId,
        jobNumber: "SWR-270010",
        canonicalStage: "new",
        sesFamily: "repair",
        jobType: "repair",
        siteSuburb: "Testville",
      }),
      loadConfig: async () => ({
        enabled: true,
        fromNumber: "+61000000000",
        recipient: MAKESAFE_TEXT_RECIPIENT,
        failureReason: null,
      }),
      loadRepairConfig: async () => ({
        enabled: true,
        fromNumber: "+61000000000",
        recipient: null,
        failureReason: "repair_recipient_not_configured",
      }),
      sendSms: async () => {
        sends++;
        return {
          accepted: true,
          messageId: "must-not-send",
          failureReason: null,
        };
      },
    });

  await assertRejects(
    () => approvedByPerson(db.client, notify),
    Error,
    "repair_recipient_not_configured",
  );
  assertEquals(sends, 0);
  assertEquals(audit.inserts.length, 1);
  assertEquals(audit.inserts[0].state, "failed");
  assertEquals(
    audit.inserts[0].failure_reason,
    "repair_recipient_not_configured",
  );
  assertEquals(audit.inserts[0].recipient_set, []);
  assertEquals(mint.state, "settlement_failed");
  assertEquals(
    (mint as Record<string, unknown>).last_error,
    "repair_recipient_not_configured",
  );
});

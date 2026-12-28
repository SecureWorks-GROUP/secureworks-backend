# SecureWorks Agent Instructions

## Builder Portal Links Are Share Paths, Not Host Names

`urlIsBuilderPortalLink` in `supabase/functions/ops-api/makesafe_email_links.ts`
requires a share/report-style path and structurally rejects image/CDN/tracking
URLs. A `*.primeeco.tech` host alone is never enough —
`documents.primeeco.tech/.../logo.png` is not a portal. The merge boundary
(`mergeDeterministicAndClaudeLinks` / `normalizeReportExternalLinks`) is the
load-bearing filter; ops/trade display mirrors the same predicate so historical
polluted `external_links` rows stay hidden without a production strip. Do not
treat link liveness as a stage input (expiry is age, not failure). Tests:
`makesafe_email_links_test.ts` (F5), `dashboard/scripts/test-f5-portal-link-hygiene.js`.

## Acceptance Deposit Invoice Invariant

The quote self-accept flow (`send-quote` /accept → `ops-api`
`send_acceptance_invoice`) emails the client a branded "Pay Now" deposit invoice.
For that link to work, the Xero invoice MUST be `AUTHORISED` — a `DRAFT` invoice's
online link cannot take card payment and bank transfers against it land
unreconciled.

Invariants (do not regress):

- `sendAcceptanceInvoice` defaults `xero_status` to `AUTHORISED` when calling
  `createDepositInvoice` (one authoritative place). Do NOT change `createInvoice`'s
  or `createDepositInvoice`'s global `DRAFT` default — make-safe / manual / MCP
  `create_deposit_invoice` paths intentionally create drafts for review.
- The branded Pay Now email only goes out when the invoice actually came back
  `AUTHORISED` AND the OnlineInvoice URL fetch succeeded (see
  `_acceptanceInvoiceChargeable`). On failure: no client email, a loud
  `acceptance_invoice_authorise_failed` job_event, and a `{ success:false }` return
  that the accept flow handles gracefully (acceptance is still confirmed to the
  client, just without a payment link).
- The `daily-digest` "Unpaid Deposits" section only annotates `AUTHORISED`
  deposits (positive filter) and sends nothing: automated money messages,
  including the acceptance Pay Now SMS, are off (`ops-api/debt_autotexts_off.ts`;
  two exceptions, neither asking for money: Xero emails each paid fencing or patio
  invoice, `docs/job-receipt-v1.md`, and a paid deposit's move to Order Materials
  texts the client once, `docs/job-deposit-advance-v1.md`).
  `sendPaymentLink` (ops-api `send_payment_link`) throws a 409 for any
  non-AUTHORISED invoice.

## Make-Safe Boards Share One Server Read Model

The Ops and Trade make-safe boards must consume `ops-api?action=makesafe_board`
and the projection helpers in `supabase/functions/ops-api/makesafe_board_read_model.ts`.
Never derive a board column from `job_assignments.status` in a client. Ops stages
and the Trade `New / Allocated / Complete / Archive` columns are parity-checked
from the same canonical rows. Keep trade payloads allow-listed and free of pricing
and trade-invoice data.

`pack.required_documents` is the pack-artifact requirement map, not raw family
obligations and not completion proof. `deriveSesRequiredDocuments` in
`makesafe_document_truth.ts` is its one owner: it resolves family-matrix
authority, then preserves the artifact exceptions already used by pack honesty
(assessment needs no bound report document; `no_additional_charge` needs no
invoice document). The board plus `inspect_ses_pack` must emit that same
`{report, invoice, swms}` map. If matrix authority does not resolve, publish
`required_documents: null`, `required_documents_resolved: false`, and the
unresolved reason; never invent document requirements for an unknown family or
builder.
Keep pointer resolution, current-cycle selected report, live Xero status and
send routes separate: `has_report_doc` is not proof and attach is not bind.

Ops projection defaults to **card shape** (`fields=card`, response `shape:"card"`):
placement keys plus the presentation fields the kanban paints. Diagnostics
(`computed_status_evidence`, `derived_stage_v2_*`, fat `lineage` siblings,
`notes`, `job_identity`, …) and the flat `rows` duplicate opt in via
`fields=full` / `include_diagnostics=1`. Card and full mode must PLACE
identically: `canonical_stage` is the v2 evidence engine (`deriveSesStageV2`)
plus the display-ledger overlay in both, and every placement-bearing evidence
read (completion photos, portal captures, holds, terminal proofs) is therefore
deliberately ungated in `loadCanonicalMakesafeBoard`. Card mode may only skip
DETAIL (notes, contacts, intake lineage, diagnostics), never a placement input.
Do not
reintroduce a board-path dual-fetch of `makesafe_pipeline?history=all`; card
shape stamps `has_wo` / `invoice_status` / `site_suburb` / company slug so the
board is self-sufficient. Contract: `docs/makesafe-board-read-model-v1.md`.

Default ops board also defaults to **active columns only**
(`column_scope: "active"`): Archive is not hauled. On demand via
`include_archive=1`, `columns=archive` (optional `limit`/`offset`),
`columns=all`, or `fields=full`. Always publish `column_counts` and `archive`
meta so history never looks deleted. Placement for returned cards is unchanged.

Board **TTFB** after card shape + archive-on-demand is dominated by **serial
PostgREST round-trips inside `makesafePipeline`**, not payload bytes (active
and `include_archive=1` share the same TTFB class live). Keep
`fetchAllRowsInChunks` concurrent across URL-budget chunks and one dependent-read
wave in the pipeline. Release 12 RETIRED the active-scope skip of stage-dependent
joins for `jobs.status='archived'` (`skipArchivedStatusDependents: false` on the
board path): the evidence engine can derive a wrongly-archived card back out, so
every scope builds every base row and `column_scope` only filters the RETURNED
rows. That widened per-card join and evidence work is the accepted cost of one
truth, and it makes a production wall-time remeasure due. Keep the
placement-bearing reads overlapped in one `Promise.all` wave rather than awaited
one at a time. Do not re-cut card bytes and call it a TTFB win. Remeasure wall
time on production after every board-path change.

That concurrency is BOUNDED, and the bound is module-wide, not per call:
`CHUNK_FETCH_CONCURRENCY` in `makesafe_compact_reads.ts` (8, captain's cap
2026-08-04) limits total in-flight reads across every caller of
`fetchAllRowsInChunks` AND every other board fan-out whose width grows with the
board — today that means `makesafePipeline`'s typed + detail-authority
job-source lanes, active and cancelled, which build one raw paginated `jobs`
read per URL-budget id chunk and so acquire a slot via the exported
`withBoundedFetchSlot`. Any new growth-dependent fan-out on the board path must
do the same; why a per-call bound is not enough, and why pool exhaustion reads
as a board-truth outage rather than a slow board, is on that constant. Do not
re-serialise the dependent `Promise.all` and do not raise or drop the cap
without a measurement (`makesafe_compact_reads_test.ts` pins it in-call, across
a 10-wide wave, and after a failed chunk;
`makesafe_board_population_test.ts` pins the 20-lane job-source fan-out).

U2-S1 cycle-scoped evidence lives in `makesafe_cycle_evidence.ts` and is shared by
board enrich and `makesafe_audit`. Apply
`20260727000001_makesafe_attendance_cycles_u2_s1.sql` **before** the matching
`ops-api` (new selects include `attendance_cycle_id` / `cycle_attribution`). Do not
deploy the matching media-cycle reads until
`20260728000001_makesafe_state_authority_u2.sql` is applied as well; it owns the
`job_media` cycle-attribution columns and index. Do not
add a second status engine; later U2 slices own readiness-approval invalidation and
display-authority cutover. Consumer contract:
`docs/makesafe-board-read-model-v1.md`. `reattend_makesafe` is relationship-gated:
a dispatcher, manager of the job vertical, or trade with a non-cancelled assignment
may open the next cycle; unrelated users remain refused. Each attendance submits an
additive `job_service_reports` row bound to its immutable attendance cycle while the
board remains one card per `jobs.id`. Charging disposition is deliberately separate
and awaits the Captain's ruling; see
`docs/evidence/makesafe-trade-reattendance-v1.md`.
Apply `20260730000001_makesafe_report_cycle_uniqueness.sql` before deploying the
matching `ops-api`; its unique nullable-cycle index is the database guard that
makes concurrent report retries converge on one report per attendance cycle.

## A Pack Can Exist That No Run Explains, And `drain_enabled` Is Not The Cron Job

A submitted trade report files ONE attempt on `ses_report_trigger_runs` via the
`job_events` trigger `trg_enqueue_ses_report_trigger_run`
(`20260911060000_ses_report_trigger_runs.sql`). The ledger's claim, lease,
per-claim CAS token and `job:cycle:identity` dedupe key are sound. Two traps
around it are not obvious.

**A run ledger is not pack truth.** `prepare_ses_docket_revision` is reachable
DIRECTLY by the make-safe reporting routine, the agent seat and any admin/owner
session, so a card can carry a complete pack with a bound live Xero DRAFT while
its run still reads `pending` (measured 2026-09-13: AJBR-72221, pack built by
`makesafe-reporting-routine` a day after its run was filed). Asking only "is
there a sibling RUN in state done" answers "no conflict" about finished work,
and re-preparing cuts a second docket revision over bound money. `admitSesPackBuild`
(`ses_pack_build_admission.ts`) is the ONE gate that reads pack truth (through
`inspect_ses_pack`, never re-derived) and the siblings together; it reuses a
complete pack instead of rebuilding, fails closed on an unreadable read, and
can never mint or send. Every build surface reaches it. Contract:
`docs/ses-pack-build-workflow-v1.md`.

**`drain_enabled` is a flag; `cron.job.active` is the job.** They disagree in
production today (flag true, job 98 `active = false` since 2026-09-11), so a
flag-only reader calls a dead queue healthy. Read both through
`ses_pack_build_state` or `list_ses_report_trigger_runs`, and read
`SES_REPORT_DRAIN_VISIBILITY_NOTE` before calling an empty `cron_job` "not
scheduled" — pg_cron row security can hide a job owned by another role. A cron
run marked `succeeded` means the drain posted, never that ops-api processed it.

## Deterministic Make-Safe Replay Measures Identity, Not Job Readiness

The canonical diagnosis and sanitized production projection are in
`docs/evidence/makesafe-deterministic-intake-zero-match-diagnosis-2026-07-21.md`.
Keep own-domain SES copies accounted as non-work, shape HTML through the shared
legacy stripper, and measure strong WO/PO identity separately from missing
client/address/PDF/portal recovery. Claim-only work stays below the floor and
cannot become live. Aggregate replay must expose no cursor post IDs, and clean
evidence requires both cursor timestamps null, no cap, and no caveats in the same
response. Use the bounded `max_sources` replay option when needed. Full-open binds
every bounded source to its persisted primary-source case authority before ranking;
exact mode binds only the selected case and its closed ancestry, never unrelated cases
that merely share the ambient bounded page. Exact selection closes semantic parent ancestry before
lineage validation, except the intentional fresh review-exception `sibling_of`
promotion, and a source already canonical-accounted on any case cannot make a
regrouped case fresh or spend the run cap. Multi-authority regrouping is allowed
only when every source is already canonical, all authorities share one deliverable,
and every non-primary case already matches the planned state. Fresh, cross-deliverable
or state-divergent merges fail loudly before writes. That guard now runs per
isolated lineage component (cases are unioned by lineage cluster and by shared
persisted authority, including a split old authority spanning clusters), so one
poisoned component is quarantined into `isolated_failures` and the run reports
`completion_status: 'completed_degraded'` with `components_failed` /
`sources_quarantined` counts while every unrelated safe component still commits.
An equal builder PO alone no longer unions two different explicit claims, and a
persisted authority backing multiple corrected instructions fails its component.

Duplicate email transport rows (Graph group post + mailbox twin, sha-identical
attachments) are deduped by `email_attachments.sha256` at the planner layer:
one content hash is one correlation coordinate, one instruction identity
fallback, one PDF evidence entry, and one extraction-budget spend, while both
transport rows stay persisted and accounted for audit. Do not regress this to
per-attachment-id counting; the invariant, tests and replay proof are in
`makesafe_duplicate_transport_dedupe_test.ts` and
`docs/evidence/track-a-d8-duplicate-transport-2026-07-30.md`.

The reporting intake action constructs its bounded JSON response immediately
after durable scan accounting: a degraded scan never crosses into the live draft
advancement sweep. `write_failures` are reported distinctly from other degraded
completion causes, while completed-scan advancement keeps its prior semantics.
Gap-fill queue and apply both resolve source corrections plus supersessions via
`makesafe_intake_source_authority.ts`; omit/refuse a stored case only when it has
source rows but none still resolves effectively to that case. Contract and F23
evidence: `docs/evidence/ses-f23-reporting-intake-response-contract-2026-08-10.md`.

The forward mint invariant is one canonical builder instruction per card,
including terminal cards. The shared identity grammar, attach-time correction,
self-generated WO exclusion and pre-mint refusal live in
`makesafe_builder_work_order_identity.ts`,
`makesafe_work_order_identity_refresh.ts` and
`makesafe_instruction_mint_gate.ts`; the bounded proof and read-only impact
measurement are in
`docs/evidence/ses-f9-instruction-identity-forward-2026-08-02.md`. Do not turn
this into a board re-key/backfill or let `work-order-SWMS-*.pdf` count as a
builder instruction/evidence floor.

## The Purchase Order Is The Instruction Key; The Work Order Is The Group

Per the captain's 2026-08-02 ruling, `builderInstructionKey` is **builder scope
plus purchase order** (`MLB:PO-54000`). The work order and claim reference are
grouping and provenance and must never re-enter the identity — a composite
`claim+PO` key gives one purchase order two keys when its group reference
drifts, which is the twin the gate exists to prevent. `MLB-RR`/`MLB-MW` are one
scope with `MLB`. AJ keys on its job number (`AJ:JOB-67009`); repair keys on the
work order and fires only when a caller states the family. There is NO
claim-only fallback for anyone else: `bw` is Builderwest and `wb` is Western
Building, whose `WB69684-178656` references carry a second per-instruction
number a claim-only key would discard. Reference prefix outranks
`requesting_company_slug` (the slug is measurably wrong on real rows); the
slug->scope map is closed so an unknown slug yields no key.

Re-prove the grain against production before trusting any count, and after any
correction tranche: `scripts/ses-identity-grain-measure.ts` (read-only,
Management API). Always report DECLARED PO coverage (the card's own PO, 62/440)
separately from OBSERVED (any PO the grammar reads, including work-order
FILENAMES, 274/440) — MLB attaches every PDF of a claim to every card in that
family, so an observed token is not ownership. Contract, the measured
gains/losses, and the five open captain items (including `MLB:PO-54129`, one PO
that legitimately became two billed jobs) are in
`docs/evidence/ses-identity-grain-conform-2026-08-02.md`. Hostile probes:
`makesafe_instruction_key_po_grain_test.ts`.

Identity tokens are read out of attachment FILENAMES with underscores
normalised to spaces, because `_` is a word character and the PO grammar's
`\b` boundaries otherwise cannot see `PO20877` inside
`work_order_PO20877_Secure_Works_WA.pdf`. That normalisation is deliberately
scoped to filenames only — the same underscored token in body or PDF text
still yields no PO, because the verified Track A replay fates were computed
under the current text-matching behaviour. Widening it to the shared PO_RE
boundaries is a fate-moving change that needs its own replay revalidation.
Both halves are pinned in `makesafe_bwcwa6781_filename_po_fixture_test.ts`.

Ambrose Construct Group (slug `acg`, scope `ACG`, intake adapter `ambrose`)
numbers a PO `<8-digit job>-<2-digit seq>`, and the digits-only PO grammar
would keep only the job number, merging every PO on one job. So, only when
the company is `acg`, `normaliseAmbroseIdentityText` rewrites each
PO-labelled 8-2 token to `ACG-<job>PO-<job><seq>` before any scan: claim
`ACG-<job>`, PO `PO-<job><seq>`, key `ACG:PO-<job><seq>`. Do not widen it to
other builders or relax the exact 8-2 shape. Ambrose addresses its mail to the
swwa@ general Group, not ses@; it reaches intake through the sender-scoped
Group lane below (a human forward becomes own-domain chatter and is not the
route). Ambrose has no SES family-matrix row, so pack and invoice prep stay
refused. Tests: `makesafe_ambrose_intake_test.ts`.

## Builder Mail In A General Group Is Read By Sender, And Stored As ses@

`monitor-ses-makesafes` also reads the Groups in `SENDER_SCOPED_GROUPS` (today
swwa@). A Group has no inbox rules, so there is no auto-forward to configure:
the poll reads it. Five rules are load-bearing.

- **Only a sender pattern of a company the Group lists admits a post.** Each
  Group carries its own `companySlugs` (swwa@: `acg` only, owner ruling
  12 Oct 2026), so another active builder's mail there is ignored like anyone
  else's. No subject, keyword or Prime-floor match. Posts are listed WITHOUT
  their body; an out-of-scope post is counted and dropped with no row in any
  table (no exclusion audit either) and its body is never requested. Do not
  route a scoped Group through `collectPosts` / `auditExclusion`, which store a
  row for everything.
- **An admitted post is stored under the ses@ mailbox key**, because every
  downstream reader selects on it. Its origin is
  `email_events_raw.page_meta.source_mailbox` on the `created` row. Do not add
  a second mailbox key downstream to "fix" this.
- **Each scoped Group has its own `mail_sync_cursors` row** (and `sync_state`
  row for health), keyed by its own address. Its first read starts at its
  `firstReadFrom` and catches up oldest first in slices of 40 conversations. A
  conversation sorts by its LATEST post, so one not yet behind the cursor is
  read back to `firstReadFrom`, never from the moving cursor, or an older
  purchase order in a thread that later got a reply is skipped for good.
- **The Group read never runs on the poll's response path.** The pg_net caller
  disconnects at five seconds and a catch-up slice is many sequential Graph
  reads, so the read runs in the poll's `EdgeRuntime.waitUntil` continuation,
  under the mailbox lease, and the ses@ scan handoff starts once it returns,
  carrying its sources. It waits out Graph throttling for at most 20 seconds.
  A Group that cannot be read never fails the ses@ poll or its scan: it is
  logged and alarmed once, its `sync_state` row turning `ERROR` only after that
  alarm event is written. The poll response carries no Group result.
- **A post whose attachment list cannot be read fails its slice**, after every
  other post in the slice is stored and handed to intake. The Group cursor
  never returns to a post, so the read is retried every poll with the cursor
  unmoved, and a post whose attachments can NEVER be read holds that Group's
  cursor until someone steps in. `sync_state.last_error` names the
  post. Recovery: take that purchase order in by hand, then set the Group's
  `mail_sync_cursors.last_completed_max` to 16 minutes after that
  conversation's last delivery and check the mail around the new cursor,
  because a conversation inside that gap is read only from the new cursor on.

One purchase order sent to both addresses is two posts and one job: the planner
and the instruction key fold them. Tests:
`monitor_ses_sender_scoped_groups_test.ts` and the Ambrose cases in
`makesafe_deterministic_intake_runtime_test.ts`. Switch the lane off with
`MAKESAFE_SENDER_SCOPED_GROUPS=off`. The lane re-queues no PDF itself: the
`makesafe-pdf-extraction-drain` cron is the retry for a failed text read. That
cron read `active = false` in production on 12 Oct 2026, so check `cron.job`
before relying on it; while it is off a failed first handoff is not retried.

## A New Intake Adapter Must Be Admitted By The Database In The Same PR

`makesafe_intake_cases.adapter_id` is checked against a list inside
`makesafe_intake_cases_deterministic_shapes_check`. It is the only adapter list
in the database (no other intake table has one). An adapter registered in
`DETERMINISTIC_ADAPTER_REGISTRY` but missing from that list plans correctly in
every test and is refused on every case insert in production: the runtime
then stores a stripped fallback (`state` exception, `adapter_id` null,
`last_decision_reason` `deterministic source_persist_failed case_insert`) and
no job or draft can exist. That is what happened to Ambrose (PR #1004 shipped
the adapter, `20261012043000` admitted it).
`makesafe_adapter_admission_contract_test.ts` now fails CI whenever a
registered adapter is missing from the newest definition of that constraint in
the migrations; the Postgres half is the `20261012043000` migration contract.

A stripped fallback is stuck on purpose and no scan re-decides it; the only
exact recovery (`makesafe_source_persist_recovery.ts`) is closed to one MLB
card. `RELEASED_SOURCE_PERSIST_FALLBACK_ADAPTERS` in
`makesafe_deterministic_intake_runtime.ts` is the one release: for an adapter
listed there (today `ambrose`) the ordinary scan upgrades the fallback through
the same fenced update. Three things to know before touching it:

- **One purchase order can hold several fallback rows**, one per email, because
  a stripped row has no identity for the next email to bind to. They cannot be
  merged or deleted (append-only, immutable lineage), so
  `readSourcePersistRecoveryGate` lets exactly one case hold the purchase
  order. A case holds it only when it holds work (`holdsBuilderObligation`: a
  job, a live state, or `awaiting_job_creation`). Non-work and exception plans
  are always released and hold nothing. A plan that would open a draft or a job
  is released only while no sibling on its `company_key` + `wo_po_identity_key`
  holds, and no later PDF email of the same purchase order is still stranded,
  so across separate pages the newest email is the one released. When both
  emails are read on ONE page the shared planner merges them into one case with
  the OLDER email as primary (its subject, received time and description) and
  both PDFs on the draft: read the Updated PDF when reviewing such a draft. That
  merge order is shared by every builder and is not changed here; reordering it
  is a fate-moving planner change that needs its own replay. Every other plan
  on a held purchase order is withheld: it keeps its row's fate and opens
  nothing, including an email recovered as an exception whose PDF is read
  later. Known gap: a withheld email's PDF is never staged on the holding case.
  The intake desk hides a stripped make-safe row once a live make-safe job
  carries its reference (`matchingLiveObligationJobIds`); a stripped repair row
  stays a "could not be stored" review card, because that match is make-safe
  only.
- **Only the sweep half of the scan reaches them.** A source with a case-source
  row is final-fated, so the recent queue skips it; the sweep walks the 60-day
  window two sources per run. Recovery after a deploy takes as long as the sweep
  needs to reach those rows (`makesafe_intake_health.deterministic_scan_cursor_at`
  against their `received_at`). Calling `scan_ses_makesafes` advances it.
- **Add an adapter to the release list only with the migration that fixes its
  cause**, and never release a builder whose fallbacks have another cause: the
  older MLB and Rapid fallbacks stay stuck by design.

Tests: the stranded Ambrose cases in
`makesafe_deterministic_intake_runtime_test.ts`.

## Never Select `scope_json` In A List/Feed Query

`jobs.scope_json` (and therefore `calendar_events.scope_json`) is NOT a small
config blob: it averages ~100 kB per row and peaks at 2.6 MB. The bulk is base64
media parked under `scope_json.job.sitePlanImage` and `scope_json.job.checklist`
by the scoping tools. Everything else in the blob totals ~1.6 kB on average.

Selecting it across a range is what killed the ops calendar (`ops-api`
`?action=calendar` → HTTP 546, edge worker OOM): a 9-month window carried 115 MB
of `scope_json` for 157 kB of actually-used keys.

Rules:

- Single-job reads (`job_detail`, invoicing, PO extraction) may select the blob.
- Any query returning MANY rows must project only the keys it needs
  (`select=alias:scope_json->job->someKey`). PostgREST cannot strip keys, and
  `::text` casts are NOT honoured in filters — only projection bounds the payload.
- `calendarEvents` uses `CAL_SCOPE_PROJECTION` for this. Readiness reads scope in
  exactly two places (`evaluateCondition`): `attachment_is_fascia`
  (`scope.attachmentMethod` / `.attachment`) and `scope_mentions_asbestos`
  (the token anywhere in `JSON.stringify(scope)`). Only the asbestos one is live —
  see the `attachment_is_fascia` note below. The projection is a strict
  subset of the blob, so the substring test can never gain a false positive; it
  loses none either — verified across all 2253 live `scope_json` rows, the
  projected slice reproduces the full-blob answer for 69/69 asbestos jobs.
- `attachment_is_fascia` is INERT in production, like the `job_intelligence`
  badges below. It reads top-level `scope.attachmentMethod` / `.attachment`, and
  ZERO of the 2253 live `jobs.scope_json` rows carry either key at any level — the
  real attachment data sits under `scope_json->config` (99 rows contain the
  `fascia` token; 13 more under `scope_json->patios`). So the `engineering_doc`
  badge never fires. This is a PRE-EXISTING bug, not a regression from the
  projection: the old full-blob path and the projection both read `undefined`,
  identically. Rewiring it to `scope_json->config` would make 99 rows start firing
  a badge they don't today — a readiness-output change, so a separate product
  decision, not an incidental fix. `rd_attach_method` / `rd_attach` are retained
  in `CAL_SCOPE_PROJECTION` despite being inert: absent keys project `null` at ~0
  bytes, and they keep the intended semantics if the scoping tools ever emit them.
- If the fencing/patio scoping tools add a new FREE-TEXT key, add it to
  `CAL_SCOPE_PROJECTION` or the asbestos badge will silently miss it.
- `ops_summary`'s `today_schedule` reads `calendar_events` through
  `OPS_SUMMARY_SCHEDULE_COLUMNS` (14 columns) rather than `select('*')`, so the
  view's `scope_json` and `pricing_json` never enter the worker. That list is
  exactly the keys `toOpsSummaryScheduleEvent` emits — change the two together.
  It deliberately does NOT reuse `CAL_LIGHT_COLUMNS` (a superset maintained for
  the calendar's own consumers). The same live-view caveat as
  `CAL_FINANCIAL_COLUMNS` applies: verify names against
  `information_schema.columns`, not the migrations. `ops_summary` also enumerates
  `jobs_needing_scheduling` (`OPS_SUMMARY_NEEDS_SCHEDULING_COLUMNS`) and its
  active-jobs count read (`OPS_SUMMARY_ACTIVE_JOB_COLUMNS`). Because explicit
  projections turn schema drift into PostgREST 400s, all three go through
  `logQueryErrors()` (see the live-schema section below) so a drifted column name
  is logged instead of surfacing as a quiet day on the board.
- `calendar_events` `include_financials=true` enumerates columns
  (`CAL_FINANCIAL_COLUMNS`) rather than `select('*')` for the same reason. Keep it
  in sync with the LIVE `calendar_events` view — check
  `information_schema.columns`, NOT the migrations. The newest migration defining
  the view is `20260916000000_calendar_events_job_family.sql`, written from a
  live `pg_get_viewdef` read (2026-09-16): it is the first migration to NAME
  `label`, `visible_to_trades` and `recurrence_group_id` on the view and to
  filter on `is_ghost`, but it does NOT close the drift. Those FOUR
  `job_assignments` columns (`label`, `visible_to_trades`,
  `recurrence_group_id`, `is_ghost`) are still added by no migration in this
  repo — the live ledger carries three of them as live-lane entries with no
  repo file (`20260525073156 add_visible_to_trades_to_job_assignments`,
  `20260531154401 add_recurrence_fields`; `label` likewise has no repo
  producer) and `is_ghost` is the live drift the trade-feed section below
  already records — so a database provisioned from migrations alone (fresh
  `supabase start`, a Supabase preview branch, a CI integration env) fails this
  migration on `column ja.label does not exist` and still 400s on
  `include_financials=true`. That gap remains OPEN; closing it means landing
  all four `ALTER TABLE job_assignments` statements as a repo migration
  sequenced before this view migration. Measured read-only against production
  on 2026-09-16, the view carried 44 columns before this migration; it carries
  45 once applied (by construction of the view text, pinned by the contract
  case below, not yet re-measured live), and `CAL_FINANCIAL_COLUMNS`
  enumerates every one of those 45 except `scope_json`, which the same select
  projects through `CAL_SCOPE_PROJECTION` instead. Two rules for the next
  edit: the view has
  no `DROP VIEW`, so `CREATE OR REPLACE VIEW` must APPEND any new column
  LAST — Postgres refuses a mid-list insert as a rename of the column it
  displaces — and the executable proof of both the append and the projected
  value is the registered case
  `supabase/tests/migration-contracts/20260916000000_calendar_events_job_family`,
  whose `setup.sql` creates the live 44-column view first so the migration is
  replayed against the real pre-existing column order.
- **`calendar_events.job_family`** (added by
  `20260916000000_calendar_events_job_family.sql`):
  `COALESCE(j.metadata->>'ses_family', j.metadata->>'makesafe_job_family')`, so
  the OpsDash calendar's Divisions filter can recognise family-tagged repairs
  the same way the Repairs board (`loadInsuranceRepairJobIds`,
  `insurance_repairs_board.ts`) and make-safe board (`excludeInsuranceRepairs`)
  already do — `update_makesafe_job_family` deliberately never retypes
  `jobs.type`, so a card can be family-tagged `repair` while `jobs.type` stays
  `makesafe` (or historically `fencing`) permanently by design. **Contract for
  consumers:** `job_family` is present on every calendar event row; `'repair'`
  means treat as the Repair division regardless of `job_type`; null or anything
  else means fall back to `job_type`. Known follow-up: report_type-only
  repairs (`makesafe_job_details.report_type = 'repair'` with neither
  `ses_family` nor `makesafe_job_family` metadata, which both boards admit)
  are not projected by `job_family`, and a read-only production check on
  2026-09-16 found none, so the per-row join was deliberately not added.
  Threaded through `CAL_LIGHT_COLUMNS`,
  `CAL_FINANCIAL_COLUMNS` and `OPS_SUMMARY_SCHEDULE_COLUMNS` — never
  `TRADE_CALENDAR_COLUMNS`, which is a separate query path for the Trade app
  calendar and has no Divisions filter to serve.

## The Plain `pipeline` Read Is Cut At 1,000 Rows; The Dispatch List Is Not

`ops-api?action=pipeline` reads `jobs` once with no paging, so PostgREST stops
it at 1,000 rows, newest `updated_at` first. It matched 1,400 jobs on
12 Oct 2026, so the 400 least recently updated were already missing from the Jobs
board (mostly archived). That is existing behaviour, left alone: never read a
count of jobs off the plain read. `pipeline&dispatch=1` is the complete, opt-in
list read for the Ops screen's Dispatch tab: accepted work only, paged, with a
derived `description` line, a `value_inc_gst` flag and a `work_type` (repair
wins: a repair-family card typed `makesafe` is listed as a repair, a true
make-safe comes back only for a search), and `job_notes` returns every note on a
job less the `noteIsSystemMarker` rows (`job_detail.events` is only the newest
50 events of every kind). A Dispatch card's `comms_notes_count` and that job's
`job_notes` must stay equal: both read `JOB_NOTE_EVENT_TYPES` and
`isPersonWrittenJobNote`, so change the rule there, never in one reader (the
plain read counts no notes for a `draft`, which Dispatch never lists).
`job_notes` matches a job number whole against the stored number (live numbers
include `SW1346` and `SWF-PDF-BUCKET`), never by shape or pattern. The
description is built from five projected `scope_json` paths; the status floor is what keeps that affordable, because draft and quoted rows hold
the heaviest blobs (4.9 s to project every pipeline row against 0.43 s for
accepted work). Rules: `dispatch_job_list.ts`; contract:
`docs/dispatch-slice-1-read-contract.md`; tests: `dispatch_job_list_test.ts`.
Slice 3's stage rail and To do rules live only in `dispatch_stage.ts`; its stage
is the `job_dispatch_state` table, written only by `set_dispatch_stage` /
`set_dispatch_next_step` (`dispatch_stage_write.ts`), never the job status, and
a failed read of it answers `dispatch_stages: 'failed'`, never "nothing set".
Contract: `docs/dispatch-slice-3-contract.md`.
Slice 4's Materials by supplier lives in three private tables
(`job_material_suppliers`, `job_material_lines`, `job_dispatch_workings`) behind
`dispatch_materials` and six `dispatch_materials_*` writes
(`dispatch_materials_store.ts`); its display status and "items ready" count are
worked out only in `dispatch_materials.ts`, and a failed list read of the lines
answers `dispatch_materials: 'failed'`, never 0. Contract:
`docs/dispatch-slice-4-contract.md`.
Slice 5 turns a supplier's To order lines into a `source = 'dispatch'` purchase
order (numbers `PO-1000001` on, from `dispatch_next_po_number`), its PDF in the
private `dispatch-order-pdfs` bucket and a held draft in `job_order_emails`,
through the `dispatch_order*` actions (`dispatch_orders_store.ts`, rules in
`dispatch_orders.ts`); multi-table writes go only through
`dispatch_commit_order` / `_update` and the release of an unconfirmed send
through `dispatch_release_unknown_send` (draft and audit row together). Only `dispatch_order_send` and
`dispatch_order_reply` email anyone: on a person's press, or the ops key naming
that person in `operator_email`, after the draft-hash check and the claim, and a
Resend result that is not a clear yes or no is `send_unknown`, never re-sent on
its own. A supplier reply never moves a Dispatch order, and job acceptance never
pushes one to Xero (`updateJobStatus` reads `source IS NULL`). That push runs
only on a real move into Accepted: a re-save (accepted -> accepted) pushes
nothing, a move from another status (scheduled -> accepted) still pushes
non-Dispatch draft orders. Contract:
`docs/dispatch-slice-5-contract.md`.
Slice 6's Deliveries rules (rows, counted, the three cells, `step`, the rail
line) live only in `dispatch_deliveries.ts`; a hand-set confirmed date
(`confirmed_delivery_set_*`) and a sighting (`delivery_sighted_*`) are six
`purchase_orders` columns written only by the three `dispatch_delivery_*`
actions, never `delivery_confirmed_at`. Contract:
`docs/dispatch-slice-6-contract.md`.
Slice 7's install step and its To do rule at Trade scheduled live only in
`dispatch_install.ts`; the mark is Dispatch's own four `job_dispatch_state`
columns (`install_confirmed_at`, `_by`, `_by_email`, `_for_day`), written only
by `set_dispatch_install_confirmed`, never the calendar's booking lock.
Contract: `docs/dispatch-slice-7-contract.md`.
Dispatch v2's board (`pipeline&dispatch=1&board=v2`, `dispatch_arrival`)
lives only in `dispatch_board.ts`: the list is the REAL job status (seven
statuses; repairs by Repairs stage), Archive is Dispatch-only and never writes
a status, and `job_dispatch_state` decides nothing there. Moves are the
existing `update_job_status` / `update_repair_stage`. A Dispatch purchase order
(`source = 'dispatch'`) is refused by `push_po_to_xero`, `email_po` and
send-po-email (`_shared/dispatch_po_guard.ts`). A supplier box's delivery
date (`job_material_suppliers.delivery_date*`) is written only by Accept on a
supplier reply (`supplier_reply`) and by `dispatch_v2_set_delivery_date`
(`dispatch_v2_delivery_date.ts`, `by_hand`; it overrides a reply date and
never touches the job status). The board also lists In Progress and
Rectification (seven statuses, Shaun 27 Oct 2026: extra materials are ordered
there), and those two stay Active whatever the install day. Each supplier
order carries a material stage (`dispatch_v2_material_stage.ts`: eight stages,
each waiting on us or the supplier); a person sets it only with
`dispatch_v2_set_material_stage` (`job_material_suppliers.material_stage*`),
and a newer send or a new line to order moves the shown stage on without a
write. Contract: `docs/dispatch-v2-board-contract.md`.

## `pricing_json` In List Reads: Project, And Keep The Response Byte-Identical

`jobs.pricing_json` is a full quote blob and the same list/feed rule applies.
`ops-api` `pipeline` reads it for every active job (~hundreds of rows) only to
derive `value` and the fencing neighbour badge, so it projects four JSON paths
(`PIPELINE_PRICING_PROJECTION`) instead of the column. Two constraints that are
easy to break:

- Use `->`, not `->>`. `->>` coerces to text, so a numeric total would come back
  as a string and change the response's runtime value types.
- The aliases sit exactly where `pricing_json` used to sit in the select list,
  and `stripPipelinePricingAliases` removes them before the response — that
  preserves the previous JSON key order byte for byte. Adding a projection key
  means adding it to `PIPELINE_PRICING_PROJECTION` only; the alias list and the
  null-path list are derived from it, never restated.

A row whose `pricing_json` is a JSON-encoded STRING makes all four paths return
SQL NULL. A second server-side probe is restricted to fencing rows with a
non-null, non-empty blob and all four paths null; it re-reads only those
candidates and recovers the neighbour array, reproducing the old
`JSON.parse(string)` branch. The empty-object exclusion is load-bearing: without
it, 56 live fencing rows match but all 56 blobs are `{}` (112 bytes total) and
cannot be used. With it, a read-only check on 2026-07-20 returned zero candidates.
The fallback recovers neighbours ONLY — the old `value` chain read properties off
the raw column, so a string blob yielded 0 there, and "fixing" it would be a
behaviour change. The probe logs and degrades rather than failing the board if it
errors, and it is skipped entirely when the endpoint's `type` filter is set to
anything other than `fencing`.

The probe is hard-capped at `PIPELINE_MALFORMED_PRICING_LIMIT` (100 rows). The
null-path predicates describe today's blob shape, not an invariant: if the
fencing quote format stops writing those exact paths, every non-empty fencing row
becomes a candidate and an uncapped probe would refetch full blobs up to the
PostgREST 1000-row ceiling on every `pipeline` request — silently restoring the
payload this projection removes. Hitting the cap is a data problem to clean up
separately, so the probe `console.warn`s loudly and leaves neighbours beyond the
cap unrecovered rather than degrading quietly.

Related pre-existing behaviour, deliberately unchanged: `ops_summary`'s
`today_schedule` omits `job_number`, and its `not_invoiced` attention items emit
`client`/`suburb` as `undefined` because the active-jobs read never selected
`client_name`/`site_suburb`. `OPS_SUMMARY_ACTIVE_JOB_COLUMNS` (`id, status,
type`) preserves both omissions exactly — it is NOT a regression introduced by
the narrowing. Populating either would be an API change, not a performance
change.

## `job_intelligence` Shape Differs Between Live and Migrations

`computeReadiness` reads `assignment_count`, `po_count`, `wo_count`,
`deposit_paid`, `all_pos_delivery_confirmed`, `doc_types`, `quoted_amount` and
`job_type` off `job_intelligence`. Whether it finds them depends on the database:

- **Migration-provisioned** (fresh `supabase start`, preview branch, CI):
  `job_intelligence` is the MATERIALIZED VIEW from
  `20260319000002_readiness_engine.sql`, and it carries all eight. No migration
  drops it — `20260407000001_job_intelligence.sql` is `CREATE TABLE IF NOT
  EXISTS`, which silently no-ops against the existing MV since an MV and a table
  share the relation namespace.
- **Live production**: a TABLE of AI-intelligence fields (`risk_level`,
  `ai_summary`, `financials`, …) without those eight. It did not get that way from
  these migrations.

The two environments genuinely disagree, so code reading `job_intelligence` must
not hardcode either shape — the calendar uses a plain `select('*')`, which is
drift-proof in both directions and keeps readiness output identical on each.
Closing the drift is a separate task.

## Measure The Deployed Thing, Or Say You Did Not

A claim about what production DOES must be answered by production. Not by this
repo's constants, not by a commit count, not by a stored row — those tell you what
production did at some past moment, and the gap between that moment and now is
exactly where the wrong answer lives.

This has produced a confident, alarming and false diagnosis at least three times:
the dashboard gitlink (the Captain was told his cockpit was 29 commits stale when
it was already current — see that section), and twice on 2026-08-06, including
"the deployed ops-api still prices double-storey roof at $350" read off obligation
rows written seven hours BEFORE the deploy that fixed it. Production was correct.

The discipline, in order:

- **Ask the deployment.** An action, a served page, a response header.
- **If the action is not reachable** (auth class, no such endpoint), use an
  artifact produced **AFTER** the deploy — and check its timestamp against the
  deploy time, not against your own clock. Your run being recent proves nothing
  about the age of the row you read.
- **If neither exists, say "not observed".** That is a complete, honest answer.
  A confident number you did not measure is worse than an admitted gap, because
  the gap gets checked and the number gets believed.
- Ancestry, not lag: `git merge-base --is-ancestor <fix> <deployed>` answers "is
  this change live". A "behind by N" count does not, and can invert the truth.

Worked example, including the withdrawal and the check that catches it:
`docs/evidence/ses-item10-rules-clean-shadow-2026-08-06.md` §5a.

## A Wrong Column Name Reads As "No Data", Not As An Error

PostgREST rejects a select naming a column that does not exist with a 400
(`42703`), returning `data: null` and `error` set. Almost every call site here
destructures `{ data }` only, so the query degrades to zero rows: a $0 pipeline
figure, an empty digest, or an unmatched invoice looks exactly like a quiet week.
These bugs survive for months because nothing throws.

Two rules follow:

- Verify column names against the live schema (`information_schema.columns`),
  not against the migrations or what the surrounding code assumes. Live names
  that commonly surprise: `xero_invoices.invoice_date` / `.invoice_type` /
  `.fully_paid_on` (not `date` / `type` / `fully_paid_on_date`),
  `business_events.occurred_at` (not `created_at`), `jobs.site_address` /
  `.site_suburb` / `.type`, `trade_invoices.week_end` / `.subtotal_ex` /
  `.total_inc` / `.xero_bill_id`. Company identity is **not** on `jobs`: live
  `jobs` has no `requesting_company_slug`, `requesting_company_id`, or
  `external_ref` — those live on `makesafe_job_details` (and company rows on
  `makesafe_companies` via `requesting_company_id`). Selecting any of them from
  `jobs` is a production 400 (`column jobs.requesting_company_slug does not
  exist`); the mailer ops route shipped once on that phantom. Rename in the
  select with a PostgREST alias (`date:invoice_date`) so the response shape
  callers expect stays intact — but remember filters and `.order()` must use
  the REAL column name.
- On any batched read whose emptiness is business-meaningful, check `error`.
  `_shared/pgrest.ts` exports `logQueryErrors()` for labelling a
  `Promise.all` batch; single reads that must not silently skip work should
  `console.error` and bail (see xero-sync Strategy 2).

Two known-broken queries are deliberately left 400ing with a `NEEDS A DECISION`
comment rather than papered over, because dropping the filter would match the
wrong rows: quote-number search in `ops-api` (`quote_revisions.quote_number`)
and the inbox-to-PO domain matcher in `monitor-inbox`
(`purchase_orders.supplier_email`). Both need a join rewrite, not a rename.

## A Parked PR Has Two Opposite Diagnoses; Read The Job, Not The Badge

`deno-check` is the ONE required status on `main` (branch protection,
`strict: false`), so a PR that never REGISTERS it is unmergeable by cause and
looks identical from a badge to one whose runner never started. The remedies are
opposite, and the discriminator is per job, at the forge:

- **Registered, never ran** — `gh-axi run list --branch <b>` returns a run, and
  the job has `steps: []`, `runner_name: ""`, and ~15m00s between `started_at`
  and `completed_at` with `conclusion: cancelled`. That 15 minutes is GitHub's
  queue timeout, not a workflow timeout (`deno-check` sets no `timeout-minutes`) —
  it is starvation. **`gh-axi run rerun <id> --failed` fixes it**, on the same
  head SHA, no new commit. Verified on PRs #629/#630: the re-run took a runner in
  under 2s and both jobs went green in ~35s.
- **Never registered** — `run list --branch` returns `count: 0`. The diff matched
  no `paths:` entry in `.github/workflows/pr-check.yml`. **Re-running is
  impossible; the fix is the trigger.** Never manufacture a code edit to trip the
  filter.

Beware two readings that mislead. `gh-axi pr checks` renders a **cancelled** job
as `skip`, so the rollup understates a starved job as a skip — always confirm
with `run view <id>`. And a rollup only reflects the LATEST run per check name:
PR #630 had a green `deno-check` in run `31121700604` that a later starved run
masked.

The `paths:` list is the whole gate, and its own comments record four earlier
instances of the same class (watchdog-only, migrations-only, scripts-only,
`data/`+root-`*.md`). `docs/**` was the fifth (PR #631, all three files under
`docs/evidence/`). Adding a path weakens nothing: both jobs diff for their own
inputs and no-op to pass when none changed. Any new top-level path that can be
changed ALONE must be added there or PRs touching only it sit at
`mergeStateStatus: BLOCKED` with zero checks forever.

Path filters for `pull_request` are evaluated against the merge ref, so a
trigger fix landing on `main` does not retroactively register a check on an
already-open PR — that PR needs a `synchronize` event
(`gh-axi pr update-branch <n>`) before the check appears.

## New Evidence Code Writes Through `capture_business_event`

New code that saves evidence into `business_events` calls the SQL writer
`capture_business_event(p_row jsonb)` (`20260924100000`), never a direct insert
or `recordEvidence`. It is keyed on `provider_message_id` only, stamps
`occurred_at` itself, refuses writer-owned and unknown fields, requires
`metadata.capture_mode` (`live`, `backfill`, `relink`), lets the ladder place
the row, and on a duplicate may only upgrade a non-direct link to a verified
direct writer job id (`metadata.upgraded_from`). A GHL message row is built only
by `_shared/evidence/ghl_message.ts` (`thread_key` always null). Its PostgreSQL
contract feeds rows copied from that builder's output. Nothing checks that the
copy still matches the builder, so change both together.

## Context Migrations: Six Ledger Rows Have No Repository File

Production's migration ledger carries six hand-applied context rows from 14 Sep 2026
with no file here (`20260914010227`, `20260914010726`, `20260914011949`,
`20260914012038`, `20260914012058`, `20260914022554`). The apply lane iterates
repository files, so they need no alias or exclusion, but the versions are
RESERVED: a repo file at one of them is silently treated as applied (same name)
or fails the deploy as a collision (different name). The B3 custody packet was
re-dated to `20260916120000` / `20260916120100` for the same reason; the three
ledgered B1/B2 files must stay byte-identical to main. The nine-argument
`persist_luna_context_revision` and `current_job_context_facts` read source
time as `coalesce(event_at, occurred_at)` (`20260917120000`); do not restore
an `event_at`-only gate — production almost never populates `event_at`.
The captain heartbeat is `GET ops-api?action=context_pipeline_status`
(migration `20260917210000`). Field contract: `docs/context/pipeline-status.md`.
Since F1 (`20260924020000`) it is a composer: `context_core_status()` keys stay
top-level and each owner slice replaces only its own block sub-function
(`cadence`, `capture_sources`, `ghl_capture`, `booking_capture`, `parties`, and
F1b's `email_capture`, `transcript_capture`, `money`, `bucket`); only the
foundation owner (F1, F1b `20260924152100`) edits `context_pipeline_status()`.
A migration whose guard pins another owner's function body breaks its own
re-apply contract when that owner moves on; the contract stands the pinned
body back up inside its rolled-back transaction (C1d does this for F1's
`record_capture_run`). "Linked" is
`context_linked_status()`; never re-list the linked statuses in new SQL.
The ops-api request-actor and `actor_missing` contract is owned by
[`docs/context/pipeline-status.md`](docs/context/pipeline-status.md).
The heartbeat hit the API statement timeout (57014, 8 s): never call
`context_extraction_candidates` from it (the pre-K1 body detoasted
`jobs.scope_json` per event, 15.5 s live); `ready_jobs` is
`context_ready_jobs_count`, which K1 made a count of the due-rule candidates
read (still capped at 400 jobs: a list size, not the call budget). Change both
together. A per-row SQL helper must not
carry `SET search_path` (blocks inlining; schema-qualify operators instead),
and a per-row predicate must not `to_jsonb()` a `business_events` or `jobs` row.
Booking-lane context hangar (`20260921140000`): `context_contact_jobs` counts a
`draft` only when the contact has no non-draft open job (coverage already
counted draft as open); draft-only still pins, draft plus a live job stays on
the live job, two or more drafts and no live job go to Luna, none stays
unpinned; identity is GHL contact id only, never a name. Luna kind `job_brief` is the whole per-job "where is it at" text on
`job_context` (no auto-expiry). `ensure_booking_draft_job(p_ghl_contact_id,
p_type default fencing, p_org_id, p_client jsonb)` is the idempotent mint —
callable, no trigger/cron/backfill. Merge to main auto-applies it. Context
migration lanes: `scripts/test-context-b1.sh`, `scripts/test-context-b3.sh`
(disposable localhost Postgres, applies the new migrations twice). Record:
`docs/context/b3-fact-custody.md`.

Extraction cadence (K1, `20260924030000`): when a job is read is decided in
SQL from the evidence, never by a daily clock. Every number is in
`context_cadence_policy()` (changed only by migration; `live_since` is the
first apply time and rows captured before it never wake), except the live
reserve, which is in `context_cadence_settings`. That includes the day's model
call budget (owner ruling 6 Oct 2026, `20261006060000`: `model_call_cap` 1,000,
`morning_cap` 750, `attribution_calls_day` 300; the vision ceiling, 500, is in
`context_document_vision_policy()`). The admission, `context_ledger_budget`, the
vision admission and the heartbeat read them there; never write a cap number
into a reader again. Raising the cap also moves the `ordinal` CHECK on
`context_model_call_reservations` and the `context_ledger_settings` bounds, and
the Luna worker's `CONTEXT_DAILY_RUN_CAP` (secureworks-jarvis) first, because
the worker refuses a reservation numbered above it. A replacement of the policy
keeps `live_since`'s text: guard it with that text masked. The one judgement is
`context_jobs_cadence(uuid[])`; the claim, candidates, freshness and status
all read it, so never re-derive "due" elsewhere. The one exception to
`live_since` is the catch-up list (`20260924220000`, `context_catchup_jobs`,
written by `context_catchup_request` and, one tier at a time,
`context_catchup_request_backlog` (`20261004100000`)): a listed job is due inside
that same judgement until `done` runs have re-read every row
(`context_catchup_reads`, receipts or not; a row in mode `unread` reads only
rows with no `luna_v2` receipt); field contract in `docs/context/pipeline-status.md`. The one unread definition is
the inlinable `context_unread_rows(uuid[])` (no SET clause, on purpose). The
BEFORE INSERT trigger stamps `metadata.written_as` from the request role and
overwrites what the writer sent; only `service_role` rows wake a read or enter
a batch. `context_extraction_events` returns exact rows because
`persist_luna_context_revision` compares them byte for byte; per-row `ours` and
`older_context` come from `context_extraction_event_flags`.

The owner's definition of done (rows 1 to 14) is measured by
`context_scorecard(as_of)` and, per job, `context_scorecard_jobs(after,
limit, as_of)` (W11 `20261006032000`, v2 `20261007120000`; staff door
`ops-api?action=context_scorecard`, which accepts the v1 and v2 answers).
Since v2 the job rows read only the live jobs the lead rule keeps monitored
(`context_lead_monitored_jobs`), reading is the new AI reader's (row 6: an
item is read once the job's live ledger reading's `evidence_until` covers its
`landed_at`; never a shadow reading, never the retired fact reader), and each
row reads its slice's own read, never a re-derivation: row 2
`context_party_roles_lanes`, row 3 `context_placement_grades_newest` and
`context_placement_misfile_counts` (a row on a holding job is a known
misfile; every customer message counts, a prospect's with no job yet too,
until the owner rules on prospects, so its lanes count what the placement
grade's population counts), row 4 `context_history_crm_summary` (done = loaded
or tried with no CRM contact) and the Xero top-up, rows 7 to 9
`context_item_kinds` and `context_grades_newest` (row 9 also needs the story
switch `feature_flags.context_job_story_v1` on now, not only at the test run:
done means green and live), row 10 `context_scorecard_run_status(as_of)->'lane'`
as it is, row 14 `context_email_history_reach`. Shares round down, never up.
Both reads carry `statement_timeout = 50s`, which PostgREST hoists, so the
door's 8 s role timeout does not cut the card. While a later body is live,
W11's contract stands W11's three bodies back up (`w11_scorecard.sql`).
Every threshold, including each capture lane's quiet limit in Perth working
minutes and the 3-run history stall rule, lives only in
`context_scorecard_policy()`; change it there by migration, never in a caller.
A row SQL cannot measure stays red with the reason; never make it green in code.
Its crew and staff lane is a row marked `metadata.recipient_role` crew or staff
or an outbound text in one of our crew or staff templates, read exactly as the
classifier's template rule reads one, never L1d's `other` (`20261006034000`).
W11's guard checks only its comment prefix, which that lane rule keeps: build
a scorecard change on the live lane body, never on W11's.
The hourly run (`20261007040000`): pg_cron `context-scorecard-hourly` (minute 40
UTC) calls `context_scorecard_record_run('cron')`, which stores every run in
`context_scorecard_runs` (a failed, timed-out or unreadable scorecard is a failed
run with its code, never a gap) and writes nothing else; its numbers are in
`context_scorecard_run_policy()`. Red rows are reported only through
`context_scorecard_run_status(as_of)`: its `report.message` is the one line the
hourly reader passes on (red rows, a failing streak since when, or no run for 75
minutes; null when nothing is red), and the reader then records
`context_scorecard_record_receipt('rayleigh', report.run_id, report.red_rows)`.
Row 10's `hourly_run` lane (`->'lane'`) is green only while a reader the policy
names has a receipt under 75 minutes old, so pg_cron alone never makes it green.
Never write these rows to `ai_alerts` without the owner's yes: Jarvis loads every
open red and amber `ai_alerts` row into every agent's memory (amber first, a few
rows per agent) and its alert tool lists them in the staff chats.

Rows 7, 8 and 9 (owner ruling 7 Oct 2026: the ledger items, the job story
card, the agent test) read their graded samples from `context_grades`
(`20261007090000`) through `context_grades_newest(as_of)` (always ledger,
story, agent; a pass share is never rounded up; no bar lives there, the bars
stay in `context_scorecard_policy()`), and row 7's catalogue lane reads
`context_item_kinds()`, whose `accepted` is read live from the store's
`item_type` check. A new ledger item kind therefore also publishes its meaning
there, widens `context_grades_item_type` and updates that case's catalogue
checks, in one migration. A unit passes only by `context_grade_passed`;
verdicts are codes, counts and row ids (`context_grade_verdicts_problem`
refuses words, and the answer key's loop ids, some of which carry a first
name, are never stored) and carry every test of their kind, so an ungraded
test never reads as passed. Row 8's lane reads the per-test counts in
`tests` (T3 message, T4 and the unseen first lines have sample-wide bars),
never `passed = units`. A sample counts as measured on the new reader, live,
only when `readings.gated_on_live = units` and, for the agent test,
`run.story_flag_on = units`: each T7 call records its run's story flag and
ledger mode and the job's reading live at the run. A grade enters only through
`scripts/context-grades-load.sql` and leaves only through its undo, both
guarded and run with the owner's go; the service role may insert a grade but
never change or delete one.

Who-to-whom is `metadata.party_roles`, stamped only by the trigger
`context_party_roles_business_event` from `context_message_party_roles(e)` (v1
`20261005200000`, v2 `20261006000000`, v3 `20261006034000`, v4
`20261007060000`); it never places a row or writes a ladder-owned key. Rule
order: L1d's label or a writer marker (copied), then our own crew and staff
templates on an outbound text (`context_internal_text_role`'s patterns read
through `context_event_text`, plus the roof report make-safe alert to crew;
basis `our_template`), then the v1 and v2 key rules; where v2 collects
signals, v4 adds records only, never a name: an open opportunity in the CRM
rosters (`sales_booking_packs` kind `roster`; only on a row on no job, since an
opportunity elsewhere says nothing of a job's customer), a gov.au domain (role
`council`, basis `council` as in v3, the one Jev's later truth reads a
council by), our material orders' addresses and domains, a Xero bill of a known
supplier named in an inbound subject, a make-safe company's own invoice or
report domain; one role only when every signal agrees. Last, a call
transcript takes its call's roles, basis and audience when they differ
(`from_call`), never over its own `job_customer` or `job_party` reading: from
a call on the same job (or both on none), or from elsewhere only a
non-customer reading and only when the transcript's own counterpart is
unknown, so readers keyed on `job_customer` or `any_job_customer` read the two
alike. The
classifier never calls `context_internal_text_role` or another ladder-private
helper: the service role previews the classifier, and the `20261006034000`
and `20261007060000` cases call it as `service_role` in a fresh session. Row
2's read is `context_party_roles_lanes(as_of, days)` (stored stamps per lane,
unknowns by basis, customers with no job yet); it replaces no scorecard
function. The trigger stamps a row on insert and re-stamps it whenever a
writer updates `job_id`, `contact_id`, `direction`, `metadata`, `payload`,
`event_type` or `channel` (a relink, a dedupe mark), always with the live
classifier; a row nobody writes keeps its stamp until a hand-run re-stamp,
`scripts/context-party-roles-v4-backfill.sql` (a metadata-only write so the
trigger re-stamps, in three passes because the CRM rule reads other rows'
crew stamps and a transcript reads its call's; it refuses a batch that lowers
the live scorecard's row 3 unless the owner accepted that drop; the undo
restores the saved stamp with the trigger off; the v3 one refuses once v4 is
live). A re-stamp's shares are a one-time high: a new row is read once, at
capture, often before a prospect's opportunity reaches the cached CRM roster
(refreshed only when the sales booking page loads) or a supplier's Xero bill
reaches our copy. So a version stamp alone never proves a backfill ran; its
run key does. A later change to
the classifier updates these contract touch points: v1's (`20261005200000`)
version and comment checks and its re-apply skip; v2's (`20261006000000`)
version and comment checks; the `20261006034000` case's classifier pin (it
accepts v4's md5), its re-apply (which stands v3 back up from
`v3_message_party_roles.sql` in the `20261007060000` case) and its break proof
(which runs v4's down first); and the `20261007060000` case's pins, re-apply
and break proof. A change to `20261006034000`'s other two functions (scorecard
lane rule, parties status block) also moves F1b's md5 pin on the parties block
(`20260924152100`); a change to a body a case only pins, such as L1d's
`context_internal_text_role`, stands the pinned body back up in its re-apply,
as C1d does. Behaviour checks in the earlier cases (and W11's and S-M1's) run
against whatever body is live. S-M1's, v2's and v3's re-applies stand back up
only their own body (`sm1_parties_status.sql`, `v2_message_party_roles.sql`,
`v3_message_party_roles.sql`) whenever the live body is not theirs, so a
change to one function never breaks a contract about another; an earlier
contract stands back up the one body it needs that way, never by running a
later migration's whole down.

A new pg_cron job that writes evidence is scheduled already gated
(`... WHERE public.automation_lane_enabled('<lane>')`) and added to
`automation_switch_cron_lanes()` in the same migration, so the switch's wrap and
unwrap know it; the GHL message reconciler (C1d) is the worked example:
`docs/context/ghl-message-reconcile.md`. Two open slices that each add a row
must not each pin the other's body away: build on every body that may be live
(B-5's and any sibling slice's that may merge first, each plus your row),
accept a list that already names your job (left alone), write the same combined
body whichever of you applies second (one md5 in either merge order), and give
each pre-image back in the rollback (`20261007080000` with `20261007050000` is
the worked example).

Attribution ladder step 1 matching is owned by
`docs/context/b2-capture-attribution.md` (`20260923230000`). Each later ladder
change replaces the whole `resolve_context_attribution` body and must follow
the pre-image guard in that document. Since P1a (`20260924140000`) the ONE
candidate set is `context_contact_jobs_at(contact, at)` (jobs as they stood at
the message time, lead window, contactless siblings by phone or email);
terminal time is when the job last became terminal, not a later archive.
Never re-derive candidates from today's open jobs (`context_contact_jobs`),
and never treat a GHL conversation key as a job thread. A later ladder slice
must also widen the md5 lists in the earlier ladder contracts it supersedes.
Since P1b (`20260924160000`) the ONE reopen path is
`context_reconsider_contact(contact, since, reason, job)`, called by the job
insert trigger over the new job's lead window (no contact: nothing). It moves
only bucket, `unplaced`, `pending_luna` and contact-rule rows (`single_open`,
`single_line`, `luna`), once per job, and stamps `capture_mode='relink'`
only on unplaced and sibling reopen (first bind keeps its mode); never add
a second reopen path, and a new reason (sites' `party_linked`) replaces
its body.

Luna's answer carries an outcome (`job`, `several`, `undecided`); the last two
rest the row as `unplaced`, attribution asks are recorded per row with backoff
and capped at the policy's `attribution_calls_day` of the day's calls (60 of 400
in `20260924060000`; 300 of 1,000 since `20261006060000`). Contract and the
three-argument call (no outcome argument): `docs/context/a1-attribution-attempts.md`.

## Placement Keys Are One Rule In Two Languages; Never Index `jobs` On A Revoked Function

`20260924183000_context_unlinked_census.sql` (slice B0) owns the placement
keys: `context_phone_key`, `context_email_key`, `context_address_key` /
`_loose_keys` / `_mentions`, `context_job_ref_tokens`, `context_ref_jobs`,
`context_event_identity`, `context_contact_for_key`. Their TypeScript twin is
`_shared/job_refs.ts`, and ONE fixture table (`_shared/job_refs_fixtures.ts`)
was copied into the SQL contract. Nothing checks that the two still agree, so
change a key in both places; later slices
(P4, money MN4, sites) consume these rather than writing another normaliser.
An address with no street-type word has no exact key: it can only match
loosely, and a loose match never places a row.

Index maintenance checks EXECUTE as the WRITING role, so an expression index on
a function revoked from anon/authenticated makes every `jobs` write by those
roles fail with `permission denied for function`. Index built-in expressions
only (`upper(job_number)`, the phone's right 9 digits, `lower(btrim(client_email))`)
and confirm with the key function after the lookup.

The unlinked census (ops-api `context_unlinked_census` / `context_unlinked_rows`,
staff-only GET) is resumable because the API roles stop any statement at 8 s:
each RPC call reads for at most 7 s and returns `next`, and the ops-api door
follows it and adds the parts up. `attribution_checked_at` is not a re-stamp
signal (every re-run re-checks every bucket row); a re-stamped legacy row is
one with a stripped hint that was recorded before the ladder existed.
`bucket_24h.restamped_legacy_rechecked_24h` is an UPPER BOUND (at most this
many re-stamps happened in the last 24 hours): the hint carries no time and
every re-run re-checks bucket rows, so an exact count needs the placement
track to stamp the hint with its time (a named follow-up, not B0).

## The Ledger Store Says Whose Call A Transcript Is, And Never Takes The Reader's Word For Whose Row

`context_ledger_call_customer` (`20261007150000`) is the one rule for whose words a call
transcript holds: a call row on its job (`ghl:<id>`) decides first; with none (a
transcribe-call transcript's `ghl_call_id` is `<contact>:<instant>`, and a call row may
sit unplaced or on another job), the transcript's own stamp decides, the customer's only on
`job_customer` with the row's CRM contact the job's own. The packet gives every transcript
`call_customer` true, false or `"unknown"`, never a bare null (both readers once read null
as "not this job's customer" and put the customer's own calls on someone else). A model item
whose words say a row is someone else's, its sender or caller another person than this job's
customer or a label saying so (`context_ledger_elsewhere_claim`, one engine-neutral pattern the
reader mirrors), is refused `elsewhere_unsupported` when a cited row is the customer's own words,
when a cited row that is not a record or our own text, email or note (a transcript never is) is
not someone else's by its own stamp, or when none is (`context_ledger_row_elsewhere`: only a stamp
naming another job's customer or party or a lead, never our own people, a supplier, a builder, a
party on this job or an unknown caller; the packet carries the same reason on each row as
`elsewhere`). A claim that a row concerns or belongs to another job is the reader's placement
judgement and stands. Widen the pattern and the row rule in the store, never in a caller. The
packet's `siblings` section (`context_ledger_siblings`) is the same client's (CRM contact, or a client
email that is not ours) and the same work order's (`context_ledger_work_order_key`) other jobs,
never by name, as context only: a sibling's rows are never this job's citations. A PAID invoice
closes a payment item at the end of its paid Perth day (`context_ledger_paid_close_at`), in an
item and in a transition alike. The packet stays `ledger-packet-v1` (the reader refuses any
other version): add fields, never rename or retype one.

## A Reading's Unread Rows Have One Rule

`context_ledger_row_unread(landed_at, automated, evidence_until)` (`20261009132000`) is the one
rule for a row a ledger reading has not read: a `context_ledger_evidence_rows` row that is not
automated and landed after the reading's `evidence_until` (counts leave copies out). The judge
(an update is not held by the backoff for such a row that landed after the last failed read; a
waiting shadow answers a live reading's rebuild only with none), the due order (within a priority
updates first, each group by the longest wait), the go-live sweep (`context_ledger_promote_shadow`
skips a shadow with one, `unread_rows`) and the story's ledger read (`unread_rows`, so
`meta.ledger.stale` and the not-known line) all read it; never re-derive it. `new_evidence` still
counts every row, so an automated-only update stays cheap. Finish's auto-promote is not gated on
purpose: its reading read every row landed by its claim, and a shadow held beside a live reading
is never updated. A later change to those four bodies rolls this migration back first in the lead
cutoff, story safety and story fixups re-applies and the lead cutoff break proof.

## The Notes Due List Carries Its Own Time Limit

`context_ledger_due(integer)` carries `statement_timeout = 45s` (`20261115092000`). PostgREST
hoists it onto the request, so the notes worker's call may run 45 s where the service role's
own limit is 30 s; the worker waits 43 s for that one call (`databaseCallTimeoutMs`,
secureworks-jarvis) and 28 s for every other. The call took 21.7 s and 27.1 s on production on
15 Nov 2026 and stopped the reader on 2 and 3 Nov at the old limit. Three things follow. A
later `CREATE OR REPLACE` of the due list must say `SET statement_timeout = '45s'` or it drops
the setting without a word (an edit made through `pg_get_functiondef`, as `20261104175000`
does, keeps it, provided the definition it pins includes the setting). The rollbacks that
replace the function (`20261102210000`'s and earlier) drop it too, and `20261104175000` pins
the whole definition, so its rollback and a re-run of it both refuse while it is set: roll
`20261115092000` back first and apply it again after. The five earlier contracts that pin
the due list's settings accept it with or without this one (ledger store, notes freshness,
scoping pipeline, finished wake, rebuild order); a new setting on it widens those five.
The time limit is room, not a fix: the judge (9.5 s) and the unread-row ordering (4.3 s for 76
due jobs) are where the time goes.

## The Job Story Sorts Text In C Order

Production's collation is ICU `en-US` (letters compared without case first,
`_` and `-` before digits), CI's Postgres is glibc `en_US` (spaces and
punctuation ignored) and the Jarvis reader compares code units, so one text
sort reads three ways.
In the record layer and the story (`20261006011000`, `20261006014000`, fixed
in `20261006033000`) every text sort or tiebreak that reaches the output says
`COLLATE "C"`, with a full tiebreak where rows can tie; a new one must too, and
its contract asserts the C order on names that differ by case. An aggregate
with `DISTINCT` needs the same `COLLATE "C"` on its argument and its `ORDER BY`;
`jsonb_agg(DISTINCT <jsonb>)` orders strings in the database collation (no
`COLLATE` reaches inside jsonb), so dedupe in a subquery and order by the text
fields. A body that replaces one of these functions keeps its slice name first
in its comment (`Job record (20261006011000)...`, `Job story (20261006014000)...`):
the 972 contracts and the story's re-apply guard read it. A timeline line
citing `job_events` has the event type as its `state` when the ledger store
lets that type close a matter (`not_delivered` when it names a document nobody
received), so a reader applies `context_ledger_job_event_closes` to the state,
never to the words. An old-inbox mail stays on a job only while its saved copy sits
on no job or on a job that is not live (the judge's live set: never archived,
complete, completed, cancelled, lost, a draft or holding); a copy on another live
job decides where it belongs (the job conversation's rule R0), in the story, the
reader's evidence and the citation check alike. One kept on a job because its saved
copy sits elsewhere joined that job's evidence no earlier than `20261006040000`'s
first apply, its copies' landing, the placement review taking a copy off a job and
the last change of a non-live job holding a copy (`context_ledger_mail_copies`):
take its time from `context_ledger_evidence_rows.landed_at`, never `processed_at`,
or a reading built before then reads as having read it. A stored ledger citation is
re-checked by the citation check's current rules in the story's ledger read and the
judge (`context_job_story_ledger`, `citation_moved`); a reading with an item hidden
is no all-clear. On builder work the job's CRM contact and client email are the
insured's only when the make-safe details name the builder and none of the job's contact
details (CRM contact, client phone, client email) sits on another client's job
(`context_job_story_meta.contact_shared`); then their messages never change whose move on
what the builder owes, and the line names them the insured's. Otherwise (a contact shared
across clients is a builder's or an agent's) the line calls them the job contact's, they
hold the move as the customer's do, and who never gives the insured that contact.
`context_ledger_mail_copies` reads
every copy key by an index (source pointer, graph key, sender at the mail's
instant, payload key at the mail's instant); a read over many mails (the judge's)
never takes a `payload @>` look-up per mail: the payload index answers each in
about 0.8 ms and almost all find nothing. A CRM text loaded from the CRM's cache
(`ghl_sms_cache_backfill`) is at its CRM time (`context_job_record_crm_time`) in
the story (on the job or placed on no job), the reader's evidence and the citation
check alike; one dated more than 30 days before the job was created is in none of
them as the customer's words. The cache itself does not keep that time: it holds
only a contact's newest messages and every sync writes the row over, so the time is
kept in `context_crm_message_times` (trigger `context_crm_message_times_keep` on
every cache write) and read from there first; its rollback keeps that table, since
the times are kept nowhere else. A backfilled text whose time was never kept is time
unknown, never its load time, and is never the customer's words, evidence or a
citation. On a job, a party-roles label naming another job's customer
(`any_job_customer`) is no evidence of this job's customer (its own contact and
client email decide), and mail from our own addresses (our domains, a person in
`public.users`) is never the customer's (`context_job_record_messages.customer_side`).
A story loop's `status` is `open` or `closing_evidence` when it is a move;
`not_due` (R8 before the work is done, while the job is in rectification, or while
work reopened after it was recorded finished is not finished again) and
`unconfirmed` (R8 whose amount a C2 check leaves unknown) are never a move, the
first line's item or a reason for whose move.

## The Card Sets Aside AI Notes Nobody Owes Now

Since `20261115130000` `context_job_story` assembles the card, asks the pure
`context_job_story_rest` which standalone AI notes are not owed now (`said`: a claim the
reader marked `needs_reply` false that blocks no step; `stage_passed`: blocks a step the phase
has passed and was raised before it; `old`: plainly open (never `closing_evidence`), opened,
and due if dated, more than `context_job_story_rest_policy().max_age_days` Perth days ago),
and only when there are any assembles again with those items' status `rested` and adds
`rested` (held-marked like the other sections) to the card. Money (payment or deposit blocks,
an invoice, payment or refund about-key, a dollar amount in the words), a person's or locked
note and a note attached to a record loop are never set aside, and nothing is written. This
is the one rule in the story that moves with the clock: a note crossing the age line leaves
`loops`, so `context_job_story_card_hash` moves once and the saved story reads stale once
(the rewrite queue does not read the hash). A rested requested or offered agreement still
shows in `agreements`, with status `rested`. Do not move this into the assembler (its body is
md5-pinned). A later story read replaces this body and must run this down first wherever an
earlier contract runs `20261030161813`'s down, as those 21 sites now do.

## A Finished Job's Card Reads Xero's Answer

Since `20261116060000` `context_job_story_rest` also sets aside, before the money guard, the
standalone AI notes the records already answer: `paid` (about one of the job's own invoices that
Xero shows `PAID` with nothing owing, when someone other than us owes it, it is a claim needing no
reply, or it is the reader's "Invoice record:" copy; or about a payment someone other than us
owes, or a claim about money needing no reply, on a job whose status is in the policy's
`closed_statuses` with every invoice paid, no draft, and `context_job_story_money_settled`:
nothing known left to invoice and nothing placed on no job), `supplier` (about a bill in the
card's `money.supplier_bills`, by number, owed by us to someone other than the customer), `office` (`other:other-job`), `courtesy`
(we asked for a review), and a deposit note someone else owes once the work is done with nothing
owing. Refund, overpayment, credit or double-payment words or about-keys are never set aside by
these. A completion matter or an undated visit we owe rests only once the office has closed the job (a dated `booking:YYYY-MM-DD` on or before the phase began rests on its own). A note with no `blocks`
holds up the step its about-key's first word names in the policy's `about_step` (a visit's
arrangements: the install), and a job at invoice, payment or complete has passed completion (6).
`context_job_story_closed_paid` then reads a job the office closed with every invoice paid as
phase `complete` (`now.closed_paid`). A later story read must run
`20261116060000_context_story_finished_notes_down.sql` before `20261115130000`'s down wherever
those 21 contract sites unwind the story.

## A Lead Not Followed Up Has One Rule

`context_lead_monitored_jobs(job_ids, as_of)` (`20261007010000`, drafts and
windows by type since `20261009133000`; null ids means every live job, a draft
only while monitored and, since `20261012093500`, a finished job only while its
customer has written on it inside 30 days, state `finished_awake`) and
`context_lead_monitored(job, as_of)`, which returns that
job's same row (`job_id`, `monitored`, `state`, ...; no row for an unknown job),
are the owner's lead rule (7 Oct 2026, widened 9 Oct), the only one. The window is
`context_lead_window_hours(type)`: 1008 hours (6 weeks) for a patio job, 672 for
fencing and every other type; change it there. A draft (scoping, and patio
quoting, which stays at draft until accepted) is monitored only inside its window
after the newer of its newest real activity on the draft itself (a non-automated
message, never mail among our own people; the customer's old-inbox mail from the
client's address; a quote sent, viewed, accepted or declined; an app event other
than the machine rows, a scope save among them) and its creation; with no real
activity never (states `draft_active`, `draft_quiet`, `draft_no_activity`). A
draft the rule does not monitor is not live for the judge (`not_live`), the due
list judges only the drafts it monitors, and the story never says "Lead not
followed up" for a draft (only `now.monitored` is false). A job still at `quoted` with
a quote sent and no progress (no accepted quote, no Xero invoice or bill on the
job that is not voided or deleted, whatever its type, no standing booking, no
later status) stops being monitored its window after the newer of its newest
quote send (`job_documents` type `quote`, else `jobs.quoted_at`) and the
customer's newest inbound text, email or call wherever the story finds it: on
the job (`context_job_record_messages`), their old-inbox mail by address, their
CRM contact's rows placed on no job (the placement queue, the admin bucket, a
holding job) or on another job, and their mail by address with no CRM contact;
never mail from one of our own addresses entered as the client's. It is
monitored again the moment it progresses or the customer writes, and a quote
never sent starts no clock. Both functions are SECURITY DEFINER (the record
layer's crew and staff helper is not the service role's to call), service role
only. The story reads it (R7's words end "Lead not followed up since <day>:
...", the first line says so in place of whose move, `whose_move`
`not_followed_up`, `now.monitored`), the ledger judge blocks such a lead
(`lead_not_monitored`, so it is never on the due list and a claim answers
`not_due`), and the scorecard reads the set function. Never re-derive the
window, the progress list or the contact sources in a caller. A set-returning
SQL helper called with a sub-select argument is never inlined and runs whole
(the rule reads `context_job_record_messages(ARRAY[l.id], k.t)` per lead for
that reason: 1.8 s against 13.5 s read one job at a time for every live job).
The story fixes and story safety contracts roll this migration back first in
their re-apply sections, as its own guard pins their bodies (and the scoping
pipeline, `20261009133000`, before it, in theirs and in the lead cutoff's, and
the finished wake, `20261012093500`, before that in all of them).

## The Saved Job Story Is Fresh By Its Digest, Never By The Clock

`20261009100000` keeps a job's written story (`context_job_story_texts`, one
current a job) and its rewrite queue (`context_job_story_requests`), behind
`feature_flags.context_job_story_text_v1` (created off; owner's word to turn
on). A story is fresh while its `card_hash` equals
`context_job_story_card_hash` of the card now: the story-digest-v1 projection
of the card's stable facts, never `as_of`, `built_at`, day counts or prose, so
the clock alone never makes a story stale. Change the digest, or how the card
is built, and every story reads stale once. "Something new happened" is
`context_job_story_enqueue_changed` alone; every number is in
`context_job_story_text_policy()`. A story call is phase `story` in
`reserve_context_model_call` (no run, the extraction lane, its own daily cap,
never inside the ledger's live reserve lines); the call budget and ledger store
contracts accept that admission body, and a later admission change widens the
same pins and rolls this migration back first where they run a down. The staff
door is `ops-api?action=job_overview` (GET, read only, transcript words never
in the answer) and `request_job_story` (POST, the verified caller asks). Field
contract: `docs/context/job-story-text.md`.

Since `20261028190000` the story's money is the database's, never the model's:
`context_job_story_book` writes fixed lines from Job Profit, the writer
(`luna-story:v4`) may write no dollar amount outside a complete copied line, and
the staff read returns the lines as `money` for the page to show word for word.
Freshness is `context_job_story_full_hash` (card hash plus the book's digest).
The sweep also wakes a story when `context_job_story_money_sig` moves from the
story's `checks.money_sig`, keeps waking a finished job for 30 days after
completion or its newest sign-off, and rewrites stories written without the
book only while fewer than 10 requests are open. Two traps it closes: the
sweep keeps every candidate before the lead rule (a capped list let refused
leads hold its head and nothing was queued), and an `unchanged` finish moves
`checks.money_sig` on (else a paid bill re-queues the job every tick). Book
days always carry their year, so the clock never changes its words. Ship the
writer first: the v3 writer never saves `money_sig`, so the sweep would keep
rewriting its stories.

A job with no current story is queued only by `context_job_story_enqueue_first`
(`20261115091000`): the changed-jobs sweep sees only jobs that already hold a
story, and production held none on 15 Nov 2026. Its reserve (60 of the day's
story calls kept for real changes) and open limit (5) are in
`context_job_story_first_policy()`; never queue first stories by hand or by
loosening the sweep. Contract: `docs/context/job-story-text.md`, "The queue".

## The Ladder Has One Entry And Two Bodies Until P4's Flag Is Retired

Since P4 (`20261002110000_context_unlinked_rules.sql`) every caller uses
`resolve_context_attribution(e)`, a one-line entry into
`resolve_context_attribution(e, p_preview, p_rules_on)`. With
`feature_flags.context_unlinked_rules_v1` off (missing or unreadable = off) it
runs `context_ladder_p1a`, P1a's live body plus a preview guard, a
`retired_at IS NULL` thread filter, step 1b (`20261003100000`, the row's own
`payload.job_id`) and the two internal-text rules (L1d `20261005090000`,
replacing L1c's `20261004200000`: an outbound row marked
`metadata.recipient_role` crew/staff, and one job reference on an outbound row
to a known non-customer contact, stay ON that job as internal communication,
labelled `metadata.audience` / `recipient_role`, never as the customer's
message) and L1e (`20261005170000`: a service-role row naming a job with no
`match_method` keeps it only on a row the reader never reads, rule
`writer_job`; step 1b skips a `payload.job_id` its writer declared a guess);
the contracts undo each and prove the rest byte for byte; with it on, the P4
rules plus step 1b, the L1d rules and L1e, under which a no-words or automated
row also keeps its custody job, and the held placement (L1f `20261006020000`,
widened by L1g `20261006035000`): a row a contact rule or Luna already put on
a job keeps it on a re-decision instead of going to review or the bucket while
that job is still one of the customer's live jobs at the message time (or none
is live, or it is one the review would offer), whatever newer job the customer
has. A newer job reopens a placed row only through P1b at its insert, which
moves contact-rule rows to review directly, never through the ladder; a draft
that goes live later reopens nothing. A retired
binding never places on either path, and P4 also owns both
`attribute_context_event_with_luna` overloads, which follow a thread only when
it is live and bound to one of the row's candidates. P4's rollback deletes
nothing: it re-keys retired rows (`retired:` prefix) before restoring P1a.
A later placement slice (P2, P3,
P-T) replaces the rules body in the 3-argument function, never the frozen
P1a copy, and must widen the successor md5 lists and the `\if` re-apply
guards in the L1, P1a, P1b, P4, L1b, L1c, L1d, L1e, L1f and L1g contracts, and
roll L1g, L1f, L1e, L1d, L1c, L1b then P4 back first in L1's break-contract
(each down refuses while a later body is live), exactly as P4 did for P1a.
Unplaced stage 1 (`20261014170000`, comment `L1g plus unplaced stage 1`) and
TP-04 (`20261029190000`) are the live successors of L1g; both are registered
cases, and every earlier ladder chain rolls them back first through
`20261029190000_context_ladder_holding_flag/roll_back_successors.sql`, so a
newer slice adds its own down to the top of that file. A holding job is
`lower(coalesce(metadata->>'do_not_schedule','')) = 'true'`, Job Profit's rule,
in every ladder candidate rule since TP-04; never write `NOT IN ('true','1')`
into a new one (`context_ladder_p1a` and the non-placement context readers
still carry that old spelling).

The writer check reads `metadata.written_as`, which the insert trigger now
stamps BEFORE the ladder as well as after: a writer-supplied value never
survives. The email sender is read through `context_event_identity`
(`payload.from` included); P1a's copy still reads `payload->>'email'` only,
which is why email never matched a customer before the flag. P1a's
two-argument `context_contact_jobs_at` is unchanged and still serves the Luna
guard and P1b; the rules use the keyed four-argument overload. Preview a
stored row with `context_attribution_preview(event_id, rules_on)` (writes
nothing) before trusting a rule change, and judge a placement by the job as
it stood at the message time, never by its status today: history loads place
old messages on jobs archived since (L1g evidence:
`docs/evidence/context-l1g-held-live-job-2026-10-06.md`). Contract and named rows:
`supabase/tests/migration-contracts/20261002110000_context_unlinked_rules/`.

## Right-Job Accuracy Is A Stored Graded Sample; A Holding Job Is Never A Job

Row 3's right-job share is read only from
`context_placement_grades_newest(as_of, population)` (`20261007070000`), one
sample per population (`customer_facing`, `xero_and_quotes`): the newest by draw
instant, a drawn item with no grade or an unsure verdict never right, shares
rounded down, no threshold inside. Read `right_of_all` (least of the right
shares x the lane's placed share at the draw), never the right share alone: row
3 counts every item, and 95% right of 95% placed is 90.25%. The bar is the
policy's: graded = drawn, drawn >= 100, `right_of_all` >= 0.95. Draw with
`context_placement_sample` and save its output whole (its `draw_digest` covers
the draw), grade from `context_placement_grade_card` (it never says how a row
was placed), load with `scripts/context-placement-grades-load.sql`, which takes
the saved draw and refuses a partial or edited one; brief:
`docs/context/placement-grading.md`. A job with `metadata.do_not_schedule`
(today only SWF-PDF-BUCKET) is never a customer's job: every row on it is a
misfile and every live thread binding to it misfiles the next email.
`context_placement_message_twin(e)` is the one copy check: another row holding
the same GHL message (id, event type, words) that stands in (placed and read, or
queued). A copy is marked `metadata.duplicate_of` (the 20261006031000
convention), never made a second live copy. `context_placement_misfile_plan()`
re-decides holding-job rows with the rules-on ladder in preview: duplicate
(follows its twin, marked), move (only when the ladder's own rule lands on the
job its payload names), review; every review row and every copy has its
guessed payload job set aside, so any candidate a reviewer picks is read and is
no misfile. A re-placed old row is stamped `capture_mode` relink: with
`live`, the Jarvis event listener reads a customer text whose `attributed_at`
is new as fresh news and cancels every pending proposal and nudge on its job,
and the cadence wakes a read. Never send a row with `metadata.luna_outcome`
back to Luna outside a named reopen. The repair, the thread retire and the
rules-on bucket re-run are hand-run scripts proved by
`scripts/test-context-placement-row3.sh`. Evidence:
`docs/evidence/context-placement-row3-2026-10-07.md`.

## Migrations Apply Before Edge Deploys

The production Edge Function workflow applies pending reviewed migrations before
deploying function code, then reruns the independent read-only schema gate.
The lane is documented in `docs/project-knowledge/EDGE_DEPLOY_LANE.md` and owned
by `scripts/apply-pending-migrations.sh`,
`scripts/migration-autoapply-exclusions.txt`,
`scripts/migration-autoapply-ledger-aliases.txt`,
`scripts/check-edge-schema-preflight.sh`, and
`scripts/edge-function-schema-requirements.txt`. The apply runner uses the
Management API, records a ledger row only after the migration transaction
succeeds, and never runs broad `db push`. Exact-file exclusions preserve audited
production ledger debt and fail closed on hash drift; serialized workflow runs
prevent concurrent deploys from racing the same pending migration.
The audited automatic boundary starts at version `20260722000001`; older sparse
production history remains in the manual lane.

Production carries migrations that are NOT in this repo (other lanes apply
directly through the Management API), so a new migration's version must be
checked against the LIVE ledger — `supabase_migrations.schema_migrations` — not
just against `supabase/migrations/`. A repository file whose version matches a
ledger row of a different name is a `ledger version/name collision` and fails the
whole deploy run before any migration or function ships. The fix is to renumber
the repository file (and its `supabase/rollbacks/` twin and every reference) to
an unused version, never to add an exclusion or alias — those account for
audited debt, not for a migration that still has to run. `bash
scripts/apply-pending-migrations.sh --dry-run` with a production
`SUPABASE_ACCESS_TOKEN` reproduces the gate read-only and is the cheap pre-merge
check. See the owning evidence document for incident-specific decisions.

The post-apply guard refuses only when a declared migration ledger version or
required queryable marker is absent; ledger name/checksum drift is advisory.
When a function selects a newly added column, keep the migration in the same
reviewed merge or land it first — otherwise the post-apply gate refuses deploy.
`jobs.quoted_value`
(`20260717000001_jobs_quoted_value_generated.sql`) is the current example:
`daily-digest` selects it, and as of 2026-07-20 the migration is still NOT
applied in production (a read-only check returned `42703`). **That means the four
`daily-digest` reads that select `quoted_value` are 400ing in production right
now** and, per the entry above, degrade to empty — the sales conversion,
pipeline, and margin-trend sections of the digest silently report zero. This is PRE-EXISTING and unrelated to the `ops-api` lean-read work; the fix
is to apply `20260717000001_jobs_quoted_value_generated.sql`. `ops-api` and
`reporting-api` do not select it — `reporting-api`'s `quoted_value` is a response
key derived from `pricing_json`, and `ops-api` `pipeline` deliberately projects
`pricing_json` paths instead so the read is not coupled to migration order.
Deterministic make-safe intake also requires
`20260721000001_makesafe_intake_production_controls.sql` and then
`20260721000002_makesafe_intake_full_open.sql` before its matching `ops-api`:
health and scan read those rollout/auth/selection columns. After the two
lineage-authority migrations below, apply
`20260724070000_makesafe_deterministic_standing_intake.sql` before its matching
`ops-api`: it permanently establishes bounded `deterministic` / `full_open`
standing authority (cap 10, empty exact allowlists). There is no legacy flip or
rollback ritual. Do not deploy code first. The 2026-07-24 lineage-authority correction
`20260724025815_makesafe_lineage_authority_corrections.sql` also lands before its
matching `ops-api`: the runtime reads effective source authority (and the guarded
`target_job_id` binding) from its append-only
`makesafe_intake_source_authority_corrections` /
`makesafe_intake_case_authority_corrections` ledgers. The migration only installs
those tables on a non-production database and applies the reviewed 335-case /
600-source false-`po:BOX` and AJ 70062 → SWMS-261055 data correction against the
exact production snapshot; it never writes a job, assignment, draft, status or
communication row. The second-round append-only overlay
`20260724062509_makesafe_lineage_authority_supersessions.sql` lands before its
matching `ops-api` for the same reason: the runtime reads its
`makesafe_intake_source_authority_correction_supersessions` ledger to apply the
reviewed authority splits, and rejects any supersession whose
`superseded_correction_id` or `prior_authority_case_id` no longer matches the
first-round result. It installs the table only on a non-production database,
records 33 correction-only authorities plus 2 cleared identity expectations
against the guarded snapshot, and likewise writes no operational row.
The U1 intake-accounting migration
`20260727012426_makesafe_intake_accounting_u1.sql` must also be applied before
its matching `ops-api`: cancellation lineage, source-issue accounting,
operational-fact loading, and legacy-drain reads select its new columns. It
writes no operational row and does not put the 752 existing exceptions on the
Captain board; island 2 owns that projector consumption.
Captain Amendments 45-46 keep paid AI extraction off permanently: automatic,
terminal-skill and manual intake checks all use the deterministic contract in
`docs/makesafe-intake-terminal-hook.md`. Every SES reporting skill run calls
`makesafe_reporting_intake_pass` exactly once; it runs one bounded scan and then
advances only clean/high-confidence drafts through the same guarded approval
function as the human review button. Explicit environment/database auto-file
brakes remain, but advance-what-passes is the default.

## Advancing A Clean Intake Draft Needs An Asker, Not Just An Authoriser

Approving an intake draft creates a LIVE make-safe job. The privileged auth gate on
`auto_approve_clean_intake_drafts` answers "may this caller approve?"; it does NOT
answer "did anybody ask?". `ops.html` used to await that action on the board's render
path (`triggered_by: 'ops_board_autoload'`), and because the dashboard holds the
master ops key the gate was satisfied — so merely LOOKING at the board batch-approved
drafts, and cost ~28.6s of the ~32s click-to-paint while it did.

`makesafe_intake_advance_trigger.ts` is the additive intent gate: a live run must
name a trigger on a closed allow-list (`ses-reporting-skill` scheduled,
`ops_intake_review_sweep` explicit). A render-path, unnamed or unrecognised trigger
still gets the FULL preview — same counts, same eligibility, same clean evidence —
and approves nothing. It is fail-safe on purpose: "I could not tell who asked" must
resolve to a preview, never a run. `ops_board_autoload` is refused BY NAME so a stale
cached client is diagnosable, and so the fix does not depend on the dashboard
deploying. Do not weaken the separate privileged gate, and do not add a name to that
allow-list for anything reached by rendering a page.

Removing the board trigger left no gap: `scanSesMakesafes` (`makesafe-ses-poll`, every
2 minutes) advances each run's own drafts, `scanFreshMakesafeSource` covers a late
PDF, and `makesafe_reporting_intake_pass` already owns the BACKLOG re-sweep — the
board was a redundant third caller of that same batch. Do not hang the backlog sweep
off `makesafe-ses-poll` instead; that path runs under a 5-second `pg_net` deadline.

Measured 2026-08-06 and worth knowing before diagnosing this batch: all 51 reviewable
drafts already carry a live card on the same `external_ref`, so 48 pass the clean gate
and every one is then refused by `approveIntakeDraft`'s duplicate/identity guards. A
slow sweep is that, not a slow query. History, the shape argument and the before/after:
`docs/evidence/ses-board-autoload-decouple-2026-08-06.md`.

## Make-safe Scheduled Scan Completion Boundary

`makesafe-ses-poll` is called by `pg_net` with a 5-second request deadline, but a
bounded deterministic batch can legitimately run longer. Keep the nested
`scan_ses_makesafes` call owned by `EdgeRuntime.waitUntil`; never make the monitor
await the scan or paper over batch growth with a larger fixed timeout. The
standing entry point passes a four-source read cap to the deterministic runtime;
the runtime still enforces its 1..10 case cap and attempt ceiling.

The standing recent lane is a newest-first queue over physical SES sources without
a final case-source or classifier-exclusion fate. It pages only
`post_id,received_at`, then loads bodies/attachments for the two selected rows;
transient intake issues remain eligible. Keep the two-row historical lane, four
full-source bound, and eight standing PDF attempts unchanged. A selected source
that reopens an exception must bring its persisted authority closure inside the
same cap or receive a reason-coded deferral.

Apply `20260727020000_makesafe_intake_fresh_source_health.sql` before the matching
`ops-api`. Intake health is fresh-source coverage: it degrades when the oldest
eligible source without a final fate exceeds five minutes. Do not use the legacy
`last_inbound_email_at` or a successful function return as proof of current-mail
coverage.

Transfer the existing 10-minute mailbox lease to that continuation and release it
only when the nested scan settles, so the two-minute poll cannot launch overlapping
batches. A non-2xx or network-failed continuation must write both the aggregate
`makesafe.intake.scan_handoff_failed` event and a reason-coded `email_events_raw`
exception for every included source. HTTP 200 is not enough: verify each source has a
canonical case-source row and account for any remainder. Keep the two fates distinct:
a run that stopped at its per-run case or source-read cap has not reached those
sources, so they are `intake_deferred_scan_run_cap_deferred` /
`makesafe.intake.scan_handoff_deferred`; only an unbounded run that returned success
with sources still unfated writes the terminal
`intake_exception_scan_completed_without_case_fate`. Labelling deferral as an
exception alarms on healthy bursts and corrupts the replay accounting. If
source/accounting or alarm persistence fails, reject the continuation and retain the
expiring lease.

Apply `20260726000001_makesafe_company_parsing_rules_slug_correction.sql` before the
matching deterministic-intake edge code. Production slugs are `aj`, `bw`, and `wb`,
not the aliases targeted by the original seed. Every active company must have field
rules or both `intentionally_no_fields:true` and a non-empty `no_fields_reason`.

The 50-document PDF budget runs three strict tiers, never one flat priority set: exact
diagnostic seeds, then the bounded recent email half newest first, then sweep rows
oldest first. Seeds are old by construction, so folding them into the recent tier lets a
newer burst spend the whole budget before an explicitly seeded re-plan. Without the
tiering, old replay PDFs consume the budget before a clean new builder work order and
break the five-minute live-job law. The GET-only regression harness is
`scripts/replay-makesafe-five-fates.ts`; do not use runtime `dryRun` for a strictly
read-only production proof because dark observe intentionally advances its own cursor.

Deterministic instruction keys are long enough that 200 values overflow a reliable
PostgREST GET URL. Keep all case/lineage `.in()` filters on the runtime's 25-item
default chunk; the cap-1 continuation 500 is recorded in
`docs/makesafe-cap1-continuation-500-root-cause-2026-07-21.md`.

The deterministic sweep cursor is a completion checkpoint. A cancelled, rejected or
thrown run retains the prior cursor and rereads idempotently. A completed degraded
run writes truthful health, advances with the explicit
`scan_page_completed_degraded_retry_next_sweep` caveat, and retries when the bounded
sweep returns to the window head rather than letting one poison case pin every older
page. The cap-5 incident and 750-row explicit cursor recovery are recorded in
`docs/makesafe-cap5-timeout-root-cause-2026-07-21.md`.

## Fencing Job Mint Invariant

The fence browser must not mint permanent jobs, job numbers, GHL contacts, or
opportunities itself. The additive authenticated command is
`ghl-proxy?action=mint_fence_job`; its client contract and separately approved
release proof are in `docs/fence-mint-contract.md`, with atomic ledger/lock RPCs
in `20260721000001_fence_job_mint.sql`. Keep the request UUID stable across
retries, preserve tenant/role/mapping guards, never transfer `scope_json` in the
mint response, and never add quote/send/communication effects to this command.
Historical duplicate opportunity mappings are resolved by
`20260720235959_fence_opportunity_mapping_dedupe.sql` before the mint migration:
it audits every original mapping, unmaps only deterministic losers, and never
deletes jobs. The production evidence and ambiguous-case list are in
`docs/evidence/fence-opportunity-mapping-dedupe-2026-07-23.md`; never bypass the
post-dedupe zero-duplicate gate. Apply
`20260723000001_fence_job_mint_record_guards.sql` after the base mint migration:
untyped PL/pgSQL records must be protected by nested `FOUND`/owner guards, never
`FOUND AND record.field`, because a no-row result otherwise raises SQLSTATE
`55000`. Since `20261028031500_scope_job_mint_patio.sql` the same ledger mints
patio too (`mint_scope_job`, `jobType`, SWP via `next_job_number(type)`); never
add a second mint for another trade, widen this one. Legacy non-fence create
endpoints remain unchanged until separately migrated.

## Fencing Stage Truth Is An Opt-In Read, Not Placement

`GET ops-api?action=pipeline&type=fencing&stage_truth=1` publishes a
server-derived shadow stage on each card. Absent the flag, the response is
byte-identical to today. `jobs.status` is a CLAIM (`declared_stage`) and is
never an input to derivation. Empty evidence is `unknown` or an earlier proved
stage, never an echo of the claim; a later fact without its prefix is
`decision_required`, never a skip into a plausible column. A draft PO is not
awaiting-supplier — read PO and invoice **status**, not existence counts.

Assignment evidence is a denylist, not an allowlist: drop cancelled and ghost
watcher rows (`is_ghost` or `role=observer`); every other status including
`submitted`/`verified` is field work. Stage-truth evidence reads must not
`.neq` a nullable status (PostgREST/SQL three-valued logic drops NULL). Do
the exclusion in code. Same trap on PO `deleted` and invoice VOIDED/DELETED. Rectification is a re-entry overlay
(`rectification_pending`), not a ladder rung. A card with outstanding
rectification must never archive. send-po-email stamps `sent_at` on dry runs;
dispatch proof here requires a provider `message_id` the dry-run path does not
produce. Do not "fix" that by editing send-po-email in this slice.

Recipe and engine are siblings of the pipeline, not of the make-safe engine:
`fencing_stage_recipe_v1.ts`, `fencing_stage_engine_v1.ts`,
`fencing_stage_evidence.ts`. Do not generalise `deriveSesStageV2`. Do not ship
Cap 1 `evaluateStageGates` as placement. No schema, no status write, no send.
Proof: `fencing_stage_truth_test.ts` plus
`scripts/fencing-stage-truth-harness.ts` (real recipe, frozen 38-job cohort,
perturbations must move, `--planted-lie` exits 1).

## Assessment Cards Require The Prime Triad And Invoice Only

Assessment/quote cards require the work order plus three typed Prime links:
assessment report, photos, and quote (the builder may label quote as scope).
`makesafe_email_links.ts` is the canonical alias/type boundary. Completion
requires a headless locked/submitted capture with a screenshot for every member;
human confirmation alone is not evidence. The assessment recipe creates only
the invoice draft: $150 ex GST ($165 inc), or $130 ex GST ($143 inc) for
fence-only work. It never requires a SWMS, local report PDF, or separate photo
pack. The current contract lives in `ses_family_matrix.ts` and
`ses_prepare_docket_revision.ts`.

## Repair And Restoration Are Typed SES Families With Sealed Physical Pack Recipes

Repair is a first-class non-urgent family alongside roof, assessment,
make-safe, and restoration. Restoration is a typed emergency-service family:
converted restoration cards use `jobs.type = 'insurance'` with
`metadata.insurance_job_type = 'restoration'`; that authority outranks any stale
`metadata.makesafe_job_family` value. The board, audit, trade scope and U4
adapter must keep those cards visible and typed.

Captain 2026-08-02 (`data/decisions/2026-08-02-docs-ready-repair-restoration.md`):
repair "match[es] the whole existing system"; restoration is "exactly the same
as any other job, so it is a different family type". Both keep family identity
and assemble on the physical labour/materials pack path — matrix rows in
`ses_family_matrix.ts` with `family` repair/restoration and
`job_type: physical_makesafe` (same pattern as temporary_fencing). Evidence
ruler: `physicalShapedFamily()` for both. Do not invent a weaker pack shape.

## Restoration Is An SES Card With A Quote Stage, And Its Prices Live Off The Job

Owner's word, 12 Nov 2026: restoration work is accepted through ses@. Contract:
`docs/restoration-workflow-v1.md`. A restoration job is a make-safe board card
(family `restoration`, `jobs.type` still `makesafe`) in one of two modes read off the work order:
`do_and_charge` (the existing pack path, unchanged) or `assess_and_quote`
(report + quote, wait for the builder's yes, works, invoice). Rules:
`restoration_workflow.ts`; reads and writes: `restoration_workflow_store.ts`;
actions `restoration_*`. What must not regress:

- **Intake.** Only the builder's own header declares restoration: an anchored
  `Restoration` with no other type line and no `Make Safe` sub-line
  (`extractPdfDeclaredType`). `Restoration` + `Make Safe` stays a make-safe
  (Ruling 9), prose alone still parks (Ruling 15), AJ stays a make-safe.
  `MLR-` is ML Builders' restoration job-number series: a second claim prefix
  of the one `MLB` scope (key stays `MLB:PO-n`). It is NOT in
  `REF_PREFIX_FLOOR` or the company row yet; that needs a migration.
- **No quote money where a trade can read.** `jobs.metadata.restoration` and
  the `restoration_*` job events are price-free (`restorationPlanForStorage`).
  Lines and totals live only on the quote's own `job_documents` row (`type =
  'other'`, `metadata.restoration_document = 'quote'`, never trade-visible;
  `toggle_document_visibility` refuses to switch it on). A content hash binds
  record to document; a mismatch refuses (`restoration_quote_mismatch`), and
  only an interrupted draft is repaired by saving again.
- **It prices nothing and sends nothing.** An approved quote reaches an invoice
  only as the `commercial_quantity_override` object in the `restoration_plan`
  read, passed unchanged to `prepare_ses_invoice_obligation`. Do not add an
  invoice basis, a quote email or a board stage here. A quote the override
  cannot carry (no labour line, two labour rates) is refused with the reason.
- An approval needs the builder's person and where it can be read. Never
  record one from inference.
- **Owner-directed invoice approval** (owner, 12 Nov 2026):
  `approve_ses_invoice_revision_owner_directed` lets an agent with the server
  key record an SES invoice approval for a NAMED active `admin_owner`/`captain`
  operator, quoting their words, behind `feature_flags.ses_owner_directed_approval_v1`
  (missing or unreadable is off). Same action and guards as the cockpit press;
  recorded as `identity_provenance: owner_directed_via_agent`. Any server-key
  holder can use it while the switch is on, so it is weaker than a session:
  `ses_owner_directed_approval.ts` states the trust.

- **Numbering.** A restoration mint is numbered `SWRESTO-` (owner, 12 Nov 2026;
  `next_job_number('restoration')`, `20261112150000`, same yearly counter); its
  type stays `makesafe`, so type-keyed reads still find it. Cards minted before
  keep their `SWMS-` numbers. Code that reads a make-safe off the number accepts
  both prefixes (the xero-sync and PO reference
  grammars, text approvals); `trackingCategoryForJob` must read `SWRESTO-` before
  its `SWR` slice, which answers ''. Restoration reports and photos may go to a
  builder's `makesafe_companies.restoration_recipients` (outbound only) through
  `send_mailer_ops_visibility`, restoration cards only, named by the operator.
  The invoice and the quote, which that route must never carry, go through
  `send_restoration_document` (`restoration_send.ts`, effect_kind
  `restoration_send`, `20261112170000`): restoration cards only, one named
  document per call, an AUTHORISED or PAID ACCREC invoice on that job or the
  card's restoration quote document, to a listed restoration contact with ses@
  copied, dry run by default. It never mints, authorises or changes money.
  Kind `pack` (owner, 1 Dec 2026) is the one exception to one document per
  call: the job's report with the quote and/or the invoice in ONE email, each
  part resolved by its single-send rule, refused whole when one cannot go, and
  it moves no board stage (record a sent quote with
  `restoration_mark_quote_sent`). `send_mailer_ops_visibility` still never
  carries an invoice or a quote.
  Both restoration routes also copy the builder's
  `makesafe_companies.restoration_cc` (`restorationCcFor`, `20261112190000`;
  ML Builders: its Prime mailer, so its team sees it when the coordinator is
  away). Outbound only, like `restoration_recipients`.

- **Its first visit waits for the trade to book it** (owner, 20 Nov 2026):
  intake puts the restoration crew on the job with NO date (`createAssignment`
  option `allowUndated`, never read from a body), and
  `restoration_intake_inspection.ts` fills and approves the job's work order
  for the inspection trade (2 hours, $88 ex GST, no date) with
  `approve_job_work_order_by_agent` under the owner's standing rule, and texts
  that trade once to arrange the visit with the client. The trade books it with
  `book_restoration_visit` (`restoration_visit_booking.ts`): only on a
  restoration job he is on, today to 120 days ahead, dating his undated row and
  the intake's undated rows through `updateAssignment`; a dated row is the
  office's to move. The board counts a booking only once it has a date. An
  approved or hand-filled work order is left alone, and neither intake step can
  fail the mint. The works get their own additional work order.
- **Its own board** (owner, 12 Nov 2026): restoration cards leave the ops
  make-safe board (`excludeRestoration`) for `restoration_board`, seven stages
  stored in `jobs.metadata.restoration_stage` with the job status, moved by
  `restoration_set_stage` or forward-only by the quote-sent, quote-approved and
  invoice-sent actions. Rules: `restoration_stage.ts`; contract:
  `docs/restoration-board-v1.md`. A restoration report submit no longer
  cancels the rest of the crew. Trade pay is the job's work order:
  `restoration_set_work_order` sets and approves its agreed labour, and the
  trade invoice mode bills a restoration job with one as a work order
  (`restoration_work_order.ts`). SWRESTO- books to Xero option
  `SW - RESTORATION`, which `ensure_xero_tracking_option` adds. Its sales lines
  go to restoration's own account `212` instead of the 210 default only while
  `feature_flags.restoration_sales_account_v1` is on
  (`_shared/restoration_sales_account.ts`, at the Xero boundary in
  `createInvoice`, `updateInvoice` and the make-safe draft revise; the SES
  obligation still records 210). Every sales invoice, restoration included, is
  due the day it is made (owner, 18 Dec 2026, replacing restoration's 7 days and
  everyone else's 14; `invoice_payment_terms.ts`, read by the invoice preflight
  and `createInvoice`, dated in the Xero org's time zone); a due date the caller
  names still wins.

- **Its report, and one look for every PDF** (owner, 13 Nov 2026):
  `restoration_render_report` (dry run by default; live files the job's
  `makesafe_report` document through the one attach path, sends nothing)
  renders `restoration_report_render.ts`. Every PDF this function draws
  (restoration report and quote, make-safe report, roof report) takes its look
  from `report_design.ts`; change the look there, never in one renderer, and
  never let a look change touch a renderer's field set, hash input, limits or
  file name. The wiki's Python make-safe renderer is not on it yet (pinned
  pair, see "The Curated Renderer Pin"). Contract: `docs/restoration-board-v1.md`,
  "Report"; tests: `restoration_report_render_test.ts`.

- **Setup visit and progress claim** (owner, 7 Dec 2026): the trade records the
  setup visit in SecureScan (`scan_jobs.plan`, `markup.setup`);
  `restoration_progress_claim` (`restoration_setup_visit*.ts`) reads it with the
  APPROVED quote and claims the set-up and done strip-out now, lists hire and
  later visits at $0. Its grouping rule is the editor's `setupClaimGroup`:
  change both together. Dry run by default; live writes only a price-free
  `metadata.restoration_setup`, one job event and the Works stage. Contract:
  `docs/restoration-setup-visit-v1.md`.

- **Visit notices, tracker and the day-5 return visit** (owner, 11 Dec 2026):
  `restoration_visit_watch` (pg_cron every 2 minutes, behind
  `feature_flags.restoration_visit_notify_v1`, seeded off) texts and emails the
  owner once per visit the trade finishes in SecureScan, books the setup
  trade's day-5 return visit and texts them the day before.
  `RESTORATION_VISIT_STAGES` (`restoration_visit_stages.ts`) is the ONE stage
  list: change a stage there, never in a caller. Price-free. Contract:
  `docs/restoration-visit-notify-v1.md`.

Tests: `restoration_intake_test.ts`, `restoration_workflow_test.ts`,
`restoration_workflow_store_test.ts`, the SWRESTO cases in
`makesafe_intake_auto_allocate_test.ts`.

## A Builder's Order On An Open Restoration Job Lands On It

Behind `feature_flags.restoration_po_approval_auto_v1` (seeded off),
`restoration_po_approval.ts` lands a builder's new purchase order on the open
restoration job of its claim (never a second job or draft; case accounted like
the repair landing, never `job_id`), records the approval only when the order
matches the CURRENT sent quote to the cent, moves the job to Works, approves the
trade's work order drafted at quote time and texts the trade; the owner is
texted either way. The work order is drafted by `restoration_save_quote`, one
`additional` row in two parts, and its words carry no money. Contract:
`docs/restoration-po-approval-v1.md`. Scan tests are named `restoration po: ...`.

## Repair Mints As A Real SWR- Job Type, Supervised, With No Backfill

`jobs.type = 'repair'` with SWR- numbering is live (PR #771, deployed 2026-08-28;
migration `20260826000001_repair_job_type.sql` — type CHECK, `next_job_number`
branch, `makesafe_job_details` + intake-case triggers widened to admit repair,
`job_financials` view, and §7 keeping repair OFF the auto money-seal path). The
mint branch is `_makesafeJobRouteForFamily` in `approveIntakeDraft`; the repair
route in `createMakesafeJob` fails closed (503) without the migration — never add
an invented-number fallback. Classification is sealed by the Captain's 2026-08-28
repair-siphon rulings (wiki
`missions/harden-ses-2026-08/CAPTAIN-RULINGS-2026-08-28-repair-siphon-taxonomy.md`):
Fencing declared headers + the replacement-verb ladder route to repair; temp
fencing and MLB's "Makesafe/Emergency Repairs" header stay make-safe; a
dual-scope WO stays make-safe and flags `repair_leg_detected` (child SWR- spawn
is a human tap); NO repair draft auto-approves
(`repair_family_supervised_review` brake) so every SWR- mint is a human tick
(narrowed 13 Oct 2026 behind a flag seeded off: see "Automatic Repair Intake"
below); and
the three legacy repair-marked SWMS cards are never re-minted or stage-stamped
(ruling 6 — reversing needs a new ruling, not a script run). Xero, Captain-confirmed
2026-08-31: **repair revenue books as make-safe / insurance work** — account `210`
(`accountCodeForJob`, inherited from make-safe, never the `200` fallback) and
tracking `SW - MAKESAFE` (type-aware `trackingCategoryForJob`; bare `SWR` prefix
deliberately resolves to nothing). Read the intent, not the digit: a future
account split follows where SES insurance work goes, not where a `repair` label
sounds like it belongs. That ruling closes what those two functions carried as
OPEN RISK #2; **OPEN RISK #1 — captain signoff on the money-seal path — remains
OPEN** in the header of `20260826000001_repair_job_type.sql` and is untouched by
it.
The Repairs card carries the builder WO + PO refs in
`projectInsuranceRepairPipelineRow`: every candidate ref is split through the
sealed grammar (`extractBuilderWorkOrderIdentity`) so the fused WO+PO vintage
("MLB-25147PO-56236") can never reach the work-order slot, with
`makesafe_job_details` (external_ref, issuing company) as the fallback store for
cards whose `jobs.metadata` was never populated. Absent fields project null.

A BLANK PO ON A CARD WHOSE METADATA HOLDS ONE IS USUALLY THE DESIGNED ANSWER,
not a bug, and "just take the first PO found" is exactly the guard being
deleted. The two instruction numbers are one pair, so a split-derived PO counts
only when its own candidate names the selected claim (compared through the
shared `normaliseRef`, so "mlb 24645" still pairs with "MLB-24645PO-59875") or
is claimless and contests nothing; candidates naming DIFFERENT POs for that
claim project null, because MLB routinely issues several POs against one claim
and array order must never pick which live PO an operator reconciles against;
and a candidate the grammar reads as PO-only never fills the work-order slot,
which falls to the next candidate or null. Choosing between several genuine POs
on one claim is a pending Captain product decision, deliberately not attempted
here. The ONE ungrammared input is `metadata.builder_po_number`, trusted by
explicit direction as the card's own stated PO and projected verbatim past every
pairing and conflict rule — `create_makesafe_job` stamps it straight off the
request body (the `metadata` literal in `createMakesafeJob`, `index.ts`; no
validation), so that caller is the whole trust boundary and the only remaining
route by which a fused PO reaches the card. Its one other writer is a flag-on
repair landing (`landWorkOrderOnRepairJob`), which fills an EMPTY slot only,
with the PO the sealed grammar read.

Ruling 4's quote-stage repair mint is a declared follow-up PR, not yet built.
Tests: `repair_intake_routing_test.ts`,
`repair_classifier_routing_test.ts`, `repair_stage_write_test.ts`,
`insurance_repairs_board_test.ts`, `insurance_repairs_pipeline_test.ts`.

## Labour Hire Is Its Own Job Type, Numbered SWL-

Owner's word, 20 Nov 2026: labour hire (our workers on another builder's site,
charged by the hour) is `jobs.type = 'labour_hire'`, numbered `SWL-`
(`next_job_number`, `20261120101500`, same yearly counter), and books to its own
Xero Business Unit `SW - LABOUR HIRE`. The type decides the unit whatever the
number: the four first jobs keep their `SWM-` numbers
(`scripts/labour-hire-retype-four-jobs.sql`, run by hand, dry run by default).
With no type the number decides, as `SWP`/`SWF`/`SWD`/`SWI` do. The rule is in
two languages and one example table: `divisionTrackingOption`
(`_shared/xero_draft_standard.ts`), the SQL `job_division_option`
(`20261120101600`) and `_shared/division_examples.json`; change all three
together (`scripts/test-division-twin.sh`). Revenue keeps the default sales
account 200 until the bookkeeper names another (the account is read from the
type, never the number). Everywhere else it takes the path a miscellaneous job
takes: hourly trade invoices, no deposit gate, no closeout review text, the
default stage list.

`SWL-` is one letter, so every `SW[A-Z]` job number grammar already reads it:
the customer invoice Reference linker, the supplier bill grammar
(`JOB_NUMBER_RE`, `bill_prematch.ts`), `job_trace.ts`, Dispatch and the context
readers. `_shared/po_reference.ts` lists its letters and now carries `L`. The
readers that list a few letters and skip the rest skip `SWL-` exactly as they
skip `SWM-` (monitor-inbox `SW[PFD]-`, reporting-api `SW[PFDRI]-`,
`isRealJobRef` `SW[PF]`, `dispatch_v2_reply_pdf.ts` `SW([FPR])`); none of them
maps `L` to another trade.

Trade bill, purchase order and expense pushes (`xeroTracking(job_number)`) read
the NUMBER only and the trade bill paths name the option without checking Xero
has it: an `SWL-` job's bill names `SW - LABOUR HIRE`, so add the option in
Xero (`ensure_xero_tracking_option`) before the first such bill, and a labour
hire job that kept an `SWM-` number gets no Business Unit on its trade bills.
Tests: `ops-api/labour_hire_job_type_test.ts`, `_shared/po_reference_test.ts`.

## Automatic Repair Intake Is One Flag, And The Mint Judges The Draft

Owner's word, 13 Oct 2026: behind `feature_flags.repair_intake_auto_v1` (seeded
off; missing or unreadable is off) the deterministic scan mints a repair job for
a clean repair work order from MLB or Ambrose. Rules:
`ops-api/repair_intake_auto.ts`; contract, message list and limits:
`docs/repair-intake-auto-v1.md`. What must not regress:

- Automatic only for a repair the BUILDER declared (`builderDeclaredRepair`
  over `plan.familyEvidence`), never one inferred from scope words alone or by
  elimination. The declaration decides: a Rapid Repair order worded "remove
  and replace" is declared (`decideDeterministicMakeSafeJobFamily` names the
  builder's label, not the scope rung that answered first). Anything else
  still parks as a review draft.
- The stamp is on the DRAFT (`extraction_json.repair_auto_intake`), written by a
  flag-on run. The brake in `approveIntakeDraft` re-reads the flag and the
  stamp at mint time and takes a request marker only the two deterministic scan
  lanes carry. Do not let the backlog sweep or the late-PDF lane mint a repair,
  and do not approve a repair draft that carries no stamp.
- The obligation dedupe cannot see repair jobs (`isCanonicalSeedScopeJob`), so
  a REPAIR order for a claim with an open repair job is matched by
  `matchOpenRepairJob` and landed on that job: purchase order recorded (a
  second one is listed, never written over the first), PDF attached, one job
  event, one intake desk item, no message, board stage untouched. A landing
  is final, so `landWorkOrderOnRepairJob` refuses an order with no staged PDF
  before any write and the case is retried, and it names a PDF after its
  purchase order when the job already holds that file name for other bytes
  (the attach key is one document per job and name, and Ambrose names every
  order `Purchase Order.pdf`; the shared attach would drop it silently).
  The Repairs card shows the listed
  orders as `builder_additional_purchase_orders` (order, the builder's figure,
  date arrived) beside an unchanged `builder_po_number`: it never picks one
  or adds them up, and `ops.html` does not draw the list yet. The match
  and the write count the same held purchase orders, the one inside the
  detail row's `external_ref` included (`landing.jobExternalRef`). The
  auto-file brakes hold the landing too: with a brake on the order is a
  waiting draft and nothing is written to the live job. An order not landed
  on a claim that has an open repair job NEVER earns the automatic stamp
  (`claim_has_open_repair_job`), or releasing the brake mints a second repair
  job on the claim.
- A landed order's case NEVER takes `job_id`: `uq_makesafe_intake_cases_job`
  (one case per job) is live and the job's own order holds the slot. It is
  accounted as `accounted_non_wo` / `revision` with the job in
  `recovery_cursor.landedOnRepairJob` (`accountCaseLandedOnRepairJob`), after
  the desk item is written, and `isLandedOnRepairJobRow` keeps that fate on
  every later scan. The older reattendance path (D3) still binds a second
  case to its parent's job and would hit the same index; it is unchanged.
- An order that reads as a make-safe is NEVER diverted or held by that rule
  (ruling 13 Oct 2026: urgent work never waits on a notice). It mints as
  today and `noteMakeSafeRaisedOnRepairClaim` leaves one plain job event on
  the claim's repair job: no desk item, no source-issue reason. A repair order
  misread as a make-safe is not prevented; do not widen the landing to
  make-safe families.
- `metadata.builder_work_order_value_ex_gst` is the BUILDER'S order value, not
  our quote, and never gates the mint: an unreadable value still makes the
  job, stamped `builder_work_order_value_source:
  builder_work_order_value_not_read`. The Repairs card shows it as its own
  field (`builder_work_order_value_ex_gst` + `builder_work_order_value_note`)
  and never in `value`. It never reaches a trade: `my_jobs` returns job
  metadata, so `projectTradeAllocatedMyJobsCard` strips it and each
  `builder_additional_work_orders[].value_ex_gst` (`withoutBuilderOrderValue`).
  A new money key on `jobs.metadata` must be stripped there too.
- A collection or reattendance order with no original job and a first-issue
  purchase order opens a review draft that nothing approves automatically.
- Flag-on runs leave earlier fates alone: a waiting unstamped draft, an order
  that already has a draft, and a case already parked as
  `reattendance_target_not_found`.

Scan tests for it are named `repair intake: ...` because CI runs the runtime
test file by filter.

## Quote Builder Scopes Live In `quote_builder_versions`, Not `quote_revisions`

Hugo's iPad quote builder (contract `docs/quote-builder-contract.md`, code
`ops-api/quote_builder.ts`, actions `quote_builder_*`) keeps every scope and
variation version in `quote_builder_versions` (`20261009120000`): internal cost
lines beside client charge lines, server-computed totals, issued rows frozen by
trigger, RLS on and revoked from browser roles. Do not write builder scopes into
`quote_revisions` (send-quote's SENT ledger), `jobs.scope_json` (fence/patio
tools) or `jobs.expected_costs` (frozen at acceptance). Issuing files a
`job_documents` `quote` row with `sent_at` null (never counted as sent) and moves
a repair card forward only, through `updateRepairStage`: scope -> `quoted`,
variation -> `variation`, approved variation -> `approved`. Private quotes are
`jobs.type='miscellaneous'` (`SWM-`), never `renovation` (shares `SWR-` with
repair). Its photos are `job_media` phase `quote_builder` (`QUOTE_BUILDER_PHOTO_PHASE`),
which `isApplicablePackPhoto` and the mailer photo route exclude: they are internal and
must never reach an SES pack, report or builder email. Tests: `quote_builder_test.ts`
plus the migration contract.

Since `20261013160000`: its pricing numbers (insurance labour rate, materials
multiplier, target margin) live only in `quote_builder_settings`, never in code,
the contract doc or `org_config` (every signed-in user, trades included, can
read `org_config` through its live policy). The builder NEVER writes
`jobs.pricing_json` (so never `jobs.quoted_value`): `completeAndInvoice` prices
an invoice from it when given no lines, the deposit invoice derives a deposit
from it, and both quote send gates (`send-quote` `/send`,
`send_quick_quote_email`) pass any total above zero, so a stored builder total
would bill and send. Do not reintroduce that write or guard those paths one by
one. The Repairs card gets its money at read time: `pipeline&type=repair` calls
`loadQuoteBuilderCardValues` (latest issued scope plus the variations that
count, stored nowhere, so an ops approval or a customer decline shows on the
next read) and `quoteBuilderCardRow` fills `value`, and adds no other field,
only on a card whose job has no pricing of its own; every other row and every
other `pipeline` request is unchanged. A failed
read fills nothing and reports `pipeline.quote_builder_value` in
`enrichment_errors`. That read projects ids, version keys and the client total
only, never `cost_lines` or `charge_lines`. `countedVariationIds` is the one
rule for which variations count: `approved` and `accepted` off the row (the
customer's acceptance counts with or without an office approval), and `sent`
only when the newest `job_events` row about it (`variation_approved`,
`variation_rejected`, or the `variation_requested` every issue writes) is an
approval: `approved_at` is stamped on a rejection too, a variation can be sent
without ever being approved, and a re-issue voids the earlier approval. The
settings are a goal the scoper may ignore, never a rule: nothing on the server
refuses, clamps or rewrites a charge line or margin for differing from them,
and the table checks a setting's name, never its size. Only a repair-family
job's `quote_builder_get_job` reply carries `settings` and `can_edit_settings`;
a private job's has neither key and never reads the table. The scope of works
PDF is a `job_documents` row of type `other` (a meaningful type no close-out
reader counts), never `work_order`, filed on a repair-family job only and
listed in no reply. A private job's `quote_builder_get_job` and
`quote_builder_issue` replies stay key for key what they were: its slot refuses
`scope_of_works` and its issue does not read `extra_documents`. The material order list prints our costs
and is never given an upload slot or filed: `job-pdfs` is a public bucket, so
filing it waits on private storage with signed links and the owner's say; an
issue that names it still issues and answers `extra_documents_not_filed`.
Making a draft crew work order and draft purchase orders from an issued quote
is NOT built: the first attempt was taken out, and its open design points
(the trade read blanks a text holding any money word, a supplier name is no
key, the acceptance trigger, the Xero push of an unnamed supplier, uuid
`created_by`) are in the contract doc under "Not built yet".

## Roof Report Runs In ops-api, Not The Wiki Python

The SecureWorks own-letterhead roof report is a trade-filled template that
renders our branded PDF. The renderer that actually runs is the TS/jsPDF
`supabase/functions/ops-api/roof_report_render.ts` (sibling of
`makesafe_report_render.ts`), NOT the wiki `render_makesafe_report.py` - render
executes in ops-api. `roof_report_template.ts` is the single source of truth for
the field set, the locked storey pricing (Single $275 inc, locked 2026-07-16 /
Double $330 inc, Captain ruling 2026-08-06 superseding the earlier $385),
validation, and the field->render-job mapping. `ROOF_REPORT_PRICING` is the ONE
roof price in this repo — every consumer reads it via `roofReportPrice`. The
skill-side guard `makesafe_invoice_guards.py` keeps its OWN copy of both figures
in the wiki repo (`ROOF_REPORT_SINGLE_EX` / `ROOF_REPORT_DOUBLE_EX`), so a roof
price change is always two repos or the guard and the template disagree about
money. Actions:
`roof_report_template` (read), `save_roof_report` (draft), `submit_roof_report`
(render + advance checklist), `render_roof_report` (routine-safe re-render). Fills
persist in `makesafe_roof_report_drafts` (one row per job, pack_kind `roof`).
`roof_report` is an allowed `attachMakesafeDocument` doc type and is deliberately
NOT subject to the make-safe report-type gate (generating our own report for
report-type jobs is the point). Full flow + action contract in
`docs/evidence/roof-report-template-flow-2026-07-22.md`.

**Roof reports are priced off the WORK ORDER only** (Captain 2026-08-06,
`data/decisions/2026-08-06-roof-reports-priced-off-work-order-only.md`). The
trade-observation override — the work order's statement is authority unless the trade
observed otherwise on site — is a MAKE-SAFE rule and does not reach roof cards. So
every writer of `storeys` deriving from the work order (intake
`makesafe_roof_storey_fact.ts`, and `preview_makesafe_roof_storey_backfill`, which
additionally HOLDS any card already carrying a storey signal) is correct BY DESIGN,
and the absence of any surface that records a trade-observed storey is not a gap.
**Do not build one**; the mechanism was explicitly declined. Measured 2026-08-06: 40
of 63 roof cards carry a work-order-derived storey fact — that number is the design,
not an exposure.

A trade portal form CAN contradict the work order on storeys, and it is still worth
recording — it simply does not move the price. Worked case, with the live evidence on
both sides: `data/wgv-storey-single-reprice-v1/report.md` (White Gum Valley
SWMS-261114, portal locked 24/24 says single, work order says two, invoice stayed at
the work order's price).

Repricing a card is therefore never an edit. `makeSesXeroGateway` exposes
`createDraft` / `authorise` / `fetchAuthorisedPdf` plus `voidInvoice` and NO update
verb ("changed" is a sealed money-fence verb), so moving a bound DRAFT's total is
always void-and-remint, in that order - the duplicate guard returns
`blocked_duplicate_live` / `allows_create: false` while the old invoice is live, and
`prepareSesInvoiceObligationAction` refuses a `commercial_quantity_override` under
that disposition. A stored `labour_rate_override` also 409s once the sealed rate
moves (`sealed_unit_price_ex_gst` must equal the live U4 sealed rate), so correcting
a pricing FACT structurally invalidates any card-scoped rate override built on the
old one.

## The Ops Dash UI Lives In The `dashboard` Submodule

**Read this before forming any theory about the gitlink: it is NOT the serving
path, and bumping it deploys nothing.** The Ops Dash is served by GitHub Pages
from `secureworks-ux`'s OWN `main`
(`https://secureworks-group.github.io/secureworks-ux/ops.html`). This repo has no
Pages site and no workflow that touches `dashboard`, so merged UX work reaches
the Captain within ~3 minutes of merge with no action here. A stale pin can
therefore never explain a missing UI fix, an unshipped cockpit change, or a slow
board. Measure the served bytes before believing otherwise — a confident
diagnosis was once built on this gitlink plus a commit count, and the Captain was
told his cockpit was 29 commits stale when it was already current.

`dashboard/` is a git SUBMODULE of `SecureWorks-GROUP/secureworks-ux` (see
`.gitmodules`) — `ops.html`, `trade.html`, and their Playwright tests live THERE,
not in this repo, and the pinned commit here is routinely far behind ux `main`
(harmlessly, per above). For any Ops Dash / Trade App UI work:
`git submodule update --init dashboard`, then branch the submodule off ITS
`origin/main` (not the stale pin). UI changes ship as a secureworks-ux PR; this
repo's gitlink is only bumped by occasional pointer chores — never point it at an
unpushed commit.

Separate hygiene trap: the pin is a **DIVERGENCE, not a lag**. It sits on the
HEAD of an UNMERGED ux branch, so `main` does not contain it and it carries
commits `main` lacks — all of them superseded there, by strictly stronger
implementations. `git log <pin>..main` reports a plain "behind" count and hides
this; only `merge-base --is-ancestor` catches it, and it FAILS. It was
deliberately NOT bumped (Captain, 2026-08-06): a bump is a divergence rather than
a fast-forward, it would discard the superseded commits, and it changes no
deployed artifact — a change delivering nothing to production was declined. If it
is ever bumped, do it as a declared pointer chore and say in the PR that it ships
no artifact. Evidence, timing proof and the measured 3.3-4.2s click-to-paint:
`docs/evidence/dashboard-gitlink-is-not-the-serving-path-2026-08-06.md`.

## Production Edge Deploy Rule

`ops-api` and `send-quote` are production backend functions. They must have one
deployable reality only.

Production deploys are allowed only from:

- GitHub repo: `SecureWorks-GROUP/secureworks-site`
- Branch: `main`
- Local release worktree: `/Users/marninstobbe/Projects/_release/secureworks-site-main`

Do not deploy these functions from dashboard repos, stale worktrees, feature
branches, temporary folders, or copied source trees.

Allowed local command:

```bash
cd /Users/marninstobbe/Projects/_release/secureworks-site-main
SW_API_KEY=... scripts/deploy-edge-function.sh ops-api
SW_API_KEY=... scripts/deploy-edge-function.sh send-quote
```

Disallowed command from any other folder:

```bash
supabase functions deploy ops-api
supabase functions deploy send-quote
```

If a local Supabase CLI guard is installed, this disallowed command will be
blocked automatically. Do not bypass the guard.

Why this matters: there is one live Supabase function slug, but this Mac has
multiple old local copies. A deploy from a stale folder overwrites production and
can remove live actions used by Ops, Sales, Finance, Evidence, Scope Freeze, and
quote sending.

If you are unsure, do not deploy. Open a PR or run the read-only smoke script:

```bash
SW_API_KEY=... scripts/smoke-edge-functions.sh
```

## Make-safe Gap-Fill Is Subscription-Claude, Never The Paid API

The deterministic intake flags what it cannot resolve (`exception` /
`blocked_live_job` cases). Draining that backlog is the job of the batch AI
gap-fill, driven by the captain's SUBSCRIPTION Claude — the edge function calls no
model. Two ops-api actions: `makesafe_gap_fill_queue` (read the flags + the
report-submitted-but-pack-not-drafted jobs) and `makesafe_gap_fill_apply`
(additive audited write). Code in `supabase/functions/ops-api/makesafe_gap_fill.ts`
+ `makesafe_gap_fill_report_ready.ts`; the runnable procedure is
`docs/makesafe-gap-fill-batch-skill.md`; the trade-submit ping is designed (not yet
built) in `docs/makesafe-gap-fill-ping-design.md`.

Invariants (do not regress): fills are ADDITIVE (only currently-empty job-material
fields `client_name/client_phone/client_email/site_address/site_suburb`), never
overwrite a populated value, never mint builder WO/PO/reference identity, never
create a job or change state/reason_code/lineage, and never send. Each fill writes
`last_decision_provenance='ai'` + a fresh reason, which the case triggers record as
an append-only `case_update` event. There is deliberately NO approval gate. `apply`
is privileged-only (api_key / admin-owner jwt), NOT routine-callable; `queue` is a
read (routine-allowed). Report-ready reuses `selectDraftPackDueJobIds` so the queue
and the reporting run agree on "not yet drafted".

For exhaustive intake sweeps, page only `intake_flags` with
`include_report_ready=false` and the paired `intake_cursor_at` /
`intake_cursor_case_id` cursor. `intake_page.eligible_total` is the full
canonically eligible case set, while legacy `totals.intake_flags` remains the
returned page length. Canonical source-authority filtering happens before the
limit, tied timestamps order by case id, and wide queue joins are capped at 25
ids. `report_ready` remains a separate current snapshot. Contract and regressions:
`makesafe_gap_fill.ts`, `makesafe_gap_fill_report_ready.ts`, and
`makesafe_gap_fill_test.ts`.

## U4 Generates Its Own SWMS; It Never Reuses An Attached One

`renderSesSwmsPdf` (`ses_swms_render.ts`) is the sealed deterministic renderer,
bound directly as `renderSwmsArtifact` in
`createSesAssemblerRuntimeDependencies`. Reusing a staff-attached SWMS PDF was
rejected in #432 (a stale attachment violates the current-cycle input contract),
which is why `resolveSwmsArtifact` still exists but is consumed by nothing —
leave it alone, it backs a pinned defect test, and do not re-enable it.

`buildSesSwmsGenerationPlan` is the fact gate and runs BEFORE the renderer: eight
real facts (crew included), each provenance-stamped by `sourcedText`, no default
and no carry-over. Missing any one is `swms_generation_facts_missing` and the
renderer is never called — that refusal is the safety guarantee, so never
"recover" it with a placeholder. Requirement scope lives in `swmsDecision` +
`ses_family_matrix.ts` (`swms_policy: always` for MLB only), not in the renderer;
wiring or changing the renderer must never widen which cards need a SWMS.

Because the dependency is optional and every preparer test stubs it, an absent
binding is invisible to the whole suite and surfaces only in production as
`swms_generation_capability_unavailable`. Tests asserting a runtime capability
must therefore drive the real factory, not a stub. Evidence, the production
measurement and the regression/control pair:
`docs/evidence/ses-swms-renderer-runtime-binding-2026-08-02.md`.

## The Docket Persist Path's Budget Is Spent On Re-Encodings, Not On Photos

Every `WORKER_RESOURCE_LIMIT` (HTTP 546) on `prepare_ses_docket_revision` so far
has been a **re-encoding** of bytes we already held, never the photo work
itself. Twice now the plausible hypothesis ("too many photos") was wrong and the
measurement found a byte-to-string conversion: `sesSha256(Array.from(bytes))` in
`artifactFromBytes` (~20x, fixed in `7f7cb5f`), then
`physicalReportRenderJob` building a binary string one `String.fromCharCode` at
a time and base64-ing it for EVERY current-cycle photo (measured 6-8x heap
growth, 206-280 MB for a 33.5 MB photo set). Raw byte buffers are external to
the V8 heap; strings are not, which is why an encoding costs many times what the
bytes do.

So before touching the artifact set, profile. `deno test --allow-run
supabase/functions/ops-api/makesafe_report_photo_budget_test.ts` (and
`ses_artifact_hash_budget_test.ts`) reproduce the limit honestly in a subprocess
under a hard `--max-old-space-size`; both are SKIPPED/red under
`deno task test:ops-api`, which grants no `--allow-run`. Board volumes to size
against, measured read-only from `storage.objects` metadata: heaviest SES card
51 photos / 33.5 MB, then 69 / 27.9 MB and 50 / 20.9 MB.

jsPDF accepts a `Uint8Array` directly and emits a byte-identical image stream, so
`MakesafeReportPhoto.bytes` is the form to use; `bytesBase64` and `url` stay
supported for the legacy pack path. `makesafeReportHashInput` deliberately
records the BASE64 length whichever form arrives, so moving a caller between them
cannot re-version rendered reports. The renderer's own
`DEFAULT_REPORT_PHOTO_LIMIT = 8` / `MAX_REPORT_PHOTO_LIMIT = 40` bound what is
embedded in a single report PDF (bind still accounts every current-cycle
`job_media` id; the 8 MiB report budget is the size gate). Those caps do NOT
bound what the docket hashes, uploads or lists, and reducing either to save
memory is forbidden.

**Send path too, not just prepare (2026-08-14):** the same
`String.fromCharCode`-per-byte base64 pattern also lived in
`uploadSesGraphAttachment`'s `_bytesToBase64` (index.ts) — the function every
SES Graph attachment upload calls, one photo at a time. It was the trigger for
production HTTP 546s on `execute_ses_release_revision` (the SEND IT action
itself), not just `prepare_ses_docket_revision`. Fixed by delegating to the
already-chunked `bytesToBase64` defined earlier in the same file rather than
writing yet another independent encoder. `grep -n "String.fromCharCode(bytes"
supabase/functions/ops-api/*.ts` still turns up at least one more (a
single-PDF Xero-invoice-fetch base64 at index.ts ~29060) — lower risk because
it runs once per call rather than 40-70 times in one invocation, so it was
left alone rather than fixed speculatively, but it is the same bug shape and
the next person touching that code should not re-derive that from scratch.
If a future 546 shows up anywhere in the SES pipeline, grep for this pattern
before assuming a new cause. See
`docs/evidence/ses-makesafe-photo-route-546-2026-08-14.md`.

## Portal Completion Has Two Producers

The trade roof-report confirmation contract, including its producer boundaries,
authorization, idempotence, and deploy ordering, is owned by
`docs/evidence/ses-roof-trade-confirmation-2026-08-02.md`. Keep the implementation
and migration aligned with that document and its regression tests; do not add a
third portal-capture producer or make the attestation a board stage.

## A Report Card Waits In `awaiting_portal_completion`, Not `ready_to_invoice`

Intake parks every newly approved report-only (roof / assessment) card in the
`awaiting_portal_completion` substatus. Apply
`20260802010000_makesafe_awaiting_portal_completion_substatus.sql` before the
matching `ops-api`; it only widens the `makesafe_job_details.substatus` CHECK and
writes zero rows. Keep `pending_allocation` in that CHECK — it is live production
drift (11 rows) that no repo migration declares.

Three engines must agree the state maps to **Allocated**: the legacy ladder
(`index.ts` `_deriveMakesafeBoardStage`), M1 (`makesafe_computed_status.ts`, which
owns the one exported constant every consumer imports), and the v2
`expectedStageForSubstatus` — the last is load-bearing, because an unrecognised
substatus is a hard `projection_input_error` and a live v2 seed needs zero of
those. Nothing advances the card automatically: it is deliberately a PRE-report
substatus, so `PORTAL_GUARDED_ADVANCE_SUBSTATUSES` still gates every forward move,
and `mark_makesafe_portal_report_done` is the single explicit portal-completion
event that leaves it. `ready_to_invoice` is a board substatus only — no invoice,
pack, send or digest path selects on it. Evidence, the money proof, the trade
open-pool consequence and the before/after parity run:
`docs/evidence/ses-f4-report-intake-stage-2026-08-02.md`.

Board presentation of `ready_to_invoice` is evidence-backed
(`presentMakesafeBoardSubstatus` in `makesafe_board_read_model.ts`): the stored
claim may only surface when current-cycle `reportInEvidence` is satisfied
(portal lock/capture for roof/assessment; submitted service report + photo floor
for physical). An unbacked claim is demoted for display only
(`awaiting_portal_completion` / `waiting_on_trade_report`) and stamped
`stale_ready_to_invoice_substatus` — never a DB write, never a placement change.
SWMS-261113 / 261123 class: Allocated roof with no capture must not wear "ready".

## `makesafe_content_hash` Is A ROW Fact Hash, Never A File Byte Hash

Despite the name and the `sha256:<64hex>` shape, this column is stamped by
`stamp_makesafe_fact_identity_v1` (`20260728060000_makesafe_board_reconcile_truth_u2.sql`)
over `to_jsonb(NEW)` minus `makesafe_fact_version` / `makesafe_content_hash` /
`updated_at`, digested as `'SecureWorks:make-safe-fact:v1:<table>\n' || canonical_json`.
It includes the row's own `id`, so it **cannot** equal the stored file's sha256 by
construction. It pairs with `makesafe_fact_version` so `makesafe_state_compare.ts`
and the board reconcile engine can tell whether a row changed. One BEFORE trigger
serves six tables (`job_documents`, `job_media`, `job_service_reports`, …).

A card's real byte-integrity coordinates live elsewhere and are what
`inspectSesSupportingReportProof` / `sesSupportingReportDocumentBinding` enforce:
`job_documents.data_snapshot_json.curated_source_expected_raw_sha256` /
`report_render_hash`, and the docket artifact's `metadata.expected_raw_sha256` /
`output_sha256`. Measured 2026-08-06: of the 31 curated-bound report rows,
**0** have `makesafe_content_hash` equal to their bound byte hash. That is the
whole population, not a defect — comparing the two produced one high-severity
false "the integrity column is lying" finding on a live money card.

Do not "repair" the column to a byte hash: the BEFORE trigger recomputes it on
every write so it would not persist, and if it did it would corrupt the state
comparator. Changing its meaning is a migration across all six tables.

Known adjacent confusion, unfixed: `ses_mailer_ops_send.ts` reads
`job_media.makesafe_content_hash` as a photo byte hash (falling back to
`sesSha256Bytes` only when absent, which for make-safe media never happens), so the
audited `content_hash` on a builder-facing attachment does not attest the bytes
sent. It still uniquely keys each row, so no wrong attachment ships. Evidence:
`data/mosman-doc-integrity-f01-f02-v1/report.md`.

## "Nothing Is BOUND" Is Not "Nothing EXISTS", And `report_sent_at` Is Never Send Truth

Two fields lie about state, in opposite directions, and both have burned a run.

**A card with no bound invoice may already be PAID.** The review cockpit reads
invoice presence from `xero_binding` alone, so a hand-made Xero invoice never
linked to the job — or linked but never bound to the current docket — is
invisible, and APPROVE INVOICE used to say "mint the draft first". Measured
2026-08-06: **all 16** Docs Ready cards with no bound invoice already carried
live money under their own reference (7 PAID, 6 AUTHORISED, 3 unlinked DRAFT),
at a proposal price differing from what was billed (SWMS-26841: $561 proposal
against INV-0850 already PAID $882.20). Never treat an absent
`bound_invoice` / `missing_invoice` as authority to mint, or as evidence a card
needs a draft. Check Xero **by reference** first. `ses_existing_card_money.ts`
is that check and the cockpit refuses on it (`invoice_exists_unbound`); it
consumes `makesafe_invoice_reference_match.ts`'s reference GRAMMAR, not its
unique-match entrypoint, because **a matcher for attribution must be unique and
a matcher for refusal must be inclusive**. Keep it ONE-WAY: it may only add a
blocker, never clear one.

Inclusive is not GRAINLESS, because a FALSE REFUSAL IS NOT A SAFE FAILURE:
telling the Captain "this card already has live money" about a SIBLING card's
invoice on the same claim is a new false statement, the same disease pointed the
other way. So the PO grain comes from the deployed duplicate guard
(`workRefRelation` / `poIndeterminateSiblingBlocks` / `referenceCandidateBlocks`
in `makesafe_send_pack.ts`) and is CONSUMED, never restated — a second, cruder
"is this the same work" matcher is exactly the defect. Both sides naming
DIFFERENT POs is other work and does not refuse; a one-sided PO pair refuses
unless the candidate is already attributed to another card; unlinked money on
our own claim still refuses. The attribution the refusal PUBLISHES is what
narrowed, not the refusal: `own_job` / `unlinked_reference_match` assert the
card's own money, `claim_reference_match` asserts only money on the claim that
may be a sibling's. Pinned by "PO grain 1..4" in
`ses_existing_card_money_test.ts`.

It is ENFORCED, not displayed: `sesVerdictWithExistingMoney` is the one producer
the cockpit and both approve actions consume, and because a non-clean verdict is
Captain-OVERRIDABLE, the approve actions also run the blocker as a hard 409
(`refuseWhenCardMoneyExists`) in front of it. **A PRIOR-CYCLE TERMINAL STATE
MUST NEVER SILENCE A CURRENT-CYCLE QUESTION**, and its converse binds this
guard: prior-cycle money must never refuse a current cycle. So the money is
cycle-scoped through the card's ONE cycle engine
(`makesafeInvoiceAttendanceCycle`, `makesafe_docs_ready_invoice.ts`) — never a
second one — with `unknown` still refusing here while placement/closeout reads
it as not-current. A `no_additional_charge` member mints nothing and is outside
the HARD STOP — but that exemption lives at the release-action call site ONLY,
never in `existingCardMoneyRefusal`, because taking the refusal off the cockpit
or off APPROVE INVOICE is a card becoming more approvable. A bound card
publishes `not_evaluated` ("nobody asked"), which is never "no other money" and
never a licence to mint.

**`report_sent_at` is DERIVED from a recorded send, never asserted.** The
retired `ready_to_invoice` auto-stamp minted it for sends that never happened,
while a card sent through the sealed release graph got none — wrong in both
directions. Across the 419-card board on 2026-08-06, 33 cards carried a stamp,
15 carried a real route proof, and the two sets did **not intersect at all**.
Send truth is `ses_release_route_proofs` (carries `job_id`), `route_send`
effects reached through `makesafe_release_revision_members` (**never**
`ses_external_effects.job_id`, NULL on every such row — a direct join reads as
"nothing sent"), a sent `makesafe_report_packs.status`, or the legacy
`MAKESAFE_PACK_SENT` marker.

There are exactly THREE producers, named in `makesafe_report_sent_stamp.ts`, and
none takes a timestamp from a caller: `applyMakesafeCloseOut` (legacy pack
close, both call sites gated on a real send), the sealed release graph
(`stampMakesafeReportSentFromRouteProofs`, stamping each release MEMBER from the
earliest `proven_at` after the closeout read-back — never from
`route_proofs.job_id`, which holds the first member's id alone), and the
privileged `correct_makesafe_false_send_stamp`, which only ever CLEARS. The
first two are strictly additive: a compare-and-set on `report_sent_at IS NULL`,
so a real stamp is never overwritten, and no branch writes null.
`update_makesafe_details` REFUSES the field entirely (400, `null` included) —
do not re-add it to any general-purpose editor, and do not build a
set-on-demand action; that is the same hole under a new name. The guarded clear
stays a COMPARE-AND-SET because a derived producer can still move the stamp
under it (`stamp_drift`, never a clobber).

Blast radius is re-provable read-only:
`scripts/ses-report-sent-at-blast-radius.ts` (`--mode=verify` compares the
pinned 31-stamp manifest `ses-report-sent-at-baseline-v1.json` against live and
exits non-zero if any card lost or changed a stamp; the manifest is never
re-snapshotted to green a failing run). Measured 2026-08-07 over
461 cards: 31 stamped (28 corroborated, 3 with no surface at all), and **229
unstamped cards DO carry send evidence** — a historical gap deliberately not
backfilled, because writing those stamps changes `sentClosed` surfacing on 229
live cards. Queens Park SWMS-26845 is the named conflict: it carries a
`MAKESAFE_PACK_SENT` marker (`msgid=-`) while standing instructions say it was
never sent, so it must be adjudicated before anyone acts on that gap.

The derivation contract, the caller inventory and the per-card blast radius are
in `docs/evidence/ses-report-sent-at-derived-2026-08-07.md`. Both earlier
measurements, the applied 5-card correction and the open accounting question on
the seven PAID cards are in
`docs/evidence/ses-manufactured-blockers-2026-08-07.md`.

## A DRAFT Invoice Never Closes A Card, And The Visible Ladder Has A Version

`_makesafeInvoiceIsRaised` (AUTHORISED / SUBMITTED / PAID) is the invoice term of
`invoiceDone` in BOTH `_deriveMakesafeBoardStage` and `enrichMakesafeBoardJob`;
a test pins the two copies together at source. `hasActiveMakesafeInvoice` (any
non-VOIDED/DELETED row, DRAFT included) must never be the closure signal again —
a DRAFT is unpayable, so reading one as "invoice done" both filled Docs Ready
with unsendable cards and let an attached draft PDF archive a report card.
`invoiceIsDraft` / `readyForReview` are the opposite case and stay unchanged:
the captain's ruling REQUIRES a DRAFT invoice to reach Docs Ready. The two
non-invoice terms (`jobs.status='invoiced'`, substatus `complete`) are operator
declarations and are deliberately untouched.

A re-attend card's own current-cycle money reaches the ladder whatever its
lifecycle status. `invoiceForStage` asks TWO questions, and they must stay
separate: `makesafeInvoiceIsCurrentAttendanceReceivable` answers "is this
invoice this card's own, for this attendance" (exact `job_id`, ACCREC, the
`invoiceBelongsToCurrentAttendance` boundary, card-owned reference — all
status-agnostic), and the caller pairs it with whatever lifecycle predicate its
question needs. Fusing them is what broke: v6 reached cycle attribution only
through the DRAFT qualifier, so a card SENT with route proofs and BILLED with an
AUTHORISED current-cycle invoice reported `wrong_status`, was blanked, lost
`invoiceDone`, and sat in `trade_report_in` (SWMS-26953, SWMS-26902,
SWMS-261128, SWMS-261131 — the complete class, 4 of 456 cards, 2026-08-06).
Widening the STATUS is safe; widening the BOUNDARY is not — prior-cycle money
must never place or close a card, and the control is SWMS-26651. A raised
invoice still does not close anything on its own: the close-out doc gate,
`verifiedSent` and the 7-day clock all still apply. `report_status` and `health`
are OUTPUTS of the derived stage, never inputs — do not go hunting there, and
never force a card green through `jobs.status='invoiced'` / substatus
`complete`, which bypass `invoiceForStage` entirely. The close-out contract
(`close-out-contract.md` in the wiki skill) predates attendance cycles: its
document step cannot move such a card, proved by counterfactual. Evidence and
the read-only re-proof
(`scripts/ses-reattend-raised-invoice-closeout-verify.ts`, `--mode=served` must
be empty post-deploy; `--mode=derive` compares against `declared_stage`, NEVER
`canonical_stage`, which carries the Captain's display overlay):
`docs/evidence/ses-reattend-raised-invoice-closeout-2026-08-06.md`.

`invoiceDone` and `verifiedSent` each exist TWICE — once in the ladder, once in
`enrichMakesafeBoardJob` — and both copies must read `invoiceForStage`, not the
raw row, and must stay term-for-term identical. `verifiedSent` had drifted since
v5 (the enrich copy still required substatus `complete`), so a pack-sent card
completed while the same row published a hard `docs_missing`. Both are pinned at
source in `makesafe_draft_invoice_stage_test.ts`.

On a REATTEND card the ladder must still see a qualifying current-cycle DRAFT.
`allowCloseoutFromEvidence` is a blunt `!hasReattendBoundary(detail)` and says
nothing about a particular invoice, so `enrichMakesafeBoardJob`'s
`invoiceForStage` may suppress closeout on reattend but must NOT blank the
invoice outright — that ran the cycle guard a second time, more crudely, and
destroyed the precise per-invoice answer the shared qualifier already computed
(`invoiceBelongsToCurrentAttendance`: a draft created at/after
`last_reattend_at` is current, missing stamp fails closed). The card then
derived `trade_report_in` while the SAME row published
`invoice_qualifies_as_current_draft: true` — an internally contradictory board
that hid ready cards from the Captain (White Gum Valley SWMS-261114, Koondoola
SWMS-261025, 2026-08-06). Passing a `qualifying_draft` through is closeout-safe
by construction: `qualifies` requires `status === 'DRAFT'` and every closeout
driver requires `_makesafeInvoiceIsRaised`. Diagnose such a card from
`invoice_draft_qualification_reason`, never from `commercial_warning`, which
fires on every reattend regardless of the invoice.

`invoiceForStage` is the card's ONE invoice binding: `invoice_raw_status` /
`invoice_date` / `invoice_created_at` read it too. They previously re-ran
`allowCloseoutFromEvidence` themselves, which reproduced the same defect one
seam later — the board derived `report_ready` FROM the DRAFT while the same row
served all three as null, so the cockpit had nothing to bind an approve control
to and the Captain could not action a card the board had already called ready
(the SAME pair, SWMS-261114 and SWMS-261025, 2026-08-06). Placement and
presentation must stay structurally incapable of disagreeing; do not re-split
them, and do not "fix" a null by defaulting it to `"DRAFT"`. Widening is
closeout-safe for the same reason as the ladder: the qualifier refuses any
non-DRAFT, so a raised invoice is still never presented on reattend, and the
completion-time consumers (M1 `completedAt`, `ops.html`
`isMakesafeCompletedThisWeek`) can only be reached by a card that is both
placed by a current-cycle DRAFT and displayed terminal — measured empty on the
456-card board at the time of the fix. Regression + controls:
`makesafe_reattend_current_draft_stage_test.ts`. Re-provable read-only, before
or after deploy: `scripts/ses-reattend-invoice-presentation-verify.ts`
(`--mode=served` reports the live defect population, which must be empty;
`--mode=derive` runs real production rows through the working tree).

`report_pack.invoice_status` (and the legacy review `pack_status.invoice_status`)
must follow the same live binding via `presentMakesafePackInvoiceStatus`: live
`xero_invoices.status` wins, pack-row stamp is fallback only.
`makesafe_report_packs.invoice_status` is stamped at mint and is not always
rewritten when SES authorises, so trusting the stamp alone published DRAFT over
AUTHORISED INV-1240 on SWMS-261237 while board top-level already said
AUTHORISED — inviting Approve on money already authorised. Overlay is
presentation only; do not loosen money gates. Regression:
`makesafe_pack_invoice_status_lie_test.ts`.

`MAKESAFE_STAGE_LADDER_VERSION` versions the visible ladder (published as
`declared_stage_engine_version`, advisory, ops payload only) so a measurement
can name the derivation that produced it. Bump it whenever the ladder's output
changes; do NOT bump `MAKESAFE_BOARD_CONTRACT_VERSION`, which versions payload
shape. Contract, the 407-card before/after and the residual `ready_to_invoice`
mechanism that still holds 11 cards in Docs Ready:
`docs/evidence/ses-draft-invoice-not-a-raised-invoice-2026-08-02.md`.

Two measurement rules from that release generalise. Pin the parity harness to an
explicit `--now=` on both sides or the 7-day completed/archive clock moves under
you. And a `ses-e1-freeze-stage-baseline.ts --mode=verify` "no longer disputed"
failure can mean CONVERGENCE (the legacy ladder caught up to the certified
corrected destination) rather than drift — check each card against its frozen
`post_cutover` before treating it as a defect, and still never re-snapshot v1.

## Authorised Invoice PDF Bind Is Recoverable Without Re-Approval

When an obligation is already `authorised` (or its `xero_binding.status` is
AUTHORISED) but a later docket re-prepare left the current pre_xero pack without
the Xero PDF, `execute_ses_invoice_revision` routes into
`recoverAuthorisedInvoicePdfBind` (`ses_reporting_actions.ts`): reconcile the
exact stored Xero identity, `fetchAuthorisedPdf`, and
`commit_ses_invoice_bound_docket_v1` against the **current** docket. Never mint,
re-authorise, void, or send. Identity mismatch (invoice number / Xero id /
total) refuses. Idempotent on replay. Do **not** generalise this into a
`stale_review` bypass for unauthorised revisions. The #684 Captain lock retired
`authorisedAwaitingSend` from the ladder: an AUTHORISED-unsent invoice is NOT a
pre-Xero Docs Ready positive on its own. Such a card sits in Docs Ready only
when a qualifying current DRAFT places it, or when the current-cycle bound
invoice backs a complete Docs Ready pack (the adoption path); otherwise it
derives `trade_report_in` until a proved send closes it out. The recovery above
never demands re-approval, but it does not park the card in Docs Ready either.

A second recovery on the same action (2026-08-14): an obligation already
`create_executed` with a bound Xero invoice id ADOPTS that exact invoice and
goes straight to authorise — the create effect is skipped, never re-run, so no
second invoice can be minted, and the authorise effect stays the one money
gate. It exists because the primary create-effect identity omits the retry
`artifact_hash`: a card whose first mint was refused pre-Xero (primary effect
stranded at `unknown`) but whose RETRY-keyed mint succeeded would otherwise
reconcile a token no live invoice carries and refuse `xero_outcome_unknown` on
every press (SWMS-261116 class). Adoption preserves the mirror's
`ses_external_token` and never rewrites the `create_executed` binding (that
would strip the stored `pdf_*` pointers); a mirror read fault refuses
`invoice_mirror_unreadable` and a VOIDED/DELETED bound invoice refuses
`bound_invoice_not_live`. The `stale_review` and duplicate gates run BEFORE the
adopt branch, so a genuinely stale review still refuses. Tests:
`ses_execute_already_created_recovery_test.ts`.

Every refusal on the SES money chain (approve/execute invoice,
prepare/approve/execute release) also writes a best-effort `job_events` row —
`ses_money_action_refused` via `writeSesMoneyChainRefusalAudit`
(`ses_reporting_actions.ts`) — carrying the refusal code and fact only, never
the request body or a secret; an audit-write failure never changes the refusal
response. Diagnose a historical refused press from there rather than assuming
the reason died with the HTTP response.

The same shape applies at SEND IT: `approveSesReleaseRevisionAction` looks for a
human APPROVE INVOICE row against `boundDocket.based_on_revision_id`. After a
re-prepare that row can be orphaned even though money already authorised.
`sesReleaseInvoiceApprovalSatisfied` accepts a missing row only when the member
docket is `stage=invoice_bound` **and** the bound obligation's
`xero_binding.status` is AUTHORISED (case-insensitive) — AUTHORISED is
downstream proof that `execute_ses_invoice_revision` already ran under the
approval gate. Non-AUTHORISED still refuses. Docs Ready signoff, recipients,
readiness, and the money fence are untouched. Neither read may degrade into that
business refusal: `sesReleaseInvoiceApprovalReadRefusal` turns a PostgREST fault
on the approval read, or a fault/absent row on the obligation read, into the
distinct `invoice_approval_unreadable`, so a read fault never tells an operator
to re-approve money that is already AUTHORISED. Tests:
`ses_release_invoice_approval_gate_test.ts`.

## `spine_missing_lineage` Is Almost Never About Lineage

The blocker fires on `!lineage_id || !job_id || !source_content_hash`
(`ses_prepare_docket_revision.ts`). Measured 2026-08-03: **zero** live intake
cases on the board are missing a lineage id; **103 of 163** are missing
`source_content_hash`. Read the name, go hunting for lineage, and you will find
nothing wrong. This corrects the batch-4 reading that "where intake ran the
spine is perfect" — intake running is NOT sufficient, and about two thirds of
the cased jobs are blocked too, so the repair population is 377 of 437, not the
274 caseless.

The hash is DERIVED, not supplied: `stamp_makesafe_intake_case_identity_v1`
computes it from the case row itself (minus its own identity columns and the
trigger-maintained timestamps). There is no upstream producer to build. It is
absent only because the trigger has no backfill and a settled case row is never
rewritten, so every case created before `20260728060000` is unstamped and every
one after it is stamped — closed historical debt with a hard cutoff.

Note which canonicaliser the hash uses: `makesafe_canonical_json_v1` RAISES on
any non-integer number, but production's `makesafe_fact_hash_v1` calls the
decimal-tolerant `makesafe_fact_canonical_json_v1` (`20260729030000`), which is
total over jsonb. Do not repoint it. Separately,
`enforce_makesafe_intake_case_write` still requires `job.type = 'makesafe'` even
though the seed scope was widened to restoration — so touching an intake case
bound to a restoration job throws and fails the whole chunk.

The repair is the EXISTING `seed_makesafe_state_authority_scoped_v2`. Two doors,
one producer, deliberately different operations: `makesafe_state_seed` is the
full-board sweep whose acceptance gate is board-wide and which refuses to be
narrowed, and `makesafe_state_seed_scoped` is the named, hand-adjudicated tranche
(job numbers not ids, every named card must resolve or the request is refused,
capped at 25, `board_complete:false` always). Never call
`seed_makesafe_state_authority_v1` directly — the v2 wrapper is what partitions
and ledgers the run. `deriveSesSpineFacts` is reporting only and is pinned to the
real adapter by `ses_spine_diagnostic_parity_test.ts`; do not let it become a
second status engine.

The seeder is NOT identity-only: per job it may create an attendance cycle and
rebind cycle attribution across six tables, and it writes two GLOBAL rows
(`makesafe_family_rule_revisions` / `_current`) regardless of selection size —
inert today only because nothing reads them. The 2026-08-03 batch-5 run
completed four ledgered tranches (4/25/25/6), seeding 60 named cards with 0
skips and no identity overwrite; this is a completed scoped proof, not
permission for an unreviewed board-wide sweep.
Population, tranche order, the money-seal analysis and the caseless-intake cause
are in `docs/evidence/ses-spine-seeder-scoped-route-2026-08-03.md`.

## Make-Safe Computed Status Cutover Is A Display-Only Ledger

M1 remains the pure engine in `makesafe_computed_status.ts`; the captain-approved
cutover is the append-only `makesafe_board_status_applications` ledger introduced
by `20260724005540_makesafe_board_truth_cutover.sql`. Apply the migration before
the matching `ops-api`. `makesafe_status_apply` is service-role/API-key only,
idempotency-keyed, exact-list guarded, and must never call operational status
writers. It records before/after/evidence/attribution and changes only the server
board projection; raw `jobs`, `makesafe_job_details.substatus`, assignments,
invoices and communications remain untouched. Archived/completed/cancelled
display stages and terminal job states are structurally read-only. The release
sequence and seven-card first tranche are in
`docs/makesafe-board-truth-cutover-2026-07-24.md`.

An overlay only binds while its `source_status` equals the card's freshly
derived pre-overlay stage — since Release 12 that is the evidence engine's
answer (`derived_stage_v2`), not the legacy ladder — so before calling a ledger
row stale, read the card's CURRENT
derived stage — linking an AUTHORISED invoice to a card with no close-out docs
moves it to `report_ready` on its own. Never diagnose a display stage from the
rendered board alone: `ops.html` retries `makesafe_board` twice and then silently
falls back to `makesafe_pipeline`, which buckets on raw `board_stage` and never
reads `makesafe_board_status_current`, so on that fallback EVERY captain display
transition is invisible. Any non-200 from `makesafe_board` is therefore a
board-truth outage, not a missing panel. The intake-exception desk may degrade
and the board may not: `_loadIntakeExceptionProjectionForBoard` catches, alarms,
and returns `degradedIntakeExceptionProjection`, whose `degraded` marker (null on
a healthy read) is what tells a consumer an empty desk is unreadable rather than
clean. Never widen that catch to the canonical rows, and keep
`makesafe_intake_exception_read` throwing. Worked example, including the
2026-08-01 `intake source issue uniqueness violated` outage:
`docs/evidence/ses-261124-archive-display-diagnosis-2026-08-01.md`.

## Duplicate Board Cards: Prove One Instruction Before Archiving One

A shared claim reference plus a shared street is NOT a duplicate. Two cards are
duplicates only when they resolve the SAME single builder PO and that PO's
work-order PDF declares ONE instruction. MLB routinely issues several POs against
one claim (assessment + roof + make-safe are separate jobs), and the extractor
often attaches every one of that claim's work-order PDFs to every card, so
union-finding cards by shared PO token merges distinct jobs into a false group.
The 2026-08-01 re-verification of nine nominated groups found five were not
duplicates at all, and that in all four genuine pairs BOTH cards carried the
identical PO — so a "the card carrying the PO survives" rule decides nothing.
Evidence and per-group reasoning:
`docs/evidence/makesafe-duplicate-survivors-2026-08-01.md`.

Archiving a loser is display-only and reuses the one board-status ledger
(`makesafe_board_status_applications`) via the additive pointer columns in
`20260801045000_makesafe_duplicate_survivor_archive.sql` — apply it before the
matching `ops-api`. Do not add a second board-status engine. The authorized group
list in `makesafe_duplicate_survivor.ts` is closed and hand-adjudicated: this path
has no discovery step by design, so no card that a human did not adjudicate can be
archived by it. `makesafe_duplicate_survivor_archive` is API-key-only and
dry-run-by-default; it refuses to write when the plan has any skipped group, and
it refuses a survivor that is itself terminal or already an archived duplicate so
an archive can never strand work. Never derive the survivor from the
`external_ref` string form: SWMS-261118 carries the fuller `MLB-26344PO-57087`
while the worked card SWMS-261065 carries the bare ref.

Board `archive` is overloaded: it is both "this card is dead" and "this job
finished more than seven days ago". `survivorArchiveIsNaturalCompletion` is the
only place that separates them, and a survivor qualifies as finished only with
its own derived `archive` stage, no status-application overlay, no duplicate
pointer, and an independent M1 `computed_status` of `archive`/`completed`. Widen
nothing else in that guard, and never work around it by forcing a plan through.
The RPC guards raw `jobs.status` and pointer chains rather than display stage, so
planner-side display rules need no migration.

For the current duplicate-survivor apply-set adjudication, including display
overlay handling, per-tranche apply ledgers and captain rulings, see
`docs/evidence/makesafe-duplicate-survivors-2026-08-01.md`.

## The SES Phase A/B Board State Is Re-Provable, Not Just Documented

`scripts/ses-ab-certificate-checker.ts` re-proves the whole Phase A/B boundary
against live production, read-only, and exits non-zero on any failure. Run it
before trusting any claim about intake accounting or adjudicated board truth,
and after any new correction tranche. It needs only `SUPABASE_ACCESS_TOKEN`
(Management API `/database/query`, `read_only: true`); it refuses non-SELECT
statements and client-identifying columns before the request is sent. The dated
certificate, scope, ledgers, exceptions, and interpretation rules it backs are
authoritative in `docs/evidence/ses-ab-certificate-2026-08-01.md` — read its
2026-08-01 addendum before quoting any count from that document's body.

Two rules govern how a failure may be answered, because the cheap fix for each
is the wrong one:

- **The phase A census is an identity manifest, not a pinned count.** `a3`/`a4`
  diff the certified identity sets by membership and assert invariants
  (`evaluateCensusInvariants`): keys partition into
  live-job / exception-only / synthetic, no key or live case is destroyed,
  promotion runs exception -> live only, the synthetic set stays closed, and a
  `confirmed_live_job` case always has its job. Growth above the floor is
  reported, never failed. The manifests are the re-certification snapshot and
  must never be trimmed or re-snapshotted to make a failure green; a missing
  certified identity or a count moving DOWN is the defect these checks exist to
  catch.
- **A merge group may be accounted without being settled.** Adding a work order
  to `ses-ab-certificate-v1.duplicate-accounting.txt` is what clears a `d1`
  `unaccounted`, and the disposition records what was actually decided.
  `captain_hold_live_pair` is the honest disposition for a group proved to be
  one instruction whose survivor the standing ruling cannot pick while BOTH
  members are live; it must name a decision key, and `d3` fails if a member goes
  terminal or gains a duplicate pointer, so a stale hold cannot absorb a real
  change. Do not widen the older `open_hold` rule (at most one live card per
  work order) to fit such a group — that guard protects the other holds.

## The SES Evidence Ruler Never Guesses A Captain Question

`supabase/functions/ops-api/makesafe_evidence_requirements.ts` is the Phase C1
ruler: the 49 family x display-stage evidence rows plus the pure
`readSesCardEvidence`. It is a read-only second opinion, NOT a second status
engine, and it must never gain a write, a stage move, or a dependency from
`makesafe_computed_status.ts` / the board read model.

Two rules hold the whole of Phase C up. A cell whose governing sources conflict
stays `question` and reads `unresolved_question` — promoting one requires a
Captain ruling that answers the named constant, never a code edit. And a card
short only on question cells is `undetermined`, never `fail`; only a `missing`
on a `required` cell fails. `ghl_equivalence` is the one question attached to an
item rather than a cell, so a GHL-only portal link is undetermined at required
AND optional cells.

A Captain ruling is recorded, never absorbed — and so is a ruling that
OVERTURNS one. `Q_PO_FLOOR` is the worked example of both: it stays exported
carrying a `resolution`, sits in `SES_RESOLVED_CAPTAIN_QUESTIONS` rather than
`SES_CAPTAIN_QUESTIONS`, `q()` throws if a resolved question is ever named by a
cell again, and the ruling it replaced is kept verbatim under
`resolution.supersedes` with its date, its measured effect while it governed,
and the reason it stopped. Never delete a ruling to make the table read
cleanly. Answer or re-answer a question that way, bump
`SES_EVIDENCE_CONTRACT_VERSION`, and every past measurement stays attributable
to the ruler that produced it.

The current floors, both from the 2026-08-01 rulings
(`data/decisions/2026-08-01-po-wo-invoice-ruling.md`):

- `po` is OPTIONAL in all 49 rows — a purchase order is expected but its
  absence is not a failure. It stays OBSERVED: every reading still reports
  `observed_present` and the measured detail, so the PO is visible on the card
  without ever being a gate. (The superseded "of course every card needs a po"
  answer, which made it REQUIRED, was about work orders.)
- `builder_wo_doc` is REQUIRED at every non-cancelled stage of all SEVEN
  families, `completed` and `archive` included — nothing to invoice against
  without a work order. It stays a question only at `cancelled` (under the open
  `cancelled_floor`). Repair and restoration were the two unsealed recipes this
  ruling did not reach; the Captain's own 2026-08-02 ruling sealed them onto the
  physical-shaped table (`Q_REPAIR_RECIPE` / `Q_RESTORATION_RECIPE` now carry a
  `resolution`), which is how a recipe is sealed — by a recorded ruling, never
  by a code edit alone.
- SWMS is deliberately NOT encoded here. "Required only for MLB make-safes"
  turns on builder identity, which a family x stage table never sees; the
  builder-aware rule is sealed in `ses_family_matrix.ts` (MLB `always`, AJS
  `builder_waiver_unless_hrcw`, everyone else `hrcw_only`). `report_only_swms`
  stays OPEN pending plan-v2 C.11, because flattening the high-risk-work
  trigger to N-A by builder identity is a safety call, not a paperwork one.

Families and stages are imported from `ses_family_matrix.ts` and
`makesafe_computed_status.ts` rather than restated, and `unknown` is refused
rather than measured. `scripts/ses-measure-card-evidence.ts` is the read-only
single-card entrypoint, and `scripts/ses-c2-measure-board-evidence.ts` batches
it over the named SES population in nine read-only queries — run that before and after
any ruler change and report both count sets. Contract, modelling decisions,
transit heuristics and the verification baseline are in
`docs/evidence/ses-evidence-ruler-c1-2026-08-01.md`; the first PO ruling and its
measured board effect are in
`docs/evidence/ses-c3-po-ruling-and-suburb-backfill-2026-08-01.md`; the
supersession, the work-order floor and the bracketed before/after sweep are in
`docs/evidence/ses-b1-ruler-v2-2026-08-02.md`.

## `jobs.site_suburb` Is Suburb-Scoped, And Backfills Are Ledgered

The Ops board renders `jobs.site_suburb` alone and falls back to the literal
"Suburb TBC", so a full address written into that field would put a client's
street address on the board. Extract the suburb; never widen the field.
`scripts/apply-ses-c3-suburb-backfill-v1.ts` is the pattern for any card-data
backfill here: a closed hand-checked fixture with no discovery step, live
re-derivation at both dry-run and apply time (production is the data source,
the fixture only authorises), writes through the existing typed ops-api
`update_job_field` action rather than raw SQL, a committed before/after ledger,
and a `--mode verify` re-read that also proves board stage unchanged. Evidence:
`docs/evidence/ses-c3-po-ruling-and-suburb-backfill-2026-08-01.md`.

Deterministic intake takes `site_suburb` from the email subject when it has
one, else derives it from the site address through `deriveSuburbFromAddress`
(`makesafe_pdf_gap_fill.ts`, the one owner of that rule), which reads
`, <suburb> WA <postcode>` and the comma-less `<street> <suburb> WA` shape
(matched against `wa_localities.ts`). The
in-repo `addressSuburb()` also misses a comma before `WA` and a trailing
`, Australia`; `deriveSuburb()` in the backfill script handles both and is the
reference for that fix.

An address that rule cannot read still yields no suburb, and that is
BACKSTOPPED: a job the deterministic
runtime MINTS with an empty suburb writes an open source issue
(`committed_without_site_suburb` ->
`intake_exception_committed_without_site_suburb`, next action
`human_supply_site_suburb`) and bumps
`report.totals.committed_without_site_suburb`. The guard is
`makesafe_intake_suburb_backstop.ts`, called from the post-commit `if (jobId)`
block in `makesafe_deterministic_intake_runtime.ts`. It FLAGS, never blocks —
refusing intake would trade a quiet card for a lost one — and it fires only on
`jobCreated`, so re-linking an already-live card never re-flags it. Suburb only;
do not widen it to another field. The write goes through
`persistIssueForSources` so the row carries the source's `received_at` — the
desk projection reads `email_events_raw` through a `received_at` window, so a
row without one is a flag nobody can see. A failed flag write is caught and
recorded as a `write_failure_reasons` entry plus the
`committed_without_site_suburb_flag_unwritten` caveat, and never fails the case:
the counter only moves after the write lands, and the post-board notification
(which is never retried once the case carries its job) and the settlement stamp
still run. It deliberately does NOT bump `totals.write_failures` — that degrades
the run, which `assertFreshMakesafeSourceSettled` reads as a source that never
settled, so an informational flag would become blocking on the fresh-source
lane. Extending `INTAKE_SOURCE_ISSUE_REASONS` is
code-only (no migration): that array plus the exhaustive
`INTAKE_SOURCE_ISSUE_NEXT_ACTION` map is the whole contract, and
`email_events_raw.change_type` has no CHECK. Tests:
`makesafe_intake_suburb_backstop_test.ts` and the matched-pair cases in
`makesafe_deterministic_intake_runtime_test.ts`.

Two mint paths are deliberately NOT covered, and both are their own ticket. The
`autoApproveCleanIntakeDrafts` backlog sweep mints a deferred deterministic
draft (run cap, `transitionAllowed` false, `advanceDrafts` disabled) straight
through `approveIntakeDraft`, and nothing flags an empty suburb there. Legacy /
manual / non-deterministic drafts are uncovered on every path. Moving the guard
to that shared seam was TRIED and reverted: `intakeMintAuthority` returns null
without `extraction.deterministic_intake === true`, so the guard had no source
post id to key on and became a silent no-op — less coverage while reading as
more. Keying a legacy draft's issue (the `graph_message_id` precedent in
`intakeMintAuthority`) is the product call that ticket has to make first.

## Missing SES Work-Order PDFs Are Re-Attached, Never Re-Minted

An SES card with no `work_order` `job_documents` row usually still has the
builder PDF in the private `makesafe-emails` bucket. Recovering it is a
COPY through the sanctioned ops-api `attach_email_attachment_to_job` action
(which delegates to `attachMakesafeDocument`, so the typed row, the
`job_id`+`type`+`file_name` idempotency key, trade visibility and the event
ledger match every other attach). Keep the artifact's own file name so the
forward intake path `ensureIntakeWorkOrderEvidence` collides with it instead of
creating a twin, and never move, rename or delete the `email_attachments` row or
its object.

Only a case-bound, identity-verified artifact may be attached without human
adjudication: reachable from the card's OWN `makesafe_intake_cases` →
`makesafe_intake_case_sources.attachment_refs` chain AND with the card's own
`builder_wo_canonical` digits in its extracted PDF text (tranche 1,
`scripts/apply-ses-c3-wo-backfill-v1.ts` +
`docs/evidence/ses-c3-wo-backfill-tranche1-2026-08-01.md`).

Everything else is adjudicated per card before it is written (tranche 2,
`scripts/apply-ses-c3-wo-backfill-v2.ts` +
`docs/evidence/ses-c3-wo-backfill-tranche2-2026-08-01.md`; every verdict and its
agreement matrix is in `scripts/ses-c3-wo-backfill-v2.adjudication.json`). Two
rules from that tranche generalise:

- **Match builder references on DIGIT boundaries, never as a substring.** A
  four-digit reference (`BWCWA6771`, `BWCWA6773`) is a substring of unrelated
  five- and six-digit job and purchase-order numbers, and a `position()` /
  `like` test attaches another builder's work order. Require the reference in
  the document's own job/work-order-number field plus a second independent
  agreement (street number + street word, locality, or policyholder name).
- **Several work orders on one claim means SKIP unless a CARD-BOUND fact picks
  one** — a purchase-order token in the card's OWN stored documents, or exactly
  one candidate whose issue date falls inside the card's creation window. Scope
  wording and selection-by-exhaustion are inferences, not evidence. Two
  candidates are one artifact only when they share a content group (`sha256`,
  or `size_bytes` + extracted-text hash).

Because a tier-B/C artifact has no case to re-prove it against, the runtime
guard is the adjudicated `md5(pdf_extraction_text)` plus the artifact `sha256`:
a re-extraction refuses the write rather than attaching a document nobody read.

`builder_wo_doc` is not an input to `makesafe_computed_status.ts`, so a correct
re-attach never moves a board stage — prove it, do not assume it, by bracketing
the run with a C1 measurement. `scripts/ses-measure-card-evidence.ts` needs a
service-role key; `scripts/ses-c2-measure-board-evidence.ts` batches the same
ruler over the named SES population through the Management API alone, and lets verify
assert that NO board card moved.

## An Approval Is An Identified HUMAN, And There Are Now Two Ways To Prove One

`canRecordSesApproval` (`ses_review_cockpit.ts`) refuses every machine caller
("Human approval requires an identified SES operator session"). It is untouched
and stays that way. `ses_echo_code_approval.ts` is the SECOND way to satisfy it
so the Captain can approve from WhatsApp/SMS. **TOTP is RETIRED**:
`ses_channel_approval.ts` keeps the message grammar, binding parser, sender
fingerprint and card resolver that the echo-code path consumes, but
`submitSesChannelApprovalAction` has NO production call site — `index.ts`
dispatches only `submitSesEchoCodeApprovalAction`, so there is no second
approval door. Read that module's header before believing anything it says
about a live authenticator code.

The knowledge factor is a SERVER-MINTED one-time six-digit code
(`crypto.getRandomValues`, rejection-sampled so the modulo is unbiased), issued
by `issue_ses_channel_approval` to the captain's OWN identified Supabase
session — the ops key is refused there, so the relay can never mint, choose or
validate a code. The issuance response is the SOLE code-bearing envelope: no
read returns it, no log or refusal fact carries it, and only an HMAC of it is
stored. Issuance also refuses `echo_code_card_reference_unusable` rather than
minting a request whose message the verifier could never read back.

Verification (`submit_ses_channel_approval`, relay ops key = transport only)
requires THREE bindings SIMULTANEOUSLY: the server-generated request id, the
enrolled sender fingerprint, and a sha256 of the EXACT approval message. Codes
expire after 10 minutes; a wrong code from the matching enrolled sender both
CONSUMES that request (`consumed_at`, so an observed message is never
replayable) and increments a sender-scoped counter, and 3 failures lock that
sender for 15 minutes across BOTH doors — a fresh request cannot bypass it,
because issuance reads the same lockout row.

The approval is recorded against the org and card the request was ISSUED
against, never the ones on the relay's transport body:
`consume_ses_channel_approval_code` returns the request row's
`org_id` / `job_id` and the verifier
approves those, refusing `echo_code_card_binding_mismatch` if the message's
card resolves elsewhere. The relay transports; it chooses no persisted field
on the money-approval ledger row.

**A sender mismatch is the one deliberate exception** (Captain ruling
2026-08-08): it refuses as a security event, consumes nothing and counts
nothing against either party. Otherwise a caller holding only the relay key
could spend the captain's pending requests and lock him out. Identity is
therefore settled first at both layers — an unenrolled sender refuses
`channel_sender_not_bound` before the database is touched, a different
*enrolled* sender refuses `echo_code_sender_mismatch` before the consume.

It changes WHO may approve, never WHAT: the resolved operator goes into the same
`approveSesInvoiceRevisionAction` a cockpit press calls, so every guard runs
unchanged. `auth.identity_provenance` (`SesActionAuth`, additive, optional;
`bound_channel_echo_code` live, `bound_channel_totp` retained so historical
evidence stays readable) exists so nobody reads `mode: "jwt"` on that path as a
verified session, because no JWT is presented. Exactly ONE refusal reads it —
the `ses_channel_enrolment` gate — and strictly to FAIL CLOSED, so a
channel-derived identity cannot bootstrap itself a seed. Nothing widens on it.

This path DOES own schema, contrary to the retired TOTP design: the one
authorised change is `20260808010000_ses_echo_code_approval.sql`, whose
`ses_channel_approval_attempts` table IS the single-use and lockout invariant.
It therefore carries RLS, a service-role-only policy and a table-level revoke —
without them an anon PostgREST UPDATE clearing `consumed_at` makes an approval
message replayable and deleting a lockout row restores unlimited guessing. Both
SECURITY DEFINER doors RAISE on an absent lockout row rather than silently
no-opping. Inside `consume_ses_channel_approval_code` the failure increment must
stay ALIAS-QUALIFIED: `failed_attempts` and `locked_until` are also
`RETURNS TABLE` output variables, so an unqualified read raises "column
reference is ambiguous" and rolls back the consume, leaving the request neither
spent nor counted. The suite mocks the RPC, so no test catches that.

The operator act is his MESSAGE ID, RECORDED for audit on
`makesafe_revision_approvals.evidence_refs`. On this path that record is
evidence, NOT a guard: replay is prevented solely by the single-use request
consume above. The `evidence_refs` jsonb-containment re-read
(`assertNotAlreadyActed`) belongs to the retired TOTP path and its only callers
are inside `submitSesChannelApprovalAction`, so do not reason about echo-code
replay from it — there is no second idempotence layer here. Two parsing traps
are pinned: a card number ends in six digits, so card refs are stripped BEFORE
scanning for a code; and a digit-bearing email must not normalise as a phone
number.

**Still weaker than a cockpit session in two named ways.** If the phone that
receives the issued code also holds WhatsApp, possession and knowledge collapse
into one factor. And the sender is RELAY-ASSERTED — a compromised relay holds
the ops key and a known enrolled sender id, though it can no longer guess: the
code is single-use and 3 failures buy a 15-minute cooling window. The residual
read-then-write replay race and the enrolment steps are owned by
`docs/evidence/ses-channel-approval-binding-2026-08-07.md`; the echo-code
contract, its call-site inventory and the six watched attack proofs are in
`docs/evidence/ses-echo-code-text-approvals-v1-2026-08-08.md`.

Only APPROVE INVOICE is wired. **Text SEND IT is REMOVED**, not merely refused:
`submit_ses_channel_approval` returns `channel_send_not_supported` (409),
`ses_channel_send_it.ts` has no production call site, and the COCKPIT SEND IT
route is untouched. Re-wiring text SEND IT behind its own echo-code request is
a named follow-up requiring the Captain's word — do not restore it as a side
effect of another slice.

## The SES Money And Outbound Seal Is Write-Once

The write-once SES money/outbound seal and its sanctioned SES-native paths (the
`create_ses_invoice_draft` DRAFT mint and the invoice-void release sequence) are
owned by `docs/project-knowledge/sync-layer.md`; deploy ordering and
build-stamped version truth are owned by
`docs/project-knowledge/EDGE_DEPLOY_LANE.md` and
`docs/project-knowledge/OPS_API_SOURCE_OF_TRUTH.md`. The shared runtime
boundary is `_shared/sealed_ses_money_fence.ts`.

`create_ses_invoice_draft` always runs the full live-ACCREC duplicate guard
(`fetchAllAccrecInvoices` + `resolveExistingInvoice` in `makesafe_send_pack.ts`)
before any Xero create — never skip it, never substitute the indexed
`resolve_ses_invoice_duplicates` probe (`scanned_full_estate: false`).

## A Missing Purchase Order Is Not A Different One

The guard's reference tiers are PO-scoped only when **both** references carry a
PO token and the two differ (`workRefRelation` -> `distinct_po`). `sameWorkRef`
clears that case and nothing else. A claim-only reference beside a PO-bearing
one is `po_indeterminate`, NOT distinct: one claim routinely hosts several POs
(live, `MLB-27093` carried AUTHORISED `PO-56481` and `PO-56479` at once).
Reading `null !== "56481"` as "different work" is what let Koondoola
SWMS-261025 mint a second invoice over already-authorised money.

Comparison is PO-insensitive and symmetric. The substring tier only asks whether
the CANDIDATE contains our reference, so `reference_po_base` (exact claim-base
equality, never substring) carries the other direction.

**A one-sided pair blocks unless the candidate invoice is already attributed to
a DIFFERENT card** (`poIndeterminateSiblingBlocks`); every gap fails closed. The
string alone cannot decide — live, `MLB-24732` is two REAL separately-billed
jobs on one claim (SWMS-26526 / SWMS-26938) while `MLB-27093` is one job billed
twice. Attribution is what separates them, which is why `xero_invoices.job_id`
being NULL on ~142 live ACCREC rows is missing EVIDENCE, not just a join that
returns zero. The seal refuses to repair that at write time (Captain
2026-08-01); the read-side answer is `makesafe_invoice_reference_match.ts`, and
note it is deliberately UNIQUE-match-only, so it correctly returns nothing for a
claim with two candidates. A matcher for attribution must be unique; a matcher
for refusal must be inclusive — do not swap one for the other.

Ambiguity `sibling_po` means one-sided PO evidence and REFUSES, carrying the
invoices it refused on; both refusal sites route it to
`invoice_duplicate_ambiguous`. The permitted both-POs case is reported as
`ambiguity: "none"` with `different_po_sibling_does_not_block` — a demonstrated
distinction is not an ambiguity. Never restore `allows_create: true` on a
recorded ambiguity.

These tiers now have a SECOND consumer: `ses_existing_card_money.ts` imports
them rather than re-deriving "is this the same work" (see the "Nothing Is
BOUND" section). Changing the relation semantics changes what the cockpit and
APPROVE INVOICE refuse on, not just what the mint guard blocks.

The minted reference carries the card's own `builder_po_canonical`
(`composeInvoiceReferenceWithPo`, `ses_invoice_reference_grain.ts`), which is
also the F07 repair: three Floreat cards all keyed `MLB-27037` separate once
each carries its PO. Composition lives at the INVOICE OBLIGATION layer — the
adapter's `source.builder_reference` is inside the docket INPUT hash
(re-keys every revision, drops every Docs Ready signoff) and
`local_invoice_proposal` is inside the docket OUTPUT hash. Never compose a PO
from `external_ref_canonical`: that is usually the claim, and it would fabricate
`MLB-27093PO-27093`.

Board-wide count, denominator and the two other at-risk cards:
`scripts/ses-po-suffix-duplicate-census.ts` (read-only, re-runnable). Full
diagnosis: `docs/evidence/ses-duplicate-guard-po-blindness-2026-08-06.md`.

The seal is not a Xero-API fence — it fences the LOCAL money mirror, and
`linked` is one of the sealed verbs alongside created/authorised/changed/sent.
So "set `xero_invoices.job_id` on an SES card" is a sealed write even though it
touches no Xero record and no money column: every sanctioned writer refuses it,
and `linkContactInvoicesToJob` re-reads the target seal from the database so a
caller-supplied job shape cannot get around it. As of 2026-08-01 **all 440 SES
board cards carry an explicit `ses_money_sealed_at`** (source
`job_spine_backfill`), so this is the universal case, not an edge one. The two
approved release families void an invoice or release a delivery route; neither
links one. The Captain's 2026-08-01 ruling was to leave the seal alone and close
the gap on the READ side instead: `makesafe_invoice_reference_match.ts` is the
ONE implementation that matches a card to its card-unique UNLINKED issued ACCREC
(whole digit runs of >=5 digits, never a substring; the reference must be owned
by exactly one job across the FULL jobs table, both sides of a contest excluded;
one invoice may fund one card). Anything ambiguous stays `missing` by design.
The C1 entrypoint, C2 batch, the cohort deriver and **the C4 board UI** must all
consume it rather than re-deriving the rule. Bump
`SES_EVIDENCE_CONTRACT_VERSION` on any ruler-semantics change and bracket it with
a before/after `ses-c2-measure-board-evidence.ts` run. Evidence, the 51-card
cohort and the measured board effect are in
`docs/evidence/ses-c3-invoice-link-seal-conflict-2026-08-01.md`.

**That matcher has NO runtime consumer, and it only ever sees UNLINKED money.**
Both facts are load-bearing before anyone plans work against it. Nothing under
`supabase/functions/` imports it — the three consumers are all measurement
scripts (C1 `ses-measure-card-evidence.ts`, C2 `ses-c2-measure-board-evidence.ts`,
C3 `derive-ses-c3-invoice-link-cohort-v1.ts`), and the evidence ruler
`makesafe_evidence_requirements.ts` names it only in a comment. So it cannot
place a card, cannot reach the cockpit, and changing it cannot make a card more
or less approvable — the board's placement engine binds an invoice through
`invoiceForStage`, which requires exact `xero_invoices.job_id`. And
`isUnlinkedIssuedAccrec` refuses any row that already has a `job_id`, so a card
whose invoice IS linked is structurally out of reach: measured 2026-08-07, 11 of
the 16 Docs Ready cards the cockpit tells to "mint the draft first" already carry
a LINKED live ACCREC (7 PAID, 4 AUTHORISED), which is a cockpit-binding defect,
never a matching one. Do not diagnose a "mint the draft first" card from here.

Card identity is the claim reference **and** `jobs.metadata.builder_po_number`,
united and DE-DUPLICATED by `sesMatchJobIdentityDigits`. The PO was added
2026-08-07 so this module stops disagreeing with
`makesafe_docs_ready_invoice.ts`, which always read it. The de-dupe is the trap:
the commonest live shape is a card whose `external_ref` already embeds its own PO
(`MLB-24881PO-56387` + `PO-56387`, 30 of 67 PO-bearing rows), and without a set
the card becomes its own guard-2 rival and LOSES a correct match — measured, it
destroyed SWMS-261018's match to its own AUTHORISED INV-1083. Supplying the PO
moves nothing live (0 gained / 0 lost / 0 reassigned; the full 420-card C2
measurement is byte-identical), because every PO-bearing job also has an
`external_ref`. C1 therefore still supplies `external_ref` alone and is
output-identical by construction — an absent PO contributes no digits. A shared
claim is NOT rescued by the PO either: the one eligible invoice still names the
shared claim, so it is a candidate for every sibling and none owns it uniquely
(the three live `MLB-27037` Floreat cards). Withholding there is correct; do not
"fix" it by preferring the PO-matching candidate. Full measurement:
`docs/evidence/ses-reference-identity-po-grain-2026-08-07.md`.

The seal permits exactly ONE read: fetching the bytes of an invoice PDF that
already exists (`get_invoice_pdf`), by the Captain's 2026-08-02 ruling. The
exemption is declared in `_shared/sealed_ses_money_fence.ts` as the closed
`SEALED_SES_MONEY_READ_EXEMPT_ACTIONS` set, and it is double-locked: the action
must be on that set AND the caller must be an identified operator (ops key, or
admin/owner JWT), which every write call site structurally omits. Do not add a
name to that set — created/authorised/changed/linked/sent all still refuse, and
`sealed_ses_money_fence_test.ts` fails on any widening (membership pin,
write-verb guard, and a 16-action re-refusal sweep run with the most privileged
caller). The gate itself is unchanged: a missing mirror row, an absent
authoritative job link, an unreadable classification and a synthetic live-fire
job each still fail closed before any Xero call. Evidence, the production
measurement and the front-end answer are in
`docs/evidence/ses-invoice-pdf-read-exemption-2026-08-02.md`.

The SES-native cockpit and pack reads show a bound Xero DRAFT by re-fetching the
Xero-rendered bytes through `makeSesXeroGateway().fetchAuthorisedPdf` (which
serves DRAFT as well as AUTHORISED, despite the name), never by adding an action
to that exempt set and never by rendering a local proposal table as though it
were INV-n. A DRAFT stays editable in Xero, so a stored `pdf_object_key` /
`pdf_content_hash` is a pointer to yesterday's bytes: it may back a signed URL
but must never be served as current, and a failed fetch is reported unavailable
rather than substituted. An AUTHORISED bind is proved instead by a docket
artifact whose metadata matches the bound invoice — no Xero call.
Contract: `data/ses-draft-invoice-create-409-v1/report.md` (Phase 3); tests:
`ses_invoice_tab_xero_pdf_test.ts`.

The v2 authority bootstrap and full-board two-way reconciliation are owned by
`20260728060000_makesafe_board_reconcile_truth_u2.sql`,
`makesafe_state_seed`, and `makesafe_state_reconcile`. Both actions are
API-key-only, POST-only, and dry-run by default. A live seed is acceptable only
when the complete v2 comparison reports zero `projection_input_error` cards and
the SWMS-26980 U4 dry-run reports no `spine_missing_*` blocker. Reconciliation
may write only the display status ledger plus the on-card Captain-action ledger;
it must commit an exact `trustworthy | captain_marked` partition with
`neither=0`. Apply the safeupdate compatibility follow-up
`20260729020000_makesafe_family_pointer_safeupdate_guard.sql` before the
matching `ops-api`; keep live seed invocation dark until the migration-first
deploy and schema gate complete. Detailed ownership and sequencing live in
`docs/makesafe-board-read-model-v1.md`.

## SES Docs Ready Signoff Approves Exact Pack Bytes

Apply `20260728210000_makesafe_ses_docs_ready_signoff.sql` before the matching
`ops-api`. Audit-grade assembler output enters `needs_review`; only an identified
Captain/admin-owner can move the exact docket hash and assembler/family versions
to `signed_off`. Any new docket revision invalidates the old tick, and U6R
rechecks current signoff before every report/photo/invoice route send. The
authoritative API and gate code is in `ses_docs_ready.ts`,
`ses_docket_persistence.ts`, and `ses_reporting_actions.ts`; do not add a
client-only send bypass or a second family-completeness rule.

## Sealed Release Graph Send Is The Only Builder Pack Transport

Every builder-facing report / photo / invoice PACK ships here. The one other
builder-facing route is ops-visibility mail (next section), which is separately
audited and can never carry an invoice.

Approved SEND IT is `prepare_ses_release_revision` →
`approve_ses_release_revision` → `execute_ses_release_revision`. The Graph
gateway is `ses_graph_mail_gateway.ts` (wired from `makeSesGraphMailGateway` in
`ops-api/index.ts`): draft on `admin@`, HTML body + Maverick signature, stamp
the SES operation token on the non-visible header
`x-secureworks-ses-operation`, and prove Sent Items by matching that header
**client-side** (list newest → filter; hydrate single-message headers when the
folder list omits them; never OData `contains(subject,…)`). Builder-facing
subject, body and Xero invoice Reference must never carry `[SES-…]` / the
operation token — a legacy subject-token match remains only so already-stamped
in-flight messages stay reconcilable across deploy. Invoice mint reconcile
uses the local `xero_invoices.ses_external_token` mirror and the effect
`external_id` checkpoint, with legacy `Reference.Contains` only for historical
rows that still have the stamp. `send-outlook-email` refuses sealed SES jobs by
design — do not re-open it as a bypass, and do not add Mail.app. Exact-once
`graph_outcome_unknown` still means reconcile by token, not redispatch; refusal
facts must carry the underlying Graph error when one was recorded.

## Mailer Ops Visibility Send Is A Separate Audited Route

Captain-authorised ops mail to the builder **work-order mailer** (not
`makesafes@` / `report_recipient` billing packs) is
`ops-api?action=send_mailer_ops_visibility` in `ses_mailer_ops_send.ts`. It is
itself the audited route: `effect_kind=mailer_ops_send` (migration
`20260805020000_ses_mailer_ops_send_effect.sql`), report PDF provenance, capped
photos (module-local `MAILER_OPS_PHOTO_CAP` only — never import into pack/docket),
ordinary Graph Mail.Send from `admin@`, mandatory CC **`ses@secureworkswa.com.au`**
(intake mailbox = second proof surface), Sent Items proof with operation header.
`kind` is `report`|`photo` only — invoice is structurally impossible (types +
DB CHECK + no money attachment path). One `job_id` + kind per call so card one
can hard-stop before later cards. `dry_run` defaults true. Do **not** satisfy
this need by weakening `send-outlook-email` fences or by exempting addresses on
the sealed money fence. Tests: `ses_mailer_ops_send_test.ts` (wiring only; zero
Graph — green suite does not prove delivery). Evidence:
`data/mailer-ops-send-action-v1/report.md`.

Company identity and the builder `external_ref` are read from
`makesafe_job_details` / `makesafe_companies` — never from `jobs`, which carries
neither in production (see the wrong-column section above; the route shipped
once on that phantom and 400ed live). Re-verify every selected column against
live schema before another mailer deploy. Resolution order and the
billing-recipient refusal are owned by
`data/mailer-ops-send-action-v1/report.md`.

Three boundaries on that route are load-bearing. `body.to` is REQUIRED and only
confirmed against an allowlist (this card's own intake `emails.from_email` plus
the company's full-address entries) — `sender_patterns` is an INBOUND trust list
and must never auto-select a destination. The effect identity carries an
`artifact_hash` retry coordinate — kind, recipients and the operator's
`attempt_key`, and deliberately NOT the subject, attachment hashes or photo
selection — which is what `release_revision_id` is for `route_send`. Keep
re-resolved content out of it: a newly uploaded photo re-picks the spread and a
transient `emails` read error changes the recovered subject, so content in the
identity would mint a second operation_key and mail the builder twice. Content
lives in `payload_hash`, where drift reconciles the ORIGINAL effect. Exact-once
holds per attempt, and a stuck `unknown` token is still never redispatched — the
operator retries under a new `attempt_key`. Any call that did not itself
dispatch (`dispatched === false`: an already-confirmed replay OR a reconcile of
an earlier attempt's message) returns the STORED ledger proof and audits as
`mailer_ops_visibility_reconciled`; it must never recompose a proof, and the
effect `provider_digest` only carries subject/attachment claims when that same
call composed the message. Photo attachments are named from
the trade's `label` (ordinal-prefixed, `site-photo-NN.ext` when unlabelled);
never ship the storage UUID as the builder-facing file name. Evidence is current-attendance-cycle scoped through
the shared `makesafe_cycle_evidence.ts` boundary and excludes `phase:'receipt'`
media (receipts are cost evidence, not builder-facing site photos).

AJS/AJBR only (Captain 2026-08-04 / skill backend release contract): two routes
— `report_invoice` (report PDF + real Xero invoice PDF) then `photo`; TO
`workorders@ajs.build` + participants. **Permanent pack CC** (Captain 2026-08-06):
`ses@secureworkswa.com.au` **and** `vanessa@ajs.build` **and** `mandi@ajs.build`
on **every** AJS/AJBR pack email (report_invoice and photo). Domain is always
`ajs.build` — never `ajsbuild` / `ajsbuid`. Authoritative producer is
`ajsPackCc()` in `ses_release_route_shape.ts` (constants in
`ses_graph_mail_gateway.ts`); legacy `makesafe_send_pack` and
`checkExactRecipientGate` consume the same list via
`requiredPackCcForReportRecipient`. Do **not** put vanessa/mandi on the To.
The execute envelope gate applies the widened set only to a release with no
`route_send` effect yet; one already dispatching keeps the `ses@` floor it was
approved under, because a stored envelope cannot be rewritten and re-preparing a
half-sent release re-mails the builder. An unreadable send ledger refuses as
`route_send_proof_unreadable` rather than guessing a floor. That boundary and the
live domain audit are owned by `docs/evidence/ajs-cc-routing-fix-2026-08-06.md`.
Builder-facing body copy is plain client English (what is attached, the job
reference, thanks) and carries no internal vocabulary: no draft, docket, pack,
route, cycle or revision. `resolveDocketRoutes` (`ses_reporting_actions.ts`) SETS
every outbound route body on EVERY shape — the SWMS-261161/SWMS-261158 live leak
(2026-08-10/13) happened because only the AJS branch set bodies while the MLB
physical and universal shapes inherited the stored draft annotations verbatim.
Non-AJS bodies come from `sesBuilderRouteBody()` in `ses_release_route_shape.ts`;
AJS keeps its pinned two-email wording, mirrored by `buildEmailDrafts`
(`ses_prepare_docket_revision.ts`) at prepare. MLB/universal `email_drafts`
bodies remain operator ANNOTATIONS for the docket display surface only — they
must never be treated as outbound copy, and `executeSesReleaseRevisionAction`
refuses any persisted route body that trips
`sesBodyCarriesInternalAnnotation()` (code `route_body_internal_annotation`)
before any Graph dispatch. Pinned by `ses_release_route_shape_test.ts`,
`ses_release_body_guard_execute_test.ts` and
`ses_prepare_docket_revision_test.ts`. Site addresses compose through
`composeSesSiteAddress()` (never a blind "address, suburb" join — jobs rows
often carry the suburb inside `site_address` already).
MLB pack routing is untouched (`makesafes@` / finance@ invoice path). Client-send
gate kinds match the skill table exactly: `report_invoice`, `report`, `photo`,
`invoice` in `makesafe_send_pack.ts` (`checkSesClientSendRouteGate`). Route
order lives in `ses_release_route_shape.ts`. Apply
`20260804090000_ses_release_report_invoice_route_kind.sql` before the matching
`ops-api` (widens `route_kind` and allows two-route `commit_ses_release_revision_v1`).
Wiki skill `secureworks-makesafe-reporting` references
(`email-routing-and-approval.md`, `path-board.md`, `close-out-contract.md`) must
stay aligned with `ajsPackCc()` — code is authoritative for what actually sends.

MLB physical (Captain 2026-08-05 / Maylands): three routes, two destinations —
`report` / `photo` / `invoice` order. **Locked design** is report+photo as
replies on the ses@ group intake thread (`intake_thread_id` via
`ses_mlb_thread_reply.ts`); `invoice` is the billing pack to `makesafes@`
(report + AUTHORISED invoice + SWMS, finance@ cc). Thread coordinate authority
is unchanged: case_sources first; empty sources may recover via approved draft
→ emails; corroboration not recency. AJS shape is untouched.

The two destinations are `mlbPhysicalRouteRecipients()` in
`ses_release_route_shape.ts` and NOTHING else (Captain 2026-08-06): `invoice` to
the sealed matrix billing mailbox, `report` and `photo` to the Prime mailer
`MLB_PRIME_MAILER` (`mlb.mailer@primeeco.tech`), never an invoice on either
mailer route. The bug that ruling fixed is why it must stay sealed — MLB's
`makesafe_companies.report_recipient` IS `makesafes@mlbuilders.com.au`, so
`report_route: "work_order_sender"` resolved all three MLB emails to one inbox
and the mailer received nothing. `sender_patterns` is an INBOUND trust list and
must never auto-select a destination. Recipients live in three stores and
`resolveDocketRoutes` is AUTHORITATIVE: it SETS them (as it already does for
AJS) so a docket drafted before the ruling resolves correctly with no
re-prepare, while `buildEmailDrafts` and the envelope `routing` block write the
same values from the same producer. Scope is `isMlbPhysicalReleaseShape` only —
MLB report-only roof/assessment cards keep the work-order sender. Never read a
stored `REPORT_EMAIL_DRAFT` `To:` line as the destination. Report-only MLB
families keep the legacy non-threaded split.

**TEMPORARY CAPTAIN EXCEPTION (2026-08-05):** Microsoft marks
`conversationThread: reply` as Application: Not supported, so app-only Graph
403s on group-thread reply (Maylands first live failure). While
`MLB_PHYSICAL_ORDINARY_MAIL_SEND_FALLBACK_V1` is true in `ses_mlb_thread_reply.ts`,
report and photo use ordinary admin@ `Mail.Send` (draft → send → Sent Items proof
by `x-secureworks-ses-operation`), same transport as Munster/invoice. Routes stamp
`mlb_transport: ordinary_mail_send_captain_exception_v1` and keep intended thread
ids as audit-only. Optional RFC `In-Reply-To` is best-effort only — never block
send. This is **not** the silent default; flip the flag false to restore locked
thread-reply once a supported auth model exists. A stuck `unknown` route_send
effect is exact-once (reconcile only, never redispatch); a new release revision
gets a new operation_key. Do not soften `graph_outcome_unknown`.

Photo (and any multi-attachment) volume is guarded **before the first Graph
call** by `ses_photo_mail_volume_guard.ts` — named
`photo_mail_volume_exceeds_graph_limit`. Documented ceilings: Exchange Online
default **35 MB** message size; group-post / direct attach **under 3 MB** per
file; user-mailbox upload session **3–150 MB** per file (group thread replies
have no upload session and inline base64). Per-file ceilings compare RAW bytes;
the 35 MB message ceiling compares the **base64-encoded** total on BOTH
transports, because mail travels MIME-encoded — comparing raw there passed the
measured 51-photo / 33.5 MB pack (~42.6 MiB encoded) that Exchange would reject.
AJS photo uses the sequential per-file `uploadAttachment` loop in
`ses_graph_mail_gateway.ts`; MLB photo is one group-thread reply in the locked
shape, and rides the same user-mailbox loop while the ordinary-mail Captain
exception above is on. Transport is resolved from the route that will actually
send (`resolveSesMailTransport` on the post-`applyMlbThreadReplyToRoute` route,
`resolveSesMailTransportForPrepare` at prepare), so prepare and SEND IT can
never disagree about the per-file ceiling.
**Never cull, downscale, or re-encode photos to fit** —
a pack over the ceiling is an honest blocker/refusal, not a shortened pack.
Multi-email split is a Captain recommendation only, not implemented here.
Evidence + measure script: `docs/evidence/ses-photo-mail-volume-guard-2026-08-05.md`,
`scripts/ses-photo-mail-volume-measure.ts`.

**Ordinary-mail subject = exact original WO subject (inbox grouping only):** Under
the exception, report/photo subjects are the **verbatim** original work-order
email subject — never reconstructed. Preferred store is `emails.subject` for a
PROVEN intake `post_id` (the resolved thread anchor, else the primary case's own
story sources, else that case's own source rows); fallbacks are
`makesafe_intake_drafts.subject` then `jobs.metadata.builder_email_subject`.
Each tier must resolve to exactly ONE distinct string — several distinct
candidates refuses, and recency is never a tiebreak, because a wrong WO subject
groups builder mail into the WRONG conversation while an ungrouped email is
merely plain. Provenance is likewise never invented: an unrecognised stored
source stamps `subject_source: null`, not `emails_subject`.
Plumbed on the manifest as `routing.intake_email_subject` /
`routing.intake_email_subject_source`, and stamped on the route as
`subject_source` / `original_work_order_subject`. Do
**not** add or strip a leading `Re:` — exact match is the point. Missing,
ambiguous or unreadable original never blocks prepare or send: keep the
generated pack subject and stamp `subject_source: generated_fallback`. The
subject reads are additive, chunked by URL budget, and degrade rather than
refuse a prepare — only the pre-existing empty-`case_sources` thread recovery
stays fatal. This is **not** real mail threading (messages
will not appear as replies on the WO conversationThread); mail clients only group
by subject. Invoice route is unchanged. Helpers:
`pickIntakeWorkOrderEmailSubject` / `mlbOrdinaryMailSubject` in
`ses_mlb_thread_reply.ts`. In-process tests prove wiring only — zero Graph calls;
a green suite does not prove any mailbox groups the result.

Closeout proof hashes are a **set**, not a route-kind-ordered array: apply
`20260805010000_ses_closeout_proof_hash_set_compare.sql` before the matching
`ops-api` so `commit_ses_release_closeout_v1` compares ledger and payload with
the same `ORDER BY proof_hash`. Ordering by `route_kind` on one side and hash
text on the other refused fully proved AJS releases (AJBR-70487 class). The
cockpit must never stay `SEND_READY` once route proofs exist —
`classifySesReleaseSendProgress` in `ses_review_cockpit.ts` yields
`RELEASED` / `CLOSEOUT_PENDING` / `PARTIALLY_RELEASED` and disables SEND IT.
Do not resend on a closeout-proof mismatch; re-run execute only after the set
compare is deployed (confirmed effects are exact-once, no Graph redispatch).

## A Pre-Xero Mint Refusal Burns The Card's Revision, So Batch In Fours

**Every throw inside `createInvoice` — which IS the SES `dispatch` — is recorded
as effect state `unknown`**, and `claim_ses_external_effect_v1` returns
`claim_mode: reconcile` for every non-confirmed state. So the ten deterministic
PRE-Xero refusals (sealed fence, portal-truth guard, report-in, preflight, …)
and a Xero 429 all leave a card **permanently unmintable on that invoice
obligation revision**, even though the invoice definitively does not exist. The
only self-healing failures are the ones where Xero actually did something; the
ones where it definitively did not are the permanent ones. Live once already
(SWMS-261114, portal guard, recovered only via a third revision 16.5h later).
Recovery is `prepare_ses_invoice_obligation` then mint — a NEW revision mints a
new `operation_key`. Never fight the old one; reconcile-only is what stops
double-minting. A real fix needs a migration letting the claim RPC re-dispatch
from a definitely-not-dispatched state.

Diagnose a batch with `select job_id, failure from ses_external_effects where
effect_kind='invoice_create' and state='unknown'`; per card, the 409 code is the
discriminator — `invoice_duplicate_live` / `_ambiguous` precede `buildSesEffect`
and write nothing (safe, re-runnable), `xero_outcome_unknown` does not.

**Batch in fours** (Captain-facing ruling, 2026-08-07). There is no cross-card
state, so chunk size IS blast radius one-for-one, and ~2 min of hand recovery per
stuck card makes four a fix and twenty an investigation. Ceiling ten, only after
pre-flighting portal verification on report-type cards. Chunking is free:
throughput has ~5x headroom (below), so nothing is traded but operator
attention, which is the thing worth buying.

Throughput was measured and is NOT the constraint
(`docs/evidence/ses-batch-throughput-2026-08-07.md`): 20 cold cards through
`prepare_ses_docket_revision` in 120.5s, zero errors, no position-dependent
degradation; production already put 17 distinct cards through the persisting
path in 82s. Both advisory locks (`commit_makesafe_docket_revision_v1`,
`claim_ses_external_effect_v1`) are per-card, so nothing global serialises a
batch. Real cost by family (232 production runs): roof_report p50 2.0s / 0.3 MB
artifacts, general_makesafe p50 7.9s / p90 18.8s / 12.6 MB. `dry_run` takes
proof-only photo and report routes, so it under-states the persisting path
~1.5x — never plan off a dry-run number, and never off a warm re-run (storage
cache alone is 5.6x).

The likely companion at scale: **`selection.mode: "board_batch"` is an unbounded
`Promise.all` over up to 50 cards in ONE isolate**, persisting per card. Never
used in production (0 of 232 revisions carry its `:job:<n>` key suffix). At
12.6 MB artifacts/card against the documented 6-8x re-encoding multiple it is a
546, not a slow response; a partial 546 leaves an arbitrary committed subset and
`Promise.all` discards the survivors' results, so the caller cannot learn which.
Its queue head is currently a do-not-touch card. Drive batches card-by-card from
the client instead.

Mint budget: one `create_ses_invoice_draft` is ~6s and **4 Xero API calls**
(Contacts name search, TrackingCategories, Invoices PUT, Invoice PDF GET)
against Xero's 60/min tenant ceiling — 40 calls/min sequentially, but two
concurrent mint chains trip it. **Mint sequentially, never fanned out.**
`xeroPost` retries a 429 only when an Idempotency-Key was supplied
(`xero_post_rate_limit_retry_test.ts`): keyed writes collapse a repeat, and the
un-keyed `POST /Invoices/{id}/Email` must never repeat.

## The Harden SES v1 Shared Workflow Spine (T8 / T11 / T12)

Three thin actions over the EXISTING guarded primitives so both front doors
(website cockpit + terminal/MCP) drive one backend. They add NO new money/send
engine and preserve every existing guard.

- **T12 `inspect_ses_pack`** (`ses_inspect_pack.ts`) — the ONE shared read.
  Composes the canonical readers (`loadSesCockpitDocket` + thin pack/release/
  proof/approval reads) into one object: the literal main-pack pointer ids
  (`report_doc_id`/`invoice_doc_id`/`swms_doc_id` — the `makesafe_board` payload
  HIDES `report_doc_id` and only `makesafe_pipeline` exposed it), exact docket
  revision + `output_content_hash` + invoice obligation, invoice + send-recipe
  context, frozen release manifest identity, route proofs, and approvals.
  Read-only, routine-allowlisted. Pure assembler `assembleSesPackInspection`;
  reader takes an injectable `loadDocket`. Tests: `ses_inspect_pack_test.ts`.
- **T8 echoed approval** — `approve_ses_invoice_revision` now REQUIRES the caller
  to echo `expected_docket_revision_id` / `expected_invoice_obligation_revision_id`
  / `expected_output_content_hash` (400 if absent, enforced at the index.ts
  dispatch). `approveSesInvoiceRevisionAction` refuses drift (`stale_review`)
  against the live docket BEFORE recording approval via the pure
  `sesInvoiceApprovalCoordinateDrift`. The human-JWT-only gate
  (`canRecordSesApproval`) is untouched; the channel path
  (`submit_ses_channel_approval`) keeps its own message binding and passes no
  echo. Tests: `ses_invoice_approval_coordinate_echo_test.ts`.
- **T11 `execute_ses_unified_release`** (`ses_unified_release.ts`) — atomic
  authorise+send for ONE explicitly-approved exact release revision: validate the
  frozen fingerprint (echo `expected_release_content_hash`) -> authorise each
  priced member's DRAFT via `execute_ses_invoice_revision` -> dispatch the frozen
  release via `execute_ses_release_revision` (exact-once `ses_external_effects`
  ledger records proofs). Invoice-auth fail -> send nothing (AC5). Partial
  delivery -> release RETAINED as Approved (CAS `dispatching`->`approved`), retry
  re-runs ONLY missing routes, confirmed never resent (AC6). Drift/stale/
  unapproved -> hard refuse (AC7). Routine denied centrally + locally. Thin
  orchestration `runUnifiedSesRelease` over injected deps (real wiring
  `unifiedSesReleaseAction`); pure classifier `classifyUnifiedReleaseFailure`.
  Tests: `ses_unified_release_test.ts`. Contract: backend action-chain audit
  `data/ses-workflow-action-chain-audit-v1/report.md` (stock kun-agent-workspace).

## The Repository Root Stays npm-Package-Free

This repo is Deno-rooted (`deno.jsonc` at the root). Deno 2 auto-discovers a root
`package.json` and would drag an npm toolchain into `deno check`, `deno cache` and
`deno task test:ops-api`. Any Node/npm project must therefore own a subdirectory
and keep its `package.json` / lockfile there — never at the root. Current example
and rationale: `docs/ses-reporting-proof-harness.md`.

## `ops-api/index.ts` Deno Check Must Stay Clean

`deno check --config deno.jsonc supabase/functions/ops-api/index.ts` is the
gate for honest validation of SES and other edge work. Do not re-accept a
non-zero error baseline.

Load-bearing type rules (see
`supabase/functions/ops-api/index_deno_type_baseline_test.ts`):

- Every live trade-portal action that has an inner `switch (action)` case must
  also appear on the outer trade fall-through list (`my_jobs` …
  `submit_makesafe_report`); otherwise TypeScript marks the inner case
  unreachable while the handler still exists.
- The `serve` handler must return a `Response` on every path — never
  `result = …; break` with an undeclared `result`.
- Mutual recursion (`syncFencingNeighbours` / `syncFromScopeJson`) needs an
  explicit `Promise<…>` return type.
- PostgREST id lists: use `collectUniqueStringIds` (or an equivalent
  source-aligned string guard), not `.filter(Boolean)` / untyped `Set` spreads
  that leave `unknown[]`.

## SES Synthetic Live-Fire Lab

The repeatable production-front-door proof is documented in
`scripts/test-lab/ses-synthetic-livefire/README.md`. Apply
`20260727080821_makesafe_synthetic_livefire_infrastructure.sql` and
`20260728030000_synthetic_livefire_readiness_cleanup.sql` plus
`20260728040000_synthetic_livefire_case_tombstone_cleanup.sql` before the
matching `ops-api`; the deployed cleanup contract must be
`ledger-bound-case-tombstone-purge/v2`. A full pass requires both Supabase
management access and the active production `SW_API_KEY`. Synthetic traffic is
self-addressed, permanently release-blocked, and cleanup is exact-marker
guarded. Mutable residue is deleted; append-only/group evidence is retained only
after terminal accounting excludes it from live boards, projections, and
fresh-source health.

## The Portal Observer Writes Evidence Only, And Only When Asked

The observer's dry-run default, single-card opt-in write boundary, append-only
egress, producer-trust seam, and captain-gated backfill boundary are owned by
`docs/evidence/ses-f7-portal-capture-writer-2026-08-02.md`. Keep this pointer
current if the owner document moves; do not duplicate its detailed contract
here. The implementation is
`scripts/ses-f7-prime-portal-observer.ts` and its end-to-end proof is
`supabase/functions/ops-api/ses_portal_capture_writer_test.ts`.

`capture_producer` is `capture_portal_evidence.py/v1` on every stored row — it
names the approved CONTRACT, never the implementation. Read `captured_by` to
know what actually looked at the page, because two implementations write under
that one contract and they produce **different images**. The wiki skill's
`capture_portal_evidence.py` screenshots the ACTUAL portal page and that
screenshot is the proof (skill reference
`secureworks-makesafe-reporting/references/portal-proof-and-roof-reports.md`).
The in-repo F7 observer does NOT: `installSafeCaptureFrame` covers the viewport
with a verified opaque frame before every `captureViewportPng`, so its images
are a synthetic observation card carrying no portal form fields at all. Reading
the observer's fail-closed privacy design as the compliant path inverts the
ruling — that mistake was made once already and is corrected in
`data/roof-reviewer-screenshot-gate-v1/report.md`.

The store has NO sanctioned writer for a compliant capture: the skill script
writes local files only, and the F7 observer is the sole caller of
`record_ses_portal_capture_evidence`. Treat "record a portal capture" as
blocked work, never improvise — the two available shortcuts are the two that
already caused defects (the observer's synthetic card; a hand-assembled POST,
which is how `source_content_hash` got corrupted). Attached portal captures in
`job_documents` are image-only PDFs, so a complete two-page capture yields ~3
characters of extractable text: any completeness check must render the PDF or
count image streams/pages, never test extracted text. Both invariants, the
Mindarie duplicate-document Captain item and the write-path options are owned
by `data/roof-reviewer-screenshot-gate-v1/capture-write-path-gap.md`.

That report also measures the population and pins a live integrity defect: five
of the six stored rows carry `screenshot_content_hash` EQUAL to
`source_content_hash`. Those digest different artifacts (normalised page text
vs PNG bytes) and can never legitimately match — but the corrupted column is
`source_content_hash`, NOT the screenshot one. `screenshot_content_hash` is
SERVER-computed from the uploaded bytes (`ses_portal_capture_evidence.ts:319`,
after the PNG check at :313, with a 409 `ses_portal_capture_hash_mismatch` when
a caller disagrees), so it is sound, `status: verified` DOES attest the image
bytes, and the `captureScreenshotStoragePath` paths are correct. That is a
source-level proof about how the column is produced and needs no stored object;
`ses_assembler_input_adapter.ts:2704-2725` (re-hash the downloaded object
against that column) is the empirical discriminator, NOT run in that
investigation.
`source_content_hash` is caller-supplied and unrecomputable server-side, so on
those five rows the PAGE-TEXT fingerprint is lost and the textual basis of the
`done` verdict cannot be re-verified. Do not use `source_content_hash` on those
rows as a page-text coordinate without re-checking it per row. The report's
section 2 carries this as a labelled correction because the original entry
stated the direction backwards; that withdrawal must stay visible.

**A caseless card stores its captures under an EMPTY `builder_reference`.**
`buildSesAssemblerInput` only falls back to `makesafe_job_details.external_ref`
behind a `legacy_job_record` identity revision, so a card with neither an intake
case nor an identity revision derives `""` — measured 2026-08-07, 21 of the 28
persisted capture rows across 8 cards, every one of them caseless. Those rows
resolve TODAY only because both sides derive the same empty string;
`resolvePersistedPortalCapture` compares `builder_reference` as one of five
coordinates, so the moment any of those cards gains an intake case or a seeded
identity revision (`makesafe_state_seed`), all 21 become unmatchable at once and
read as "no capture was ever taken" — whose apparent cure is to capture again,
producing another row rejected identically. `missingCaptureSignal` now NAMES that
rejection, and is diagnosis only: the capture stays `missing`. Do not "fix" this
by accepting a reference-mismatched row (that admits evidence the selector
rejects) nor by widening the adapter's fallback (`source.builder_reference` is
inside the docket INPUT hash, so it re-keys every revision and drops every Docs
Ready signoff).

The cockpit payload carries the roof share link
(`sections.family_evidence.roof_report_link`) but NO reference to the stored
screenshot, and no ops-api action serves capture bytes or a signed URL. A
reviewer display of the image is therefore an API change plus a view change,
and the view is not in this repo — see the `dashboard` submodule entry above.

## Deterministic Intake Notifies After Board Proof

The post-mint Hugo notification and honest five-minute denominator are owned by
`makesafe_hugo_notification.ts`,
`20260729010000_makesafe_hugo_notification_sla_v1.sql`, and
`docs/evidence/ses-hugo-notification-sla-v1.md`. Notify only a job with explicit
deterministic mint authority after the canonical server board contains it,
resolve the one recipient from staff/config authority, and persist the
once-per-job pre-send audit claim before GHL. A repair job's text has its own
recipient and wording and never falls back to the make-safe one:
`docs/repair-intake-auto-v1.md`, "Messages". Synthetic live-fire must
short-circuit before board, config, audit, or transport work. The ordered
extraction-belt and settlement release sequence lives in
`docs/evidence/makesafe-pdf-extraction-belt-2026-07-31.md`.

## Trade App Visibility Contract

The authoritative trade visibility contract, including the server-side lenses,
full-range Everyone feed, deliberate Mine/open-pool boundaries, pagination,
tenant scoping, and client follow-up, lives in
`docs/trade-all-means-all-v1.md`. Keep `_resolveManagerVisibility`,
`_managerBoardVerticals`, and `_resolveTradeJobFeedLens` in `ops-api/index.ts`
aligned with that document and their regression tests.

**Repair is a first-class trade vertical** (Captain 2026-09-17; contract owned
by the 2026-09-17 addendum of `docs/trade-all-means-all-v1.md`).
`_MANAGED_VERTICALS` includes it. A job is repair whenever `jobs.type='repair'`
OR its family metadata says so (`metadata.ses_family` /
`.makesafe_job_family`), mirroring `isInsuranceRepairFamily`
(`insurance_repairs_board.ts`), because `update_makesafe_job_family` never
retypes a card (the SWR- mint is a one-way supervised door, ruling
2026-08-28). `_jobVertical` (`index.ts`) is the ONE classifier and checks
repair FIRST via `_jobIsRepairFamily`; every vertical decision
(`_resolveManagerVisibility`, `_resolveAllocationAuthz`,
`resolveTradeJobAccessTier`, `tradeViewerQuoteVisibleForJob`) routes through
it, so any `jobs` select feeding one of them must select `metadata`. Per-vertical
SQL filters are deliberate flat SUPERSETS (no PostgREST `and()/or()` nesting),
and "repair wins" is enforced once per surface afterward by re-classifying
rows through `_jobVertical`. Trade reads carry additive `job_family` /
`vertical` (and `trade_job_detail` a `repair` block) without ever mutating
`jobs.type`; the make-safe board's `excludeInsuranceRepairs` projections are
untouched. Two exceptions are load-bearing: the fencing completion-evidence
gate keys on raw `jobs.type` through `completionEvidenceVertical`
(`trade_completion_evidence.ts`), never `_jobVertical`, so a fencing job whose
family says repair is not relaxed; and the repair open pool's
`_REPAIR_POOL_READY_STATUSES` is PROVISIONAL until the repair lifecycle is
ruled. Tests: `repair_trade_vertical_test.ts`.

The 2026-08-03 trade crew/detail payload, named-lead contract, visibility
narrowing, diagnosis, and deployment caveats are owned by
`docs/evidence/trade-crew-visibility-lead-2026-08-03.md`; consult it before
changing `trade_job_detail`, `set_job_lead`, or the lead/schema gate.

The Trade app is a THREE-TIER model, RE-TIERED 2026-09-24 ("go A"): office role
(Ops Dashboard staff set, `admin/owner/ops_manager`) and Trade App job
visibility are now two separate questions. Tier boundaries:
see-everything (`users.trade_sees_all_jobs`, a new explicit per-user column —
NOT role — target membership Shaun/Marnin/Jan/Esther: everything, every
category, full history, every surface; migration `20260925040000` backfills it
for every existing admin/owner/ops_manager so the deploy narrows nobody, and a
separate approved data change narrows the rest), division/category manager
(`users.managed_verticals` contains the job's vertical, role-independent:
everything in that trade incl. the quote, allocates, sets the lead, full
history — no more rolling window for a non-fencing vertical), allocated trade
(non-cancelled, non-ghost `job_assignments` row, `is_lead` true OR false with NO visibility difference,
everything except the quote, past AND present, on every surface including
`search_all_jobs` which is now filtered server-side). The pre-existing
`makesafe_open` field-report exception (any signed-in trade could open an
unassigned make-safe) is RETIRED: only see-everything or a make-safe category
manager may open/allocate one now, and a Trade App `submit_makesafe_report`
passes the same tier gate (the Ops/routine path keeps its staff-role check). Full rule table, the retired
`fencing_view_only`/`makesafe_view`/`makesafe_readonly` make-safe-board
special cases, and the corrected `search_all_jobs` server-side scoping (which
supersedes the 2026-07-31 "all means all" search behaviour):
`docs/trade-all-means-all-v1.md`'s 2026-09-24 addendum. `OPS_API_STAFF_OPERATOR_ROLES`
and every OTHER gate that reads it (Ops Dashboard actions, allocation authz,
pricing, admin surfaces) are completely unchanged by this — it is a
Trade-App-visibility-only cut. TRD-4 (2026-09-06) keeps that money fence and
adds the writing: allocated / `makesafe_open` see quote narrative, descriptions,
and quote numbers, and never unit prices, totals, rates, or `$` fields — see
`docs/evidence/trd-4-trade-quote-video-contract-2026-09-06.md`. TRD-6 is the
price-free printable extract (`trade_quote_extract` + `quote_extracts`);
allocated trades still do not get priced quote / WO PDFs. Contract:
`docs/evidence/trd-6-trade-quote-extract-2026-09-06.md`. `resolveTradeJobAccessTier` in `ops-api/index.ts`
is the one decision and `tradeQuoteVisibleForTier` the one quote rule; every
per-job Trade door reaches them through
`assertAssignedOrMakesafeAccess(client, jobId, userId, isOffice, access)` with
`access = { orgId, managedVerticals }` from the server-owned profile
(`tradeJobAccess` in the trade dispatch; `noteAccess` for non-staff `add_note`).
Never add a per-job trade action that calls the predicate without the context,
never widen the predicate, and never read `job_assignments.role` as a lead or
authority signal (it defaults to `lead_installer` on every insert; the lead-only
surfaces read `is_lead` via `tradeLeadJobIds` / `tradeIsDesignatedLead`).
`trade_job_detail` redacts quote MONEY server-side for non-quote tiers
(`redactTradeScopeQuote` over `scope_json`, `_tradeDocumentsForAllocatedTrade`
over documents, `redactTradeQuotePackMoney` / `redactTradeWorkOrdersForAllocated`
on packs and WO `scope_items`) — never ship a `quote`/`invoice` PDF or a price
field to an allocated trade, keep the writing and quote numbers,
`redactTradeWorkOrderScopeItems` is allowlist-only (unknown money keys and
nested pricing objects do not fail open), and never
re-derive the tier per route. Scope walkthroughs are promoted from
`scope_json` (`job.scopeMedia` or top-level) into `job_media` on this read;
`media` / `currentCycleMedia` are current-cycle rows plus every job video.
`TRADE_SCOPE_QUOTE_KEYS` is an exact-name denylist over the OUTER blob the
SCOPING TOOLS own, grounded in the production key audit in
`_shared/release_packet/adapters/LOOP2_DRYRUN_REPORT.md` §2 — `job.pricePerMetre`
(x the surviving `job.runs[].length` = the quoted total) and patio `job_costs`
were both missed on the first pass. Add a new outer money key there and
re-check that audit. `quote` / `quotes` objects are **allowlist-only**
(`TRADE_SCOPE_QUOTE_OBJECT_ALLOWLIST`: narrative/qty/`quote_number` and the
named containers) so an unknown money key (`lineTotalEx`, `gstAmount`,
`quotedTotal`) cannot fail open. The redactor drops a branch past its depth
cap rather than returning it verbatim. Scope-media registration is HTTPS
only; `trade_job_detail` fetches every `type:video` on a separate uncapped
lane so the 200-row media page cannot hide a walkthrough; `data:video` on
that read is ignored (no upload-on-read, no invented URL). `makesafe_open` (RETIRED
2026-09-24 — see above) was a REPORT door, never a payroll one: it admitted ANY
signed-in trade to ANY make-safe job, so `trade_labour_budget` (every crew
member's `trade_rates.hourly_rate` and cost) refused that tier via
`tradeLabourCostVisibleForTier` at the door, not in the shared predicate. The
literal stays in `TradeJobAccessTier` and every downstream guard that compares
against it, so those guards keep compiling even though the resolver can no
longer produce it. The personal
`my_jobs` lane is window-overlap recent (`_myJobsPersonalRecencyFilter`), not a
start-date floor. Gap table, the live-report diagnosis, the restrictively
resolved ambiguities and the front-end half:
`docs/evidence/trade-access-model-2026-08-17.md`; tests
`trade_access_tier_test.ts`, `trade_manager_job_access_test.ts`,
`docs/evidence/trade-fencing-visibility-2026-08-17.md`.

A trade reaches `create_variation` only through `createVariationForCaller`
(`index.ts`): the caller's own live assignment on the job, session identity
(never `body.user_id`), and always `pending_approval` whatever the cost (the
staff-only $200 auto-approve never applies). The `share_token` is withheld from
the trade response because send-quote's variation page lets the customer accept
straight from it, skipping the office. Tests:
`trade_variation_request_test.ts`.

Trade multi-person allocation must preserve one assignment row per crew member:
when the representative row is reassigned to a person already on that job/date,
return the existing target row idempotently rather than collapsing the crew or
surfacing a raw uniqueness error. Diagnosis and the response contract live in
`docs/evidence/trade-allocation-collision-2026-08-03.md`.

The my_jobs feed excludes ghost watcher rows at source: every `job_assignments`
read in `myJobs()` (occupancy probe included) carries `.eq('is_ghost', false)`,
the `calendar_events` view's own predicate. A hand-placed ghost `role:'observer'`
row keeps a job's OLD scheduled date after a reschedule, so a raw read re-creates
the 2026-08-04 Trade App stale-date defect. `is_ghost` is live-drift (in no repo
migration; `boolean NOT NULL DEFAULT false` in production). Structural guard:
`myjobs_ghost_rows_test.ts`; evidence:
`docs/evidence/trade-feed-ghost-row-source-exclusion-2026-08-06.md`.

**Every genuine, dated crew assignment auto-mirrors a ghost for each watcher
whose scope covers the job** (Captain 2026-09-17: "repair works that are
scheduled need to be seen by Shaun as a ghost assignment too, just as any
other job would"). Watchers are the `GHOST_WATCHERS` list, matched by email
(Captain 2026-10-05): Shaun on every job type, Nithin on `jobs.type = 'patio'`
only; on any other job Nithin appears only when allocated as real crew.
Creation respects scope; cleanup does not, so any watcher's ghost on a date
nobody works any more is removed. The first version picked "the oldest
`users.role = 'ops_manager'`", which was Nithin, so every ghost meant for
Shaun landed on him. Never infer a watcher from a role. `ghost_observer_mirror.ts` is the one
module: `ensureGhostObserverMirror` (idempotent create, skipped when the ops
manager is himself the real assignee), `reconcileGhostObserverMirrorOnReschedule`
(moves the mirror, or leaves it when a sibling crew row still covers the old
date) and `syncGhostObserverMirrorForSpan` (removes it once no genuine crew
row covers that job/date, and re-ensures it from the remaining crew when the
departing row was the ops manager's own real assignment) are wired into `createAssignment`, `updateAssignment`,
`deleteAssignment`, the make-safe submitter override
(`overrideMakesafeAllocationToSubmitter`) and the legacy
`approve_assignment_request` direct-insert writer, plus the whole-job
`reschedule_job_bookings` (`job_bookings.ts`, one sync per date after its
single-transaction write) — every place a real crew
`job_assignments` row is written or cancelled. Watcher user ids are
resolved from their emails at runtime, never hard-coded. `backfill_ghost_observers` (api_key-only, dry-run unless
`apply:true`) mirrors the pre-existing population dated today or later, one
candidate per (watcher, span) within that watcher's scope, paging
both reads past the 1000-row ceiling. This
is a write-side invariant only; every read-side ghost exclusion above is
unchanged. Tests: `ghost_observer_auto_mirror_test.ts`.

The ghost mirrors every span field of its crew row (`scheduled_date`,
`scheduled_end`, `start_time`, `end_time`, `duration_days`): a same-date
resize re-syncs the live ghost in place (last writer wins across crew rows on
one date, no second event), and every live-crew read in the module keeps
NULL-status rows via `status.is.null,status.neq.cancelled`, because
`job_assignments.status` is nullable and a bare `.neq` would let a legacy
row's span lose its ghost.

`job_assignments_job_user_date_key` is UNIQUE(job_id, user_id, scheduled_date)
with NO `is_ghost` or `status` exemption, so the ops manager holds at most one
row per job/date — ghost or real, live or cancelled. Two rules follow. The
mirror never inserts blind: it reads that one row and revives a cancelled
ghost in place, yields to a live real row, and treats a 23505 as a re-read.
And a REAL ops-manager row landing on a key (createAssignment insert, or an
updateAssignment user/date move) calls
`releaseGhostObserverMirrorForRealAssignee` first so the ghost is deleted
before the write; `allocateJob`'s dedupe reads ignore ghost rows for the same
reason, otherwise allocating the ops manager returns his own ghost as an
"idempotent" success and never allocates him. The in-memory fake in the test
suite enforces that key on insert and update, so a new writer that collides
fails there rather than only in production.

## Every SES Measurement Names Its Denominator And Its Generation

Two small modules carry plan v2's write-safety rule D.0/3, and every SES harness
must consume them rather than hand-writing the equivalent:

- `scripts/ses-board-population-contract.ts` is the named, versioned board
  population. Never hand-write the `cancelled/lost` + makesafe/restoration/detail
  predicate again; call `sesBoardPopulationPredicate()`. The default
  `active-v1` is a DEFAULT, NOT A RULING — Captain decision C.5 (407 active vs
  440 including the 33 cancelled) is open, so `describeSesBoardPopulation()`
  renders a "not the whole board" caveat and nothing may claim board-completeness
  until C.5 lands. When it does, add a NEW version and switch the export; never
  edit a version in place, or past artifacts stop being attributable.
- `scripts/ses-measurement-generation.ts` emits `generation_id`, `snapshot_at`,
  both contract versions and a per-card `input_hash`, so a later apply can skip a
  card that moved underneath it. Two inversions are load-bearing: the
  `generation_id` is CONTENT-derived (a rerun over unchanged state reproduces it —
  that is how a second agent independently verifies a batch), and the per-card
  hash covers card INPUT facts only, never the ruler's verdict, so bumping
  `SES_EVIDENCE_CONTRACT_VERSION` does not read as board-wide drift. Free-text
  `detail` provenance is deliberately outside the hash.

`scripts/ses-stage-parity-harness.ts` runs the legacy ladder and M1 over one set
of read-only production reads, reads the corrected engine from the board row's
published `derived_stage_v2*` diagnostics, and is the only tool that answers "did the
divergence move?". It imports the real legacy ladder (`_deriveMakesafeBoardStage`
via the read model) and `computeMakesafeStatus`, and must never reimplement
either. The current frozen baseline is documented in
`docs/evidence/ses-e1-stage-engine-v2-shadow-2026-08-02.md`; its committed
artifact and verification contract are
`scripts/ses-e1-stage-baseline-v1.json` and
`scripts/ses-stage-baseline-contract.ts`.

Pin a contract version literal in ONE place only — the owning module's own suite.
A second suite restating it is what turned the correct `c1-po-ruling-v2` →
`c1-unlinked-invoice-v3` bump into a red baseline; consumers import the constant.

## The Corrected Stage Engine Is The Placement Authority (Release 12)

`ses_stage_engine_v2.ts` is the one corrected evidence-derived stage engine, and
since Release 12 of the Rescue SES mission (secureworks-wiki
`coding/work/campaigns/makesafe-system/missions/rescue-ses-2026-08/CONTRACT.md`,
design in `data/ses-f10-stage-engine-v2-design-v1/report.md`) it PLACES the
board. Stages are computed from evidence, never written: `canonical_stage` is
`deriveSesStageV2` plus the captain overlay ledger, `projectOpsMakesafeBoard`
buckets on that, and every card stamps `placement_engine_version` ending
`+overlay-r12`. The legacy ladder is intentionally NOT deleted — `declared_stage`
(and `declared_stage_engine_version`) are provenance only — and
`computeMakesafeStatus` (M1) stays published for measurement continuity. Do not
re-shadow the engine, and do not let a diagnostic `derived_stage_v2*` key into
the trade allow-list.

The overlay is anchored on the DERIVED stage, not the ladder: the reader binds an
application only when `source_status === derived_stage_v2`, so every WRITER of
`makesafe_board_status_applications` stamps `source_status` through the one
producer `makesafeOverlaySourceStatus` (`derived_stage_v2`, falling back to
`canonical_stage`). Never stamp `declared_stage` — the guarded RPC's
`COALESCE(latest.after_status, source_status) = before_status` predicate would
exclude the row and RAISE, failing the whole apply/reconcile/duplicate-archive
run. `decision_required` (Captain Decision) is a real display stage for a card
whose evidence contradicts itself, so every planner over canonical rows must
recognise it and PARK it with a reason — it is never a ledger `before_status`
(the table CHECK rejects it) and never plannable.

Two boundaries are structural, not documented: `SesStageV2Input` OMITS
`displayedStatus` (the read model builds the evidence input without it and
appends it only for M1's own call, ending the circular "display determines
computation" path), and `sesStageV2OverlayCandidate` only SIMULATES the overlay
resolver with the same three guards for the diagnostic keys.

The evidence half of the ladder lives ONCE, in `makesafe_computed_status.ts`'s
`deriveMakesafeEvidenceStage`, and both engines call it. The terminal half
deliberately differs: v2 runs one common clock (`sesStageCompletedStage`) on
every terminal path, rejects a missing trusted completion time instead of
guessing, and refuses the raw complete/completed/closed shortcut unless an
issued invoice corroborates it. A raw terminal claim with no supporting evidence
is `decision_required`, and `sesStageCutoverGate` makes such a card STOP a
cutover rather than be dropped into a plausible column. Never resolve such a
card in code — resolve it by recording the ruling as EVIDENCE and letting the
engine derive from it.

The worked ruling and its producer analysis, parity evidence, and
manual-back-end-completion linkage observations are owned by
`docs/evidence/ses-261059-captain-signoff-2026-08-02.md`.

`scripts/ses-stage-parity-harness.ts` remains the only tool that answers "did
the divergence move?"; it reads v2's published value rather than recomputing it.
`scripts/ses-e1-freeze-stage-baseline.ts` + `ses-e1-stage-baseline-v1.json`
freeze the certified 407-card / 71-dispute manifest with a CONTENT-derived
generation id, so an independent rerun reproduces it. That freeze is an identity
manifest, not a pinned count: growth is reported, a vanished certified identity
or a changed adjudication fails. Never re-snapshot it to make a drifted run
green. Measured blast per release and the standing numbers:
`docs/evidence/ses-e1-stage-engine-v2-shadow-2026-08-02.md`.

## Readiness gate ruling

The 2026-08-03 captain ruling is: drop the unsatisfiable readiness precondition,
never assert readiness, and stop at recording approval. The authoritative
diagnosis, migration scope, execution boundary, and proofs live in
`data/ses-readiness-gate-drop-v1/report.md`; the regression/control test is
`supabase/functions/ops-api/ses_readiness_precondition_drop_test.ts`.

## Temporary-Fencing Pricing Has A Reader And No Producer

`ses_prepare_docket_revision.ts` prices `temporary_fencing` from `panel_count`,
`base_count` and (hire basis) `star_picket_count`, and the adapter resolves each
from `pricing.*`, `checklist.*` and six structured-source aliases. **Nothing in
`supabase/functions/` ever WRITES any of them.** Grep each name and every hit is
the reader or the blocker. `hours_per_trade` is NOT in that set: no key of that
name is written either, but the trade submit path writes its fourth alias
`checklist_json.labour_hours`, so the hours fact does have a producer — see "An
SES Labour Line Is A Floor, Not A Price You Can Set".

So `pricing_evidence_missing` on a temporary-fencing card is a permanent floor,
not a stale blocker to re-test: no rerun clears it, and it will block every
future temporary-fencing card. The separate AJS/AJBR existing-fence star-picket
carve-out is documented below and does not manufacture these temporary-fencing
inputs. Building the producer needs a trade-app capture change plus a captain
sign-off on the pricing inputs. Measured population and the other three
residual classes (`routing_evidence_missing`, `swms_generation_facts_missing`,
`swms_generation_template_unavailable`) are in
`data/ses-run-skill-batch5-packs-v1/report.md` §7.

Related: never make one of these classes pass by supplying a plausible quantity
or a carried-over crew — that puts invented content on a money document and on a
safety document respectively.

## AJS Existing-Fence Star Pickets Are A Narrow Physical-Shaped-Family Material

`makesafe_existing_fence_pickets.ts` is the shared server classifier for the
captain's existing-fence carve-out. On an AJS/AJBR card of a physical-shaped
family it may derive one money-only star-picket count from the current trade
report's explicit `materials_used` quantity when the work narrative proves the
pickets support an existing fence. `isSesPhysicalShapedFamily()`
(`ses_family_matrix.ts`) is the ONE predicate for that set — physical make-safe
plus the sealed repair and restoration recipes, deliberately not temporary
fencing — and it must never be narrower than the pricing side it feeds
(`invoice_basis === "ajs_labour_materials"`), or the builder is under-billed
with no line and no blocker. The assembler prices that line at $13.50 ex each.
Bare or ambiguous pickets hold, and any evidenced panel, block/base, tie/clip, hire,
retrieval-material or temporary-fence signal preserves the picket refusal.
Fixing/consumable lines remain separately refused without erasing an otherwise
valid picket line. Unquantified checklist template labels are not material-use
facts and must never become invoice lines. Current curated reports persist their
exact scope narratives beside the render hash so the invoice decision need not
promote raw checklist prose. The Bertram acceptance and refusal controls are
pinned in `ses_assembler_input_adapter_test.ts`,
`ses_prepare_docket_revision_test.ts`, and `makesafe_invoice_obligation_test.ts`.

## MLB Physical Materials Must Never Silently Drop Off The Invoice

`standard_labour_materials` (MLB physical / repair / restoration, and other
non-AJS builders on that basis) used to emit a complete-looking labour-only
proposal whenever `facts.materials` lacked priced unit lines — even when the
trade had recorded `materials_used` that the report still printed. That silent
omission cost real money (Munster, Morley, labour-floor-only draft batches).

There is **no** authoritative general materials unit-price list in this system
for physical make-safe consumables. Do not invent unit prices on a builder
invoice. The AJS existing-fence star-picket $13.50 rate is a different, sealed
carve-out and is not a materials catalogue.

Guard (Captain 2026-08-05): `ses_materials_charge_guard.ts` +
`localInvoiceProposal` in `ses_prepare_docket_revision.ts`. When trade
`materials_used` has real entries (not `None` / `Other / none` placeholders)
and the proposal would have zero materials charge lines, refuse with
`materials_charge_figure_required` naming the materials and asking for **one**
ex-GST figure. Never raise labour hours or the sealed rate to cover materials.

**Settled cards are never asked** (2026-08-06,
`docs/evidence/ses-materials-blocker-reconcile-2026-08-06.md`). Two read-only
readers in `ses_invoiced_materials_evidence.ts` answer the question before the
operator is:

- `readSesReleasedCycleEvidence` — the CURRENT attendance cycle has a release
  route proof AND an issued ACCREC invoice, so nothing is left to price. Prove
  it from `ses_release_route_proofs` (it carries `job_id`);
  `ses_external_effects.job_id` is NULL on all 41 `route_send` rows, so a job
  join there reads as "nothing sent". Cycle-scoped: a re-attendance is a
  genuine new question.
- `readSesInvoicedMaterialsEvidence` — one issued ACCREC invoice whose lines
  this reading can fully account for and which prices materials. **A labour-only
  invoice must never silence a materials question**: labour is classified first,
  disposal is a service excluded from the total, and one unrecognised line
  refuses the whole reading rather than yielding a partial total.

Both RECORD a marker and add no money (the charge is already billed; a second
line is what a later mint would double-bill), neither is inherited, and neither
touches a card that already carries a decision or already prices typed
materials — a card that shipped WITH a charge line reproduces the figure it was
billed under. A figure supplied on THIS request against a released cycle is a
different case and IS refused loudly, and a refused figure is never stamped as
the card's durable `materials_charge_decision` marker: persisting it would let
the very next prepare inherit a decision nobody made and bill the materials a
second time. Only a minimal stable coordinate of either reading (the settled
cycle id, or the invoice identity plus its materials total) enters the revision
input hash, so post-settlement movement cannot re-key a shipped revision and
drop its Docs Ready signoff. Precedence the coming derived-proposal path must inherit: released
cycle -> operator decision -> committed invoice money -> derived proposal ->
ask. Committed money outranks derivation permanently. Live 2026-08-06: 25 of 33
`standard_labour_materials` cards settle (8 terminal, 17 itemised); re-measure
read-only with `scripts/ses-materials-blocker-reconcile-measure.ts`.

Where nothing has settled it, the card carries a standing materials-charge
DECISION with three states, and the operator moves between them on the OPERATOR
surface, never by rewriting trade evidence: the `materials_charge` body field of
`prepare_ses_docket_revision`, single-card selections only.

- **UNSET** — nobody answered. Materials recorded → the blocker above.
- **SET** — `{schema: secureworks.makesafe.materials-charge-figure/v1,
  amount_ex_gst, authorised_by, authorised_at, decision_key, reason}` → one
  charge line naming the materials.
- **NONE** — body `null`, or `amount_ex_gst: 0` with the same authority fields
  (which records who decided it) → labour only, decision recorded on the
  proposal. That is an explicit answer, not the silent omission this guard
  exists to prevent.

Typed priced `materials[]` lines remain a valid answer. Both decided states are
folded into the docket input hash, so two different decisions can never collide
on one revision id; UNSET wraps nothing and churns no existing hash.

The Captain answers ONCE, in both directions. SET and NONE are both stamped as
the `materials_charge` marker on the revision the prepare commits — on the
proposal when one is produced, on the refusing blocker's `facts` when one is
not (`materialsChargeDecisionMarker`) — so a decision taken while the card was
blocked for an unrelated pricing reason is just as durable. A prepare that
OMITS the body key inherits the NEWEST marker of either kind
(`resolvePriorMaterialsCharge` → `materialsChargeDecisionFromRevision` →
`carriedMaterialsChargeDecision`) and changes nothing; a withdrawal can
therefore never be overtaken by the figure it withdrew. Only an explicit body
value moves the decision. An inherited SET is rebuilt byte-identically, so the
inheriting revision reproduces the same input hash — and, for the same
`idempotency_key`, the same revision id and output hash, since
`revisionIdentityHash` folds that key in.

Inheritance is bounded by the materials the decision names and by the basis: a
re-attendance whose `materials_used` differs was never decided on, and a card
reclassified off `standard_labour_materials` inherits nothing, so neither can
bill nor block on a stale decision. That read is docket-side only — trade
attendance evidence is never read for the decision and never written. A
supplied figure is never discarded either: nothing recorded, materials already
priced, or a basis with no charge line each refuse with
`materials_charge_figure_unsupported`, and every such refusal names the
no-charge path so the instruction is always one the operator can follow. The
invoice line the builder reads is `<ref> - Materials used: <labels>` — trade
wording only, and label normalisation replaces underscores but keeps hyphens.

**Families changed:** `standard_labour_materials` only (non-AJS builder x
physical-shaped family). That is also the exact scope of the adapter's
`materials_used` surfacing onto `hours_and_materials` — it is inside the docket
input hash, so widening it to AJS, temporary fencing or report-only cards would
re-key those revisions and drop their Docs Ready signoff for no pricing effect.
**AJS/AJBR (`ajs_labour_materials`) still silently omit non-picket materials** —
same class of defect, out of this slice; only the picket carve-out bills
materials there. Temporary-fence hire bases are unchanged. Regression:
`ses_materials_charge_guard_test.ts` and the silent-labour-only case in
`ses_prepare_docket_revision_test.ts`.

## Legacy `pack.status=failed` Is Bindable When Send Never Started

`bind_existing_makesafe_invoice_pack` and `ensureCuratedReportPackPointer` share
`BIND_EXISTING_INVOICE_PACK_RECOVERABLE_STATUSES` (base unsent statuses plus
`failed`). A main pack with `status='failed'` AND `sent_at IS NULL` AND
`send_started_at IS NULL` may bind an existing invoice PDF or curated report
pointer — SWMS-261015 Tuart Hill class. Any set send timestamp still refuses on
both the pre-check and the CAS `.is('sent_at', null)` /
`.is('send_started_at', null)` predicates; do not loosen that fence. Refusal
messages must name send state only when a send stamp exists. Tests:
`ses_bind_existing_invoice_pack_test.ts`, `makesafe_render_report_action_test.ts`.

## Docs Ready Is A Queue, Not A Board Column

Count Docs Ready from `ops-api?action=list_ses_docs_ready_reviews`, not by eye
off the board. A card whose job finished more than seven days ago derives
`canonical_stage: archive`, so a ready pack on an older card is invisible in the
board's live columns — in the 2026-08-03 batch-5 run, 30 of 35 ready cards sat
in `archive`. Also note board rows key on `id`, while the review queue keys on
`job_id`; joining them on the wrong field silently reports zero overlap.

Persisting a new docket revision on a card whose `pack.state` is already `sent`
re-opens it as `needs_review` and invalidates the previous signoff tick. Check
`pack.state` before treating such a card as reachable work.

`pre_xero_docs_ready` on a board card is NOT a mint precondition and NOT a
placement promise, and both gaps have already cost a run:

- A report-type card (`makesafe_job_details.report_type` non-null) publishing
  `pre_xero_docs_ready: true` still cannot have a draft cut unless the item-14
  portal-truth guard (`assertMakesafePortalVerifiedForDraftInvoice`) is
  satisfied for the CURRENT cycle — the next section owns what satisfies it.
  The board signal does not include the capture, so such a card looks ready and
  is not. The refusal surfaces under code `xero_outcome_unknown` and leaves an
  `invoice_create` effect in state `unknown` with `external_id: null` even
  though nothing reached Xero — a later mint therefore needs a fresh obligation
  revision.
- Minting a DRAFT alone never places a PHYSICAL-shaped card in Docs Ready.
  `sesStageDocsReady` additionally requires the invoice DOCUMENT on the pack
  (`closeout_documents.invoice`), attached at APPROVE INVOICE. Roof and
  assessment place on a qualifying draft alone because the non-physical branch
  does not require it. A repair/make-safe card sitting in `trade_report_in` with
  `invoice_raw_status: DRAFT` is that rule, not a defect.

Worked run, with the PO-grain reference screen that keeps a sibling's money from
refusing a mintable card: `docs/evidence/ses-draft-mint-run-2026-08-07.md`.

Pack send readiness requires exact, resolvable, retrievable artifact pointers.
Physical and roof families need `pack.report_doc_id`; charged packs need
`pack.invoice_doc_id`; MLB physical also needs `pack.swms_doc_id`. Assessment's
portal-only report and `no_additional_charge`'s no-invoice release remain named
exceptions. Each required pointer must resolve to the matching typed/legacy
`job_documents` row on that card with a storage/PDF URL — a non-null dangling or
empty-object ID is still missing. Legacy filename fallback is family-specific:
a roof pointer may fall back only to `Roof Report` semantics, never the generic
`Make Safe Report` phrase used by physical make-safe documents. Attach ticks
(`has_report_doc` / `documents.report`) are not binds and cannot green pack
presentation or the closeout tiles. A report-producing family also needs its selected current-cycle
non-draft trade report; the pointer and source report are separate proofs and
both must be present. Missing pointers or selected report evidence present
`incomplete` on the board/review presentation, never a false ready card.
Captain review is a separate authority boundary: the same artifact truth is
re-read into a visible `required_pack_artifact_missing` caveat and explicit
send preview (recipients, attachment hashes, present/missing documents), but it
must not hard-refuse Captain signoff, approval, or dispatch. Dispatch re-reads
that truth immediately before each route and returns it as audit evidence
without changing the route effect identity. An unreadable artifact read keeps
known family, pricing and SWMS requirements visible and marks resolution
unknown; it never rewrites those requirements to false. Genuine caveat-class
codes also continue to ride ready cards. Soft-assuming
`canonical_draft_pack_output_missing` / `curated_source_missing` must not pull
the card out of Docs Ready. Placement remains separate: roof and assessment
stay on the portal report-in floor, so `canonical_stage` may remain
`report_ready` while presentation independently enforces the artifacts required
for that family/release (SWMS-26980 class). `presentSesPackHonesty` owns this
operator boundary;
`physicalReportCloseoutSatisfied` / `requiresBoundBuilderReportPdf` in
`makesafe_computed_status.ts` continue to own placement.

## Portal Truth Has Two Stores, And `portal_verified_at` Is Only One Of Them

`makesafe_job_details.portal_verified_at` / `.portal_verified_cycle` have exactly
ONE writer, `mark_makesafe_portal_report_done`. They are NOT the only record of a
portal capture: the portal observer (`capture_portal_evidence.py/v1`) and the
trade attestation (`trade_portal_confirmation/v1`) write the append-only
`makesafe_portal_capture_revisions` ledger and stamp no column. Reading only the
columns is how three roof cards with verified, current-cycle, compliant captures
were refused as having "no portal-locked verification" (2026-08-07). So NEVER
diagnose a portal refusal from those two columns alone, and never conclude from
NULL that no capture exists.

The item-14 guard now reads both, through `loadMakesafePortalVerification`'s
`ledgerCaptureSatisfied` term. It writes no new rule, and neither should any
future consumer:

- **Which ledger rows count** is `portalCapturesFromLedger`
  (`makesafe_board_read_model.ts`) — the one validator (sealed producer trust via
  `isTrustedSesPortalCaptureProducer`, status/result agreement, builder-reference
  match, `sha256:` source hash, real PNG in the capture bucket for the observer
  producer, and the URL having to be one of the card's own genuine portal links).
- **What is enough** is `ledgerPortalCapturesSatisfy` over
  `requiredPortalCaptureRoles` (`makesafe_portal_guard.ts`) — the SAME
  required-role set `validatePortalEvidenceForReportType` enforces, so the two
  paths cannot drift. Roof needs one `roof_report`; assessment needs the triad.

`makesafe_portal_guard.ts` cannot import the board read model (that module
imports this one), so the pure predicate takes already-projected captures and the
composition lives at the one caller in `index.ts`. Both guard entry points
(draft-invoice AND substatus-advance) share the one predicate — never teach one
about a source and not the other.

CURRENT CYCLE IS ENFORCED TWICE, INDEPENDENTLY: the runtime read is narrowed to
the card's own `attendance_cycle_id`, and `portalCapturesFromLedger` drops any row
whose `attendance_cycle_id` differs (an id compare, stronger than a cycle number —
an id cannot be reused across a re-attend). Do not add a third cycle check inside
`ledgerPortalCapturesSatisfy`: its input captures carry the CARD's `cycle_number`
stamped by the projection, so such a check compares a value to itself and proves
nothing. Everything fails CLOSED — no report type, no attendance cycle, an
unreadable ledger or a PostgREST error all refuse, because a read fault must never
be why a card becomes invoiceable.

Blast radius is re-provable read-only and exits non-zero on a card that becomes
eligible without a compliant capture:
`scripts/ses-portal-truth-ledger-blast-radius.ts`. Measured 2026-08-07: 118 report
cards, 16 -> 19 satisfied, 3 newly eligible (exactly the three named cards), 0
newly refused, 12 of the 15 ledger-bearing cards still refused. Note two `done`
captures are correctly unusable because their `builder_reference` is EMPTY.
Evidence: `docs/evidence/ses-portal-truth-guard-reads-the-ledger-2026-08-07.md`.

Adjacent, unfixed: those cards' genuine portal links are tagged `builder_portal`
rather than `roof_report`. The projection resolves that on a roof card, so the
guard is unaffected, but a consumer keying on the link `kind` will miss them.

## A Roof-Report Card Sends ONE Email, And Route Applicability Is Not `report_only`

Captain 2026-08-06 (`data/decisions/2026-08-06-roof-report-email-shape.md`,
firstmate home), closing `report-only-email-applicability`: a roof-report card
sends ONE email, to the group inbox, carrying the invoice. The portal holds the
report and **no empty report email is to be fabricated** to satisfy a checklist.

Route requirement lives in `requiredSesRouteKinds` (`ses_review_cockpit.ts`),
which now filters `report` by `reportRouteApplicable` exactly as it filters
`photo` by `photoRouteApplicable`. Both default STRICT — an unstated
applicability means required — so a producer that has not been taught the field
can only be stricter than the matrix, never looser. It is the ONE producer of
"what does this card owe", consumed by both the cockpit's refusal path and
`buildSesReleaseRevision` (the send path) — never re-derive the requirement
from `sesReleaseRouteOrder` directly, which is the bypass that let a card clear
the cockpit, have its invoice AUTHORISED, and only then be refused at prepare.
Downstream, `executeSesReleaseRevisionAction` and the cockpit read accept the
ruled one-route invoice-only release, because the stored route set is pinned by
the content hash the approval signed.

**That one ruling took FIVE route-shape sites**, because the shape is re-derived
independently at every layer. Apply
`20260806010000_ses_release_one_route_invoice_shape.sql` BEFORE the matching
`ops-api`: it widens `commit_ses_release_revision_v1` to accept the one-route
invoice shape, and without it a ruled release RAISES at the database after the
money is already authorised. The other four are `requiredSesRouteKinds` (the
producer), `buildSesReleaseRevision`, `executeSesReleaseRevisionAction` and
`querySesReviewCockpitAction` — the last three each bypassed the producer with
their own hardcoded order or route count. Before changing any route shape,
search for all five; a sweep of `SES_ROUTE_ORDER` / `sesReleaseRouteOrder` /
`requiredSesRouteKinds` consumers plus literal route triples and every
`routes.length` comparison is what found them, and it did not find the SQL one —
that surfaced only from this file's note that the RPC constrains route counts.
Centralising the derivation is an open follow-up.

**The applicability key is the manifest, not `report_only`.** `own_template_roof`
is `report_only: true` and still sends a real report email on our own
letterhead, so keying the exemption on `report_only` silently drops a route that
family owes. The producer keys on the assembler's own declaration instead —
`items.draft_builder_report_email.state !== "not_applicable"` — which is stamped
`not_applicable` only where the matrix says the portal is the report.
`initialManifestItems()` seeds every item `blocked`, never `not_applicable`, so a
family that owes a report email and failed to build one is still held.

Physical make-safe is untouched and still owes all three destinations. Dropping a
route from the required set never stops the remaining routes being checked: an
unready invoice route on an exempt card is still an honest hold. Contract,
the live two-card verification and the controls it lights:
`data/wgv-docket-prepare-hold-v1/ruling-implementation.md`; the diagnosis that
found the two blockers were one question is in that folder's `report.md`.

Related trap that survives the ruling: `route_draft_missing`'s recovery text says
"prepare a new docket revision so the report email is assembled". For a portal
report-only family that instruction is still unsatisfiable — `reportFile` is
structurally null (the producing block is gated on `job_type ===
"physical_makesafe"`), so no number of prepares will ever produce the draft.
SWMS-261114 took three in one morning before anyone checked.

## A Curated Bind Does Not Retroactively Trust An Existing Docket Revision

`bind_current_cycle_curated_makesafe_report` writes provenance onto the
`job_documents` row, never onto an already-persisted docket. The pack read
boundary validates the PERSISTED ARTIFACT's own stamp, so a revision assembled
before the bind keeps refusing `curated_source_missing` /
`independent_source_kind_missing` (`source_kind: null`) even after the bind
returns 200 — and its stored bytes may be a different render from the bound
ones. That refusal is correct; do not widen the read to consult the document's
current provenance. Clear it the sanctioned way: `prepare_ses_docket_revision`
(`dry_run` first to confirm `supporting_report_plan.metadata.mode ==
curated_report_artifact_recovery`, then `dry_run: false`). Proved live on
SWMS-261065, 2026-08-04: after the new revision the pack went from one blocker
and a suppressed `supporting_report_pdf` to zero blockers, and its signed URL
served the bound raw SHA-256 exactly.

## Previously Committed PDF Is Restorable, Not Complete

`inspectSesSupportingReportProof` (`ses_supporting_report_trust.ts`) is check 8
for the served supporting report: independent provenance / no self-vouching.
Same-cycle `previously_committed_pdf` (`evidence_source:
current_cycle_curated_makesafe_report`) requires a bind-time
`report_input_hash` — without it the refusal is
`independent_completeness_proof_missing`. Content-hash self-match and docket
lineage alone must never establish completeness; restorable bytes (Tuart Hill
`SWMS-261015` / raw `933d83bd…`) are not a complete pack. Sibling-bundle
evidence is a different independence model and is exempt at the trust function
only: a sibling bundle is evidence from another job, so check 8 fails on a pack
certifying its OWN completeness, never on cross-job evidence. That exemption has
no place in `physicalReportSourceForCycle` — a bundle-stamped artifact names a
sibling-job `report_document_id` and the snapshot loads `job_documents` per job,
so such a candidate dies at `!document` first. Sibling re-selection runs
`resolveBundledPhysicalReportProof` over the SIBLING's own snapshot instead.
Selection requires the hash unconditionally, and bounds the 8 MB budget itself
(`SES_SUPPORTING_REPORT_MAX_BYTES`, the one definition, imported by every
supporting-report byte check) because the completeness refusal is raised before
the size check. A `report_input_hash` is a coordinate for the DOCUMENT's bytes
whichever side stamped it, so when the document's own
`curated_source_expected_raw_sha256` / `report_render_hash` names different
bytes than the artifact, the candidate is refused regardless of hash source —
otherwise a re-bind's coordinate certifies stale, thinner bytes (Maylands
`SWMS-261017`, ~32 kB artifact against a ~2.38 MB document report). That rule is
`sesSupportingReportDocumentBinding`, the ONE implementation, and it binds both
sides: selection refuses `diverged`, and `verifyStoredSupportingReport` re-reads
the bound `job_documents` row so the served pack, the cockpit and Captain signoff
refuse the same shape (`source_document_bytes_diverged`) instead of handing out a
signed URL. An unreadable or absent bound document is likewise a refusal, not a
pass. Persist-side refusal alone is not enough — legacy rows already carry
unbound coordinates. The trust guard is only live where the read selects `id`;
keep `id` on every `makesafe_docket_artifacts` select that feeds
`inspectSesSupportingReportProof`. Do not relax this to bulk-pass incomplete
packs.

The same run pins the Docs Ready gate empirically. `docsReady()` returns on
`invoiceQualifiesAsCurrentDraft` before any other term, and preparing the
obligation does not supply it — `prepare_ses_invoice_obligation` yields a local
proposal with `xero_identity: null`. Minting the linked Xero DRAFT ACCREC is the
separate `create_ses_invoice_draft` step, the sanctioned SES-native mint owned by
`docs/project-knowledge/sync-layer.md`. So a card can hold a fully trusted pack,
zero docket blockers and still sit in `trade_report_in` until that mint runs;
that is the money fence working, not a defect. Prove such a claim by running
the real `docsReady()` against the live evidence shape and flipping only the
invoice term, rather than reading the ladder by eye.

When you build that evidence shape, do NOT read `report_pack` off the published
board — the key is absent from EVERY `makesafe_board` row (0 of 447 on
2026-08-04), so a parse returns "missing", not the server's value. It is an
internal seam: `makesafePipeline` synthesises `packForBoard` from the CURRENT
docket revision (grep the `packForBoard` initialiser in `index.ts`; the line
number drifts every release). Operator-facing `pre_xero_docs_ready` and
`review_state` follow the same honesty gate as the board projection
(`presentation.kind === 'ready'` AND the raw U4 docket stamp) — a stamped-ready
docket with missing binds or report-only family evidence must not read ready on
`makesafe_pipeline` either (SWMS-261243 class). The raw stamp is preserved on
`docket_pre_xero_docs_ready` so the board can re-derive presentation with portal
captures the pipeline does not load, and so placement `packState` for
`deriveSesStageV2` is reconstructed from that preserved stamp — never from the
honesty-gated `review_state` (a portal-proven report-only card must not fall out
of Docs Ready because the pipeline failed closed). A card with ZERO pack rows and no docket still has no
`report_pack` object. Treating the absent key as null makes `docsReady()` fall
to its legacy `!pack` branch and invents a second, non-existent blocker — which
happened on SWMS-261109 before it was caught.

Pack HONESTY is the operator-facing ready signal on `makesafe_pipeline`,
`makesafe_board`, and `get_ses_reviewable_pack`. `presentSesPackHonesty`
(`ses_pack_presentation.ts`) is the one producer, and its kinds are **ready /
refused / incomplete / sent / none** — never collapse them; a refusal names its
fact (an honest stop, not a green tick and not a send-pipeline failure). Its
output rides on `pack_presentation` (additive, top-level) plus
`report_pack.presentation_kind` / `presentation_reason` /
`legacy_pack_status` / gated `pre_xero_docs_ready` / `review_state`, and
`get_ses_reviewable_pack` returns it under its own `presentation` key. Every
caller must pass the bind-floor inputs (`report_doc_id` / `_resolved`,
`invoice_doc_id` / `_resolved`, `swms_doc_id` / `_resolved`, each matching
requirement flag, and `family_report_evidence_satisfied`). A required pointer
without explicit resolution proof fails closed, so no caller can green a
ready-stamped docket from a coordinate alone (SWMS-261015/SWMS-26980 class).
It must NEVER be written into `report_pack.status` or `blockers`: those stay the
raw legacy + docket values the stage ladder, the SENT chip and M1 read. Likewise
never mint a `report_pack` object for a card with no pack row and no docket —
M1's `!pack` short-circuit is load-bearing, and kind `none` stamps nothing at
all so `pack_status` stays null on every packless New/Allocated card. Board
`pack_status` stays a STRING; changing its type needs a
`MAKESAFE_BOARD_CONTRACT_VERSION` bump. The current docket is always an input
to the presentation even when the legacy row is sent/authorised-not-sent.

## Curated Bind Materials Are A Subset Of The Service Report, Never A Super-Set

`assertCurrentWikiSourceEvidence` (ops-api curated bind) accepts report
`materials_evidence.items` as a multiset **subset** of the current-cycle
service report's `materials_used`. Verbatim equality was wrong: the renderer
strips blank/default ticks, and forcing them onto the PDF is the Munster-class
false-materials defect. The reverse stays absolute — a report item absent from
the service report still refuses `curated_bind_materials_source_mismatch`.

Omissions are not silent: every service-report item missing from the report is
recorded on both `job_documents.data_snapshot_json.materials_source_accounting`
and the `ses_curated_report_source_bind_validated` audit event
(`excluded[].reason = omitted_from_report_materials_evidence`). Do not loosen
the renderer to print raw ticks, and do not bind verbatim defaults. Tests:
`makesafe_render_report_action_test.ts` (materials subset / super-set).

## Curated Report Content Supersession Is Gate-Full Re-Bind, Not A Patch

An already-bound current-cycle `makesafe_report` with a durable curated identity
may be re-bound when the **same document** is still cycle-bound, the new trusted
snapshot **differs**, and **all eight** curated evidence gates pass again
(materials, photos, contact, photo SHA-256, exact served-byte match, input hash,
authoritative renderer constants, independent curation identity). The prior
snapshot is archived on the audit event (`prior_data_snapshot_json`,
`supersedes_prior_bind`); PDF bytes are never rewritten by the bind itself when
live stored bytes already exist — overwrite those first via
`attach_makesafe_document` on the same `file_name`/document id, then re-bind.
The one exception is a missing storage object on an already-attached
unbound placeholder: when the caller supplied matching `pdf_base64` and GET is
400/404 (or the row has no https URL), bind may persist those bytes onto that
same row after visibility, cycle-conflict, source-evidence, and later 409
gates, still before the version CAS (`recoverCuratedBindDocumentBytes` plans;
`persistRecoveredCuratedBindDocumentBytes` writes). 5xx / 403 / 429 / other
non-OK and fetch timeout stay `curated_bind_document_bytes_read_failed` and do
not overwrite. A prior curated hash that differs from the caller hashes
refuses persist (`curated_bind_document_bytes_persist_refused`). Bind never
creates a document. `attach_makesafe_document` remains the upload verb and is
already routine-allowlisted; the SecureSuite wrap `sw_attach_makesafe_document`
belongs in `SecureWorks-GROUP/secureworks-jarvis` (`src/mcp-server.ts`), not
this repo. Supersession audit ids are content-scoped
over the WHOLE trusted identity (bytes, curation identity, input hash), not the
bytes alone, so a re-curation of the same PDF is not refused forever as a
reservation conflict. Do not clear curated markers by hand or weaken a gate to
force a material correction. Tests:
`makesafe_render_report_action_test.ts` (`trusted content supersession…`).

That audit event is also the supersession LEDGER. A docket revision keeps its
own consistent copy of the bytes it was assembled from, so artifact
self-verification alone cannot see the correction and a signed-off pack would
keep serving the superseded (e.g. asbestos) report. `verifyStoredSupportingReport`
therefore reads the job's `ses_curated_report_source_bind_validated` events and
refuses any supporting report whose stamped source document + superseded stamp
matches, as `curated_source_superseded` — visible on the pack (suppressed
artifact + blocker), the cockpit HOLD, the Docs Ready signoff, and the send-time
signoff wall (`assertSesDocketsSignedOffForSend`). An unreadable ledger is
untrusted, never "no supersession". Scoping is exact: only the artifact's own
source document and only the superseded stamp, never the currently bound one,
so no other card, cycle or document is reached, and a re-bind that changed only
renderer constants marks nothing. The prior revision and its signoff are
retained as audit history and nothing auto-re-prepares — the operator's next
step is `prepare_ses_docket_revision` (`dry_run`, then `dry_run: false`) plus a
fresh signoff. Pure logic and both regression directions:
`ses_supporting_report_trust.ts`, `ses_reporting_actions_regression_test.ts`.

## Commercial Taste Is A Caveat, Not A Draft Mint Wall

Captain 2026-08-19 (`data/ses-pack-system-plan-v1/CAPTAIN-DIRECTION-2026-08-19-no-backend-commercial-refuse.md`): hours / rates / materials figure judgment may **flag** for Captain review; it must not 409 the draft path that lands Docs Ready.

- Issue class `commercial_review` in `ses_docket_envelope.ts` / `ses_preparation_issue_policy.ts` buckets separately from `invoice_gate` and `identity_safety_hard`.
- `localInvoiceProposal` proposes sealed-floor / sealed-rate / labour-only fallbacks with a caveat instead of nulling the proposal for commercial taste.
- Named-card persist keeps DB `blockers` **hard-only**. Commercial caveats live on `review_spec.commercial_review_*` and are rehydrated by `sesDocketReleaseCaveats` into cockpit `caveats`, `inspect_ses_pack.commercial_reviews`, and the Docs Ready SMS — never into `readiness_blockers` / C4.
- Missing attendance facts may propose the sealed floor only with **ASSUMED** wording on the labour line itself; never invent bare `"1 trade x 3 hours"` as evidenced attendance.
- A materials figure aimed at an **already-released** attendance cycle stays hard draft-zero (`identity_safety_hard` / `materials_charge_figure_unsupported`) — settled money is not commercial taste.
- `authority_kind=ai_proposal` must not stamp `rate_override_approved`; it adds `ai_commercial_proposal` for Captain eyes.
- `prepareSesInvoiceObligationAction` no longer 409s on legacy `invoice_gate_codes` or `commercial_review_codes`. Identity `exception_review_codes`, true `price_unresolved` draft-zero, and `docket_pricing_stale` stay hard. Dockets persisted before the soft path still carry `price_unresolved` until re-prepared.
- Keep send seals, AUTHORISED remint refuse, and auth fences hard.

## An SES Labour Line Is A Floor; Commercial Quantity Is A Separate Seam

Default path: `prepare_ses_invoice_obligation` copies lines VERBATIM from
`docket.local_invoice_proposal.line_items`. Upstream,
`hoursPerTrade = Math.max(reportedHoursPerTrade, minimum)`
(`ses_prepare_docket_revision.ts`) raises short attendances to the sealed
builder floor and **never lowers a longer one**. AJS/AJBR floor is **2h** at
$80; MLB is **3h** at $90. Do **not** change those floors for a one-off card.

`hours_per_trade` resolves from four aliases nested inside the one
`job_service_reports.checklist_json` row (`ses_assembler_input_adapter.ts`).
**Never edit recorded trade hours to make a price come out** — that falsifies
attendance evidence. Charge-in (trade → us) and charge-out (us → builder) are
different commercial facts (`ses_prepare_docket_revision.ts`).

**Captain-authorised commercial quantity above the sealed schedule** (per card,
not a schedule change): optional body
`commercial_quantity_override` on `prepare_ses_invoice_obligation`
(`ses_commercial_quantity_override.ts`). Hosts on disposition
`priced_with_line_override` (existing DB CHECK — no migration). Default
`evidence.override_kind = commercial_quantity_not_rate`: labour unit price must
stay the sealed schedule rate; only quantity and separate materials lines may
change. Provenance (authorised_by / authorised_at / decision_key / trade
reported hours / sealed floor) stamps the proposal. api_key/routine or
Captain/admin JWT only.

**Card-scoped Captain labour rate override** (optional
`labour_rate_override` on the same body): when the Captain explicitly names a
different labour unit price for one card (e.g. after hours), supply
`sealed_unit_price_ex_gst`, `authorised_unit_price_ex_gst`, and `reason`. Lines
then stamp `override_kind = commercial_rate_override` with both rates. The
shared sealed schedule matrix is never changed; a sealed stamp that does not
match the U4 sealed rate refuses. Without `labour_rate_override`, a non-sealed
labour unit price still refuses (no quiet rate fakery to force a total).
MLB after-hours labour bills **$110/h** (Captain standing rule 2026-08-06),
applied through this per-card instrument — the sealed $90 schedule matrix stays
unchanged. Worked example: Mosman Park SWMS-261147 / INV-1152 DRAFT
`data/mosman-doc-integrity-f01-f02-v1/report.md` (supersedes the $100 remint in
`data/mosman-park-remint-v1/report.md`).

Billing **fewer** hours than the trade recorded is still unreachable without an
honest reduction instrument (quantity credit/discount). Do not invent one via
rate fakery.

Worked example: SWMS-261109 / AJBR-70271, trade reported 2 x 3 hours ($750 ex /
$825 inc) against an owner-chosen 2 x 2.5 hours ($670 / $737); six candidate
paths checked, all closed, obligation left unwritten and trade evidence
unaltered. Evidence lives OUTSIDE this repository, deliberately — task reports
never enter the shared project repo — at
**`<firstmate-home>/data/bertram-live-bind-v1/report.md`**. Do not look for it
under this repo's `data/`; its absence here is intended, not a missing artifact.

## Preparing An Invoice Obligation Is A WRITE, And `guard_result` Proves Nothing

`prepare_ses_invoice_obligation` **persists**. `prepareSesInvoiceObligationAction`
(`ses_reporting_actions.ts`) ends in `commit_ses_invoice_obligation_revision_v1`
and takes **no `dry_run`** — there is no non-persisting branch. So "prepare it and
look at the result" is a write to the money ledger, never a rehearsal. To inspect
what a prepare WOULD price, read the persisted docket's `local_invoice_proposal`
instead: prepare copies `line_items` VERBATIM into the obligation lines. (By
contrast `prepare_ses_docket_revision` does honour `dry_run`, guarding
`deps.persist`.)

Two more traps on that same row. The obligation's `guard_result.hard_failures` is
a **hardcoded empty array** written by the prepare action — it is not the output
of any guard, and reading it as "the pricing guards ran and passed" is reading a
guard that never ran. And after a mint the money is on the OBLIGATION's
`proposal.lines`, not the docket's: a Captain `labour_rate_override` lives on the
obligation and never touches the docket, so checking the docket while authorising
the obligation checks money nobody is about to bill.

`makesafe_invoice_rules_clean.ts` is the pure, closed-list determination for
Item 10 auto-authorisation (17 guards in three families, contract
`ses-rules-clean/v5`; `unevaluable` PARKS, and
family B is a WHITELIST that re-derives the sealed line set and demands equality,
so an unmodelled fault shape parks by construction). Three rules the 2026-08-07
review had to install because the module was blind in its own way: the
determination point (`pre_mint` / `authorise`) is a POSITIVE CLAIM the caller
states, never inferred from an absent `subject_invoice` — absence is not a clean
branch; `A6` compares the sealed derivation against the **Xero DRAFT's own
ex-GST AND inc-GST totals**, because a draft stays editable after the mint, so
the obligation is the INTENT and the draft is the MONEY that authorise acts on;
and a guard may only read a source that can SEE the fault it exists to catch.
That last one is why `totals_source: "local_mirror"` can never reach `clean` —
`xero_invoices` is written at the mint, so a mirrored total equals the sealed
derivation by construction and cannot witness a later edit in Xero — and why an
uncertified `makesafe_portal_capture_revisions` row is NOT-evidence at `C3`
rather than evidence with a caveat (the writer can append and then fail its own
re-read; it cannot un-write). `C3`'s portal branch takes capture rows
UNFILTERED, qualifies them itself, and NAMES the capture it relied on instead of
counting; it never dedupes or alters a row. Producer trust there is an
ALLOW-LIST, never a blacklist — an approved screenshot-bearing
`capture_producer` contract AND a `captured_by` on the closed approved-
implementation list, both positive, because the F7 observer is exactly the
producer nobody had thought to exclude. Note the two capture facts are
DIFFERENT: `status` certifies the capture ARTIFACT, `capture_result` is what the
capture SAW, so a certified `not_done`/`unreachable` FLAGS as evidence against
completion and an unrecognised result parks. Role, and which floor a card owes
(`report_evidence_floor`), are likewise module-side stated claims, never a
caller's query filter. An absent, mirrored or unreadable
draft total parks; it is never assumed to match. It has no call site in
`ops-api` yet — switch-on needs Captain decision D5 plus a migration, because
`record_ses_revision_approval_v1` requires an `operator_id` active on
`ses_release_operators` that a skill caller does not have. The zero-write dry run
is `scripts/ses-rules-clean-shadow.ts`. Contract, the 420-card live shadow run,
the staged first fire and the named residual:
`docs/evidence/ses-item10-rules-clean-shadow-2026-08-06.md`.

**The roof branch of the skill's `check_report_rate_spec` cannot refuse an
OVERCHARGE.** It compares `ex + 0.01 < expected` — a one-sided FLOOR — where the
assessment branch beside it uses `abs(ex - v) < 0.01`. So on a card whose sealed
price is $300 ex, a roof invoice of $350 or $5,000 returns clean, and nothing else
covers it (`check_nonzero_spec` only wants a positive total; the labour schedule
guard never matches a roof line). Fixing it is a wiki-skill change through the
governed release path. `B5_report_rate` in `makesafe_invoice_rules_clean.ts`
compares against the sealed rate instead, so the automated class is covered.

A persisted proposal records what the rules said THEN; an invoice must be priced
by what they say NOW. `SWMS-261079` carries a $350 double-storey docket saved
2026-08-03, superseded by the 2026-08-06 ruling and with no override on it — it is
not a live overcharge only because `B2`/`B5` re-derive from the current sealed
constant instead of trusting the saved figure. Never read the stored number
directly for speed: every card prepared before a ruling carries a superseded
price. (`sealed_unit_price_ex_gst` on an obligation is the same trap — it is the
rate at write time, not today's.)

## Xero Optional-Field `.Contains` Needs A Null Guard

Xero refuses `Field.Contains(...)` on optional fields without a preceding null
guard (`QueryParseException: Operations on optional fields must be preceded by
a null guard`). Builders live in
`supabase/functions/ops-api/xero_where_clause.ts` — use
`xeroAccrecReferenceContainsWhere` / `xeroContactNameContainsWhere` (or
`xeroOptionalContains`) and never re-inline unguarded `Reference.Contains` /
`Name.Contains` in a `where:`. Equality comparisons (`Type=="ACCREC"`,
`Name=="..."`) do not need the guard; do not widen them. The mint path
(`readSesXeroInvoicesByToken` → SES `reconcileCreate`) is load-bearing. Ops-api
tests mock external services, so assert the generated where-clause string
(`xero_where_clause_test.ts`); a green pipeline alone does not prove Xero
accepts the query.

## The Curated Renderer Pin Spans Two Repos And Moves As A Pair

`MAKESAFE_REPORT_AUTHORITATIVE_SOURCE_REVISION` and
`MAKESAFE_REPORT_AUTHORITATIVE_RENDERER_SHA256`
(`makesafe_report_render.ts`) pin the WIKI renderer
`harness/ops/skills/secureworks-makesafe-reporting/scripts/render_makesafe_report.py`.
Any merge to secureworks-wiki `main` that touches that file breaks curated
binding here until this repo re-pins and DEPLOYS — merged is not live, and the
gap is real, so sequence the two merges deliberately.

Rules. Take the revision from the SQUASH commit on wiki `main`
(`gh-axi api repos/SecureWorks-GROUP/secureworks-wiki/commits/main`), never a
PR branch head, and take the fingerprint from that commit's own bytes
(`git cat-file -p <commit>:<path> | shasum -a 256`); cross-check the blob id
against the API's file entry so you know you hashed what main has. Move BOTH
together — the provenance stamp is written server-side from both without
asking what produced the artifact, so a fresh fingerprint on a stale revision
binds a false claim about which renderer made the document.
`..._RENDERER_VERSION` derives from the revision; confirm rather than assume.
Never add a second accepted fingerprint to smooth the transition: exactly one
value is honoured, and widening it weakens the curated-bind evidence check
permanently. A short honest outage is the better trade.

**A re-pin is a THREE-part change, in one commit.** Move both constants, close
the outgoing entry in `makesafe_report_renderer_authority.ts` at the MEASURED
DEPLOY INSTANT, and append the new identity with `authorised_until: null`. That
register is the append-only record of which renderer was authoritative WHEN, and
`makesafeRendererStampAuthorisedAtBind` is the one predicate both readers of a
bind's renderer stamp consume — `inspectSesSupportingReportProof` (check 8) and
the adapter's `durableCuratedDocumentForCycle`. They previously compared the
stamp against TODAY'S constants, which un-trusted 34 live binds across 33 cards
the moment the 2026-08-07 re-pin deployed, without one bind record changing:
`curated_source_missing` on cards whose binds were never wrong. Do NOT re-bind
such a card and do NOT relax a gate; fix the register.
`assertMakesafeRendererRegisterMatchesPin()` fails the suite when the register
falls behind. Take the window instant from the DEPLOY job (the "Deploy changed
edge functions" step of that commit's `Deploy Edge Functions` run), never the
merge commit — until that build is live production still stamps the OLD identity
and those binds are legitimate. A new bind must still match the current pin
exactly: an older identity is admissible only for a bind instant inside its own
closed window, and no instant at all still means current-pin-only. The bind
instant is the append-only `ses_curated_report_source_bind_validated` job_event
(newest per document); `job_documents` has no bind timestamp. Blast radius and
both proof modes: `scripts/ses-renderer-bind-time-validity-verify.ts`; contract:
`docs/evidence/ses-renderer-bind-time-validity-2026-08-07.md`. The literal old
values under `data/` and `docs/evidence/` are dated bind records of the pin they
were produced under — do not rewrite them.

Deployed truth is the read-only `ops-api?action=ops_api_version` (`commit_sha`,
`deployed_at`); prove the change is live with
`git merge-base --is-ancestor <fix> <commit_sha>`, never a "behind by N" count.

## Make-Safe Report Prose Is Short Paragraphs, Not Form Blurbs

Builder-facing make-safe report wording (scope / findings / works / materials)
must be short explanatory paragraphs of complete sentences, not bullet
fragments or `Damage:` / `Work:` form dumps. The pure contract and trade-
evidence composer is `makesafe_report_prose.ts` (`report-prose-paragraphs/v1`);
draft-pack prompts import the same style rules, and `draftPackReportPayload`
uses the composer when Claude leaves a field empty or still a raw checklist
dump. Honesty is load-bearing: never invent findings, materials, quantities,
measurements, or hazard classifications; when evidence is thin, write less.
No em dashes. Existing bound curated reports do not change until re-bound
(attach same `file_name` → curated supersession → prepare). Do not re-prepare
packs whose money/signoff is held for Captain decision.

## PostgREST Returns Errors, It Does Not Throw

`await client.from(x).update(y)` never rejects on a DB error, so wrapping it in
`try/catch` catches nothing and a failed write reads as a success. Always
destructure `{ error }` and act on it. This silently broke the trade-invoice
money path: the failure handler wrote `trade_invoices.status = 'failed'`, which
`trade_invoices_status_check` (`20260611000001_trade_invoice_guards.sql`) does
not permit, so failed invoices stayed LIVE and held their assignments forever.
Before writing any enum-ish status, check the live CHECK constraint
(`pg_constraint` on the table) rather than trusting the constant in `index.ts`.
See `docs/trade-invoice-assignment-lock-root-cause-2026-08-06.md`.

The same rule cost the make-safe substatus coherence gate its voice: it wrapped
its two pre-reads in `try/catch`, so the catch was dead code and a failed read
opened the only gate in front of every substatus write **silently**. The gate's
decision now lives in `makesafe_substatus_gate.ts` (index.ts keeps only the
`ApiError` throw, because the serve() handler matches `instanceof ApiError`).
Two rules there are load-bearing. The fail-open **stays open** — the gate must
not add a new outage mode to every evidence event when a read hiccups — so this
is an audibility contract, not a stricter one: one `makesafe_substatus_gate_fail_open`
line per gated write (never per failed read), and `makesafe_substatus_gate_read_threw`
for the last-resort catch, which is a transport fault and a different incident.
And `absent` (clean read, no row) is not `unreadable`: the old code conflated
them and only the second is a fail-open. Count the marker rather than reading
the gate as watertight. Evidence:
`docs/evidence/makesafe-substatus-gate-fail-open-audibility-2026-08-06.md`.

## `writeMakesafeSubstatus` Is The Only Gated Substatus Writer

`makesafe_job_details.substatus` has ONE gated writer,
`writeMakesafeSubstatus` in `ops-api/index.ts` — gate first, then update — and
all eight origins go through it (`external:details`, the dispatch action,
`internal:` portal_report_done / trade_report_submitted /
roof_report_submitted / draft_pack_ready / closeout / reattend). Before this
each site PASTED the assert ahead of its own `.update({ substatus })`; all
eight were correct, but nothing made them, and the earlier form of that
(seven direct writers) is what produced the impossible substatus/timestamp
combinations seen in production.

Three properties are load-bearing and easy to break by "improving" it. The
PostgREST error is **returned, not thrown**, so each origin keeps its own
message, status and zero-rows handling. Per-origin evidence stamping is
deliberately **not** hoisted into the writer — `company_contacted_at` is the
worked example: the dispatch door stamps it and the details editor does not,
so moving it changes an origin's output. And `row: 'none'` means no
`.select()` at all, not `.select()` with no columns; a bare update and an
update+select are different requests.

There are exactly FOUR ungated substatus writes and each names itself: two
first-substatus INSERTs (`createMakesafeJob`,
`ensureHistoricalBackfillJobCard`) and the two
`MakesafeSubstatusUngatedEscape` values routed through
`writeMakesafeSubstatusUngated`. Adding a fifth is a reviewable act, not an
omission: `makesafe_substatus_single_writer_test.ts` parses every
`makesafe_job_details` mutation out of index.ts and diffs it against a
committed manifest, so **any** new write site there fails review. Verified
red against three deliberate violations — note the allowlist alone does NOT
catch a raw write hidden inside an already-allowlisted function; the manifest
does, which is why both assertions exist.

## Reads And Writes Must Share One Eligibility Filter

Where a read model hides rows, every write path over the same rows needs the
identical filter, or the server will act on rows the user cannot see. In
`generate_trade_invoice` the `my_hours` read and the manual lane both dropped
assignments held by a live invoice while the legacy clocked lane did not, so
hidden already-billed job cards were silently re-invoiced and the submission
died in the Layer B lock. Shared predicates live in
`supabase/functions/ops-api/trade_invoice_assignment_lock.ts`. Also decide
claim eligibility BEFORE the UPDATE: PostgREST has no transaction across calls,
so an update-then-count-rows check leaves a partial write behind on failure.

## The GHL Webhook Receiver Authenticates First And Logs Ids Only

`ghl-webhook-receiver` (handler in `handler.ts`, rules in `receiver_auth.ts`)
accepts two proofs by event type: the GHL app's Ed25519 `X-GHL-Signature` over
the raw body plus `locationId = GHL_LOCATION_ID` for app events (messages,
notes, tasks, appointments), and the shared `GHL_WEBHOOK_SECRET` header for
workflow posts (`CallCompleted`, `ContactStageChanged`, ...); contact events take
either. It runs in OBSERVE mode (processes everything, receipts `auth: missing`)
until `GHL_WEBHOOK_AUTH_MODE=enforce`, which 401s the rest; flip only after
`auth=missing` receipts are zero for 48 hours (gate G-AUTH). Every delivery
writes exactly one ids-only `webhook_log` row (`payload.receipt =
ids_only_v1`): never write a raw body, message text or custom field there or to
a log line, and never let a body `job_id` choose a job. `index.ts` must keep
`--no-verify-jwt` in its first 30 lines (the deploy workflow reads it). Tests:
`receiver_c1b_test.ts`, `receiver_auth_test.ts`.

Messages (`InboundMessage`/`OutboundMessage`) and the app's notes, tasks and
appointments are saved ONLY through `_shared/evidence/ghl_message.ts` and
`capture_business_event` (`capture.ts`, slice C1c), behind flag
`ghl_message_capture_v2` (fail closed, off). The receiver picks no job and
cancels nothing: the ladder places rows, the event listener cancels. A message
webhook with no id writes nothing from its body; one targeted conversation read
saves each listed message under `ghl:<id>`. Every delivery also writes one
`ghl_webhook_receipts` row through `record_ghl_webhook_receipt` (ids and codes
only, DB-enforced; 30-day purge inside the writer). Tasks and appointments use
channel `status` because the live `business_events` channel CHECK has no
`task`/`calendar` (schema owner: foundation). `ghl-webhook` answers message
posts with no write. Tests: `receiver_c1c_test.ts`, `ghl-webhook/message_webhook_test.ts`; SQL
proof and builder-row parity: migration contract
`20260924130000_ghl_webhook_receipts`.

The `CallCompleted`, `CustomerReplied` and `UserReplied` workflow doorbells, SMS workflow
setup, flag behavior, call mapping and recovery contract are owned by
[`docs/context/ghl-message-reconcile.md`](docs/context/ghl-message-reconcile.md).

## GHL History Loads As Backfill Under A Reserved Daily Cap

The manual M4 entry point and request contract are in
[`ghl-history-load/handler.ts`](supabase/functions/ghl-history-load/handler.ts).
Read the load invariants in `ghl-history-load/history_load.ts` and the exact-key
linking contract in `ghl-history-load/link.ts` before running either action.
The database policy, atomic daily reservation and link/reversal guards belong to
`20260925031500_context_ghl_history_load.sql`; its behavioural contract is in
`supabase/tests/migration-contracts/20260925031500_context_ghl_history_load/`.

A call's transcript has ONE writer, `ghl-call-transcript-fetch` (slice T2):
row `call.transcript_completed`, source `ghl-call-transcript`, key
`ghltx:<the call's GHL message id>`, `payload.ghl_call_id` pairing it to its
call, words stored once in `payload.transcript` (`body_preview` its first 500
characters, `safe_summary` never words), `speaker_roles: "not_given"` always.
GHL's transcript answer is read only through `_shared/ghl/call_transcript.ts`
(ghl-proxy uses it too; `mediaChannel` and `speaker` optional). The backoff
and terminal outcomes live in the SQL writer `record_call_transcript_fetch`,
never in TypeScript. Flag `ghl_call_transcript_fetch_v1` gates the live run
and every transcript read of the history mode (`mode: backfill`, dry run unless
`dry_run: false`, capture mode always `backfill`). The history mode only
transcribes call rows already stored (M4's `ghl-history-load` writes the past
ones); it lists no GHL conversation and writes no call row, and both modes go
through the one selection `context_transcript_due_calls(limit, history)`, whose
history side reuses M4's `context_ghl_history_live_jobs()`. History is
finished only when `context_transcript_history_pending()` is zero (due or
waiting); the history run answers `more: true` until then, and the live cron
also retries due backfill-mode pending calls of any age. Measured 24 Sep 2026: GHL sometimes leaves
`meta.call.duration` empty on an answered call that has a transcript, so
"completed with no duration" is eligible; a no-answer call's transcription
answers HTTP 400; the list read names our line by number but the single-item
read says "SecureWorks WA" for inbound calls. Tests: `fetch_test.ts`,
`handler_test.ts`, migration contract `20261002100000_context_transcript_fetch`.

## A pg_cron Bearer Is Not The Function's Service Key

pg_cron triggers call edge functions with `Bearer <sw_service_key()>`, a
signature-valid legacy service-role JWT that does NOT byte-equal the function's
injected `SUPABASE_SERVICE_ROLE_KEY`. An exact-string check alone 401s every
cron run silently (monitor-ses-makesafes, then the C1d GHL message reconciler,
which never recorded a run). A cron-called function deployed with JWT
verification on authorises the exact key OR a JWT whose `role` claim is exactly
`service_role`, through `_shared/service_role_jwt.ts` — never a second decoder,
and never any other role. Tests: `ghl-message-reconcile/handler_test.ts`.

## Outbound SMS Sender Policy Is One Shared Module

Every outbound SMS defaults to +61489267771 (SecureWorks Group Admin) — company
rule (wiki OPS.md): replies land in the sending number inbox thread, so any
other default strands client replies. The single source of truth is
supabase/functions/_shared/sms_from_number.ts (default + five-number
allowlist). Both send paths must resolve through it: ghl-proxy send_sms (the
choke point every proxied SMS crosses) and ops-api sendCommsMessageAction (the
one direct-to-GHL POST). Never reintroduce a conditional fromNumber that lets
GHL fall back to the location default (+61489267774 Patios). Callers needing a
different sender pass an allowlisted override explicitly — e.g. make-safe
notifies pass +61489267776 Ops via makesafe_notify_settings.from_number. Tests:
_shared/sms_from_number_test.ts, ghl-proxy/sms_sender_default_test.ts.

## ops-api Role Gates: One Staff Predicate, 401 vs 403

Signed-in browser callers are classified by ONE staff-operator predicate:
_opsApiCallerIsStaffOperator / _opsApiStaffOperatorRole in
supabase/functions/ops-api/index.ts (admin/owner/ops_manager — the exact set
the front-door gate admits as staff). Any per-action operator check must reuse
it; a hand-rolled admin-only literal re-classifies an admitted operator as a
trade deeper in the dispatch (the SWF-261098 add_note lockout). The front door
passes ONE scoped exception beside the staff set: LEAD_INSTALLER_READ_ACTIONS
(calendar/list_users — the reads trade.html's manager view boots on), granted
only to a lead_installer WITH managed verticals (a division manager), and the
`calendar` payload is bounded to those verticals at the dispatch. `pipeline`
(quoted `value` on every job) and `ops_summary` were removed 2026-08-17. It is
deliberately NOT staff-set membership, so inner operator checks and every
write/money surface still refuse the role; do not widen it. Deliberately-strict
admin/owner gates (money, comms, credential, recovery, batch surfaces) stay
literal on purpose — the audit table lives in PR #680/#681. Status codes:
401 is reserved for user_jwt_required (no/invalid session — trade.html
force-logs-out on any 401); a role refusal must be 403 operator_access_required.
Tests: ops_api_operator_auth_test.ts.

## reporting-api Jarvis Reads Are Staff-Only

`job_context`, `job_intelligence` and `google_ads_report` reuse the ops-api staff
set (admin/owner/ops_manager) in `reporting_staff_gate.ts`. A trade JWT is 403
`operator_access_required`; service-role and `OPS_AGENT_SERVER_KEY` still pass.
Do not gate any other reporting-api action. Tests:
`reporting_staff_gate_test.ts`.

## The Google Ads Feed Is Read-Only, Counted Once, And Says How Current It Is

A script in our Google Ads account posts to `google-ads-ingest` (rules in
`ingest.ts`; `index.ts` must keep `--no-verify-jwt` in its first 30 lines).
Agents read it only through `reporting-api?action=google_ads_report`, which adds
up in SQL (`google_ads_report`). Never sum `google_ads_daily` with
`google_ads_campaigns`, nor a blank `ad_group_id` row with ad group rows: both are
the same spend. A day with no rows is unknown, never $0. This repo is public: no
account number, key or key hash goes in it. Contract: `docs/google-ads-feed.md`.

## reporting-api `job_profitability` Reads v_job_profit; Unknown Is Null With A Reason

`reporting-api?action=job_profitability` (Jarvis `sw_job_profitability` /
`sw_analyse_profitability`, ops-ai and agent-runner `get_job_profitability`,
the secureworks-ux Job P&L tab) takes every money figure from `v_job_profit`
in `reporting-api/job_profitability.ts`, the engine the Job Profit screen
reads. Do not bring back Xero Projects totals or contact-matched bills as a
cost, `bills = 0` for a job with nothing placed, or an average over every row.
A job's `margin` / `margin_pct` are published only when `margin_ok`; otherwise
they are null with `margin_status: 'unknown'` and a worded `margin_reason`.
`summary.avg_margin_pct` is revenue-weighted over margin-known customer jobs
only, a holding job is in no summary figure, `total_bills` is placed costs
only and `costs_complete` is false when any job is unknown. The action stays
ungated, but the CFO-01 detail fields (`FULL_DETAIL_ROW_KEYS` /
`FULL_DETAIL_SUMMARY_KEYS`) reach only staff and server callers
(`reportingApiCallerSeesStaffDetail`); the public key and a trade JWT get the
basic shape. Tests: `job_profitability_test.ts`, `reporting_staff_gate_test.ts`.
A change under `supabase/functions/xero-sync/match/` or to an AI spec carries the replay score before and after in its pull request.

## Reattend Pack Photos Follow Curated `photo_source_scope`

When a curated bind stamps `photo_source_scope=same_job_all_attendances`, it
also seals `photo_selected_ids` on the report snapshot. The photo email and
board `report.photo_count` must honour that exact sealed set — never live
traffic uploaded after the bind, never a guessed count.
`selectPackPhotoMedia` / `resolveBoardPhotoCount` in
`makesafe_cycle_evidence.ts` own the selection; the assembler reads scope +
ids via `curatedPackPhotoSource`; the board loader joins the pack's
`report_doc_id` (`boundPackPhotoCountByJobId` = sealed id length) plus
current-docket `completion_photo` counts for Hillarys-class cards without the
all-attendances stamp. Single-visit and current-cycle binds stay unchanged
(no sealed id list on those snapshots). Missing sealed ids on an older stamp
fall back to the live applicable set / raw count — repair by re-bind, never
hard-refuse SEND IT. Separable worked defects: Willetton SWMS-261288 (board 0
+ route 7 vs 30 — both halves) and Hillarys SWMS-261134 (board 0 while route
already 21 — board half only). Tests: `makesafe_cycle_evidence_test.ts`,
`ses_assembler_input_adapter_test.ts`, `makesafe_board_read_model_test.ts`,
`makesafe_render_report_action_test.ts`.

## Trade Invoices Persist Gross, Super, Net Pay, And The GST Choice

`supabase/functions/ops-api/trade_invoice_money.ts` is the one money owner for
trade invoice creation and every ACCPAY push/retry. It resolves the dated ATO
SG rate, computes gross earned / super remittance / worker withhold / net pay /
optional GST, and builds Xero labour lines plus one labelled worker-withhold
minus line. Captain 2026-09-18: `super_amount` stays 12% of gross (bookkeeper /
fund); cash withheld from the trade is 6%; the company contributes the other
6%. On $1,000: super $120, worker $60, company $60, `net_pay` $940, company
total out $1,060. `total_inc` stays `gross + GST` (supply face, not company
cost). Historical 12% carve-out rows remain valid and are not rewritten.
No super on commission (Marnin, 12 Nov 2026): commission lines stay in gross
but leave the super base (`super_base_ex`, stored only on an invoice with
commission; null = whole gross, as on every older row, which stays valid).
Every read that validates money must select `super_base_ex`; migration
`20261112090000` also patches the group unfreeze. Once
Xero creates a bill, its ID is checkpointed locally before returned-line
reconciliation; only a reconciled split may advance to `pushed_to_xero`. Every
create/retry uses the persisted invoice ID as its Xero idempotency key, and any
external Xero identity blocks reject/delete. Draft replacement uses
`replace_trade_invoice_draft_v1` to transfer/release assignment locks and delete
the guarded prior draft in one transaction. The same module presents server
cash payable on every invoice read/list surface. Never derive this split in a UI
or add super on top of gross. New rows must carry `gst_on`,
`super_rate`, `super_amount`, `gross_earned`, and `net_pay`; legacy NULL rows
must fail closed on Xero retry rather than inventing history. Apply
`20260918120000_trade_invoice_super_payable_split.sql` before the matching
`ops-api`. API fields, formulas, UI handoff, source, and deploy order:
`docs/trade-invoice-super-gst-contract-2026-08-27.md`.

## Debt Workshop Sends Are Switched, Owner-Only, And Claimed First

The Debt tab's backend is `ops-api/debt_ws_*.ts` (contract: wiki
`coding/capabilities/debt-follow-up/debt-workshop-spec.md`; switches and actions:
`docs/debt-workshop/README.md`). It is the only debt system: the 30 Sep to 1 Oct debt desk
(`debt_book`, `debt_morning_list`, `debt_draft_*`, `debt_log_outcome`) was removed on 8 Oct
2026. Its migrations stay, and its old `payment_chase_logs` rows are kept out of chase history
by `DEBT_CHASE_HISTORY_FILTER` (`debt_chase_history.ts`). Load-bearing rules:
- Sending is on when `debt_ws_settings.sending_enabled` is true. The database switch alone
  decides it (Shaun decided 14 Oct 2026); the old env `DEBT_WS_SENDING_ENABLED` is retired and
  ignored. Automatic sending stays two-key: it also needs env `DEBT_WS_AUTO_SEND_ENABLED ===
  "true"` and `auto_send_steps[step]`. The owner comes from env `DEBT_WS_OWNER_USER_IDS`, else
  `debt_ws_settings.owner_user_ids`, and is never a role.
- Every send goes through `guardedSend`:
  - a live Xero re-check;
  - the bank-feed check (one cached, paged read that reaches back to the oldest open
    invoice; statements and Jan's list run it too, and fail closed without it);
  - a `debt_ws_sends` claim (unique per share, cycle and step);
  - then the injected `sendChaseSms` only.
  Never add a second text path.
- An unconfirmed send keeps its claim. Only a guard refusal releases it.
- Staff actions need a signed-in staff JWT. The server key reaches only the Jan list crons,
  the Wednesday 12:00 report cron and the agent queue and submit.
- The debt rules are plain code in `debt_ws_rules.ts`. Change them there, with a test.
- The debt report (`debt_ws_report*`, `debt_ws_report.ts`, `debt_ws_report_pdf.ts`) reads the
  tab's own book, so it always matches the tab; its buckets must tie to Xero's open total to the
  cent. It is internal: it emails only `@secureworkswa.com.au` (database CHECK, ops-api and
  send-outlook-email all refuse anything else). send-outlook-email lets its unanchored PDF past
  the PDF fence only on `internal_report: "debt_report"` with every address ours; never widen
  that mark to another email.
- Apply `20261008170000_debt_workshop.sql` and `20261015170000_debt_ws_report.sql` before
  deploying the matching `ops-api`.

## Our Xero Copy Says Deleted Only When Xero Does

`xero_invoices` is a copy of Xero. Never write `status` VOIDED, DELETED or PAID, or an
`amount_due` of 0, from a guess (the status asked for, a failed read, a 404 that was
really a timeout). Until #797 (10 Sep 2026) the stale check marked any invoice whose
read failed as DELETED with nothing owing, and five invoices open in Xero stayed that
way until 20 Oct 2026 because nothing re-read them. Copy only a record Xero returned for
that exact InvoiceID (`reconcileXeroInvoice`, `xero_void_mirror.ts`). The hourly mirror
check (`xero-sync/xero_mirror_check.ts`, table `xero_mirror_checks`) compares the copy's
open invoices with Xero's open list and heals only where Xero says money is owed; it never
zeroes an amount, because `fn_payment_detected` turns any amount_due drop to 0 into an
`invoice.paid` event that stops chasing and thanks the client. The Debt tab's "Total owed
to us" and its "Matches Xero" line read it (`docs/debt-workshop/README.md`).

## `work_orders` Holds Two Kinds; Crew Paths Read `kind = 'crew'` Only

Since `20261012130000_job_work_orders.sql`, `work_orders.kind` is `crew` (every
older row: the per-trade crew-pay work order) or `job` (the one work order per
fencing / patio job, draft then approved). An approved job work order is sealed
by trigger: any update or delete raises, so a crew-path writer that touches it
fails loudly. Every crew-pay read or write (`my_work_orders`,
`submit_work_order_invoice`, weekly blocks, the acceptance auto-approve) filters
`kind = 'crew'` while `retire_crew_work_orders_v1` is off; a new crew-pay door
must too. With that flag on, `my_work_orders` returns job work orders and hides
retired crew rows. See the crew-invoice section below. Only the owner
(`work_order_settings.owner_user_ids`) and the users in `approver_user_ids` /
`backup_approver_user_ids` approve, never a role (`owner_approval_authority`);
on a saved revision an order issues only on both owner decisions (next
section), and the automatic issue (`approved_via 'auto'`, behind
`job_work_order_auto_issue_v1`) only carries out decisions already recorded.
An approval seals only the draft that was read: `approve_work_order` requires
`expected_updated_at`, compared under the row lock in `approve_job_work_order`.
A recorded variation changes only through the staff door
`correct_work_order_variation`, never a trade one. Every
line billed on the job is stamped onto `trade_invoice_lines.job_work_order_id`
by trigger at invoice submit, and by `approve_job_work_order` for lines invoiced
before the approval; never set it from code. Only the labour lane of
`v_trade_charge_resolved.cost_lane` counts against the agreed labour; never
restate that lane list (the trade app's `work order` / `work_order` pay
lines are in it since `20261015093000`). This migration inserts one call,
`carry_work_order_variations`, into the deployed bodies of the three
draft-replacing functions (`replace_trade_invoice_draft_v1`,
`persist_weekly_trade_invoice_v1`, `persist_trade_work_order_invoice_v1`) so a
variation raised on a draft invoice survives the draft being replaced; a later
body of any of them must keep it. Variation emails, the draft backfill and
approval named only by the `x-sw-actor` header (the terminal) are behind flags
seeded off. Contract and API: `docs/job-work-orders-v1.md`.
An untouched job draft is filled from the accepted quote revision only (never
one frozen after acceptance, never live pricing; no accepted revision, no fill) by
`job_work_order_quote_fill.ts` (pure rules in `quote_work_order_lines.ts`), on
the staff open and read, in the backfill and in the automatic issue: never a sealed work order, never a
draft someone wrote into, and the rates come only from the quote itself and
the scoping tool's cost table. Filled lines are read by trades, so a line's description must never
carry a rate, amount, percent or money word. Rules:
`docs/quote-work-order-lines-v1.md`.

## A Job Has One Main Work Order; Further Ones Are Kind `additional`

Owner, 19 Nov 2026: one job can carry several work orders (make-safe, roof
report, restoration, repair). The main one stays `kind = 'job'` (unique per
job, every rule above unchanged). Every further one is `kind = 'additional'`,
sealed by `work_orders_additional_guard` and approved only through
`approve_additional_work_order`, which adds its amount to the main work order
as a `work_order_amount_changes` row. Job-level money therefore stays one pot:
never add an additional order's amount into a cap, room or pay check by hand,
and never read `kind <> 'job'` as "crew" (read `kind = 'crew'`). The trade's
card bills every work order they have not billed in one line, added up
(`openBillAmounts`; the first few in order alone are also accepted, listed in
`work_order_amounts_ex`), those named for the trade before the main one; the cap reads
`cap_work_order_id` / `cap_agreed_ex`, and on a job with an order named for a
trade it also holds each named order for its trade (`ownWorkOrderRoomEx`:
another trade never bills into it, and the shared part is drawn on once). The
named orders reach the cap only through `includeAdditionalOrders`, never an
answer a trade reads. Contract and gaps:
`docs/job-additional-work-orders-v1.md`.

## Price And Work Order Issue On Two Owner Decisions

`20261109040000_scope_owner_approvals.sql` owns the policy. `scope_owner_approvals`
is append-only: a `price` decision on (job, saved revision) and a `work_order`
decision on (order, revision, exact content hash), each with approver, time
and authority (`owner`, `approver_list`, `backup_approver_list`; only
`owner_approval_authority` decides). A seal, a complete price, a customer
acceptance or a role is never a decision. `job_work_order_owner_gate` is the one
rule every issue path reads (`release_scope_job_drafts`,
`approve_job_work_order`, `auto_issue_job_work_order` and its sweep
`owner_approved_job_work_order_drafts`, backfill, and the crew trigger
`work_orders_crew_owner_gate`, which holds a crew order on a saved-revision job
out of sent, accepted, in progress and complete, from any earlier status
including cancelled, until the job order is issued); it refuses `WO428`. That
refusal and every hold below apply only while
`owner_approval_saved_revision_required_v1` is on: while it is off (as seeded)
every issue path and crew move runs main's logic (approve through
`approve_job_work_order_switch_off`, release, sweep and automatic issue never
read the gate's verdict, the seal stamps no decision ids, and no decision is
written) and each case it would have held is recorded in
`job_work_order_owner_unapproved` (append-only, with what was missing, one job
event each). That record is the LAST thing the action does: the seal and the
crew gate only queue ids in a transaction-local setting
(`owner_unapproved_queue`), and `flush_owner_unapproved` re-reads the real
rows, reads the gate and writes the record at the end of
`approve_job_work_order`, `auto_issue_job_work_order` and
`release_scope_job_drafts`, or from the statement trigger
`trg_work_orders_owner_unapproved_flush` after every row trigger of a plain
work order write. The flush is best effort: an ordinary error, a raised cancel
code or a statement timeout spent in it is a warning, and nothing of the
action runs after it, so the action's deadline still holds; a user's cancel
(`canceling statement due to user request`) is raised again, as without the
record. Never move a record write or a gate read back in front of staff work,
and never catch `query_canceled` around staff work. The
switch is read only through `owner_approval_required()`. A
decision is only for a job in the approver's own company
(`owner_approval_company_ok`; a NULL company never passes): the ops-api doors
call the five-argument `approve_job_work_order` with the caller's company. The
office queue's approve follows `owner_approval_authority`, so the owner listed
only as owner may approve there. A missing decision holds the issue and keeps
the customer's acceptance, and a deposit stage released later still dates from
that acceptance. Decisions are recorded while the order is a draft and the
issue validates, releases and seals in one transaction. An edit or a new
revision needs a fresh decision. A quote send (send-quote `/send`,
`/send-runs`, Quick Quote; `_shared/scope_freeze/owner_price_approval.ts`)
with no price decision, saved revision or not, is refused only while
`owner_approval_saved_revision_required_v1` is on (seeded off, the owner's
call, after the owner list is written and the scoping tools store quote PDFs
before the owner approves); while it is off it goes exactly as before and is
claimed in `quote_send_price_unapproved_sends` (one row per document or Quick
Quote call, with the revision it names, forward only, never deleted) before
the email. That claim is best effort too: a failed write is logged and the
send goes, and a document claimed by one path (a failed bundle attempt) is
replayed, not refused, when another path claims it. While the switch is off
the send gate reads no price decision at all, and a switch it cannot read
counts as off. A price decision also records
`quote_document_sha256s`: the revision's `quote_pdf` / `per_contact_pdf`
`scope_artifacts` hashes when the owner decided (`scope_revision_quote_documents`;
the approver echoes the list the read showed). On an approved revision a send
fetches each PDF once (switch on only) and refuses unless its sha256 is on that list
(`owner_price_pdf_not_approved`), then sends exactly those bytes; a `/send`
document's stored page price must be a figure of the frozen price
(`owner_price_document_price_mismatch`). A PDF stored after the decision needs
a new revision and decision, so the scoping tools store the quote PDFs before
the owner approves. Staff doors:
`approve_scope_price`, `approve_scope_work_order`, `read_scope_owner_approvals`
(`ops-api/scope_owner_approvals.ts`). While an issue is held, the local payment
stage drafts made at release wait with it. The rollback goes with the
application code from before this migration.

## Crew Invoices Sit On The Job Work Order, Behind Flags That Default Off

`docs/job-work-order-crew-invoices-v1.md` owns the seven switches (all seeded
off), the office queue (`list_office_job_work_orders`,
`fill_job_work_order_allowance`, `approve_office_job_work_order`,
`review_crew_invoice_line`), and the line stamp. The database writes
`trade_invoice_lines.job_work_order_id`; never set it from TypeScript, and
never put a job work order in `source_work_order_id` or
`trade_invoices.work_order_id` (those stay the crew-pay fence). Travel stays
off that fence. `create_work_order` without `kind: 'job'` is refused 409
`crew_work_order_retired` while `retire_crew_work_orders_v1` is on, which is
how `sw_create_work_order` and a cached page are stopped. The same flag
stops `makeQuoteBuilderWorkOrder` creating another `kind = 'crew'` row;
existing quote-builder rows stay visible and out of the retirement script.
`backup_approver_user_ids` ships empty. The one `users` row on
`marnin@secureworkswa.com.au` is `706c5258-70dd-483a-b36c-af6864b24498`;
go-live writes that id, the migration does not. While
`job_work_order_all_types_v1` is on, `job_detail.job_work_order` and
`list_work_orders` accept every job type, and readiness "Work order exists"
passes only for a filled approved job work order. Flag off keeps fencing
and patio and `wo_count > 0`. The 30-day backfill is
`scripts/backfill-job-work-orders-active.ts` (open jobs with an assignment,
time entry, invoice line or status change; `--apply --file` opens only the
reviewed ids) and the crew-row retirement is `scripts/retire-crew-work-orders.ts`:
both dry-run by default, neither is a migration or a cron, and both are on
Marnin's go-live checklist. Turn `crew_invoice_line_office_review_v1` on
before or with `crew_invoice_on_job_work_order_v1`: that holds the
crew-invoice doors until every line is approved (`submit_trade_invoice` is
retired whatever the flag, next section but one). The hard rule, when on, refuses an open job only, and
Travel is exempt. With `retire_crew_work_orders_v1` on, `my_work_orders`
returns approved job work orders with the money stripped and drops drafts.

## A Trade's Time Line Says When It Was Worked, And One Module Owns The Rule

`trade_invoice_time_entry.ts` is the one owner of `work_date` / `start_time` /
`finish_time` / `break_minutes` on a trade invoice line that bills hours: the
server computes the hours, and no write path parses these fields itself.
Enforcement of a MISSING entry is flag `trade_invoice_time_entry_required_v1`,
seeded off and turned on only on the owner's word after the trade app screens
are live; a wrong entry is refused in both states. Times typed on the job view
go in `job_assignment_logged_times`, never new columns on `job_assignments`
(every column there is inside the make-safe fact hash). An invoice line's
time entry is always the trade's own statement on that line and always makes
the hours it bills: never derive one on the server, from the clock, from
assignment stamps or from those saved times. A job card the server collects
itself therefore carries none, and with the flag on is refused by name with
one remedy, entering the times on its Weekly Invoice card. Saved job-view
times are a separate record: `my_hours` returns them as `logged_time_entry`,
`job_detail` lists them against the job until that day is billed, and
`loggedTimeEntryForCard` is the one rule for when a saved row may be used. A
log with times goes on the card scheduled that day (`assignment_id` wins) and
is refused only when the picked card holds saved times for another day.
Write paths, refusal codes, reads and the per-job list
`job_trade_time_entries`:
`docs/trade-invoice-time-entries-2026-10-12.md`.

## A Trade Books Only Themselves, Through Two Doors

A plain trade writes a `job_assignments` row only for themselves, and only
through two doors, both exceptions to `_resolveAllocationAuthz`. Each books
through `createAssignment` with no text, accepted, plus a job event; being
booked passes the invoice's `booked_on_job` rule and grants the allocated
Trade App tier on that job. Never widen either to book anyone else or to
reassign.

- `self_allocate_for_invoice` (`trade_self_allocation.ts`, Marnin 11 Nov
  2026): one day not after today, event `trade_self_allocated`. The app calls
  it only after `generate_trade_invoice` refuses with `extra_job_not_allowed`,
  whose `refused_jobs` names each refused job by id and number only. Contract:
  `docs/trade-self-allocation-v1.md`.
- `self_book_job` / `self_unbook_job` (`trade_self_booking.ts`, Jan 11 Dec
  2026: "any trade can put themselves on any job"): today or up to 180 days
  ahead on any live job in their company, event `trade_self_booked` per day.
  A trade takes off only a day those events show they booked themselves, while
  it is today or ahead, not started and not invoiced; an office booking stays
  the office's to move. Contract: `docs/trade-self-booking-v1.md`.

Both, and `trade_invoice_job_modes`, must stay on
`OPS_API_PROFILE_SCOPED_JWT_ACTIONS`, or the front door 403s every plain
trade before the route runs.

## The Office Submits A Trade's Invoice Only Through The Trade's Own Path

`office_generate_trade_invoice` (Marnin, 20 Nov 2026; `office_trade_invoice.ts`)
lets a staff session, or the server key naming a staff person in
`actor_user_id`, submit a trade's invoice. It is the `generate_trade_invoice`
case run AS the named trade (`trade_user_id`, same company): the office keys
(`trade_user_id`, `actor_user_id`, `reason`) are taken off the body first, so
every rule, refusal, lock and money figure is the trade's own and the stored
rows are byte-identical to the trade's submit. Who and why go in one
append-only `trade_invoice_events` row, `office_submitted` (`20261120143000`).
Never add a second invoice builder for the office, never let it skip a trade
refusal, and never put it on a trade-facing list. The same rule lets the server
key call `change_work_order_amount` only for a named staff person
(`actor_user_id`, same company), who is then `p_actor`. Tests:
`office_trade_invoice_test.ts`, `work_order_amount_change_test.ts`.

## A Job Is Invoiced One Way, Decided By The Job

`trade_invoice_mode.ts` (Marnin, 11 Nov 2026) is the one rule: live group work
order, else per-metre trade -> work order, else patio -> group work order,
fencing -> work order, everything else hourly (vertical via `_jobVertical`,
repair family first). `my_hours` stamps `invoice_mode` /
`can_claim_commission` on every card (null plus `invoice_mode_unavailable`
when unreadable, never a guess); `trade_invoice_job_modes` answers any job in
the caller's company. It decides and refuses nothing: fencing helpers still
bill hours on fencing jobs, so never add an hourly refusal off it. Commission
is a line, not a mode: only on a job the trade created, manages, or holds the
invoice-any-job grant for (`trade_invoice_extra_job_authority.ts`; booking
never allows it, refusal `commission_not_allowed`). The saved weekly draft is
on unless `trade_details.runningInvoiceDraft` is exactly false
(`runningInvoiceDraftEnabled`, one helper). `submit_trade_invoice` is retired:
410 `use_weekly_invoice` before any read. Patio hours are refused only while
`patio_pay_group_only_v1` AND `group_work_order_v1` are on. A work-order job
with an APPROVED job work order bills its `agreed_labour_ex` (Marnin,
12 Nov 2026): the mode answer carries `work_order_agreed_ex` /
`job_work_order_id`, and `generate_trade_invoice` refuses any other
work-order amount, or a second work-order line on that job, before any write
(409 `work_order_amount_not_agreed`, `workOrderAmountRefusal`). Contract:
`docs/trade-invoice-mode-v1.md`.

## A Recurring Deduction Comes Off The Payable, Never The Gross

A trade's weekly deduction (first use: one trade's ute hire, owner 13 Oct 2026)
is a row in `trade_recurring_deductions`, never a number in code and never a
`trade_invoice_lines` row. `trade_invoice_recurring_deduction.ts` is the one
owner of which invoice carries it (only an invoice with a `week_start`, once
per trade and week, none when the amount payable is less than it or when two
active rows cover the week);
`trade_invoice_money.ts` takes it off `trade_payable` after super and GST, so
the trade is paid exactly that much less and gross, super, GST and `total_inc`
never move. Do not model one as a `final_payout_deduction` line: that sits
inside gross and shifts super and GST. A trade with no row gets no keys on any
write or read; keep it that way. A deduction due but not taken (a work-order
or no-week invoice included) is kept on `recurring_deduction_note`: the stored
`query_note` is cleared as the invoice moves on, so `presentTradeInvoice` puts
the reason back into `query_note` on every read. The stored columns ride every
invoice read through `validatePersistedTradeInvoiceMoney`, so a list read that
feeds `presentTradeInvoice` must select the four `recurring_deduction_*`
columns or it shows the undeducted figure. The Xero line is found by its
description prefix. Contract, the screen changes still owed and how the office
ends one: `docs/trade-recurring-deductions-2026-10-13.md`.

## Crew Start And Supplier Orders Share One Deposit Gate

`assertJobDepositsBeforeWork` (`ops-api/job_start_deposits.ts`) is the only
check that every paying party has accepted and paid its deposit: purpose
`start` before installation work starts, `materials` at every supplier order
SEND (`email_po`, `dispatch_order_send`, the Dispatch v2 order email,
`send-po-email`), never at a draft or a Xero push. The job card's own move to
`in_progress` (`updateJobStatus`, a hand drag or the 6am scheduled-day sweep)
is NOT a start door: Shaun, 18 Dec 2026, a booked job moves on its day whether
or not the deposit is paid, because cash jobs are never recorded. Do not put
the gate back on that move. The one way past the gate is a
recorded override in `job_deposit_gate_overrides` (`20261111110000`), granted
or revoked only by a signed-in owner or office person with a reason, never the
ops key; an unreadable override never opens the gate. Add a new start or order
door through that function, never a second rule. `send-po-email` imports it,
so a change to that file alone does not redeploy `send-po-email`. Contract:
`docs/job-deposit-gate-v1.md`.

## Paid Fencing And Patio Jobs Go To Get Review

Captain 13 Oct 2026: a paid fencing or patio job moves to `get_review` (not
`complete`), gets one review text (none when staff switched it off for the job,
`jobs.review_opt_out`), and is archived 24 hours later. "Paid" is
the strict rule in `_shared/job_paid_closeout.ts` (every linked non-void sales
invoice PAID and none DRAFT; every paying party, `job_contacts` with
`removed_at` null, `status` not `removed`, and a share that is not an explicit
0 (null counts), has a paid final, a final needing positive evidence by the
Debt tab's `invoiceKindOf` (an unlabelled invoice never is), except when the
money covers a whole-job quote value (the whole-quote total or a quote with no
run label, never one party's run share), when no party is checked; paid covers the
`job_quote_values` quote plus customer-accepted or invoiced variations; one
approved internally but never accepted is not owed). With rule 1 holding, a quote or
variations READ failure is `undecided` whatever the parties: nothing moves, texts, archives or is recorded that run;
only no sent quote or no recorded value lets rules 1 and 2 decide alone. A live
sweep that cannot read the switches archives nothing. Every read, move, text and
sweep is `ops-api/job_closeout.ts`; never re-derive "paid" elsewhere. Only
holds: status `rectification` or `jobs.is_callback`. If only the quote check
fails the card stays put with `job_closeout_state.paid_less_than_quoted`.
Builder, insurance, make-safe and repair jobs keep the old xero-sync rule
(`invoiced` -> `complete`), and so do fencing and patio while the move switch
is off. Paid covers the quote short by at most $1 (rounding). One review text
per job ever (`job_review_claims`, claimed before any send; no claim is kept
when nothing went out: an unlinked contact, a job paid more than 30 days ago,
or every send refused by a ghl-proxy guard, and such a card still archives
after 24 hours), to every paying owner, skipping any contact sent a review text
in the last 90 days from any source. Every status write uses
`update_job_status` `expected_statuses` (compare and set). A card moves on
payment only when paid within 30 days, whatever its from-status
(`stale_payment` otherwise); the `complete` backlog is never caught up or
texted, and `job_closeout_backlog_preview` only lists what a later step may
archive.

Switches (migration `20261013150000`), all off; turn on in this order:
`job_closeout_settings.get_review_move_enabled`; then `review_sender_mode`
`dry_run` (read the `review_request_dry_run` job events); then someone must
switch the old GoHighLevel review workflow OFF in GHL Automation; then
`review_sender_mode` `live` (the database switch alone decides; the env
`JOB_REVIEW_SENDING_ENABLED` is retired and ignored); last, `automation_switches.closeout`
for the `job-closeout-sweep` cron. Adding a lane to `automation_lane_enabled()`
moves the md5 four earlier migrations' guards pin: their contracts stand the old
body back up from
`supabase/tests/migration-contracts/20261013150000_job_closeout_review_archive/pre_closeout_lane_reader.sql`.
Contract: `docs/job-closeout-v1.md`; tests: `job_paid_closeout_test.ts`,
`job_closeout_test.ts`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

## Trade quote lines, late freeze, completion evidence (2026-09-08)

See `docs/trade-quote-lines-and-completion-evidence-2026-09-08.md`. Quote packs carry the quote's own rows (`quote_lines`) and writing (`quote_notes`); legacy sent quotes on active jobs freeze on first trade read; fencing job invoices require completion photos + neighbour sign-off (`trade_completion_evidence.ts`, trade actions `complete_my_job` / `waive_neighbour_signoff`).

See `docs/trade-roof-report-any-makesafe-hours-2026-09-08.md`. A trade may attach a SecureWorks letterhead roof report to any make-safe it holds a Trade App tier on (`submit_roof_report`; the three roof doors refuse tier `none` like every per-job door, pinned end-to-end in `trade_app_visibility_rules_test.ts`); the reporting checklist advances only on report-type jobs. `log_my_job_hours` puts the trade's hours on their own assignment for the job with one tap (replaces, quarter-hour, refuses `invoiced_in`).

See `docs/trade-my-money-gst-2026-09-08.md`. `my_money` gives a trade earned / paid / owed / super by month and FY; `trade_invoices.paid_at|amount_paid|xero_bill_status` are mirrored from Xero by `xero-sync/trade_bill_status.ts` (keyed on `xero_bill_id`, never on reference text). The same module records what Xero pays and every line the office added to the bill in Xero (`xero_bill_total`, `xero_adjustments_ex`, `xero_adjustment_lines`; NULL = not read, never 0); reads present them as `xero_adjustments` / `payable_after_xero` / `xero_pays`, and my_money's payable is after them. Job Profit labour is not reduced by them. `update_trade_profile` merges `trade_details`; GST default is the profile flag, never browser storage.

See `docs/makesafe-submitter-attribution-and-unlock-2026-09-08.md`. Submitting a final make-safe report cancels other trades' assignments on that attendance cycle (invoiced rows are left and flagged); `unlock_makesafe_report` reopens a submitted report until the office sends it.

## A Sent Quote's Value Has One Interpreter

`public.job_quote_values(job)` (`20260923233000_job_quote_values.sql`, context
D1) is the only reader of what a sent quote was worth; `job_commercial_read.ts`
(dossier `operationalTruth.quotes` / `.variations` / `scope`) and the invoice
read's `promised.quote_total` consume it, and later slices (texts P2, sites
S-read) must too. send-quote seals the WHOLE job's price on every revision and
`quote.sent` row, so a run document is valued by its party's own run snapshot
share (no party = the client's document) and a per-party whole quote carries no
value (the sealed total is job level only).
`pricing_json.totalIncGST` is `current_price_inc_gst`, never a quote value.
A failed quote or variation read stays unknown with the reason (null, never
an empty list); the invoice read uses the same readers so
`promised.quote_total` and `promised.variations` agree.
`quote.sent` and `scope.completed` rows are found by `entity_type='job'` +
`entity_id`, not `business_events.job_id` (the attribution ladder clears it on a
legacy insert), and only send-quote's own sources (`send-quote`,
`send-quote/send`, `send-quote/send-runs`) count. Contract and tests:
`supabase/tests/migration-contracts/20260923233000_job_quote_values/`,
`job_commercial_read_test.ts`.

## The Job Budget Is Read From The Bound Revision Only, And Never Reaches A Customer Or Trade

Ruling 17 step 1 (`20261113190000`, `docs/job-budget-v1.md`): at acceptance
`recordJobBudgetOnAcceptance` stores the accepted revision's frozen
`budget` (`budget.v1`) in `job_budgets` / `job_budget_lines` through the one
writer `record_job_budget`, with the taken options added by `budgetWithOptions`
(`_shared/job_budget/budget_v1.ts`, the one formula). Read it only from the
`bound` revision, re-hashed; never from `jobs.pricing_json`. A budget that does
not add up stores nothing and leaves one `job_budget_refused` job event (code
only, never money: trades read job events); the acceptance always stands.
`jobs.expected_costs` is untouched until step 5. The budget carries commission
and the salesperson: any read that hands pricing or scope to a customer, trade
or crew document strips it (`withoutBudget`, and `budget` is on
`TRADE_SCOPE_QUOTE_KEYS`, and every key naming commission or the salesperson
is dropped from a trade scope by `tradeScopePrivateKey`); a new such read must too, and joins the list in the
doc and `ops-api/job_budget_strip_test.ts`.
Step 3 (`20261114020000`, flag `dispatch_budget_cost_v1`, seeded off): a
Dispatch line on a budget job is costed only by `dispatch_v2_budget_cost.ts`
(linked by `job_material_lines.budget_id` + `budget_line_key`); a line over its
budget line or not in it is ordered only with a signed-in person's reason in
the append-only `dispatch_line_cost_reasons`; the order email stores
`order_cost` and its body never prints a dollar. An unreadable switch is
never off: it refuses the fill, email, send and reason (503
`budget_switch_unreadable`). Ruling 17b-1: a line is built from the sealed
order list (`order`, `order.v1`, in the revision's hashed pricing bytes, re-hashed
on read) and takes only its cost from the budget line whose key is the row id;
never build an order line from the budget's words. What does not join holds
the whole fill (409 `order_held`, a reason code per row); a revision sealed
before `order` keeps today's path; `withoutBudget` strips `order` too, and
both Trade App boundaries drop an order list at any depth (`tradeScopePrivateEntry`).
A line at its budget quantity costs the budget line's sealed cost exactly, never
the shown unit cost times the quantity; a row and its budget line in different
units or quantities hold the fill.
Contract: "Dispatch lines carry cost" in `docs/job-budget-v1.md`.
Step 5 (`20261114040000`): with `job_profit_expected_from_job_budget` on
(seeded off) `v_job_profit` reads the newest budget first (`expected_source`
`job_budget`; labour is the work order amount, plus `expected_other_ex` and
`budget_gross_profit_ex`). Commission and margin are never worked from an
assumed percentage; read the budget's gross profit.

Step 2 (`20261113230000`, `ops-api/job_commission.ts`): the commission rate is
`commission_rates` (fence 15, patio 8, of gross profit; append-only, changed
only through `set_commission_rate` by an id in
`commission_rate_settings.editor_user_ids`, never the server key), and each
stored budget copies its commission into write-once `job_commissions` by
trigger. On a job with a record, a commission line is accepted only from the
named salesperson and only up to the expected amount; triggers on
`trade_invoice_lines` and `trade_invoices` hold every write path, and
`generate_trade_invoice` pre-checks the same rule. A new write path for
commission lines needs nothing extra, but never count a draft or `ops-reject`
invoice against the amount. Contract: `docs/job-budget-v1.md`, "Commission (step 2)".

Step 4 (`20261114030000`, behind `job_labour_budget_v1`, seeded off): the
budget's `labour.pay` decides how the crew is paid. On `hourly_capped` the job
is invoiced by the hour and capped (ruling 17c) by the one work order cap
guard, `_assertWithinWorkOrderTotal`: same doors, same count, same codes (409
`work_order_total_over_agreed` naming the hourly maximum, 503
`work_order_cap_unavailable`). Its limit is `job_labour_cap_state`'s
`cap_ex_gst`: what the work order promises the crew (ruling 18 B), the
budget's `work_order_amount_ex_gst` (sealed hours times sealed rate, plus
taken crew options, plus crew lines in other lanes such as a removal) plus the
approver's raises; an unreadable maximum, work order or switch refuses, never
reads as no cap. Only `raise_job_labour_cap` lifts it, for an approver
`owner_approval_authority` names. Never add a second labour refusal (a
database guard or another code), and never let a trade's own rate raise it.

## Booking confirmation authority

Read/approval handoff, published availability freshness and ledger/outcome
composition live in `docs/sales-booking-confirmation-api.md`,
`sales_booking_confirmation.ts` and `sales_booking_visits.ts`.
Legacy combined KEEP/CUT stamps never grant either independent calendar or
exact-message approval. The server-owned availability and travel contract is
`docs/sales-booking-live-availability.md`; keep the read and owner press aligned
with its shared timing and location rules.
The owner-authored path (`owner_input` body, `sales_booking_owner_approval.ts`,
"Owner-authored approvals" in that doc) needs no engine publish: it rebuilds
the snapshot from server truth and checks the visit person's rulebook, the
lead's booking route (`docs/sales-booking-routes.md`), GHL, Outlook and this
system's open offers at the press. `STRATCO_BOOKING_RULEBOOK`
mirrors the wiki profile JSON; change both together. Hand-sent texts are
never machine-checked and never guessed.
Only `sales_booking_book` / `sales_booking_send` act on an approval
(`docs/sales-booking-executor.md`): dry run unless their switch is exactly
`true` and a captain pressed, re-checked at the press, idempotent on the
approval hash. Sender identity, current lead ownership, supported approval
profiles and migration ordering are owned by
`docs/sales-booking-confirmation-api.md` and `docs/sales-booking-executor.md`;
`sales_booking_sender.ts` is the canonical people mapping. Whose lead is ONE
function, `salesBookingLeadBelongsTo` (read list, both approvals, send
recheck): explicit GHL assignee wins, else patio Nithin and fencing by
`salesBookingLeadKind` (Stratco Marnin, normal Khairo, neither held
`owner_unclear` on Marnin's; signals owned by the confirmation doc). A
possible Stratco lead never reaches Khairo's line; the ownership read must
carry `kind`, and an unread kind refuses `opportunity_assignment_unreadable`,
never a reassignment code. A lead
booked in any scoper's GHL calendar carries `scope_appointment`
(`sales_booking_scope_appointment.ts`), which is what takes it off every
to-contact list on the screen. The GHL writer
refuses any real write that lacks that
executor's per-press claim, not just an approval
(`docs/ghl-calendar-appointment-write.md`). After GHL holds the booking the
executor writes its Outlook mirror (keyed on the GHL appointment id). One
switch (`SALES_BOOKING_BOOK_EXECUTE`) turns booking and that Outlook copy
on together. The event spans the exact GHL appointment. The suburb is the
one the booking read publishes. A mirror failure never un-books GHL, and a
retry press replays GHL from its ledger and writes Outlook at most once.
The old booking path is retired (23 Sep 2026): `book_scope`, `assign_scoper`
and `sales_booking_stamp_write` answer `Unknown action`, pinned by
`retired_booking_actions_test.ts`; do not re-add them. `approve_booking_proposal`
survives only for sale.html's dry-run preview: `commit:true` is refused
`old_booking_commit_retired` and is never forwarded to Railway. sale.html still
sends that flag after its confirm dialog; live book is `sales_booking_book`.
The Railway bearer is `AGENT_BEARER_TOKEN` or `SW_API_KEY`, never the
service-role key.
`sales_booking_read` shows what a press did from `sales_booking_executions`
(`sales_booking_execution_read.ts`); dry runs and pre-claim refusals leave
no row and so never read as booked or sent.

## GHL appointment write safety

`create_calendar_appointment` is disabled by default. Its caller, retry, notification and deployment contracts are in `docs/ghl-calendar-appointment-write.md`; the durable sending fence must never be cleared just because a provider window is empty; the only way out is the captain/service-role `release_calendar_appointment_request` (terminal `released` state, row kept, key never posts again). The server action owns the only appointment POST, while the agent-side tool lives in another repository.

## Parties On A Site Have One Writer, Keyed By Party, Never By Letter

`job_contacts` is the party table (owner, neighbours, strata, other payers on
one site job). Sites slice S-M1 (`20261002120000_job_parties_foundation.sql`)
gave it one writer pair: `upsert_job_party(job, source_party_key, fields,
actor)` and `set_job_party_ids(...)` (the only way a neighbour's GHL or Xero
id changes; `upsert_job_party` writes them on insert only). The key is the fence tool's neighbour id (`nb-1`,
`nb-<epoch ms>`), `primary` for the owner, `staff:<uuid>` for a staff-added
payer; the letter A-Z is display only, assigned once, never reused. A reused
key on an anchored party with a different identity retires the old party and
inserts `<key>#<n>` instead of rewriting a person; the same name words are
the same person, so a corrected phone or email updates in place. With no
portions the owner's share is 100 only while no neighbour is active, else
null; a neighbour's is null, never 0 or the column default 50. The owner party mirrors
`jobs` one way (AFTER UPDATE trigger `job_contacts_owner_mirror`, only once
the owner row is keyed `primary`): `jobs` owns the owner's contact, a null
never overwrites a set id (flag `owner_id_divergence`). Every call writes one
ids-only `job_party_events` receipt. The four legacy writers (scope sync,
`prepare_neighbour_quotes`, send-quote accept, invoice creation) still write
directly until S-M2 moves them; do not add a fifth. Scope payer drafts
register each sealed payer through `upsert_job_party`
(`register_scope_payer_parties`, `20261111120000`, keyed by payer id; an older
neighbour row it cannot match refuses; a blank detail is never sent, and a
payer it registered that the quote drops is soft-removed): `docs/scope-job-drafts.md`. The table is RLS-on with
no policy and revoked from anon and authenticated (the live read found both
held TRUNCATE, which RLS does not cover); view `run_summary`, which read
its names past RLS, is revoked the same way and `security_invoker`. Placement reconsideration after a
GHL link only runs while flag `job_parties_v1` is on. Contract and named-site
tests: `supabase/tests/migration-contracts/20261002120000_job_parties_foundation`.

## The Job Conversation Shows An Email Where The Ladder Put It

`getJobConversation` (ops-api) treats `inbox_events.job_id` as the old
monitor-inbox matcher's guess (context R0). An email whose `business_events`
copy sits on a job is shown by the evidence block alone, on the ladder's job.
A copy the ladder left unplaced keeps its inbox row, labelled as an unplaced
guess, only while P4's flag `context_unlinked_rules_v1` is off, missing or
unreadable; once it is on, the ladder's answer is final and the row is hidden.
Inbox rows with no copy stay, labelled, until email slice EM-R2. Copies are
found by source pointer (every live copy has one), `graph:` provider key, or
`payload.inbox_events_id` at the same instant; a failed lookup keeps rows,
marked `event_copy: 'unknown'`. Evidence rows carry `attribution_status`,
`attribution_step`, `placement_rule`. Module and tests:
`job_conversation_inbox_copy.ts`, `job_conversation_inbox_copy_test.ts`.

## A Customer Quote Link Belongs To One Party

A quote document's party is `(job_contact_id, run_label)`, null matching only
null: the client, each neighbour and a whole-job quote are different parties.
`send-quote/view` may show only that party's documents (same-party A/B options,
or a forward from an older fence-run duplicate to the party's current one), and
a retired link forwards only to the same party's current quote; never list
every live quote on the job. Accept refuses a non-current run duplicate; "all
accepted" counts current documents only and skips quote builder documents
(run label `qb:<chain>`, `_shared/quote_builder_run_label.ts`). Once any per-contact document exists,
a job-wide document (contact null AND run label null) is not a required party
for job acceptance and is not retired either; a contact-less RUN document (the
client's `(null, 'RHS')`) still is required. `/send` retires the party's earlier versions unless the caller passes
`supersede_prior: false`; `/send-runs` retires each published party's older run
duplicates. Rules and tests: `send-quote/quote_party_view.ts`,
`quote_party_view_test.ts`.

## Email Capture Sources Are Data; The Old Poller Is Pinned

The old monitor-inbox path must poll only `monitor-inbox/legacy_mailboxes.ts`,
never `monitored_mailboxes`, which belongs to the new poller. Source changes,
access, run-row naming and health are owned by
[`docs/context/email-capture.md`](docs/context/email-capture.md); the migration
contract's E22 case pins the old-path boundary. That document also owns the
deep history load (`20261007080000`, flag `email_reader_deep_v1`): its rows
carry `metadata.history_tier` deep, which AI placement never asks about and
which never moves a job's first record, and row 14 reads its reach through
`context_email_history_reach` / `_reach_jobs`, never by re-deriving it.

## A Group Post Shows No Recipients, So Our Own Is Never Internal On That Alone

Graph lists a group post (ses@, finance@, fencing@, patios@) with no To or Cc.
`_shared/evidence/outlook_mail.ts` reads who our own post went to from its
group thread (`groupThreadParty`; the reader hands each post its thread through
`withGroupThread`), else labels it `staff.email_unknown_audience` (outbound, no
counterpart, `payload.audience_basis` unknown), never `staff.email_internal`;
only recorded recipients that are all ours make our email internal. The ledger
store and the reader key on the party-roles audience, never the event type, so
an unknown audience reads as possibly external. A copy meeting the saved row
goes to `context_email_audience_resolve` (a stronger basis only), and a relabel
moves `context_captured_at` (original kept in `metadata.audience_relabel`) so
the judge reads the job again. Contract:
`20261009131000_context_group_mailbox_audience`; field contract in
[`docs/context/email-capture.md`](docs/context/email-capture.md).

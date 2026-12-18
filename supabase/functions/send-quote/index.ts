import { insertCapturedEvidence } from "../_shared/evidence/capture_guard.ts";
// ════════════════════════════════════════════════════════════
// SecureWorks — Send Quote Edge Function
//
// Sends a quote PDF to the client via email and provides
// a client-facing acceptance page.
//
// Deploy:
//   supabase functions deploy send-quote --no-verify-jwt --project-ref kevgrhcjxspbxgovpmfl
//   (CI deploys automatically on push to main via .github/workflows/deploy-edge-functions.yml)
//   (Laptop deploys must use scripts/deploy-edge.sh with SECUREWORKS_LAPTOP_DEPLOY_OVERRIDE=1)
//
// JWT flag: --no-verify-jwt (public quote-view links + internal send routes that
//   authenticate in-handler via SW_API_KEY/service key OR a Supabase user JWT;
//   the platform-level JWT gate must stay off. See edge-functions.md for history.)
//
// Endpoints:
//   POST /send - Send quote email to client
//   GET  /status?job_id=xxx - Quote status for toolbar badges
//   GET  /view?token=xxx - Client views their quote
//   POST /accept?token=xxx - Client accepts quote
//   POST /decline?token=xxx - Client declines quote
//   POST /send-invoice - Send branded deposit invoice email
//   GET  /payment-confirmed?token=xxx - "I've paid" prompt page
//   POST /payment-confirmed?token=xxx - Record payment claim + show success
//   POST /neighbour-nudge - Nudge paid neighbour to chase unpaid (GATED)
// ════════════════════════════════════════════════════════════

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createOrgConfigXeroCooldownStore, createXeroCooldownFetch, XeroCooldownError, xeroAppKey, xeroRateLimitDetails, xeroRateLimitError } from '../_shared/xero_cooldown.ts'
import { handlePublicDeliveryConfirm } from './delivery_confirm.ts'
import { handlePublicJobCloseout } from './job_closeout_public.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { verifyServiceCredential } from '../_shared/service_credential.ts'
import { XeroQuoteWriteError, xeroQuoteFailureWarning } from './xero_quote_outcome.ts'
import { canonicalJsonAndHash } from '../_shared/release_packet/canonicalize.ts'
import {
  quoteScopeRevisionIdForRelease,
  quoteSendBuildSource,
  sealedSendSource,
  startNamedScopeRevisionRead,
  type NamedScopeRevisionRead,
  type SentQuoteSourceHashes,
} from '../_shared/scope_freeze/quote_scope_revision_link.ts'
import { buildMinimalReleaseManifest } from '../_shared/release_packet/build_minimal_manifest.ts'
import {
  approvedDocumentSnapshotPrice,
  approvedQuotePdf,
  approvedQuotePdfsByLabel,
  claimUnapprovedLegacySend,
  markUnapprovedLegacySendSent,
  type OwnerPriceGate,
  ownerPriceGate,
  quotePdfBase64,
  unapprovedSendKeyForDocument,
} from '../_shared/scope_freeze/owner_price_approval.ts'
import {
  judgeSealedSend,
  linkDocumentsToSealedCopy,
  pinSealedQuotePdf,
  recordSealedSendMiss,
  sealedCopyFailed,
  sealedSendCaller,
} from '../_shared/scope_freeze/sealed_send_guard.ts'
import {
  currentQuoteForParty,
  QUOTE_PARTY_DOCUMENT_COLUMNS,
  quoteRunAcceptanceDecision,
  everyQuotePartyAccepted,
  normaliseQuoteRunLabel,
  quoteDocumentAcceptable,
  quoteDocumentRunLabel,
  quotePartyGreetingName,
  quoteAcceptanceReadFailed,
  type QuoteAcceptanceSnapshot,
  quoteViewRetryPage,
  quoteViewDecision,
  withPendingAcceptance,
  retireOtherPublishedPartyRunDocuments,
  sendRetiresPriorPartyQuotes,
} from './quote_party_view.ts'
import {
  persistTradePackOnDocuments,
  persistTradePackWriteConfirmed,
  quoteDocumentHasClientSend,
} from '../_shared/trade_quote_pack/pack_trade_quote.ts'
import {
  claimJobSendRuns,
  claimQuoteDocumentSend,
  claimQuoteDocumentSendForGroupedRuns,
  claimsForDocumentIds,
  claimsNotInDocumentIds,
  classifySendClaimLease,
  clearJobSendRunsClaim,
  documentIdsPublishedForSuccessfulSends,
  ensureQuoteGroupEmailSendKey,
  retireQuoteGroupEmailSendKey,
  mintSendRunQuoteNumber,
  persistTradePacksWhileHoldingSendClaims,
  publishQuoteDocumentSendOrRevert,
  publishQuoteDocumentsSendOrRevertWhileHolding,
  quoteSendRecipientKey,
  resendIdempotencyHeaders,
  resendResponseIsDefinitivePreSendRejection,
  resolveSendRunDocument,
  revertQuoteDocumentSendClaim,
  revertQuoteDocumentSendClaims,
  sendRunQuoteNumberFallback,
  sendRunsPrimaryClientPublicationSatisfied,
  sendRunsSendOutcome,
  supersedePriorPublishedQuoteDocuments,
  touchGroupedQuoteDocumentSendClaims,
  touchJobSendRunsClaim,
  touchQuoteDocumentSendClaim,
  type QuoteSendDocumentClaim,
  type SendRunExistingDocument,
} from '../_shared/trade_quote_pack/quote_send_publication.ts'
import type { CouncilStatus } from '../_shared/release_packet/manifest_types.ts'
import {
  buildV2Augmentation,
  emitV2SealedEvent,
  type V2AugmentationInput,
} from '../_shared/release_packet/build_v2_augmentation.ts'
import { findQuoteRun, persistSendRunRows, quoteRunDepositAmount } from './quote_run.ts'
import { depositHeldMessage, namedPartyDeposit, neighbourLetter, readAcceptedRelease, runDepositFromRelease } from './accepted_deposit.ts'
import { acceptSentenceHtml, acceptSentenceRecord, readAcceptSentence, type AcceptSentenceRead } from './accept_sentence.ts'
import { buildCouncilKickoffEmail, councilKickoffApplies, sendCouncilKickoffEmail } from './council_kickoff_email.ts'
import { setJobPriceToAcceptedQuote } from './accepted_job_price.ts'
import {
  acceptanceInvoiceRequestHeaders,
  alertAcceptanceInvoiceFailed,
  depositPaymentLine,
  heldDepositFailure,
  noDepositAmountLine,
  requestAcceptanceInvoice,
  runDepositLines,
  uncertainFailure,
  type AcceptanceInvoiceFailure,
} from './acceptance_invoice_outcome.ts'
// T7 Loop 3 — atomic cutover: when evidence_capture_v1 is ON, every
// safeBusinessEventInsert flows through recordEvidence (full envelope +
// match_status + extraction enqueue). When OFF, legacy raw insert.
import { recordEvidence } from '../_shared/evidence/record_evidence.ts'
import { isFlagOn } from '../_shared/evidence/feature_flag.ts'
import { freezeExpectedCostsOnAcceptance } from '../_shared/expected_costs/expected_costs_freeze.ts'
import { recordJobBudgetOnAcceptance } from '../_shared/job_budget/record_job_budget.ts'
import { withoutBudget } from '../_shared/job_budget/budget_v1.ts'
import { inspectSealedSesJob } from '../_shared/sealed_ses_money_fence.ts'
import { customerSiteLine } from '../_shared/customer_site_line.ts'
import {
  claimInvoiceEmailSend,
  publishInvoiceEmailSendOrRevert,
  revertInvoiceEmailSendClaim,
  touchInvoiceEmailSendClaim,
} from './invoice_email_send_claim.ts'
import { authorizeSendInvoiceAccess } from './send_invoice_access.ts'
import { sendRunsJobTypeRefusal, sendRunsRequestRefusal } from './send_runs_request.ts'
import { runsDoNotAddUpRefusal } from './runs_add_up.ts'
import { handleUploadPlans, resolveUploadPlansJob } from './upload_plans.ts'
import {
  acceptedPricing,
  chooseOptions,
  optionAcceptanceRecord,
  optionRefusalMessage,
  partyOptionDeposit,
  readQuoteOptions,
  tickedNothing,
  type OptionChoice,
  type QuoteOptionsOffer,
} from './quote_options.ts'
import { buildQuoteOptionsCard, QUOTE_OPTIONS_CSS } from './quote_options_page.ts'
import { acceptDocumentWithOptions, loadDocumentOptions, readOptionAcceptances } from './quote_options_store.ts'
import {
  decideSendQuoteAuth,
  jobOrgIdFromQuoteSendDocument,
  quoteSendMissingOrForeignRefusal,
  quoteSendTenantAccess,
  resolveSendInvoiceDelivery,
  type SendQuoteAuthUser,
} from './quote_send_auth.ts'
import { ghlEmailNoteRequest, ghlMoveStageOutcome, quoteAcceptedStageId, quoteSentGhl, revisionLabelFromSealed } from './ghl_email_note.ts'
import { pdfPagesHtml, quoteLinkStateAnswer, readSavedWebPages, savedPagesHtml, type SavedWebPages, webLook, webPageSaved, WEB_LOOK_CSS, ACCEPT_HELD_CSS, acceptHeldScript } from './web_quote.ts'
import { getClientReplyTo, getDivisionInbox, nextStepsProjectLabel, quoteEmailHeading, quoteEmailProjectWords, quoteEmailSubject, quotePhone, quotePhoneHref } from './division_routing.ts'
import {
  customer3dLink,
  customer3dPageUrl,
  customerModelEmailBlock,
  customerModelWhat,
  handleCustomerModelRequest,
  scopeRevisionHasCustomerModel,
  stampRunDocumentsRelease,
} from './customer_model.ts'
import {
  customerPageSendQuoteBase,
  customerPaymentConfirmPostUrl,
  customerPublicHost,
  customerPublicHostInvalid,
  customerSendQuoteUrl,
  customerUrl,
  customerViewerUrl,
} from '../_shared/customer_public_host.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || ''
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || ''
const GHL_API_TOKEN = Deno.env.get('GHL_API_TOKEN') || ''
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') || 'quotes@secureworksgroup.app'
const FROM_NAME = Deno.env.get('FROM_NAME') || 'SecureWorks Group'
const BASE_URL = Deno.env.get('PUBLIC_URL') || SUPABASE_URL
const QUOTE_VIEWER_BASE = Deno.env.get('QUOTE_VIEWER_URL') || 'https://secureworks-website.pages.dev/quote.html'
// The hosted customer 3D page (customer_model.ts); its origin is the only one allowed to read send-quote/model.
const CUSTOMER_3D_PAGE_URL = customer3dPageUrl(Deno.env.get('CUSTOMER_3D_PAGE_URL'))
// Customer links on our own address (_shared/customer_public_host.ts). Unset: today's addresses exactly.
const CUSTOMER_HOST = customerPublicHost(Deno.env.get('CUSTOMER_PUBLIC_HOST'))
if (customerPublicHostInvalid(Deno.env.get('CUSTOMER_PUBLIC_HOST'))) {
  console.error('[send-quote] CUSTOMER_PUBLIC_HOST is not a bare https origin; customer links keep today\'s addresses')
}
// What customer pages' own scripts call send-quote on.
const PAGE_SEND_QUOTE_BASE = customerPageSendQuoteBase(CUSTOMER_HOST)
const XERO_API_BASE = 'https://api.xero.com/api.xro/2.0'
const XERO_CLIENT_ID = Deno.env.get('XERO_CLIENT_ID') || ''
let _xeroAppKey: Promise<string> | null = null
const DEFAULT_ORG_ID = '00000000-0000-0000-0000-000000000001'
const SW_API_KEY = Deno.env.get('SW_API_KEY') || ''

// Reply-to and division copy (getClientReplyTo, getDivisionInbox): ./division_routing.ts

// ── Division phone for the invoice email only (Marnin ruling 2026-06-12): fencing 0489 267 772, others the admin
// line 0489 267 771. The quote page, its messages and the quote email read quotePhone (division_routing.ts; the
// director, 16 Nov 2026: patio 0489 267 774). ──
function getDivisionPhone(jobType: string | null | undefined): string {
  return jobType === 'fencing' ? '0489 267 772' : '0489 267 771'
}
function getDivisionPhoneHref(jobType: string | null | undefined): string {
  return 'tel:+61' + getDivisionPhone(jobType).replace(/\s+/g, '').slice(1)
}

// ── Default deposit % by job type (mirrors ops-api:14211-14213) ──
// pricing_json.deposit.percent is the authoritative source when present.
// Falls back to type-based default: fencing 50%, patio/decking 20%.
function getDepositPct(jobType: string | null | undefined, pricingJson: any): number {
  const fromData = pricingJson?.deposit?.percent
  if (typeof fromData === 'number' && fromData > 0) return fromData
  return jobType === 'fencing' ? 50 : 20
}

function getDepositTermsString(depositPct: number): string {
  const remaining = 100 - depositPct
  return `${depositPct}% deposit + ${remaining}% on completion`
}

// ── Server-side quote pricing gate ──
// Returns an error string when a quote must NOT be sent, or null when it may.
// Blocks: (1) explicit validation failure (pricing_validation_passed === false),
// (2) a non-positive quote total. Accepts string-or-object pricing_json.
// pricing_validation_passed is checked with strict === false so quotes that never
// set the flag (fence-designer, legacy quotes) are NOT blocked — only an explicit
// failed validation from the scoping tool blocks.
function quotePricingGateError(pricingJsonRaw: any): string | null {
  let pj: any = {}
  try {
    pj = typeof pricingJsonRaw === 'string' ? JSON.parse(pricingJsonRaw || '{}') : (pricingJsonRaw || {})
  } catch {
    // Unparseable pricing_json cannot be safely sent.
    return 'Quote pricing is missing or invalid. Re-open the job in the scoping tool and re-save before sending.'
  }
  if (pj.pricing_validation_passed === false) {
    return 'Quote failed pricing validation in the scoping tool and cannot be sent. Fix the flagged pricing issues, re-save, and try again.'
  }
  const total = Number(pj.totalIncGST ?? pj.total ?? pj.grandTotal ?? 0)
  if (!(total > 0)) {
    return 'Quote total is zero or missing. Set pricing on the job in the scoping tool before sending.'
  }
  return null
}

// ── Log outbound email as a note on the GHL contact (fire-and-forget) ──
// With a job id, ghl-proxy also records the note on the job (job_events ghl_note_added).
function logEmailToGHL(contactId: string | null | undefined, subject: string, recipient: string, jobId?: string | null) {
  const request = ghlEmailNoteRequest({ contactId, jobId, subject, recipient })
  if (!request) return
  fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=add_note`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': SW_API_KEY },
    body: JSON.stringify(request),
  }).then(() => {}, () => {})
}

// A sent quote: a note that names the quote and the revision, and a move to the
// trade's Quote Sent stage. Same gate as the other ghl-proxy calls (no API key,
// nothing is posted). A failure here does not unsend the email.
async function recordQuoteSentOnGhl(o: {
  contactId: string | null | undefined
  opportunityId: string | null | undefined
  jobId: string | null | undefined
  jobType: string | null | undefined
  quoteNumber: string | null | undefined
  revisionLabel: string | null | undefined
}): Promise<void> {
  if (!SW_API_KEY) return
  const plan = quoteSentGhl(o)
  const headers = { 'Content-Type': 'application/json', 'x-api-key': SW_API_KEY }
  if (plan.note) {
    try {
      const res = await fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=add_note`, {
        method: 'POST', headers, body: JSON.stringify(plan.note),
      })
      if (!res.ok) console.log('[send-quote] quote sent note was not written', res.status)
    } catch (e) {
      console.log('[send-quote] quote sent note failed', (e as Error).message)
    }
  }
  if (plan.stage) {
    try {
      const res = await fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=move_stage`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          opportunityId: plan.stage.opportunityId,
          stageId: plan.stage.stageId,
          ...(o.jobType ? { jobType: o.jobType } : {}),
        }),
      })
      if (!res.ok) console.log('[send-quote] quote sent stage was not moved', res.status)
    } catch (e) {
      console.log('[send-quote] quote sent stage failed', (e as Error).message)
    }
  }
}

// ── Base64 helper for large binary files (chunked to avoid stack overflow) ──
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 8192
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

// ── Shared email event logger — one function, one truth path ──
async function insertEmailEvent(sb: any, opts: {
  emailType: string          // 'quote' | 'invoice' | 'reminder'
  jobId: string
  recipient: string
  subject: string
  resendMessageId?: string | null
  status: 'sent' | 'failed'
  failureReason?: string
  metadata?: Record<string, any>
}) {
  try {
    const { error } = await sb.from('email_events').insert({
      email_type: opts.emailType,
      entity_type: 'job',
      entity_id: opts.jobId,
      job_id: opts.jobId,
      recipient: opts.recipient,
      sender: `${FROM_NAME} <${FROM_EMAIL}>`,
      subject: opts.subject,
      resend_message_id: opts.resendMessageId || null,
      status: opts.status,
      sent_at: opts.status === 'sent' ? new Date().toISOString() : null,
      failed_at: opts.status === 'failed' ? new Date().toISOString() : null,
      failure_reason: opts.failureReason || null,
      metadata: opts.metadata || {},
    })
    if (error) console.log(`[send-quote] email_events insert failed:`, error.message)
  } catch (e: any) {
    console.log(`[send-quote] email_events insert failed:`, e.message)
  }
}

// Cap 0 release-truth canonical-event durability (CAP0-QA-CANONICAL-EVENTS-HARDENING).
// Awaited business_events insert with structured failure logging for Tier-1 release-truth
// emits. The release moment (the awaited jobs.update + Resend send) is not rolled back on
// canonical-insert failure: the email already left, status is already 'quoted', and the legacy
// job_events row is already written. A failure here is RECOVERABLE (canonical row missing while
// the rest of the release moment is recorded), so we log a [canonical-event-fail] line and
// return without throwing so the caller's response shape stays unchanged. Per CIO ticket:
// no retry, no transactional change in this patch — Option B/C are deferred follow-ups.
//
// T7 Loop 3 — atomic cutover. When evidence_capture_v1 is OFF, the legacy
// raw insert below runs unchanged (Tier-1 release-truth path is preserved).
// When ON, recordEvidence is the canonical writer with full envelope:
//   - source_table = 'quote_revisions' (the manifest is the source of truth)
//   - source_id    = row.payload.quote_revision_id when present
//   - channel      = 'quote'
//   - direction    = 'outbound'
//   - thread_key   = correlation_id when present
// recordEvidence already enforces append-only.
async function safeBusinessEventInsert(
  sb: any,
  row: Record<string, any>,
  ctx: { handler: string; job_id: string | null }
): Promise<void> {
  // The central capture switch controls this evidence projection only.
  // When enabled, the T7 path is preferred when
  // evidence_capture_v1 is ON, and a T7 failure must not silently drop
  // the row — fall back to the legacy raw insert.
  let t7Failed = false
  try {
    const t7Enabled = await isFlagOn(sb, 'evidence_capture_v1', DEFAULT_ORG_ID)
    if (t7Enabled) {
      const sourceId = String(
        row?.payload?.quote_revision_id ??
        row?.payload?.entity_id ??
        row?.entity_id ??
        ctx.job_id ??
        crypto.randomUUID()
      )
      try {
        await recordEvidence(sb, {
          event_type: String(row?.event_type ?? 'quote.event'),
          source: ctx.handler || 'send-quote',
          channel: 'quote',
          direction: 'outbound',
          occurred_at: row?.occurred_at ?? new Date().toISOString(),
          source_table: 'quote_revisions',
          source_id: sourceId,
          job_id: ctx.job_id,
          entity_type: row?.entity_type ?? 'quote',
          entity_id: row?.entity_id ?? sourceId,
          match_method: ctx.job_id ? 'direct_job_id' : 'none',
          thread_key: row?.correlation_id ?? null,
          privacy_classification: 'staff_only',
          retention_class: '7y_audit',
          // N2 — prefer the caller-supplied body_preview (structured one-line
          // summary used by the v2 extractor's pre-filter). Falls back to the
          // legacy subject-or-uuid stub when the caller doesn't supply one.
          body_preview: typeof row?.body_preview === 'string' && row.body_preview.length > 0
            ? row.body_preview.slice(0, 500)
            : typeof row?.payload?.subject === 'string'
              ? `quote: ${row.payload.subject}`.slice(0, 500)
              : `quote ${row?.event_type ?? ''} ${ctx.job_id ?? ''}`.slice(0, 500),
          payload: row?.payload ?? {},
          metadata: row?.metadata ?? {},
        }, {
          org_id: DEFAULT_ORG_ID,
          storage_client: sb.storage,
        })
        return
      } catch (e: any) {
        // T7 helper threw. Log the failure with the canonical-event-fail
        // tag and fall through to the legacy raw insert so Tier-1
        // release-truth still has a row.
        console.error('[canonical-event-fail]', JSON.stringify({
          event_type: row?.event_type ?? null,
          handler: ctx.handler,
          job_id: ctx.job_id,
          stage: 't7_recordEvidence',
          error: e?.message ?? String(e),
        }))
        t7Failed = true
      }
    }
    // Legacy path. Runs when (a) flag OFF or (b) T7 path threw.
    const { error } = await insertCapturedEvidence(sb, row)
    if (error) {
      console.error('[canonical-event-fail]', JSON.stringify({
        event_type: row?.event_type ?? null,
        handler: ctx.handler,
        job_id: ctx.job_id,
        stage: t7Failed ? 'legacy_after_t7_fallback' : 'legacy',
        error: error.message ?? String(error),
      }))
    }
  } catch (e: any) {
    console.error('[canonical-event-fail]', JSON.stringify({
      event_type: row?.event_type ?? null,
      handler: ctx.handler,
      job_id: ctx.job_id,
      stage: 'outer',
      error: e?.message ?? String(e),
    }))
  }
}

// ── CAP0-QUOTE-REVISION-MINIMAL — Job Release Packet V1 helper ──────────────
//
// recordReleasedQuoteRevision: builds the minimal manifest, computes the hash,
// uploads canonical manifest JSON to Storage, then INSERTs the quote_revisions
// row WITH sent_at = now() in a single atomic step.
//
// Why no pre-Resend staging: an earlier design wrote a staged row
// (sent_at = NULL) BEFORE Resend so the hash anchor existed even on Resend
// failure. Codex stop-gate review (task-molbo0d5-4v6crc) flagged that this
// produces a stale-snapshot bug — a failed first attempt leaves the staged row
// keyed only on (job_id, version); a later retry with different content
// (recipient changed, pricing edited, PDF regenerated) hits ON CONFLICT, blindly
// reuses the stale row, and releases an immutable revision whose snapshot does
// NOT match the email that actually shipped. The trigger's immutability still
// held — but it was protecting the wrong content.
//
// Fix: the row is INSERTed only at the release moment, with sent_at = now()
// directly. A failed Resend produces no row at all. A retry with different
// content is free to record fresh truth. The released-row contract becomes:
// row exists ⇒ release happened. No intermediate states.
//
// Manifest upload still happens BEFORE the INSERT so manifest_url is reachable
// as soon as the row exists. If the upload fails we log and return null;
// the caller's canonical events still emit (release moment is irreversible:
// email sent, jobs.status flipped) — just without a quote_revision_id.
type RecordReleaseQuoteRevisionInput = {
  job_id: string
  // Nullable since CAP0-QUOTE-REVISION-QUICKQUOTE: Quick Quote releases pass
  // null because there's no job_documents row. Send-quote always passes the
  // doc id.
  job_document_id: string | null
  version: number
  recipient_email: string
  recipient_label: string | null
  build_kind: 'patio' | 'fence' | 'misc'
  council_status?: CouncilStatus
  neighbours_required?: boolean | null
  scope: {
    client_name: string | null
    site_address: string | null
    site_suburb: string | null
    job_type: string | null
    job_number: string | null
    runs?: Array<{
      run_label: string
      run_name: string | null
      neighbour_id: string | null
      items_count: number
    }>
  }
  pricing_json: unknown
  pdf_url: string
  released_via: 'send-quote/send' | 'send-quote/send-runs'
  org_id: string

  // ── Loop 3 / P2 V2 augmentation (optional) ──
  // When present, the helper builds the V2 envelope alongside the V1
  // minimal manifest and writes the V2 jsonb columns + internal_cost
  // columns into the same INSERT. Validator runs in mode='warn', so
  // this NEVER refuses the release. If the V2 build fails for any
  // reason (unknown adapter kind, etc.), we log [v2-augmentation-fail]
  // and INSERT V1-only — the V1 release-truth contract is preserved.
  v2_inputs?: Omit<V2AugmentationInput, 'release_id'> | null

  // JP-24 slice 1: the provenance of the sent document, the hashes of the
  // exact scope_json / pricing_json it was built from (sentQuoteSourceHashes),
  // captured by its producer before any await of the send. No caller has it
  // today (the PDF records no source hashes), so the link stores null.
  sent_source_hashes?: SentQuoteSourceHashes | null

  // JP-24 slice 1b: the one bounded read of the frozen scope revision the
  // producer named in the send body (source_scope_revision_id), started before
  // any send await (startNamedScopeRevisionRead). When present it decides the
  // link on its own: that row's id when it is this job's and was frozen at the
  // read, otherwise null. Legacy senders name none.
  source_scope_revision?: Promise<NamedScopeRevisionRead> | null
}

async function recordReleasedQuoteRevision(
  sb: any,
  input: RecordReleaseQuoteRevisionInput,
  ctx: { handler: string; job_id: string },
): Promise<string | null> {
  try {
    // 1. Build minimal manifest snapshot at release time.
    const manifest = buildMinimalReleaseManifest({
      job_id: input.job_id,
      job_document_id: input.job_document_id,
      version: input.version,
      recipient_email: input.recipient_email,
      recipient_label: input.recipient_label,
      build_kind: input.build_kind,
      council_status: input.council_status,
      neighbours_required: input.neighbours_required,
      scope: input.scope,
      pricing_json: input.pricing_json,
      pdf_url: input.pdf_url,
      released_via: input.released_via,
    })

    // 2. Canonicalize + hash (recursive deep-sort + SHA-256).
    const { canonical, hash } = await canonicalJsonAndHash(manifest)

    // 3. Manifest URL — CAP0-QUOTE-REVISION-MANIFEST-STORAGE (2026-05-01).
    //
    // The dedicated PRIVATE `release-manifests` bucket (migration
    // 20260501140000) holds canonical JSON keyed by sha256 hash. Service role
    // is the only writer; service role + future release-packet read API are
    // the only readers. The object URL returns 401 to anon/authenticated.
    //
    // The earlier failure mode (job-pdfs RLS expecting auth_org_id()) does not
    // apply: the new bucket has NO RLS policies, so the storage default
    // (deny-all to non-service roles, service-role bypass) is the entire
    // access model.
    //
    // Failure-mode policy: if upload fails (network, transient outage, etc),
    // the helper falls back to writing manifest_url = stub and logs
    // [quote-revision-upload-fail]. The row is still INSERTed because
    // manifest_canonical_text is the inline verification source — the hash is
    // verifiable without Storage. A 409 "duplicate" upload error is treated
    // as success (same hash means same content; the existing object IS our
    // content), so retries with identical input don't fall back to stub.
    const objectPath = `${hash}.json`
    const realManifestUrl = `${SUPABASE_URL}/storage/v1/object/release-manifests/${objectPath}`
    const stubManifestUrl = `supabase-internal://manifest/${hash}`
    let manifestUrl = stubManifestUrl
    try {
      const bytes = new TextEncoder().encode(canonical)
      const { error: upErr } = await sb.storage
        .from('release-manifests')
        .upload(objectPath, bytes, {
          contentType: 'application/json',
          upsert: false,
        })
      if (!upErr) {
        manifestUrl = realManifestUrl
      } else {
        const dup = (upErr as any)?.statusCode === '409'
          || /duplicate|already exists/i.test(upErr.message ?? '')
        if (dup) {
          // Same hash = same content, by sha256. The existing object IS our
          // content. Use the real URL anyway.
          manifestUrl = realManifestUrl
        } else {
          console.error('[quote-revision-upload-fail]', JSON.stringify({
            job_id: input.job_id, version: input.version, handler: ctx.handler,
            error: upErr.message ?? String(upErr),
            note: 'falling back to internal stub URL; manifest_canonical_text is the verification source',
          }))
        }
      }
    } catch (e: any) {
      console.error('[quote-revision-upload-fail]', JSON.stringify({
        job_id: input.job_id, version: input.version, handler: ctx.handler,
        error: e?.message ?? String(e),
        note: 'falling back to internal stub URL; manifest_canonical_text is the verification source',
      }))
    }

    // 4. INSERT the released row directly with sent_at = now(). Atomic; no staging.
    const totals = manifest.totals_snapshot
    const sentAtIso = new Date().toISOString()

    // ── Loop 3 / P2 V2 augmentation ──
    //
    // When v2_inputs are provided, build the V2 envelope alongside the
    // V1 minimal manifest. Validator runs in mode='warn'; this NEVER
    // refuses the release. V2 column values land in the same INSERT so
    // the row is atomic. If V2 build fails (unknown adapter, exception),
    // we log [v2-augmentation-fail] and write V1 columns only — V1
    // release-truth contract is preserved unconditionally.
    //
    // The V1 row id is generated by `gen_random_uuid()` default at INSERT
    // time. We pre-allocate a UUID here so the V2 envelope's release_id
    // matches the row id (T7 evidence-spine compatibility: release_id
    // in canonical_text == quote_revisions.id).
    const releaseId = crypto.randomUUID()

    let v2Cols: Record<string, unknown> = {}
    let v2EmitInputs: { manifest_hash: string; internal_cost_hash: string } | null = null
    if (input.v2_inputs) {
      try {
        const v2 = await buildV2Augmentation(sb, {
          ...input.v2_inputs,
          release_id: releaseId,
        })
        if (v2.ok) {
          v2Cols = {
            contacts_snapshot_json: v2.contacts_snapshot_json,
            documents_snapshot_json: v2.documents_snapshot_json,
            media_snapshot_json: v2.media_snapshot_json,
            qa_snapshot_json: v2.qa_snapshot_json,
            send_snapshot_json: v2.send_snapshot_json,
            terms_snapshot_json: v2.terms_snapshot_json,
            provenance_snapshot_json: v2.provenance_snapshot_json,
            option_label: v2.option_label,
            internal_cost_snapshot_json: v2.internal_cost_snapshot_json,
            internal_cost_canonical_text: v2.internal_cost_canonical_text,
            internal_cost_hash: v2.internal_cost_hash,
          }
          v2EmitInputs = {
            manifest_hash: v2.manifest_hash,
            internal_cost_hash: v2.internal_cost_hash,
          }
          if (v2.soft_warnings.length > 0) {
            console.log('[v2-soft-warnings]', JSON.stringify({
              job_id: input.job_id,
              version: input.version,
              handler: ctx.handler,
              warnings: v2.soft_warnings,
              hard_blockers_passed_count: v2.hard_blockers_passed.length,
              note: 'Loop 3 / P2 soft-warn mode — release proceeds; warnings logged for capture-work prioritization',
            }))
          }
        } else {
          console.error('[v2-augmentation-fail]', JSON.stringify({
            job_id: input.job_id,
            version: input.version,
            handler: ctx.handler,
            reason: v2.reason,
            note: 'V1 release-truth path proceeds; V2 columns left NULL on this row',
          }))
        }
      } catch (e: any) {
        console.error('[v2-augmentation-fail]', JSON.stringify({
          job_id: input.job_id,
          version: input.version,
          handler: ctx.handler,
          stage: 'helper_threw',
          error: e?.message ?? String(e),
          note: 'V1 release-truth path proceeds; V2 columns left NULL on this row',
        }))
      }
    }

    // JP-24 slice 1: the frozen scope revision this send came from, bound only
    // to the sent document's own provenance (never a re-read of the job, which
    // may have been saved and refrozen since the quote was built). Null
    // (unknown) without it, or on any mismatch, ambiguity or failed read; the
    // lookup never throws and never changes the send.
    const scopeRevisionId = await quoteScopeRevisionIdForRelease(
      sb,
      input.job_id,
      { named: input.source_scope_revision ?? null, sent: input.sent_source_hashes ?? null },
      { handler: ctx.handler },
    )

    const { data: inserted, error: insErr } = await sb.from('quote_revisions')
      .insert({
        id: releaseId,
        job_id: input.job_id,
        job_document_id: input.job_document_id,
        version: input.version,
        recipient_email: input.recipient_email,
        recipient_label: input.recipient_label,
        scope_snapshot_json: manifest.scope_snapshot,
        pricing_snapshot_json: manifest.pricing_snapshot,
        totals_snapshot_json: totals,
        manifest_url: manifestUrl,
        manifest_hash: hash,
        // Codex stop-gate fix: capture canonical bytes inline so the hash is
        // verifiable without external Storage. sha256(manifest_canonical_text)
        // = manifest_hash by construction. Cap 0 schema-version 1.0; column
        // is nullable for backward compat with rows written before
        // 20260430170000 migration landed.
        manifest_canonical_text: canonical,
        pdf_url: input.pdf_url,
        council_status: input.council_status ?? 'unknown',
        build_kind: input.build_kind,
        neighbours_required: input.neighbours_required ?? null,
        released_via: input.released_via,
        sent_at: sentAtIso,
        schema_version: '1.0',
        scope_revision_id: scopeRevisionId,
        ...v2Cols,
      })
      .select('id')
      .single()

    if (!insErr && inserted) {
      // V2 sealed event — append-only, T7 evidence spine consumable.
      if (v2EmitInputs) {
        await emitV2SealedEvent(sb, {
          job_id: input.job_id,
          quote_revision_id: inserted.id,
          release_id: releaseId,
          version: input.version,
          manifest_hash: v2EmitInputs.manifest_hash,
          internal_cost_hash: v2EmitInputs.internal_cost_hash,
          released_via: input.released_via,
        })
      }
      return inserted.id
    }

    // INSERT failed — almost certainly a (job_id, version) unique conflict.
    // In the new lifecycle, a row can only exist at sent_at IS NOT NULL (we
    // never stage). So a conflict means either (a) a previous release fired
    // this row — defensive log [quote-revision-duplicate-release], return the
    // existing released id so canonical events stay coherent — or (b) a stale
    // staged row from a pre-fix deploy (should not exist in this codebase's
    // history; defensive only) — log [quote-revision-stale-staged] and return
    // null so canonical events emit with quote_revision_id=null and the
    // operator notices.
    const { data: existing } = await sb.from('quote_revisions')
      .select('id, sent_at')
      .eq('job_id', input.job_id)
      .eq('version', input.version)
      .maybeSingle()
    if (existing && existing.sent_at !== null) {
      console.log('[quote-revision-duplicate-release]', JSON.stringify({
        job_id: input.job_id, version: input.version,
        handler: ctx.handler, revision_id: existing.id,
        note: 'release path fired but row already at sent_at NOT NULL — duplicate release attempt',
      }))
      return existing.id
    }
    if (existing) {
      // sent_at IS NULL — should not happen post-this-fix. The
      // controlled-immutability trigger refuses any UPDATE; the no_delete
      // trigger refuses any DELETE; so the row is stuck. DB admin must drop
      // and recreate to clean up.
      console.error('[quote-revision-stale-staged]', JSON.stringify({
        job_id: input.job_id, version: input.version,
        handler: ctx.handler, revision_id: existing.id,
        note: 'pre-existing staged row blocks new release; DB admin must clean up',
      }))
      return null
    }
    console.error('[quote-revision-record-fail]', JSON.stringify({
      job_id: input.job_id, version: input.version, handler: ctx.handler,
      stage: 'insert_and_no_existing', error: insErr?.message ?? String(insErr),
    }))
    return null
  } catch (e: any) {
    console.error('[quote-revision-record-fail]', JSON.stringify({
      job_id: input.job_id, version: input.version, handler: ctx.handler,
      stage: 'helper_threw', error: e?.message ?? String(e),
    }))
    return null
  }
}

// Test seam: the real writer, driven by send-quote/index_test.ts (JP-24 slice 1).
export const _recordReleasedQuoteRevisionForTest = recordReleasedQuoteRevision

// B1 (3 Nov 2026): the sent quote document names the released revision it was sent as
// (job_documents.quote_revision_id, the FK added in 20260501100000; nothing wrote it before). Only a
// revision released for this very document is linked: recordReleasedQuoteRevision answers an existing
// row's id on a (job_id, version) conflict, which can be another document's. A link already set is
// never moved. Never throws and never changes the send; a skipped or failed link is logged.
async function linkQuoteDocumentToRevision(
  sb: any,
  input: { document_id: string; revision_id: string },
  ctx: { handler: string; job_id: string },
): Promise<boolean> {
  const log = (tag: string, extra: Record<string, unknown>) => console.error(tag, JSON.stringify({
    job_id: ctx.job_id, handler: ctx.handler, document_id: input.document_id, revision_id: input.revision_id, ...extra,
  }))
  try {
    const { data: rev, error: readErr } = await sb.from('quote_revisions')
      .select('id, job_document_id, sent_at')
      .eq('id', input.revision_id)
      .maybeSingle()
    const reason = readErr ? 'revision_read_failed'
      : !rev ? 'revision_missing'
      : rev.sent_at == null ? 'revision_not_released'
      : rev.job_document_id !== input.document_id ? 'revision_of_another_document'
      : null
    if (reason) { log('[quote-document-revision-link-skip]', { reason }); return false }
    const { data: rows, error } = await sb.from('job_documents')
      .update({ quote_revision_id: input.revision_id })
      .eq('id', input.document_id)
      .is('quote_revision_id', null)
      .select('id')
    if (error) { log('[quote-document-revision-link-fail]', { error: error.message ?? String(error) }); return false }
    return Array.isArray(rows) && rows.length === 1
  } catch (e: any) {
    log('[quote-document-revision-link-fail]', { error: e?.message ?? String(e) })
    return false
  }
}

// Test seam for the link (B1).
export const _linkQuoteDocumentToRevisionForTest = linkQuoteDocumentToRevision

if (import.meta.main) {
serve(async (req: Request) => {
  const url = new URL(req.url)
  const path = url.pathname.split('/').pop()

  // CORS
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
  }

  // Customer 3D view: public, by the quote link's token, readable cross-site
  // only from the hosted 3D page (customer_model.ts). Before the shared
  // OPTIONS answer, which allows every origin.
  if (path === 'model') {
    return await handleCustomerModelRequest(req, createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY), CUSTOMER_3D_PAGE_URL, CUSTOMER_HOST)
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

  try {
    // Public token-scoped Client Delivery Notice & On-Site Arrival Confirmation.
    if (path === 'delivery-confirm') {
      return await handlePublicDeliveryConfirm(req, sb)
    }
    // Public token-scoped 3-Gate Client Happy Closeout & Google Review.
    if (path === 'job-closeout') {
      return await handlePublicJobCloseout(req, sb)
    }

    // ── Auth (only for send/send-invoice/send-runs — view/accept/decline are public client endpoints) ──
    // Two caller classes are accepted (mirrors ops-api staff + shared-key):
    //   api_key — the master SW_API_KEY (ops dashboard, patio tool, agents) or the
    //             service-role key, presented via x-api-key OR Authorization: Bearer.
    //             This path is office send authority and MUST stay.
    //   jwt     — a logged-in Supabase user. /send, /send-runs, and
    //             /send-invoice require an office staff role (admin / owner /
    //             ops_manager), matching OPS_API_STAFF_OPERATOR_ROLES. Trade /
    //             estimator / allocated / makesafe_open JWTs are 403 before any
    //             Resend or draft→quoted write. JWT send-invoice also refuses
    //             body-supplied client_email / payment fields.
    let sendAuthMode: 'api_key' | 'jwt' = 'api_key'
    let sendAuthUser: SendQuoteAuthUser | null = null
    if (path === 'send' || path === 'send-invoice' || path === 'send-runs' || path === 'accept-for-customer') {
      const decided = await decideSendQuoteAuth({
        req,
        sb,
        path,
        corsHeaders,
        swApiKey: Deno.env.get('SW_API_KEY'),
        // A new secret key, or the legacy key only while Supabase still accepts it.
        serviceRoleKey: (await verifyServiceCredential(req.headers))?.token ?? null,
      })
      if (decided.kind === 'reject') return decided.response
      sendAuthMode = decided.mode
      sendAuthUser = decided.user
    }

    // ── SEND QUOTE EMAIL ──
    if (path === 'send' && req.method === 'POST') {
      let xeroQuoteWarning: Record<string, unknown> | null = null
      const { document_id, client_email: providedEmail, client_name: providedName, message, cc_emails, subject: customSubject, attachment_paths, scoper_name, supersede_prior, source_scope_revision_id } = await req.json()
      // JP-24 slice 1b: read the producer-named frozen revision now, before any
      // send await, with its frozen scope and pricing (D1 fix F1). The promise
      // never rejects; it is judged below, before the email.
      const sourceScopeRevisionRead = startNamedScopeRevisionRead(sb, source_scope_revision_id, { withFrozenBlobs: true })

      if (!document_id) {
        return jsonResponse({ error: 'document_id required' }, 400, corsHeaders)
      }

      // Get document record (include job_contact for per-neighbour routing).
      // Cap 0 Job Release Packet V1: pricing_json + site_address are needed at
      // staging time for the manifest snapshot.
      const { data: doc, error: docErr } = await sb
        .from('job_documents')
        .select('*, jobs(client_name, site_suburb, site_address, type, job_number, ghl_contact_id, ghl_opportunity_id, pricing_json, org_id), job_contacts(client_name, client_email)')
        .eq('id', document_id)
        .single()

      if (docErr || !doc) {
        const refused = quoteSendMissingOrForeignRefusal(
          sendAuthMode,
          true,
          { ok: true },
          'Document not found',
        )
        return jsonResponse(refused!.body, refused!.status, corsHeaders)
      }

      {
        const tenant = quoteSendTenantAccess(
          sendAuthMode,
          sendAuthUser?.orgId,
          jobOrgIdFromQuoteSendDocument(doc),
        )
        const refused = quoteSendMissingOrForeignRefusal(
          sendAuthMode,
          false,
          tenant,
          'Document not found',
        )
        if (refused) {
          return jsonResponse(refused.body, refused.status, corsHeaders)
        }
      }

      // Resolve email: use provided, fall back to job_contact, then job-level
      const client_email = providedEmail || doc.job_contacts?.client_email
      if (!client_email) {
        return jsonResponse({ error: 'No email address found for this contact' }, 400, corsHeaders)
      }

      // ── Server-side pricing gate ──
      // The scoping tools embed pricing_validation_passed in pricing_json and the
      // patio tool's own comment promises "pricing_validation_passed === false ⇒
      // send-quote 400", but that was never enforced server-side. A quote with a
      // failed validation, or a zero/negative total, could still be sent by hitting
      // this endpoint directly or replaying a stale document. Enforce it here.
      // Strict === false so fence/legacy quotes that never set the flag (undefined)
      // are NOT blocked — only an explicit validation failure blocks.
      // D1 fix F1: a send that names sealed revision A builds the crew pack and
      // the release record from A's own frozen scope and pricing, never from
      // the live job (a save from another device after sealing changes only the
      // live job). An unprovable named revision refuses below, before any
      // email; legacy sends (no revision named) keep the live job.
      const sealedSource = sealedSendSource(await sourceScopeRevisionRead, doc.job_id)
      const sealedPricingJson = sealedSource.kind === 'sealed' ? sealedSource.pricing_json : null
      if (sealedPricingJson && doc.jobs) doc.jobs.pricing_json = sealedPricingJson

      if (sealedSource.kind !== 'refused') {
        const gateErr = quotePricingGateError(doc.jobs?.pricing_json)
        if (gateErr) return jsonResponse({ error: gateErr }, 400, corsHeaders)
      }
      // Ruling 18 K2: a fence or patio quote goes only from its sealed, newest
      // revision, as the document prepared for it. Read now, judged after the
      // claim, before any email: refused while the switch is on, recorded
      // and sent as today while it is off (sealed_send_guard.ts).
      const sealedGuard = await judgeSealedSend(sb, {
        path: 'send', job_id: doc.job_id, job_type: doc.jobs?.type, sealed: sealedSource, document: doc,
      }, { storageBaseUrl: SUPABASE_URL })
      const sealedGuardRecord = {
        job_id: doc.job_id, path: 'send' as const, document_id,
        sender_mode: sendAuthMode, sender_user_id: sendAuthUser?.id ?? null,
        // Which fields the caller sent (names only, never values): tells the
        // old fence page from the Scope Engine.
        caller: sealedSendCaller(req, Object.fromEntries(Object.entries({
          document_id, client_email: providedEmail, client_name: providedName, message, cc_emails,
          subject: customSubject, attachment_paths, scoper_name, supersede_prior, source_scope_revision_id,
        }).filter(([, v]) => v !== undefined))),
      }
      // TK-S28: the owner-approved price on the named saved revision, read now
      // and judged with the sealed revision after the claim, before any email.
      const ownerPrice = await ownerPriceGate(sb, doc.job_id, sealedSource)

      // Ruling 18 G (4): the web page is kept on the quote only when it is confirmed uploaded. The scoping tool
      // uploads it after the PDF and before this call; one that is not there is cleared, so no customer link
      // (the view redirect, the options list) points at a page that was never saved, and the customer sees this
      // function's own quote page instead.
      if (doc.html_url && !(await webPageSaved(doc.html_url))) {
        const { error: clearErr } = await sb.from('job_documents').update({ html_url: null }).eq('id', doc.id)
        if (clearErr) console.log('[send-quote] web page not saved; html_url not cleared:', clearErr.message)
        else doc.html_url = null
      }

      // Resolve name: use provided, fall back to job_contact, then job-level
      const client_name = providedName || doc.job_contacts?.client_name || doc.jobs?.client_name || 'there'

      // Build client view URL
      const viewUrl = `${customerSendQuoteUrl(CUSTOMER_HOST, BASE_URL, 'view')}?token=${doc.share_token}`

      // ── Cap 0 quote_revision precompute (Job Release Packet V1) ──
      // Per Codex stop-gate review (task-molbo0d5-4v6crc) we record the
      // quote_revisions row ONLY at the release moment (post-Resend success +
      // jobs.status flip), not pre-Resend. This precomputes the build_kind
      // that the post-flip recordReleasedQuoteRevision call will need.
      const buildKindForSend: 'patio' | 'fence' | 'misc' =
        doc.jobs?.type === 'fencing' ? 'fence' :
        doc.jobs?.type === 'patio' ? 'patio' : 'misc'

      // Send email via Resend
      const emailSubject = customSubject || quoteEmailSubject(doc.jobs?.type)
      if (!RESEND_API_KEY) {
        return jsonResponse({ error: 'Email service not configured — contact admin' }, 503, corsHeaders)
      }
      // ── Atomic in-flight claim (double-send idempotency guard) ──
      // Claim send_claimed_at + opaque send_claim_token. That is not
      // publication: quote_packs and extracts stay hidden until Resend
      // succeeds, the frozen pack write is confirmed, and we stamp
      // sent_to_client + sent_at. Concurrent callers see a claimed or
      // already-published row and return already_sent. A database claim
      // fault is an error, not already_sent. Resend failure clears the
      // owned claim so a retry can re-claim.
      const claimed = await claimQuoteDocumentSend(sb, document_id)

      if (claimed.status === 'error') {
        console.error(`[send-quote] doc ${document_id} claim failed:`, claimed.error)
        return jsonResponse({ error: 'Failed to claim quote document for send' }, 500, corsHeaders)
      }
      if (claimed.status !== 'claimed') {
        // Another call already claimed or published this document.
        console.log(`[send-quote] doc ${document_id} already sent/claimed — suppressing duplicate email`)
        // A published send with no owner price decision: move its record to
        // sent if a failure after the provider left it claimed. Never resends.
        if (ownerPrice.kind === 'legacy_unapproved' && doc.job_id && quoteDocumentHasClientSend(doc)) {
          await markUnapprovedLegacySendSent(sb, {
            send_key: unapprovedSendKeyForDocument(document_id),
            job_id: doc.job_id, path: 'send', document_id,
          })
        }
        if (sendRetiresPriorPartyQuotes(supersede_prior) && doc.job_id && quoteDocumentHasClientSend(doc)) {
          const retrySupersede = await supersedePriorPublishedQuoteDocuments(sb, {
            jobId: doc.job_id,
            currentDocumentId: doc.id,
            currentSentAt: doc.sent_at ?? null,
            jobContactId: doc.job_contact_id ?? null,
            runLabel: doc.run_label ?? null,
          })
          if (!retrySupersede.ok) {
            return jsonResponse({
              error: 'Failed to supersede prior quote documents',
              code: 'quote_supersede_failed',
            }, 500, corsHeaders)
          }
        }
        return jsonResponse({ success: true, already_sent: true, view_url: viewUrl, share_token: doc.share_token, quote_number: doc.quote_number }, 200, corsHeaders)
      }
      // Judged after the claim so a retry of an already-published document
      // still answers already_sent above. Nothing has been emailed yet.
      if (sealedSource.kind === 'refused') {
        console.log('[send-quote] sealed revision refused', JSON.stringify({
          document_id, job_id: doc.job_id, code: sealedSource.body.code, reason: sealedSource.body.reason,
        }))
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'pre_send')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse(sealedSource.body, sealedSource.status, corsHeaders)
      }
      if (sealedGuard.kind === 'miss' && sealedGuard.switch_on) {
        console.log('[send-quote] sealed send refused', JSON.stringify({
          document_id, job_id: doc.job_id, code: sealedGuard.body.code, reason: sealedGuard.reason,
        }))
        await recordSealedSendMiss(sb, sealedGuard, sealedGuardRecord)
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'pre_send')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse(sealedGuard.body, sealedGuard.status, corsHeaders)
      }
      // Switch on and passed: the customer link moves to a content-addressed
      // copy of the exact bytes the guard checked, so a PDF uploaded over the
      // document's address afterwards never reaches the customer. A copy that
      // cannot be made, or a document whose PDF address moved since the check,
      // refuses: nothing is sent.
      if (sealedGuard.kind === 'pass' && sealedGuard.switch_on && sealedGuard.verified_pdf) {
        const pinned = await pinSealedQuotePdf(sb, doc.job_id, sealedGuard.verified_pdf)
        const linked = pinned.ok &&
          await linkDocumentsToSealedCopy(sb, [document_id], pinned.url, String(doc.pdf_url))
        if (!pinned.ok || !linked) {
          const failed = sealedCopyFailed(sealedSource.kind === 'sealed' ? sealedSource.revision_id : null)
          console.log('[send-quote] sealed copy not made', JSON.stringify({ document_id, job_id: doc.job_id }))
          await recordSealedSendMiss(sb, failed, sealedGuardRecord)
          const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'pre_send')
          return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
            || jsonResponse(failed.body, failed.status, corsHeaders)
        }
        doc.pdf_url = pinned.url
      }
      if (ownerPrice.kind === 'refused') {
        console.log('[send-quote] owner price approval refused', JSON.stringify({
          document_id, job_id: doc.job_id, code: ownerPrice.body.code,
        }))
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'pre_send')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse(ownerPrice.body, ownerPrice.status, corsHeaders)
      }
      // An approved saved revision: the price the document's page shows must
      // be in the approved frozen price, and the PDF it links to must be one
      // the owner's price decision covers.
      if (ownerPrice.kind === 'approved') {
        const shownPrice = approvedDocumentSnapshotPrice(doc.data_snapshot_json, sealedPricingJson)
        const checked = shownPrice.ok && doc.pdf_url
          ? await approvedQuotePdf(ownerPrice, String(doc.pdf_url))
          : shownPrice
        if (!checked.ok) {
          console.log('[send-quote] quote PDF refused', JSON.stringify({
            document_id, job_id: doc.job_id, code: checked.body.code,
          }))
          const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'pre_send')
          return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
            || jsonResponse(checked.body, checked.status, corsHeaders)
        }
      }
      // A send with no owner price decision (switch off) is recorded before
      // the email, best effort: a record that cannot be written is logged and
      // the send goes as today.
      if (ownerPrice.kind === 'legacy_unapproved' && doc.job_id) {
        await claimUnapprovedLegacySend(sb, {
          send_key: unapprovedSendKeyForDocument(document_id),
          job_id: doc.job_id, path: 'send', document_id,
          scope_revision_id: ownerPrice.scope_revision_id,
        })
      }
      // Switch off: a send the sealed-send guard would refuse goes exactly as
      // today, recorded first (best effort, never stops it).
      if (sealedGuard.kind === 'miss' && !sealedGuard.switch_on) {
        await recordSealedSendMiss(sb, sealedGuard, sealedGuardRecord)
      }
      {
        // Customer 3D view: a third button only when the sealed revision this
        // send releases has a saved customer model (customer_model.ts).
        const model3dUrl = sealedSource.kind === 'sealed' && doc.share_token &&
            await scopeRevisionHasCustomerModel(sb, sealedSource.revision_id)
          ? customer3dLink(CUSTOMER_3D_PAGE_URL, doc.share_token, CUSTOMER_HOST, customerModelWhat(doc.jobs?.type))
          : null
        const emailHtml = buildQuoteEmail({
          clientName: client_name,
          viewUrl,
          model3dUrl,
          model3dWhat: customerModelWhat(doc.jobs?.type),
          pdfUrl: customerUrl(doc.pdf_url, CUSTOMER_HOST),
          projectType: doc.jobs?.type || 'project',
          suburb: doc.jobs?.site_suburb || '',
          customMessage: message || '',
          scoperName: scoper_name || 'The SecureWorks Team',
        })

        // Build attachments array
        const attachments: Array<{filename: string, content: string}> = []

        // PDF not attached — client views via "View Your Quote" link for tracking

        // Attach library docs
        if (attachment_paths && attachment_paths.length > 0) {
          for (const docPath of attachment_paths) {
            try {
              const libUrl = `${SUPABASE_URL}/storage/v1/object/public/library-docs/${docPath}`
              const libRes = await fetch(libUrl)
              if (libRes.ok) {
                const libBuf = await libRes.arrayBuffer()
                const libBase64 = uint8ToBase64(new Uint8Array(libBuf))
                const libFilename = docPath.split('/').pop() || docPath
                attachments.push({ filename: libFilename, content: libBase64 })
              }
            } catch (e) {
              console.log(`[send-quote] Library doc fetch failed for ${docPath} (non-blocking):`, (e as Error).message)
            }
          }
        }

        const quoteLease = await touchQuoteDocumentSendClaim(sb, document_id, claimed.token)
        const quoteLeaseOutcome = classifySendClaimLease(quoteLease)
        if (quoteLeaseOutcome === 'error') {
          console.error(
            `[send-quote] doc ${document_id} lease refresh failed:`,
            quoteLease.error?.message || String(quoteLease.error),
          )
          const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'keep_provider_key')
          return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
            || jsonResponse({ error: 'Failed to refresh quote send claim' }, 500, corsHeaders)
        }
        if (quoteLeaseOutcome === 'lost') {
          return jsonResponse({
            success: true,
            already_sent: true,
            view_url: viewUrl,
            share_token: doc.share_token,
            quote_number: doc.quote_number,
          }, 200, corsHeaders)
        }

        let emailRes: Response
        try {
          emailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${RESEND_API_KEY}`,
              'Content-Type': 'application/json',
              ...resendIdempotencyHeaders(claimed.resend_idempotency_key),
            },
            body: JSON.stringify({
              from: `${FROM_NAME} <${FROM_EMAIL}>`,
              reply_to: getClientReplyTo(doc.jobs?.type, doc.jobs?.job_number),
              to: client_email,
              subject: emailSubject,
              html: emailHtml,
              cc: [...new Set([...(cc_emails || []), getDivisionInbox(doc.jobs?.type), 'admin@secureworkswa.com.au'])],
              ...(attachments.length > 0 ? { attachments } : {}),
            }),
          })
        } catch (fetchErr) {
          // Network throw after dispatch is ambiguous — keep the first
          // Idempotency-Key so reclaim/resume cannot mint a second send.
          const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'keep_provider_key')
          console.log('[send-quote] Resend fetch threw (claim reverted, provider key kept):', (fetchErr as Error).message)
          return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
            || jsonResponse({ error: 'Email delivery failed: network error' }, 502, corsHeaders)
        }

        if (emailRes.ok) {
          const resendData = await emailRes.json()
          if (ownerPrice.kind === 'legacy_unapproved' && doc.job_id) {
            await markUnapprovedLegacySendSent(sb, {
              send_key: unapprovedSendKeyForDocument(document_id),
              job_id: doc.job_id, path: 'send', document_id,
            })
          }
          await insertEmailEvent(sb, {
            emailType: 'quote', jobId: doc.job_id, recipient: client_email,
            subject: emailSubject, resendMessageId: resendData.id,
            status: 'sent',
            metadata: { document_id: doc.id, quote_number: doc.quote_number, client_name: client_name, job_type: doc.jobs?.type, cc_emails: [...new Set([...(cc_emails || []), getDivisionInbox(doc.jobs?.type), 'admin@secureworkswa.com.au'])] },
          })
          // Log to po_communications for client email thread
          sb.from('po_communications').insert({
            job_id: doc.job_id, direction: 'outbound',
            from_email: FROM_EMAIL, to_email: client_email,
            subject: emailSubject, body_html: emailHtml,
            communication_type: 'client', sent_at: new Date().toISOString(),
            message_id: resendData.id, delivery_status: 'sent',
          }).then(() => {}, () => {})
          // The GHL note goes after the send is recorded (below), naming the job.
        } else {
          const errData = await emailRes.json().catch(() => ({}))
          console.log('[send-quote] Resend failed:', JSON.stringify(errData))
          await insertEmailEvent(sb, {
            emailType: 'quote', jobId: doc.job_id, recipient: client_email,
            subject: emailSubject, status: 'failed',
            failureReason: errData.message || `HTTP ${emailRes.status}`,
            metadata: { document_id: doc.id, client_name: client_name },
          })
          const revertMode = resendResponseIsDefinitivePreSendRejection(emailRes.status)
            ? 'pre_send'
            : 'keep_provider_key'
          const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, revertMode)
          return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
            || jsonResponse({ error: 'Email delivery failed: ' + (errData.message || `HTTP ${emailRes.status}`) }, 502, corsHeaders)
        }
      }

      // Frozen pack is part of the durable release. Persist and confirm
      // the write before publication so a published row cannot miss
      // trade_pack_json. A persist or stamp failure reverts the owned
      // claim so retry is not stranded on already_sent.
      const sentAt = new Date().toISOString()
      if (!doc.job_id) {
        console.error('Quote send pack-source job id missing', { document_id })
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'keep_provider_key')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse({ error: 'Failed to persist quote trade pack' }, 500, corsHeaders)
      }
      const { data: jobForPack, error: jobForPackErr } = await sb.from('jobs')
        .select('type, scope_json, pricing_json, client_name, client_phone, client_email, site_address, site_suburb')
        .eq('id', doc.job_id)
        .single()
      if (jobForPackErr || !jobForPack) {
        console.error('Quote send pack-source job read failed', {
          document_id,
          job_id: doc.job_id,
          error: jobForPackErr?.message,
        })
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'keep_provider_key')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse({ error: 'Failed to persist quote trade pack' }, 500, corsHeaders)
      }
      const packSource = quoteSendBuildSource(sealedSource, jobForPack)
      const persisted = await persistTradePackOnDocuments(sb, {
        documents: [{
          id: document_id,
          quote_number: doc.quote_number || null,
          sent_at: sentAt,
          claim_token: claimed.token,
        }],
        jobType: jobForPack.type || doc.jobs?.type,
        scopeJson: packSource.scope_json,
        pricingJson: packSource.pricing_json || doc.jobs?.pricing_json,
        customer: {
          name: jobForPack.client_name ?? doc.jobs?.client_name,
          phone: jobForPack.client_phone ?? doc.jobs?.client_phone,
          email: jobForPack.client_email ?? doc.jobs?.client_email,
          site_address: jobForPack.site_address ?? doc.jobs?.site_address,
          site_suburb: jobForPack.site_suburb ?? doc.jobs?.site_suburb,
        },
      })
      if (!persistTradePackWriteConfirmed(persisted, 1)) {
        const released = await revertQuoteDocumentSendClaim(sb, document_id, claimed.token, 'keep_provider_key')
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claim')
          || jsonResponse({ error: 'Failed to persist quote trade pack' }, 500, corsHeaders)
      }

      const published = await publishQuoteDocumentSendOrRevert(sb, document_id, claimed.token, new Date(sentAt))
      if (!published.published) {
        return jsonResponse({
          error: published.release_error
            ? 'Failed to release quote send claim'
            : 'Failed to record quote send publication',
        }, 500, corsHeaders)
      }

      // Update job status to quoted (release moment per ADR 2026-04-27)
      if (doc.job_id) {
        // Read job metadata for the canonical event payloads. Status here is informational
        // only — the source of truth for "did this call cause the release transition?" is
        // the UPDATE's affected-row count below, which closes the SELECT-then-UPDATE race.
        const { data: jobBefore } = await sb
          .from('jobs')
          .select('job_number, type, pricing_json, client_name')
          .eq('id', doc.job_id)
          .single()
        if (jobBefore && sealedPricingJson) jobBefore.pricing_json = sealedPricingJson

        // Conditional UPDATE returning affected rows — only this call's atomic
        // draft → quoted flip emits canonical release events. If a concurrent writer
        // already moved the job (or this is a resend), updatedRows is empty and we
        // skip the canonical emit.
        const { data: updatedRows } = await sb
          .from('jobs')
          .update({ status: 'quoted', quoted_at: new Date().toISOString() })
          .eq('id', doc.job_id)
          .eq('status', 'draft') // only if still draft
          .select('id')
        const transitioned = Array.isArray(updatedRows) && updatedRows.length > 0
        // (M4 G-B2) Hoisted so the supersession step below can read it after
        // the if(transitioned) block closes regardless of whether a release
        // transition occurred on this call.
        let releasedRevisionId: string | null = null

        // Legacy event (preserved for back-compat with daily-digest / older readers)
        await sb.from('job_events').insert({
          job_id: doc.job_id,
          event_type: 'quote_sent',
          detail_json: { document_id, sent_to: client_email },
        })

        // Every successful send records the revision it released (B1, 3 Nov 2026), a re-send on an
        // already-quoted job as much as the first: before this a re-quote kept no revision, so its
        // acceptance priced the deposit from live pricing (send_acceptance_invoice's H2 gap) and its
        // document pointed at nothing. Each quote document is its own version (ghl-proxy prepare_quote:
        // MAX(version)+1), so a re-send's row does not meet the first send's (job_id, version) key.
        const nowIso = new Date().toISOString()

        // ── Loop 3 / P2 V2 augmentation prep ──
        // Fetch the supplemental data the V2 adapter needs (full jobs row,
        // job_contacts, job_media). Best-effort — failure to fetch leaves
        // V2 columns NULL and the V1 release-truth path proceeds untouched.
        let v2Inputs: Omit<V2AugmentationInput, 'release_id'> | null = null
        try {
          const [{ data: fullJobRow }, { data: contactRows }, { data: mediaRows }] = await Promise.all([
            sb.from('jobs')
              .select('id, type, org_id, client_name, client_email, client_phone, site_address, site_suburb, site_lat, site_lng, job_number, ghl_contact_id, xero_contact_id, scope_json, pricing_json, notes, created_by')
              .eq('id', doc.job_id).maybeSingle(),
            sb.from('job_contacts')
              .select('id, contact_type, is_primary, contact_label, client_name, client_email, client_phone, assigned_runs, share_percentage')
              .eq('job_id', doc.job_id),
            sb.from('job_media')
              .select('id, type, phase, storage_url, label, taken_at, lat, lng')
              .eq('job_id', doc.job_id),
          ])
          if (fullJobRow) {
            if (sealedSource.kind === 'sealed') {
              fullJobRow.scope_json = sealedSource.scope_json
              fullJobRow.pricing_json = sealedSource.pricing_json
            }
            v2Inputs = {
              job_id: doc.job_id,
              version: doc.version || 1,
              released_via: 'send-quote/send',
              released_at: nowIso,
              released_by_user_id: fullJobRow.created_by ?? null,
              job_row: fullJobRow,
              contacts: contactRows ?? [],
              media: mediaRows ?? [],
              quote_pdf_url: doc.pdf_url || '',
              quote_pdf_size_bytes: null,
              email_subject: customSubject || quoteEmailSubject(doc.jobs?.type),
              email_custom_message: message || '',
              email_template_version: 'v1',
              scoper_name: scoper_name || 'The SecureWorks Team',
              resend_message_id: null, // Resend id is in emailRes.id but not in scope here
              primary_recipient_email: client_email,
              per_contact_pdfs: [],
              terms_valid_days: 30,
              terms_payment_terms: getDepositTermsString(getDepositPct(doc.jobs?.type, doc.jobs?.pricing_json)),
              terms_deposit_pct: getDepositPct(doc.jobs?.type, doc.jobs?.pricing_json),
              scoper_user_id: fullJobRow.created_by ?? null,
              scoper_user_name: scoper_name || null,
              scoped_at: null,
              override_operator_allowlist: [],
              pdf_sha256: '',
              email_html_sha256: '',
            }
          }
        } catch (e: any) {
          console.error('[v2-augmentation-prefetch-fail]', JSON.stringify({
            job_id: doc.job_id,
            handler: 'send-quote/send',
            error: e?.message ?? String(e),
            note: 'V2 columns left NULL; V1 release-truth path proceeds',
          }))
        }

        // Cap 0 quote_revisions: record the released row HERE, atomic with
        // the release moment. Builds manifest + uploads + INSERTs sent_at=now()
        // in one helper call. Returns the new revision id, or null if the
        // helper failed (release moment is irreversible — email sent and
        // jobs.status flipped, so canonical events still emit, just with
        // quote_revision_id=null).
        releasedRevisionId = await recordReleasedQuoteRevision(sb, {
          job_id: doc.job_id,
          job_document_id: doc.id,
          version: doc.version || 1,
          recipient_email: client_email,
          recipient_label: doc.job_contacts?.client_name || null,
          build_kind: buildKindForSend,
          scope: {
            client_name: doc.jobs?.client_name || null,
            site_address: doc.jobs?.site_address || null,
            site_suburb: doc.jobs?.site_suburb || null,
            job_type: doc.jobs?.type || null,
            job_number: doc.jobs?.job_number || null,
          },
          pricing_json: quoteSendBuildSource(sealedSource, doc.jobs).pricing_json,
          pdf_url: doc.pdf_url || '',
          released_via: 'send-quote/send',
          org_id: DEFAULT_ORG_ID,
          v2_inputs: v2Inputs,
          source_scope_revision: sourceScopeRevisionRead,
        }, { handler: 'send-quote/send', job_id: doc.job_id })

        // B1: the sent document names the revision it released (job_documents.quote_revision_id).
        if (releasedRevisionId) {
          await linkQuoteDocumentToRevision(sb, { document_id: doc.id, revision_id: releasedRevisionId }, { handler: 'send-quote/send', job_id: doc.job_id })
        }

        // B1: after the send is recorded, tell GHL the quote number and revision and move to Quote Sent.
        // ghl-proxy writes job_events ghl_note_added when the note names the job. No key: nothing is posted.
        await recordQuoteSentOnGhl({
          contactId: doc.jobs?.ghl_contact_id,
          opportunityId: doc.jobs?.ghl_opportunity_id,
          jobId: doc.job_id,
          jobType: doc.jobs?.type,
          quoteNumber: doc.quote_number,
          revisionLabel: revisionLabelFromSealed(
            sealedSource.kind === 'sealed' ? sealedSource.scope_json : null,
            sealedSource.kind === 'sealed' ? sealedSource.pricing_json : doc.jobs?.pricing_json,
          ),
        })

        // Canonical release events — only when this UPDATE actually flipped the row.
        // Awaited via safeBusinessEventInsert so transient Supabase failures are logged as
        // [canonical-event-fail] rather than silently dropped.
        if (transitioned) {
          const totalIncGST = jobBefore?.pricing_json?.totalIncGST ?? jobBefore?.pricing_json?.total ?? jobBefore?.pricing_json?.grandTotal ?? 0

          // N2 — body_preview carries a one-line structured summary so the
          // extractor pre-filter has substance to chew on. Loop-1 S1 audit
          // on the sibling card observed 20/20 quote.sent rows skipped at
          // prefilter because body_preview was the auto-generated
          // "quote quote.sent <UUID>" stub. The structured line below lets
          // the v2 extractor lift scope_spec (job_number, type, total,
          // payment terms) and access_note (address) cleanly.
          const qsBodyPreviewSend = [
            `Quote ${jobBefore?.job_number || ''} → ${doc.jobs?.client_name || ''} (${jobBefore?.type || ''})`.replace(/\s+\(\)$/, '').trim(),
            totalIncGST ? `$${Number(totalIncGST).toFixed(2)} inc GST` : '',
            doc.jobs?.site_address ? `at ${doc.jobs.site_address}` : '',
            doc.jobs?.site_suburb || '',
          ].filter(Boolean).join(' · ').slice(0, 400)
          await safeBusinessEventInsert(sb, {
            event_type: 'quote.sent',
            source: 'send-quote',
            occurred_at: nowIso,
            recorded_at: nowIso,
            entity_type: 'job',
            entity_id: doc.job_id,
            correlation_id: doc.job_id,
            job_id: doc.job_id,
            body_preview: qsBodyPreviewSend,
            payload: {
              document_id,
              quote_revision_id: releasedRevisionId,
              job_number: jobBefore?.job_number || null,
              job_type: jobBefore?.type || null,
              sent_to: client_email,
              total_inc_gst: totalIncGST,
            },
            metadata: { handler: 'send-quote/send' },
            schema_version: '1.0',
          }, { handler: 'send-quote/send', job_id: doc.job_id })

          await safeBusinessEventInsert(sb, {
            event_type: 'job.status_changed',
            source: 'send-quote',
            occurred_at: nowIso,
            recorded_at: nowIso,
            entity_type: 'job',
            entity_id: doc.job_id,
            correlation_id: doc.job_id,
            job_id: doc.job_id,
            payload: {
              entity: { id: doc.job_id, name: jobBefore?.job_number || jobBefore?.client_name || '' },
              changes: { status: { from: 'draft', to: 'quoted' } },
              financial: { amount: totalIncGST },
              related_entities: [
                { type: 'job_document', id: document_id },
                ...(releasedRevisionId ? [{ type: 'quote_revision', id: releasedRevisionId }] : []),
              ],
            },
            metadata: { reason: 'quote_sent', handler: 'send-quote/send' },
            schema_version: '1.0',
          }, { handler: 'send-quote/send', job_id: doc.job_id })
        }

        // Get full job data for GHL + Xero sync
        const { data: job } = await sb
          .from('jobs')
          .select('id, ghl_opportunity_id, xero_contact_id, job_number, client_name, site_address, site_suburb, type, pricing_json')
          .eq('id', doc.job_id)
          .single()
        // The GHL value and the Xero quote carry the price the customer was sent.
        if (job && sealedPricingJson) job.pricing_json = sealedPricingJson

        // Push monetary value to GHL opportunity (non-blocking)
        if (GHL_API_TOKEN && job?.ghl_opportunity_id) {
          try {
            const monetaryValue = job.pricing_json?.totalIncGST
            if (monetaryValue && monetaryValue > 0) {
              await fetch(`https://services.leadconnectorhq.com/opportunities/${job.ghl_opportunity_id}`, {
                method: 'PUT',
                headers: {
                  'Authorization': `Bearer ${GHL_API_TOKEN}`,
                  'Version': '2021-07-28',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ monetaryValue }),
              })
              console.log(`[send-quote] GHL monetary value set: $${monetaryValue}`)
            }
          } catch (e) {
            console.log('[send-quote] GHL monetary value push failed (non-blocking):', (e as Error).message)
          }
        }

        // ── Create Xero Quote (non-blocking) ──
        if (job?.xero_contact_id) {
          try {
            const xeroQuoteId = await createXeroQuote(sb, job, doc)
            if (xeroQuoteId) {
              await sb.from('jobs').update({ xero_quote_id: xeroQuoteId }).eq('id', job.id)
              await sb.from('job_events').insert({
                job_id: job.id,
                event_type: 'xero_quote_created',
                detail_json: { xero_quote_id: xeroQuoteId, amount: job.pricing_json?.totalIncGST },
              })
              console.log(`[send-quote] Xero Quote created: ${xeroQuoteId}`)
            }
          } catch (e) {
            // Email publication already succeeded. Preserve that success and
            // expose the deferred Xero step without encouraging a duplicate send.
            xeroQuoteWarning = xeroQuoteFailureWarning(e)
            console.log('[send-quote] Xero Quote creation failed (non-blocking):', (e as Error).message)
          }
        }

        // (M4 G-B2) Supersede prior published quote versions so old client
        // links show the branded "quote was updated" page (see /view + G-B1)
        // and stale frozen extracts leave allocated trades. On by default:
        // one /send publishes one document, so an older live document of the
        // same party is a revision. Only an explicit supersede_prior:false
        // keeps coexisting same-party option docs (sendRetiresPriorPartyQuotes).
        // Scope key = (job_id, job_contact_id, run_label); another party's
        // quote is never retired. Uses the same durable-publication predicate
        // as extract eligibility. A failed write
        // is loud (500) so a retry can finish supersession on the already_sent
        // path instead of leaving stale extracts current.
        if (sendRetiresPriorPartyQuotes(supersede_prior)) {
          const superseded = await supersedePriorPublishedQuoteDocuments(sb, {
            jobId: doc.job_id,
            currentDocumentId: doc.id,
            currentSentAt: sentAt,
            jobContactId: doc.job_contact_id ?? null,
            runLabel: doc.run_label ?? null,
            supersededByRevisionId: releasedRevisionId ?? null,
          })
          if (!superseded.ok) {
            return jsonResponse({
              error: 'Failed to supersede prior quote documents',
              code: 'quote_supersede_failed',
            }, 500, corsHeaders)
          }
          if (superseded.supersededIds.length) {
            console.log(`[send-quote] G-B2 superseded ${superseded.supersededIds.length} prior sent quote(s) for job ${doc.job_id}`)
          }
        }
      }

      return jsonResponse({ success: true, view_url: viewUrl, share_token: doc.share_token, quote_number: doc.quote_number, ...(xeroQuoteWarning ? { xero_quote_warning: xeroQuoteWarning } : {}) }, 200, corsHeaders)
    }

    // ── QUOTE STATUS (for toolbar badges) ──
    if (path === 'status' && req.method === 'GET') {
      const jobId = url.searchParams.get('job_id')
      if (!jobId) return jsonResponse({ error: 'job_id required' }, 400, corsHeaders)

      const { data: docs } = await sb
        .from('job_documents')
        .select('id, quote_number, sent_at, viewed_at, accepted_at, declined_at, share_token')
        .eq('job_id', jobId)
        .eq('type', 'quote')
        .order('created_at', { ascending: false })
        .limit(5)

      if (!docs || docs.length === 0) {
        return jsonResponse({ status: null }, 200, corsHeaders)
      }

      const latest = docs[0]
      let status = 'draft'
      if (latest.accepted_at) status = 'accepted'
      else if (latest.declined_at) status = 'declined'
      else if (latest.viewed_at) status = 'viewed'
      else if (latest.sent_at) status = 'sent'

      // Ruling 14 read-back: the options taken on an accepted quote whose
      // revision offered any. Absent: no options on that quote. A failed read is
      // said, never shown as "no options".
      let optionReadBack: Record<string, unknown> = {}
      if (latest.accepted_at) {
        const records = await readOptionAcceptances(sb, [latest.id])
        if (records === null) optionReadBack = { accepted_options_unreadable: true }
        else {
          const row = records.get(latest.id)
          if (row) optionReadBack = { accepted_option_ids: row.taken_option_ids || [] }
        }
      }

      let scopeRevisionId: string | null = null
      try {
        const { data: revRow } = await sb
          .from('quote_revisions')
          .select('scope_revision_id')
          .eq('job_document_id', latest.id)
          .not('scope_revision_id', 'is', null)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (revRow && typeof revRow.scope_revision_id === 'string') {
          scopeRevisionId = revRow.scope_revision_id
        }
      } catch (_e) { /* graceful fallback if quote_revisions unavailable */ }

      return jsonResponse({
        ...optionReadBack,
        status,
        quote_number: latest.quote_number,
        scope_revision_id: scopeRevisionId,
        sent_at: latest.sent_at,
        viewed_at: latest.viewed_at,
        accepted_at: latest.accepted_at,
        declined_at: latest.declined_at,
        total_quotes: docs.length,
      }, 200, corsHeaders)
    }

    // ── CLIENT VIEWS QUOTE ──
    if (path === 'view' && req.method === 'GET') {
      const token = url.searchParams.get('token')
      // The saved web page's state read (web_quote.ts quoteLinkStateAnswer): before any view is counted, a read only.
      if (url.searchParams.get('state') === '1') {
        const answer = await quoteLinkStateAnswer(token, (t) => sb.from('job_documents')
          .select('accepted_at, declined_at, superseded_at')
          .eq('share_token', t)
          .eq('sent_to_client', true)
          .eq('type', 'quote')
          .maybeSingle())
        return jsonResponse(answer.body, answer.status, { ...corsHeaders, 'Cache-Control': 'no-store' })
      }
      if (!token) return await htmlResponse(errorPage('Invalid link'))

      // Try job_documents first
      let { data: doc, error } = await sb
        .from('job_documents')
        .select('*, jobs(client_name, site_suburb, type, status), job_contacts(client_name)')
        .eq('share_token', token)
        .eq('sent_to_client', true)
        .is('superseded_at', null)
        .single()

      if (error && error.code !== 'PGRST116') {
        console.error('[send-quote/view] quote read failed:', error.message || String(error))
        return await htmlResponse(quoteViewRetryPage())
      }

      // Fallback: check job_variations table for variation acceptance links
      if (error || !doc) {
        const { data: variation } = await sb
          .from('job_variations')
          .select('*, jobs(client_name, site_suburb, type, status, job_number)')
          .eq('share_token', token)
          .single()

        if (variation) {
          // Render variation-specific client page
          return await htmlResponse(buildVariationPage(variation, token))
        }

        // (M4 G-B1) If the token points at a SUPERSEDED quote (client kept an old link
        // after a revision was sent), show a friendly "this quote was updated" page that
        // links to the current live quote — never a dead end, never a stale price.
        const { data: supDoc, error: supDocError } = await sb
          .from('job_documents')
          .select('id, job_id, superseded_at, job_contact_id, run_label, jobs(client_name, type), job_contacts(client_name)')
          .eq('share_token', token)
          .eq('sent_to_client', true)
          .not('superseded_at', 'is', null)
          .maybeSingle()
        if (supDocError) {
          console.error('[send-quote/view] retired quote read failed:', supDocError.message || String(supDocError))
          return await htmlResponse(quoteViewRetryPage())
        }
        if (supDoc && supDoc.superseded_at) {
          // Forward only to the SAME party's current quote (same job_contact_id
          // and run_label). Never to another party's document: a neighbour's
          // retired link must not open the client's quote.
          let liveQuery = sb
            .from('job_documents')
            .select(`${QUOTE_PARTY_DOCUMENT_COLUMNS}, share_token`)
            .eq('job_id', supDoc.job_id)
            .eq('type', 'quote')
            .eq('sent_to_client', true)
            .is('superseded_at', null)
          liveQuery = supDoc.job_contact_id
            ? liveQuery.eq('job_contact_id', supDoc.job_contact_id)
            : liveQuery.is('job_contact_id', null)
          liveQuery = supDoc.run_label
            ? liveQuery.eq('run_label', supDoc.run_label)
            : liveQuery.is('run_label', null)
          const { data: liveDocs, error: liveDocsError } = await liveQuery
          if (liveDocsError) {
            console.error('[send-quote/view] current quote read failed:', liveDocsError.message || String(liveDocsError))
            return await htmlResponse(quoteViewRetryPage())
          }
          const liveDoc = currentQuoteForParty(liveDocs || [], supDoc)
          const currentUrl = liveDoc?.share_token ? `${currentQuoteViewBase(url)}?token=${liveDoc.share_token}` : null
          return await htmlResponse(supersededQuotePage(quotePartyGreetingName(supDoc as any), currentUrl))
        }

        return await htmlResponse(errorPage('Quote not found or link has expired'))
      }

      // Track views (first view sets viewed_at)
      if (!doc.viewed_at) {
        await sb.from('job_documents')
          .update({ viewed_at: new Date().toISOString() })
          .eq('id', doc.id)
      }

      const sourceRunLabel = quoteDocumentRunLabel(doc)

      // Same-party siblings only. A link belongs to one party (job_contact_id,
      // run_label): it may show that party's A/B options, or forward an older
      // run duplicate to the party's current document, but never another
      // party's document or Accept button (quote_party_view.ts).
      if (doc.job_id) {
        let siblingQuery = sb.from('job_documents')
          .select(`${QUOTE_PARTY_DOCUMENT_COLUMNS}, quote_number, pdf_url, html_url, share_token`)
          .eq('job_id', doc.job_id)
          .eq('type', 'quote')
          .eq('sent_to_client', true)
          .is('superseded_at', null)
          .neq('id', doc.id)
        siblingQuery = doc.job_contact_id
          ? siblingQuery.eq('job_contact_id', doc.job_contact_id)
          : siblingQuery.is('job_contact_id', null)
        siblingQuery = doc.run_label
          ? siblingQuery.eq('run_label', doc.run_label)
          : siblingQuery.is('run_label', null)
        const { data: siblings, error: siblingsError } = await siblingQuery.order('created_at')
        if (siblingsError) {
          console.error('[send-quote/view] sibling quote read failed:', siblingsError.message || String(siblingsError))
          return await htmlResponse(quoteViewRetryPage())
        }

        const viewDecision = quoteViewDecision(doc, siblings || [])
        if (viewDecision.kind === 'forward') {
          const currentUrl = viewDecision.current.share_token
            ? `${currentQuoteViewBase(url)}?token=${viewDecision.current.share_token}`
            : null
          return await htmlResponse(supersededQuotePage(quotePartyGreetingName(doc as any), currentUrl))
        }
        if (viewDecision.kind === 'options') {
          // Same-party options only — show option picker page
          return await htmlResponse(buildMultiOptionPage(viewDecision.documents, doc.jobs, token))
        }
      }

      // Log view event (fire-and-forget — for phantom buyer detection)
      if (doc.job_id) {
        sb.from('job_events').insert({
          job_id: doc.job_id,
          event_type: 'quote_viewed',
          detail_json: { document_id: doc.id },
        }).then(() => {}, () => {})

        // Also log to email_events for view counting (non-blocking)
        sb.from('email_events').insert({
          job_id: doc.job_id,
          email_type: 'quote',
          comms_trigger: 'quote_viewed',
          recipient: 'client',
          subject: 'Quote viewed',
        }).then(() => {}, () => {})
      }

      // Per-run fencing quote page (multi-neighbour)
      if (sourceRunLabel !== null && doc.jobs?.type === 'fencing') {
        // Load full job data for pricing_json
        const { data: fullJob } = await sb.from('jobs')
          .select('*, job_contacts(*)')
          .eq('id', doc.job_id)
          .single()

        // Ruling 17: the customer's page never carries the staff-only budget.
        if (fullJob) fullJob.pricing_json = withoutBudget(fullJob.pricing_json)
        if (fullJob?.pricing_json?.runs) {
          const pj = typeof fullJob.pricing_json === 'string' ? JSON.parse(fullJob.pricing_json) : fullJob.pricing_json
          const run = findQuoteRun(pj, sourceRunLabel)
          if (run) {
            // Determine viewer type: client or neighbour (based on job_contact_id)
            const isNeighbour = doc.job_contact_id && fullJob.job_contacts?.some(
              (c: any) => c.id === doc.job_contact_id && !c.is_primary
            )
            // Ruling 11 item 8: the run's sealed sentence beside Accept Quote.
            const runAcceptWords = !doc.accepted_at && !doc.declined_at
              ? await readAcceptSentence(sb, { id: doc.id, run_label: doc.run_label ?? sourceRunLabel, job_contact_id: doc.job_contact_id ?? null })
              : null
            return await htmlResponse(buildRunQuotePage(doc, token, run, fullJob, isNeighbour ? 'neighbour' : 'client', runAcceptWords))
          }
        }
      }

      // ── HERO RENDER LOOKUP (B1 brochure viewer) ──
      // Look up the latest scope_revision for this job and pick the best render artifact.
      let heroUrl: string | null = null
      if (doc.job_id) {
        try {
          const { data: latestRevision } = await sb
            .from('scope_revisions')
            .select('id')
            .eq('job_id', doc.job_id)
            .order('created_at', { ascending: false })
            .limit(1)
            .single()

          if (latestRevision?.id) {
            const jobType = doc.jobs?.type || ''
            // Prefer render_hero for patio; for fencing prefer render_profile/render_site_plan
            const preferredTypes = jobType === 'fencing'
              ? ['render_profile', 'render_site_plan', 'render_hero', 'render_front', 'render_side']
              : ['render_hero', 'render_front', 'render_side', 'render_profile', 'render_site_plan']

            const { data: artifacts } = await sb
              .from('scope_artifacts')
              .select('id, artifact_type, storage_path')
              .eq('scope_revision_id', latestRevision.id)

            if (artifacts && artifacts.length > 0) {
              let best: { storage_path: string } | null = null
              for (const preferred of preferredTypes) {
                const found = artifacts.find((a: any) => a.artifact_type === preferred)
                if (found) { best = found; break }
              }
              if (!best) best = artifacts[0]

              if (best?.storage_path) {
                const { data: signed } = await sb.storage
                  .from('scope-artifacts')
                  .createSignedUrl(best.storage_path, 3600)
                if (signed?.signedUrl) heroUrl = signed.signedUrl
              }
            }
          }
        } catch {
          // Non-blocking: hero is optional, fall through with null
        }
      }

      // ── RULING 14: options the customer can tick ──
      // Read from the released revision of this document. A quote with options
      // is always shown on this page (never the HTML viewer redirect below),
      // because the tick boxes and the live total live here.
      let viewOptions: QuoteOptionsOffer | null = null
      if (!doc.accepted_at && !doc.declined_at) {
        const loaded = await loadDocumentOptions(sb, doc, sourceRunLabel)
        if (loaded.kind === 'unreadable') return await htmlResponse(quoteViewRetryPage())
        // The client's whole quote offers them on a shared fence too (the tool's
        // party figures); a neighbour's document never does.
        if (loaded.kind === 'offer' && !loaded.neighbour) viewOptions = loaded.offer
      }

      // ── HTML REDIRECT (Slice 3) ──
      // Single-option docs with an html_url → redirect the client directly to the
      // interactive HTML quote. Docs with html_url NULL fall through to buildClientPage
      // (zero regression). Multi-option and per-run fencing paths have already returned
      // above, so this only fires for the single-doc case.
      if (doc.html_url && !viewOptions) {
        // html_url is uploaded best-effort by the client-side scoping tool and can be
        // absent on a significant portion of sent quotes. Verify the object exists before
        // redirecting; if missing, timed-out, or errored, fall through to the reliable
        // server-render so the client never lands on a blank 404 viewer page.
        if (await webPageSaved(doc.html_url)) {
          return Response.redirect(customerViewerUrl(QUOTE_VIEWER_BASE, doc.html_url, CUSTOMER_HOST), 302)
        }
        // Object missing — fall through to the reliable server-rendered client page below
      }

      // Ruling 11 item 8: the sealed "You are accepting: ..." sentence beside
      // Accept Quote. No sealed sentence (every older quote): the page is as before.
      const acceptWords = !doc.accepted_at && !doc.declined_at
        ? await readAcceptSentence(sb, { id: doc.id, run_label: doc.run_label ?? sourceRunLabel, job_contact_id: doc.job_contact_id ?? null })
        : null
      // Ruling 19 addendum A (3a): a quote with options shows its saved web page's own printed pages inline, read
      // from this project's job-pdfs storage (4 s). Not there, slow or unsafe: the PDF's pages drawn as pictures (3b).
      const savedPages = viewOptions && doc.html_url ? await readSavedWebPages(doc.html_url, SUPABASE_URL) : null
      return await htmlResponse(buildClientPage(doc, token, heroUrl, viewOptions, acceptWords, savedPages))
    }

    // ── VARIATION ACCEPT/DECLINE ──
    if ((path === 'accept' || path === 'decline') && req.method === 'POST' && url.searchParams.get('type') === 'variation') {
      const token = url.searchParams.get('token')
      if (!token) return jsonResponse({ error: 'Token required' }, 400, corsHeaders)

      const { data: variation, error: vErr } = await sb
        .from('job_variations')
        .select('*')
        .eq('share_token', token)
        .single()

      if (vErr || !variation) return jsonResponse({ error: 'Variation not found' }, 404, corsHeaders)

      if (path === 'accept') {
        await sb.from('job_variations').update({ status: 'accepted', accepted_at: new Date().toISOString() }).eq('id', variation.id)
        if (variation.job_id) {
          await insertCapturedEvidence(sb, {
            event_type: 'variation.accepted',
            entity_type: 'job',
            entity_id: variation.job_id,
            detail_json: { variation_id: variation.id, variation_number: variation.variation_number, amount: variation.amount },
          }).then(() => {}, () => {})
        }
        return jsonResponse({ success: true, message: 'Variation accepted' }, 200, corsHeaders)
      } else {
        const body = await req.json().catch(() => ({}))
        await sb.from('job_variations').update({ status: 'declined', declined_at: new Date().toISOString() }).eq('id', variation.id)
        if (variation.job_id) {
          await insertCapturedEvidence(sb, {
            event_type: 'variation.declined',
            entity_type: 'job',
            entity_id: variation.job_id,
            detail_json: { variation_id: variation.id, reason: body.reason || '' },
          }).then(() => {}, () => {})
        }
        return jsonResponse({ success: true, message: 'Variation declined' }, 200, corsHeaders)
      }
    }

    // ── CLIENT ACCEPTS QUOTE (and, ruling 14, office phone acceptance) ──
    // POST /accept?token= is the customer's link. POST /accept-for-customer is the
    // office accepting for a customer on the phone: a signed-in office person
    // (decideSendQuoteAuth, office roles, same tenant rule as /send) names the
    // sent document and ticks the same option boxes. Both run the one acceptance
    // below; only the reply differs (the office gets JSON, the customer a page).
    const staffAccept = path === 'accept-for-customer' && req.method === 'POST'
    if ((path === 'accept' && req.method === 'POST') || staffAccept) {
      const acceptBody = await req.json().catch(() => ({})) as Record<string, unknown> | null
      const tickedOptionIds = acceptBody && typeof acceptBody === 'object' && !Array.isArray(acceptBody)
        ? acceptBody.option_ids
        : undefined
      const acceptVia: 'public_link' | 'staff_phone' = staffAccept ? 'staff_phone' : 'public_link'
      const staffUserId: string | null = staffAccept ? (sendAuthUser?.id ?? null) : null
      const acceptHtmlHeaders = { ...corsHeaders, 'Content-Type': 'text/html' }
      const refuseAccept = (message: string, status = 200, code = 'acceptance_refused') =>
        staffAccept
          ? jsonResponse({ error: message, code }, status === 200 ? 409 : status, corsHeaders)
          : new Response(errorPage(message), { status, headers: acceptHtmlHeaders })
      // The acceptance_read_failed code means nothing was written: every caller of
      // retryAccept is a failed read before the first write of this route
      // (accept_retry_code_test.ts pins each one), so a phone caller may try
      // again. Never return it once the acceptance has been asked for.
      const retryAccept = () =>
        staffAccept
          ? jsonResponse({ error: 'The quote could not be read just now. Nothing was saved; try again.', code: 'acceptance_read_failed' }, 503, corsHeaders)
          : new Response(quoteViewRetryPage(), { status: 503, headers: acceptHtmlHeaders })
      // After the acceptance call: an error, a throw or an unreadable answer
      // may follow a saved acceptance (a lost reply), so it is not known. The
      // customer's page is unchanged (a retry of a saved acceptance reads
      // Already accepted); a phone caller must check the quote before again.
      const unknownAccept = () =>
        staffAccept
          ? jsonResponse({ error: 'It is not known whether this acceptance was saved. Check the quote before trying again.', code: 'acceptance_outcome_unknown' }, 503, corsHeaders)
          : new Response(quoteViewRetryPage(), { status: 503, headers: acceptHtmlHeaders })

      let token: string | null = null
      let doc: any = null
      if (staffAccept) {
        if (sendAuthMode !== 'jwt' || !sendAuthUser?.id) {
          return jsonResponse({ error: 'Phone acceptance needs a signed-in office person', code: 'identified_staff_required' }, 403, corsHeaders)
        }
        const documentId = acceptBody?.document_id
        if (typeof documentId !== 'string' || !documentId) {
          return jsonResponse({ error: 'document_id required' }, 400, corsHeaders)
        }
        const { data: staffDoc, error: staffDocError } = await sb
          .from('job_documents')
          .select('*, job_contacts(id, contact_label, client_name, share_percentage, quote_value_ex_gst, source_party_key), jobs(org_id)')
          .eq('id', documentId)
          .eq('type', 'quote')
          .eq('sent_to_client', true)
          .maybeSingle()
        if (staffDocError) return retryAccept()
        const refused = quoteSendMissingOrForeignRefusal(
          sendAuthMode,
          !staffDoc,
          staffDoc ? quoteSendTenantAccess(sendAuthMode, sendAuthUser?.orgId, staffDoc?.jobs?.org_id) : { ok: true },
          'Document not found',
        )
        if (refused) return jsonResponse(refused.body, refused.status, corsHeaders)
        doc = staffDoc
        token = staffDoc.share_token || null
      } else {
        token = url.searchParams.get('token')
        if (!token) return jsonResponse({ error: 'Token required' }, 400, corsHeaders)

        const { data: linkDoc, error } = await sb
          .from('job_documents')
          .select('*, job_contacts(id, contact_label, client_name, share_percentage, quote_value_ex_gst, source_party_key)')
          .eq('share_token', token)
          .eq('sent_to_client', true)
          .single()

        if (error || !linkDoc) return jsonResponse({ error: 'Quote not found' }, 404, corsHeaders)
        doc = linkDoc
      }

      const sourceRunLabel = quoteDocumentRunLabel(doc)

      if (doc.accepted_at) return jsonResponse({ error: 'Already accepted' }, 400, corsHeaders)
      if (doc.declined_at) return jsonResponse({ error: 'Already declined' }, 400, corsHeaders)

      // ── FAIL-CLOSED MULTI-ACCEPT GUARD (money-path) ──
      // Multi-option jobs send one quote doc per option for the SAME recipient
      // (same job_id + job_contact_id). Without this guard a client could accept
      // more than one option and trigger more than one deposit invoice. Runs
      // BEFORE we mark accepted_at / create any invoice, so it is truly fail-closed.
      // Scoped to whole-quote options only (run_label IS NULL): per-run fencing
      // acceptances have their own state machine below and must not be blocked.
      if (doc.superseded_at) {
        return refuseAccept('This option is no longer available — another option was already accepted.', 200)
      }
      if (doc.job_id && sourceRunLabel !== null) {
        // A fence-run link is acceptable only when it is its party's CURRENT
        // document (same job_contact_id + run_label). Older duplicate run links
        // for the same person must not accept again or mint a second deposit.
        let partyQuery = sb.from('job_documents')
          .select(QUOTE_PARTY_DOCUMENT_COLUMNS)
          .eq('job_id', doc.job_id)
          .eq('type', 'quote')
          .eq('sent_to_client', true)
          .is('superseded_at', null)
        partyQuery = doc.run_label == null
          ? partyQuery.is('run_label', null)
          : partyQuery.eq('run_label', doc.run_label)
        partyQuery = doc.job_contact_id
          ? partyQuery.eq('job_contact_id', doc.job_contact_id)
          : partyQuery.is('job_contact_id', null)
        const { data: partyDocs, error: partyErr } = await partyQuery
        if (partyErr) {
          console.error('[accept] party current-document read failed:', partyErr.message)
          return refuseAccept('We could not confirm this quote right now. Please try again shortly.', 503)
        }
        if (!quoteDocumentAcceptable(doc, partyDocs || [])) {
          return refuseAccept('This quote link is no longer current. Please open the latest quote we sent you.', 200)
        }
      }
      if (doc.job_id && sourceRunLabel === null) {
        // Sibling options for the SAME recipient: match job_contact_id null-to-null
        // so we never read another contact's / neighbour's options.
        let siblingQuery = sb.from('job_documents')
          .select(QUOTE_PARTY_DOCUMENT_COLUMNS)
          .eq('job_id', doc.job_id)
          .eq('type', 'quote')
          .is('run_label', null)
          .neq('id', doc.id)
          .not('accepted_at', 'is', null)
          .is('superseded_at', null)
        siblingQuery = doc.job_contact_id
          ? siblingQuery.eq('job_contact_id', doc.job_contact_id)
          : siblingQuery.is('job_contact_id', null)
        const { data: acceptedSiblings, error: acceptedSiblingsError } = await siblingQuery
        if (acceptedSiblingsError) {
          return retryAccept()
        }
        if (!quoteDocumentAcceptable(doc, acceptedSiblings || [])) {
          return refuseAccept('This option is no longer available — another option was already accepted.', 200)
        }
      }

      // ── RULING 14: the options the customer ticked ──
      // Read from the RELEASED revision of this document (the pricing that was
      // sent), never the live job. A quote with no options is today's acceptance:
      // optionPlan stays null and nothing below changes. Every refusal here is
      // before any write, so the customer can correct the ticks and try again.
      let optionPlan: {
        offer: QuoteOptionsOffer
        pricing: Record<string, unknown>
        revisionId: string
        shared: boolean
        choice: Extract<OptionChoice, { ok: true }>
      } | null = null
      let optionsUnreadable: string | null = null
      {
        const loaded = await loadDocumentOptions(sb, doc, sourceRunLabel)
        if (loaded.kind === 'unreadable') return retryAccept()
        if (loaded.kind === 'offer') {
          // Options are the client's alone (contract section 6): a shared
          // fence's client takes them on their whole quote, with the tool's
          // party figures; a neighbour's document offers none.
          // A neighbour accepts their quote plainly: no option record is written
          // for them, so the job's one option record is the client's.
          if (loaded.neighbour) {
            if (!tickedNothing(tickedOptionIds)) {
              return refuseAccept(optionRefusalMessage('options_on_neighbour_quote'), 200, 'options_on_neighbour_quote')
            }
          } else {
            const choice = chooseOptions(loaded.offer, tickedOptionIds)
            if (!choice.ok) return refuseAccept(optionRefusalMessage(choice.reason), 200, choice.reason)
            optionPlan = { offer: loaded.offer, pricing: loaded.pricing, revisionId: loaded.revisionId, shared: loaded.shared, choice }
          }
        } else if (!tickedNothing(tickedOptionIds)) {
          const code = loaded.kind === 'invalid' ? loaded.reason : 'options_not_offered'
          return refuseAccept(optionRefusalMessage(code), 200, code)
        } else if (loaded.kind === 'invalid') {
          // The offer cannot be checked, so nothing can be ticked: the base price
          // is accepted (it never includes options) and the office is told below.
          optionsUnreadable = loaded.reason
          console.error('[accept] quote options unreadable; base price accepted:', JSON.stringify({ document_id: doc.id, reason: loaded.reason }))
        }
      }

      const acceptedAt = new Date().toISOString()

      // Read everything the status and deposit decision needs BEFORE writing
      // the acceptance (quoteAcceptanceReadFailed). A failed read writes
      // nothing, so the customer's retry can still complete the acceptance.
      let acceptanceSnapshot: QuoteAcceptanceSnapshot | null = null
      if (doc.job_id) {
        const [acceptancesRead, documentsRead, runItemsRead] = await Promise.all([
          sb.from('run_acceptances')
            .select('job_document_id, job_contact_id, run_label, status, accepted_at')
            .eq('job_id', doc.job_id),
          sb.from('job_documents')
            .select(QUOTE_PARTY_DOCUMENT_COLUMNS)
            .eq('job_id', doc.job_id)
            .eq('type', 'quote'),
          sourceRunLabel !== null
            ? sb.from('run_line_items')
              .select('job_contact_id')
              .eq('job_id', doc.job_id)
              .eq('run_label', sourceRunLabel)
              .limit(1)
            : Promise.resolve({ data: [], error: null }),
        ])
        if (quoteAcceptanceReadFailed([acceptancesRead, documentsRead, runItemsRead])) {
          console.error('[accept] pre-acceptance read failed; nothing written')
          return retryAccept()
        }
        acceptanceSnapshot = withPendingAcceptance({
          documents: documentsRead.data || [],
          acceptances: acceptancesRead.data || [],
          runNeighbourId: (runItemsRead.data as Array<{ job_contact_id?: string | null }> | null)?.[0]?.job_contact_id || null,
        }, doc, sourceRunLabel, acceptedAt)
      }

      // Ruling 11 item 8: what was accepted, in the sealed design's own words,
      // kept with the acceptance below. A failed read never blocks accepting.
      const acceptWords = await readAcceptSentence(sb, { id: doc.id, run_label: doc.run_label ?? sourceRunLabel, job_contact_id: doc.job_contact_id ?? null })

      if (optionPlan && doc.job_id) {
        // Options decide money, so the acceptance and its record are one
        // database transaction (accept_quote_document_with_options): the
        // document is claimed once, and never accepted without the record of
        // which options, at what total and deposit. A failed answer is not
        // known (the call may have committed): never 'nothing was saved'. A
        // retry is still safe, because the document is claimed once.
        const accepted = await acceptDocumentWithOptions(sb, doc.id, acceptedAt, optionAcceptanceRecord({
          jobId: doc.job_id,
          documentId: doc.id,
          revisionId: optionPlan.revisionId,
          via: acceptVia,
          staffUserId,
          offer: optionPlan.offer,
          choice: optionPlan.choice,
        }))
        if (!accepted.ok) {
          console.error('[accept] option acceptance answer not known:', JSON.stringify({ document_id: doc.id, reason: accepted.reason }))
          return unknownAccept()
        }
        if (!accepted.claimed) return jsonResponse({ error: 'Already accepted' }, 400, corsHeaders)
      } else {
        const { error: acceptError } = await sb
          .from('job_documents')
          .update({ accepted_at: acceptedAt })
          .eq('id', doc.id)
        if (acceptError) throw acceptError
      }

      if (doc.job_id && optionsUnreadable) {
        try {
          await sb.from('job_events').insert({
            job_id: doc.job_id,
            event_type: 'quote_options_unreadable',
            detail_json: {
              document_id: doc.id,
              reason: optionsUnreadable,
              message: 'This quote listed options that could not be read, so none could be ticked. The base price was accepted: ask the customer which options they want.',
            },
          })
        } catch {
          // The console line above is the record of last resort.
        }
      }
      // The options the customer took: their record is written with the acceptance.
      const optionsTaken = optionPlan ? optionPlan.choice.taken : []

      // ── SUPERSEDE SIBLING OPTIONS ON ACCEPT (money-path, awaited) ──
      // Right after the accepted_at write: mark the OTHER whole-quote options for
      // THIS recipient as superseded so they can't be accepted (and so the picker
      // copy's promise is true). CRITICAL: scoped by job_contact_id (null-to-null)
      // so a primary client's accept does NOT supersede a NEIGHBOUR's quote
      // (different job_contact_id). run_label docs (per-run fencing) are never
      // touched — their lifecycle is the run state machine below.
      if (doc.job_id && sourceRunLabel === null) {
        let supersedeQuery = sb.from('job_documents')
          .update({ superseded_at: new Date().toISOString() })
          .eq('job_id', doc.job_id)
          .eq('type', 'quote')
          .is('run_label', null)
          .is('superseded_at', null)
          .neq('id', doc.id)
        supersedeQuery = doc.job_contact_id
          ? supersedeQuery.eq('job_contact_id', doc.job_contact_id)
          : supersedeQuery.is('job_contact_id', null)
        const { error: supersedeErr } = await supersedeQuery
        if (supersedeErr) {
          console.error('[accept] sibling supersession failed:', supersedeErr.message)
        }
      }

      // ── T7 Loop 5 — closes G3 (quote.accepted missing from spine) ──
      // Iter-2 audit: quote.accepted lives only in job_events; the canonical
      // business_events spine never received this event. Sales/follow-up
      // loops polling the spine for buying signals miss every acceptance.
      // We always emit the canonical row from this point forward; the T7
      // wrapper picks recordEvidence (full envelope) when the flag is ON.
      try {
        const t7Enabled = await isFlagOn(sb, 'evidence_capture_v1', DEFAULT_ORG_ID)
        const acceptanceJobId = doc.job_id || null
        const sharedPayload = {
          quote_revision_id: doc.id,
          quote_number: doc.quote_number || null,
          accepted_via: acceptVia,
          ...(staffUserId ? { accepted_by: staffUserId } : {}),
          ...(optionPlan ? { accepted_option_ids: optionsTaken.map((o) => o.id) } : {}),
          contact_id: doc.job_contact_id || null,
          contact_name: doc.job_contacts?.client_name || null,
          run_label: doc.run_label || null,
          quote_value_ex_gst: doc.job_contacts?.quote_value_ex_gst ?? null,
          ...acceptSentenceRecord(acceptWords),
        }
        const legacyAcceptRow = {
          event_type: 'quote.accepted',
          source: 'send-quote/accept',
          occurred_at: acceptedAt,
          event_at: acceptedAt,
          recorded_at: acceptedAt,
          entity_type: 'quote',
          entity_id: doc.id,
          job_id: acceptanceJobId,
          match_method: 'direct_job_id',
          body_preview: `Client accepted quote ${doc.quote_number || doc.id}`,
          payload: sharedPayload,
        }
        let acceptT7Failed = false
        if (t7Enabled && acceptanceJobId) {
          try {
            await recordEvidence(sb, {
              event_type: 'quote.accepted',
              source: 'send-quote/accept',
              channel: 'quote',
              direction: 'inbound',                  // client-initiated
              occurred_at: acceptedAt,
              event_at: acceptedAt,
              source_table: 'job_documents',
              source_id: String(doc.id),
              job_id: acceptanceJobId,
              contact_id: doc.job_contact_id || null,
              entity_type: 'quote',
              entity_id: doc.id,
              match_method: 'direct_job_id',
              body_preview: `Client accepted quote ${doc.quote_number || doc.id}${doc.run_label ? ` (run ${doc.run_label})` : ''}`,
              safe_summary: `Client accepted quote ${doc.quote_number || ''}`.trim(),
              thread_key: doc.share_token || null,
              privacy_classification: 'staff_only',
              retention_class: '7y_audit',
              payload: sharedPayload,
            }, {
              org_id: DEFAULT_ORG_ID,
              storage_client: sb.storage,
            })
          } catch (e: any) {
            // G3 closure must hold even when T7 throws — fall back to
            // legacy raw insert. Without this, an acceptance event could
            // still be lost from the spine on a transient T7 failure.
            console.error('[canonical-event-fail]', JSON.stringify({
              event_type: 'quote.accepted',
              handler: 'send-quote/accept',
              job_id: acceptanceJobId,
              stage: 't7_recordEvidence',
              error: e?.message ?? String(e),
            }))
            acceptT7Failed = true
          }
        }
        if (!t7Enabled || !acceptanceJobId || acceptT7Failed) {
          await insertCapturedEvidence(sb, legacyAcceptRow)
        }
      } catch (e: any) {
        console.error('[canonical-event-fail]', JSON.stringify({
          event_type: 'quote.accepted',
          handler: 'send-quote/accept',
          job_id: doc.job_id || null,
          error: e?.message ?? String(e),
        }))
      }

      // ── PER-RUN ACCEPTANCE (multi-neighbour fencing) ──
      if (sourceRunLabel !== null && doc.job_id) {
        const runLabel = sourceRunLabel
        const contactId = doc.job_contact_id

        // Update run_acceptances
        await sb.from('run_acceptances').upsert({
          job_id: doc.job_id,
          job_contact_id: contactId,
          job_document_id: doc.id,
          run_label: runLabel,
          status: 'accepted',
          accepted_at: acceptedAt,
        }, { onConflict: 'job_id,job_contact_id,run_label' })

        // Get job data
        const { data: job } = await sb.from('jobs')
          .select('id, job_number, client_name, type, pricing_json, site_address, site_suburb, ghl_contact_id')
          .eq('id', doc.job_id).single()

        const pj = typeof job?.pricing_json === 'string' ? JSON.parse(job.pricing_json) : (job?.pricing_json || {})
        const run = findQuoteRun(pj, runLabel)
        const runName = run?.run_name || runLabel

        const snapshot = acceptanceSnapshot!
        const runNeighbourId = snapshot.runNeighbourId
        const hasNeighbour = !!runNeighbourId
        const { jobStatus, depositAcceptances } = quoteRunAcceptanceDecision(
          snapshot.documents, snapshot.acceptances, runLabel, runNeighbourId,
        )
        const allAccepted = depositAcceptances.length > 0

        // Log acceptance event
        await insertCapturedEvidence(sb, {
          event_type: 'quote.run_accepted',
          source: 'send-quote',
          occurred_at: new Date().toISOString(),
          recorded_at: new Date().toISOString(),
          entity_type: 'job',
          entity_id: doc.job_id,
          job_id: job?.job_number || doc.job_id,
          payload: {
            run_label: runLabel,
            run_name: runName,
            contact_id: contactId,
            contact_name: doc.job_contacts?.client_name || '',
            both_accepted: allAccepted,
          },
          metadata: {},
        }).then(() => {}, () => {})

        // Update overall job status
        await sb.from('jobs').update({ status: jobStatus, ...(jobStatus === 'accepted' ? { accepted_at: new Date().toISOString() } : {}) }).eq('id', doc.job_id)

        // M1 profitability-job-costing (U2): pin the write-once expected-cost
        // baseline the first time this job reaches 'accepted'. Best-effort +
        // non-blocking (mirrors the GHL-push / comms side effects below) — a
        // snapshot failure must never break the customer's acceptance. Idempotent
        // and write-once, so calling from both acceptance sites is safe.
        if (jobStatus === 'accepted' && doc.job_id) {
          try {
            const efc = await freezeExpectedCostsOnAcceptance(sb, { job_id: doc.job_id, quote_acceptance: true })
            console.log('[send-quote] expected-cost baseline (run flow)', JSON.stringify({ job_id: doc.job_id, result: efc }))
          } catch (e) {
            console.error('[send-quote] expected-cost freeze failed (non-blocking):', (e as Error).message)
          }
          // Ruling 17 step 1: the job budget, beside the baseline (which is unchanged).
          // Never blocks the acceptance; a budget that does not add up is a refusal event.
          try {
            const jb = await recordJobBudgetOnAcceptance(sb, doc.job_id)
            console.log('[send-quote] job budget (run flow)', JSON.stringify({ job_id: doc.job_id, result: jb }))
          } catch (e) {
            console.error('[send-quote] job budget failed (non-blocking):', (e as Error).message)
          }
          try {
            const { releaseScopeJobDraftsOnAcceptance } = await import('../_shared/scope_freeze/release_scope_job_drafts.ts')
            await releaseScopeJobDraftsOnAcceptance(sb, doc.job_id)
          } catch {
            console.error('[send-quote] scope work-order release held for retry (run flow, non-blocking); customer acceptance retained')
          }
        }

        if (allAccepted) {
          // ── RUN FULLY ACCEPTED — create deposit invoices for both parties ──

          // Acceptance notification event
          const clientName = job?.client_name || 'Client'
          const neighbourName = run?.neighbour_name || 'Neighbour'
          await insertCapturedEvidence(sb, {
            event_type: 'quote.run_fully_accepted.notify',
            source: 'send-quote',
            occurred_at: new Date().toISOString(),
            recorded_at: new Date().toISOString(),
            entity_type: 'job',
            entity_id: doc.job_id,
            job_id: job?.job_number || '',
            payload: {
              message: `✅ ${job?.job_number || ''} ${runLabel} run fully accepted — both ${clientName} and ${hasNeighbour ? neighbourName : 'parties'} confirmed. Creating deposit invoices.`,
              run_label: runLabel,
              run_name: runName,
            },
            metadata: {},
          }).then(() => {}, () => {})

          // Create deposit invoices via ops-api for each party

          // Get all contacts for this run
          const { data: contacts } = await sb.from('job_contacts')
            .select('*')
            .eq('job_id', doc.job_id)
            .eq('status', 'active')

          // Each payer whose deposit invoice does not go out: the office is told and
          // the page says it will be emailed (acceptance_invoice_outcome.ts).
          let runInvoiceFailed = false
          const alertRunInvoice = async (failure: AcceptanceInvoiceFailure, jobContactId: string | null, jobDocumentId: string | null) => {
            runInvoiceFailed = true
            console.log(`[accept] Run deposit invoice failed: ${failure.reason}`)
            await alertAcceptanceInvoiceFailed(sb, {
              jobId: doc.job_id,
              jobNumber: job?.job_number,
              failure,
              jobDocumentId,
              jobContactId,
              runLabel,
            })
          }

          for (const ra of depositAcceptances) {
            const contact = (contacts || []).find((c: any) => c.id === ra.job_contact_id)
            if (!contact) {
              await alertRunInvoice(heldDepositFailure('the accepting party is not an active contact on the job'), ra.job_contact_id || null, (ra as any).job_document_id || doc.id)
              continue
            }

            const isClient = contact.is_primary
            // D1F-1: price the deposit from the version this party accepted,
            // never the live job; hold it with a reason when that cannot be read.
            const acceptedDocId = (ra as any).job_document_id || doc.id
            const deposit = runDepositFromRelease(await readAcceptedRelease(sb, acceptedDocId), runLabel, isClient)
            if (!deposit.ok) {
              await insertCapturedEvidence(sb, {
                event_type: 'quote.deposit_held.notify',
                source: 'send-quote',
                occurred_at: new Date().toISOString(),
                recorded_at: new Date().toISOString(),
                entity_type: 'job',
                entity_id: doc.job_id,
                job_id: job?.job_number || '',
                payload: {
                  message: depositHeldMessage(job?.job_number || '', contact.client_name || 'a party', deposit.reason),
                  reason: deposit.reason,
                  run_label: runLabel,
                  job_contact_id: contact.id,
                  job_document_id: acceptedDocId,
                },
                metadata: {},
              }).then(() => {}, () => {})
              await alertRunInvoice(heldDepositFailure(deposit.reason), contact.id, acceptedDocId)
              continue
            }
            if (deposit.amount <= 0) continue

            const outcome = await requestAcceptanceInvoice(fetch, `${SUPABASE_URL}/functions/v1/ops-api?action=send_acceptance_invoice`, {
              method: 'POST',
              headers: acceptanceInvoiceRequestHeaders(SUPABASE_SERVICE_KEY),
              body: JSON.stringify({
                job_id: doc.job_id,
                job_contact_id: contact.id,
                job_document_id: acceptedDocId,
                deposit_amount: deposit.amount,
                deposit_percent: deposit.percent,
                run_label: runLabel,
              }),
            })
            if (!outcome.ok) await alertRunInvoice(outcome, contact.id, acceptedDocId)
          }

          // Return "Next Steps" page for fully accepted run
          if (staffAccept) {
            return jsonResponse({ accepted: true, accepted_via: 'staff_phone', document_id: doc.id, run_label: runLabel, run_fully_accepted: true, deposit_invoice_failed: runInvoiceFailed }, 200, corsHeaders)
          }
          return await htmlResponse(buildRunAcceptedPage(job, run, doc.job_contacts?.client_name || '', { invoiceFailed: runInvoiceFailed }))
        } else {
          // ── WAITING FOR OTHER PARTY ──
          if (staffAccept) {
            return jsonResponse({ accepted: true, accepted_via: 'staff_phone', document_id: doc.id, run_label: runLabel, run_fully_accepted: false }, 200, corsHeaders)
          }
          return await htmlResponse(buildWaitingPage(job, run, doc.job_contacts?.client_name || '', runLabel))
        }
      }

      // Track invoice result for Next Steps page (existing non-run flow)
      let invoiceResult: any = null
      // The deposit invoice was asked for and did not go out (acceptance_invoice_outcome.ts).
      // Null when it went out or was never asked for.
      let invoiceFailure: AcceptanceInvoiceFailure | null = null

      if (doc.job_id) {
        // Get full job data for notifications + invoicing
        const { data: job } = await sb
          .from('jobs')
          .select('id, ghl_opportunity_id, ghl_contact_id, job_number, client_name, type, pricing_json, site_address, site_suburb')
          .eq('id', doc.job_id)
          .single()

        // Determine job status: check if this is a multi-contact job
        const { data: allContacts } = await sb
          .from('job_contacts')
          .select('id')
          .eq('job_id', doc.job_id)

        const isMultiContact = allContacts && allContacts.length > 1
        const snapshot = acceptanceSnapshot!
        const newStatus = everyQuotePartyAccepted(snapshot.documents, snapshot.acceptances)
          ? 'accepted'
          : 'partially_accepted'

        // B1 follow-on: the job carries the price the customer accepted (accepted_job_price.ts), set before the
        // status, the expected-cost baseline, the acceptance event, the GHL note and the deposit read it. One quote
        // party only; a quote sent before #1271 has no released row and keeps the job's price as it is.
        // Ruling 14: with an option offer, the accepted price is the tool's
        // combination for the ticked set (quote_options.ts acceptedPricing); with
        // none ticked it is the base price, naming that none was taken.
        // A shared fence's client who took options moves the whole job's price
        // too (the combination carries every party's share, only theirs changed).
        let optionJobPriceHeld: string | null = null
        if (job && (!isMultiContact || (optionPlan && optionsTaken.length > 0))) {
          const optionPricing = optionPlan
            ? acceptedPricing(optionPlan.pricing, optionPlan.offer, optionPlan.choice)
            : undefined
          const priced = await setJobPriceToAcceptedQuote(sb, {
            job_id: doc.job_id,
            document_id: doc.id,
            job_pricing: job.pricing_json,
            ...(optionPricing ? { pricing: optionPricing } : {}),
          })
          if (priced.updated) {
            job.pricing_json = priced.pricing
            await sb.from('job_events').insert({
              job_id: doc.job_id,
              event_type: 'job_price_from_accepted_quote',
              detail_json: {
                document_id: doc.id,
                quote_number: doc.quote_number || null,
                quote_revision_id: priced.revisionId,
                ...(optionPricing ? { accepted_option_ids: optionsTaken.map((o) => o.id) } : {}),
              },
            })
          } else if (priced.reason !== 'already_the_accepted_price') {
            console.warn('[accept] job price not set from the accepted quote:', JSON.stringify({ job_id: doc.job_id, document_id: doc.id, reason: priced.reason }))
            // A deposit on the accepted options must not be raised against a job
            // still priced without them (its invoice wording reads the job's total).
            if (optionsTaken.length > 0) optionJobPriceHeld = priced.reason
          }
        }

        await sb
          .from('jobs')
          .update({
            status: newStatus,
            ...(newStatus === 'accepted' ? { accepted_at: new Date().toISOString() } : {}),
          })
          .eq('id', doc.job_id)

        // M1 profitability-job-costing (U2): pin the write-once expected-cost
        // baseline the first time this job is fully accepted. Best-effort +
        // non-blocking (same posture as the GHL stage push / comms triggers
        // below). Skipped for partially_accepted — the baseline is pinned only
        // once the whole job is accepted, matching the accepted_at write above.
        if (newStatus === 'accepted') {
          try {
            // Ruling 14 step 1: each taken option's cost joins its lane, read by
            // the freeze from the job's option record whichever party accepted last.
            const efc = await freezeExpectedCostsOnAcceptance(sb, { job_id: doc.job_id, quote_acceptance: true })
            console.log('[send-quote] expected-cost baseline', JSON.stringify({ job_id: doc.job_id, result: efc }))
          } catch (e) {
            console.error('[send-quote] expected-cost freeze failed (non-blocking):', (e as Error).message)
          }
          // Ruling 17 step 1: the job budget, beside the baseline (which is unchanged).
          try {
            const jb = await recordJobBudgetOnAcceptance(sb, doc.job_id)
            console.log('[send-quote] job budget', JSON.stringify({ job_id: doc.job_id, result: jb }))
          } catch (e) {
            console.error('[send-quote] job budget failed (non-blocking):', (e as Error).message)
          }
          // Taken options are added to the drafts (work order lines, payer
          // amounts, payment stages) before they are released.
          try {
            const { releaseScopeJobDraftsOnAcceptance } = await import('../_shared/scope_freeze/release_scope_job_drafts.ts')
            await releaseScopeJobDraftsOnAcceptance(sb, doc.job_id)
          } catch {
            console.error('[send-quote] scope work-order release held for retry (non-blocking); customer acceptance retained')
          }
        }

        // Ruling 14 step 1: which options the customer took and where each
        // goes (supplier order, work order, office list). Ids, names and
        // destinations only: job_events is readable by trades, so no amount.
        if (optionsTaken.length > 0) {
          try {
            await sb.from('job_events').insert({
              job_id: doc.job_id,
              event_type: 'quote_options_taken',
              detail_json: {
                document_id: doc.id,
                options: optionsTaken.map((o) => ({ id: o.id, name: o.name, goes: o.goes })),
                message: `Customer took ${optionsTaken.length} quote option${optionsTaken.length === 1 ? '' : 's'}: ${optionsTaken.map((o) => `${o.name} (${o.goes === 'supplier' ? 'supplier order' : o.goes === 'crew' ? 'work order' : 'office list'})`).join(', ')}.`,
              },
            })
          } catch { /* the record and the acceptance stand */ }
        }

        // Log rich event for Ops Dashboard attention panel
        const pricing = typeof job?.pricing_json === 'string' ? JSON.parse(job.pricing_json || '{}') : (job?.pricing_json || {})
        const totalIncGST = pricing.totalIncGST || 0
        const depositConfig = pricing.deposit || {}

        // Determine who accepted (for multi-contact: use the contact name)
        const acceptorName = doc.job_contacts?.client_name || job?.client_name || 'Client'
        const contactLabel = doc.job_contacts?.contact_label || ''

        await sb.from('job_events').insert({
          job_id: doc.job_id,
          event_type: 'quote_accepted',
          detail_json: {
            document_id: doc.id,
            accepted_via: staffAccept ? 'staff_phone' : 'share_link',
            ...(staffUserId ? { accepted_by: staffUserId } : {}),
            ...(optionPlan ? {
              accepted_option_ids: optionsTaken.map((o) => o.id),
              offered_option_ids: optionPlan.offer.options.map((o) => o.id),
            } : {}),
            accepted_at: new Date().toISOString(),
            job_number: job?.job_number || null,
            client_name: acceptorName,
            contact_label: contactLabel,
            amount: (optionsTaken.length > 0 && optionPlan ? optionPlan.choice.combination.totalIncGST : totalIncGST) || null,
            is_multi_contact: isMultiContact,
            new_status: newStatus,
            ...acceptSentenceRecord(acceptWords),
            message: `${acceptorName}${contactLabel ? ' (' + contactLabel + ')' : ''} accepted quote${job?.job_number ? ' for ' + job.job_number : ''}${isMultiContact ? ' — status: ' + newStatus : ''}`,
          },
        })

        // Push GHL stage (only when fully accepted): the sales pipeline's accepted stage, where
        // GHL's own workflow takes the job on to Execution. Non-blocking; a refusal is logged as one.
        const acceptedStageId = quoteAcceptedStageId(job?.type)
        if (newStatus === 'accepted' && job?.ghl_opportunity_id && !acceptedStageId) {
          console.log(`[send-quote] GHL stage not moved: no accepted sales stage for job type ${job?.type || 'unknown'}`)
        }
        if (newStatus === 'accepted' && job?.ghl_opportunity_id && acceptedStageId) {
          try {
            const stageRes = await fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=move_stage`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
              },
              body: JSON.stringify({
                opportunityId: job.ghl_opportunity_id,
                stageId: acceptedStageId,
                jobType: job.type,
              }),
            })
            const stageOutcome = ghlMoveStageOutcome(stageRes.status, await stageRes.json().catch(() => null))
            if (stageOutcome.moved) {
              console.log(`[send-quote] GHL stage moved to accepted for ${job.ghl_opportunity_id}`)
            } else {
              console.log(`[send-quote] GHL stage move to accepted refused for ${job.ghl_opportunity_id} (non-blocking): ${stageOutcome.reason}`)
            }
          } catch (e) {
            console.log('[send-quote] GHL stage push failed (non-blocking):', (e as Error).message)
          }
        }

        // ── Send client comms trigger: quote_accepted (non-blocking) ──
        // Fire for each individual contact acceptance (not just when all accept)
        {
          try {
            const commsBody: any = { job_id: doc.job_id, comms_trigger: 'quote_accepted' }
            if (doc.job_contact_id) commsBody.job_contact_id = doc.job_contact_id
            await fetch(`${SUPABASE_URL}/functions/v1/ops-api?action=send_client_update`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
              },
              body: JSON.stringify(commsBody),
            })
            console.log(`[send-quote] Client comms trigger 'quote_accepted' sent for job ${doc.job_id}`)
          } catch (e) {
            console.log('[send-quote] quote_accepted comms failed (non-blocking):', (e as Error).message)
          }
        }

        // Add acceptance note to GHL contact (non-blocking)
        if (job?.ghl_contact_id && GHL_API_TOKEN) {
          try {
            const noteDate = new Date().toLocaleDateString('en-AU')
            const statusNote = isMultiContact ? `Job status: ${newStatus}` : 'Deposit invoice auto-sent'
            const noteBody = `Quote accepted by ${acceptorName}${contactLabel ? ' (' + contactLabel + ')' : ''} via link on ${noteDate}.\nJob: ${job.job_number || 'N/A'}\nAmount: ${totalIncGST ? '$' + totalIncGST.toLocaleString() : 'N/A'}\n${statusNote}.`
            await fetch(`https://services.leadconnectorhq.com/contacts/${job.ghl_contact_id}/notes`, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${GHL_API_TOKEN}`,
                'Version': '2021-07-28',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ body: noteBody }),
            })
          } catch (e) {
            console.log('[send-quote] GHL note failed (non-blocking):', (e as Error).message)
          }
        }

        // Create GHL contact for neighbour if not yet created
        if (doc.job_contact_id && doc.job_contacts && GHL_API_TOKEN) {
          try {
            // Fetch current job_contact to check ghl_contact_id
            const { data: jcFull } = await sb.from('job_contacts')
              .select('id, ghl_contact_id, client_name, client_phone, client_email')
              .eq('id', doc.job_contact_id)
              .single()

            if (jcFull && !jcFull.ghl_contact_id) {
              // Create GHL contact via ghl-proxy (reuses dedup-by-email/phone logic)
              const createRes = await fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=create_contact_and_opportunity`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                },
                body: JSON.stringify({
                  name: jcFull.client_name || acceptorName,
                  phone: jcFull.client_phone || '',
                  email: jcFull.client_email || '',
                  skipOpportunity: true, // only create contact, not a new opportunity
                }),
              })
              const createData = await createRes.json()

              if (createData.contactId) {
                // Update job_contacts with GHL contact ID
                await sb.from('job_contacts')
                  .update({ ghl_contact_id: createData.contactId })
                  .eq('id', doc.job_contact_id)

                // Add note to new GHL contact
                const noteBody = `Neighbour on ${job?.job_number || 'N/A'} — accepted quote ${doc.quote_number || ''} for $${totalIncGST ? (totalIncGST * ((doc.job_contacts.share_percentage ?? 50) / 100)).toLocaleString() : 'N/A'}`
                await fetch(`https://services.leadconnectorhq.com/contacts/${createData.contactId}/notes`, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${GHL_API_TOKEN}`,
                    'Version': '2021-07-28',
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ body: noteBody }),
                })
                console.log(`[send-quote] GHL contact created for neighbour ${jcFull.client_name}: ${createData.contactId}`)
              }
            }
          } catch (e) {
            console.log('[send-quote] GHL neighbour contact creation failed (non-blocking):', (e as Error).message)
          }
        }

        // Auto-create + send deposit invoice via send_acceptance_invoice
        // For multi-contact: create per-contact deposit invoice using their share.
        // D1F-1/D1F-2: a named party's deposit comes from the version they accepted
        // (a neighbour's from their share of it, never their live contact value);
        // held with a reason when that cannot be read or matched.
        // Ruling 14: ticked options put the deposit on the accepted total: the
        // tool's precomputed first payment for the ticked set. On a shared
        // fence it is the client's own amount on that first payment.
        const optionCombination = optionsTaken.length > 0 && optionPlan ? optionPlan.choice.combination : null
        const optionDeposit = optionCombination
          ? (isMultiContact
            ? partyOptionDeposit(optionPlan!.pricing, optionCombination, optionsTaken[0].payer_id)
            : optionCombination.deposit_inc_gst)
          : null
        const partyDeposit = !optionCombination && job?.id && doc.job_contact_id && doc.job_contacts
          ? await namedPartyDeposit(sb, doc)
          : null
        // A party whose quoted share is $0 (a neighbour paid for the only gate, say)
        // owes no deposit: 0 is a real answer, never read as "missing".
        const partyPaysNothing = optionCombination ? false : neighbourLetter(doc.job_contacts?.contact_label)
          ? partyDeposit?.ok === true && partyDeposit.amount === 0
          : !!(doc.job_contact_id && doc.job_contacts &&
            doc.job_contacts.quote_value_ex_gst != null && Number(doc.job_contacts.quote_value_ex_gst) === 0)
        if (job?.id && !partyPaysNothing) {
          try {
            const invoiceBody: any = {
              job_id: job.id,
              notify_client: true,
              // Bind the deposit basis to the accepted document so ops-api reads the
              // frozen quote_revision for THIS document (not "latest for the job").
              job_document_id: doc.id,
            }

            // If this is a per-neighbour document, pass the contact info for portion-based invoicing
            let depositHeld: string | null = null
            if (optionJobPriceHeld) depositHeld = 'quote_options_job_price_not_set'
            else if (optionCombination && optionDeposit === null) depositHeld = 'quote_options_party_deposit_unknown'
            else if (optionCombination && optionDeposit !== null) {
              if (isMultiContact && doc.job_contact_id) invoiceBody.job_contact_id = doc.job_contact_id
              invoiceBody.deposit_amount = optionDeposit
              const pct = Number((optionPlan!.pricing.deposit as Record<string, unknown> | undefined)?.percent)
              if (Number.isFinite(pct) && pct > 0) invoiceBody.deposit_percent = pct
              // The tool's first payment is the whole deposit as sealed (council
              // fee included where the tool bakes it in): never add it again.
              invoiceBody.council_fees = 0
            }
            if (partyDeposit) {
              invoiceBody.job_contact_id = doc.job_contact_id
              const deposit = partyDeposit
              if (deposit.ok) {
                invoiceBody.deposit_amount = deposit.amount
                invoiceBody.deposit_percent = deposit.percent
              } else {
                depositHeld = deposit.reason
                await insertCapturedEvidence(sb, {
                  event_type: 'quote.deposit_held.notify',
                  source: 'send-quote',
                  occurred_at: new Date().toISOString(),
                  recorded_at: new Date().toISOString(),
                  entity_type: 'job',
                  entity_id: job.id,
                  job_id: job?.job_number || '',
                  payload: {
                    message: depositHeldMessage(job?.job_number || '', doc.job_contacts.client_name || 'a party', deposit.reason),
                    reason: deposit.reason,
                    job_contact_id: doc.job_contact_id,
                    job_document_id: doc.id,
                  },
                  metadata: {},
                }).then(() => {}, () => {})
              }
            }

            const outcome = depositHeld
              ? heldDepositFailure(depositHeld)
              : await requestAcceptanceInvoice(fetch, `${SUPABASE_URL}/functions/v1/ops-api?action=send_acceptance_invoice`, {
                method: 'POST',
                headers: acceptanceInvoiceRequestHeaders(SUPABASE_SERVICE_KEY),
                body: JSON.stringify(invoiceBody),
              })
            if (outcome.ok) {
              invoiceResult = outcome.result
              console.log(`[send-quote] Acceptance invoice sent: ${invoiceResult.invoice_number} — payment URL: ${invoiceResult.payment_url}`)
            } else {
              console.log(`[send-quote] Acceptance invoice failed: ${outcome.reason}`)
              invoiceResult = null
              invoiceFailure = outcome
            }
          } catch (e) {
            console.log('[send-quote] Acceptance invoice failed (non-blocking):', (e as Error).message)
            invoiceResult = null
            invoiceFailure = uncertainFailure((e as Error).message)
          }
          // The office is told once; the customer is told it will be emailed shortly.
          if (invoiceFailure) {
            await alertAcceptanceInvoiceFailed(sb, {
              jobId: job.id,
              jobNumber: job.job_number,
              failure: invoiceFailure,
              jobDocumentId: doc.id,
              jobContactId: doc.job_contact_id || null,
            })
          }
        }

        // ── Auto-start council process for patio jobs (fire-and-forget) ──
        let councilSubmissionId: string | null = null
        const isPatio = councilKickoffApplies(job)
        if (isPatio && job) {
          try {
            const councilRes = await fetch(`${SUPABASE_URL}/functions/v1/ops-api?action=create_council_submission`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}` },
              body: JSON.stringify({ job_id: job.id, template_type: 'standard_council' }),
            })
            const councilResult = await councilRes.json()
            if (councilResult.submission_id) {
              councilSubmissionId = councilResult.submission_id
              console.log(`[send-quote] Council auto-created for ${job.job_number}: ${councilSubmissionId}`)
            }
          } catch (e) {
            console.log('[send-quote] Council auto-create failed (non-blocking):', (e as Error).message)
          }

          // Send "Next Steps & House Plans" email (fire-and-forget — don't block acceptance page).
          // To the address the quote itself was sent to; recorded 'sent' only when Resend accepts it
          // (council_kickoff_email.ts).
          {
            const clientFirst = (acceptorName || '').split(' ')[0] || 'there'
            sendCouncilKickoffEmail({
              sb,
              fetch,
              resendApiKey: RESEND_API_KEY,
              logGhl: (subject, recipient) => logEmailToGHL(job?.ghl_contact_id, subject, recipient),
            }, {
              jobId: job.id,
              jobNumber: job.job_number,
              documentId: doc.id,
              councilSubmissionId,
              replyTo: getClientReplyTo(job?.type, job?.job_number),
              html: buildCouncilKickoffEmail(clientFirst, job.site_address || '', job.site_suburb || ''),
            })
            .catch((e: Error) => console.log('[send-quote] Council email failed (non-blocking):', e.message))
          }
        }

        // Return Next Steps HTML page directly (not via redirect — this is fetched by JS, not loaded as a page)
        const address = customerSiteLine(job?.site_address, job?.site_suburb)
        // D1F-1: with no invoice, show the deposit from the accepted version, not the live job.
        const acceptedForPage = invoiceResult?.deposit_amount ? null : await readAcceptedRelease(sb, doc.id)
        const acceptedDeposit = acceptedForPage?.ok ? (acceptedForPage.pricing.deposit || {}) : {}
        const nextStepsHtml = buildNextStepsPage({
          clientName: acceptorName,
          projectType: job?.type || 'project',
          address,
          depositAmount: invoiceResult?.deposit_amount ||
            (optionDeposit !== null ? optionDeposit : acceptedDeposit.total_deposit_inc_gst) || 0,
          depositDescription: acceptedDeposit.description || depositConfig.description || '',
          paymentUrl: invoiceResult?.payment_url || '',
          invoiceNumber: invoiceResult?.invoice_number || job?.job_number || '',
          shareToken: token || undefined,
          isPatio,
          jobId: job?.id || '',
          invoiceFailed: !!invoiceFailure,
        })
        if (staffAccept) {
          return jsonResponse({
            accepted: true,
            accepted_via: 'staff_phone',
            document_id: doc.id,
            job_status: newStatus,
            accepted_option_ids: optionPlan ? optionsTaken.map((o) => o.id) : null,
            accepted_total_inc_gst: optionPlan ? optionPlan.choice.combination.totalIncGST : null,
            deposit_invoice: invoiceResult
              ? { invoice_number: invoiceResult.invoice_number || null, deposit_amount: invoiceResult.deposit_amount ?? null }
              : null,
            deposit_invoice_failed: !!invoiceFailure,
          }, 200, corsHeaders)
        }
        return new Response(nextStepsHtml, {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'text/html' },
        })
      }

      // Fallback if no job_id (shouldn't happen, but safe)
      if (staffAccept) return jsonResponse({ accepted: true, accepted_via: 'staff_phone', document_id: doc.id, job_status: null }, 200, corsHeaders)
      const fallbackHtml = buildNextStepsPage({
        clientName: 'Customer',
        projectType: 'project',
        address: '',
        depositAmount: 0,
        depositDescription: '',
        paymentUrl: '',
        invoiceNumber: '',
        shareToken: '',
      })
      return new Response(fallbackHtml, {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'text/html' },
      })
    }

    // ── CLIENT DECLINES QUOTE ──
    if (path === 'decline' && req.method === 'POST') {
      const token = url.searchParams.get('token')
      const body = await req.json().catch(() => ({}))

      if (!token) return jsonResponse({ error: 'Token required' }, 400, corsHeaders)

      const { data: doc, error } = await sb
        .from('job_documents')
        .select('*, jobs(type, site_suburb, job_number, pricing_json)')
        .eq('share_token', token)
        .eq('sent_to_client', true)
        .single()

      if (error || !doc) return jsonResponse({ error: 'Quote not found' }, 404, corsHeaders)

      await sb
        .from('job_documents')
        .update({ declined_at: new Date().toISOString() })
        .eq('id', doc.id)

      // CAP0-DECLINE-STATUS-CASCADE — cascade jobs.status to 'lost' for whole-
      // quote declines (no run_label). Operator dashboards filter on jobs.status
      // so without this cascade decline is invisible at the job level (Probe B-prime
      // F1). Race-safe via .eq('status','quoted'): only acts on jobs currently
      // quoted, never regresses accepted / partially_accepted / etc.
      //
      // Status value is 'lost' (NOT 'declined') because that's the existing
      // jobs_status_check constraint convention — customer-declined deals
      // bucket into 'lost' and the lost_reasons table (migration 20260424055207)
      // captures the per-decline reason already. Adding 'declined' as a new
      // status would require a schema migration; out of scope here.
      // Per-run declines stay on the existing `partially_accepted` path below.
      let declineTransitioned = false
      if (doc.job_id && !doc.run_label) {
        const { data: declinedRows } = await sb.from('jobs')
          .update({ status: 'lost' })
          .eq('id', doc.job_id)
          .eq('status', 'quoted')
          .select('id')
        declineTransitioned = Array.isArray(declinedRows) && declinedRows.length > 0
      }

      // Per-run decline
      if (doc.run_label && doc.job_id) {
        await sb.from('run_acceptances').upsert({
          job_id: doc.job_id,
          job_contact_id: doc.job_contact_id,
          job_document_id: doc.id,
          run_label: doc.run_label,
          status: 'declined',
          declined_at: new Date().toISOString(),
          decline_reason: body.reason || body.comment || null,
        }, { onConflict: 'job_id,job_contact_id,run_label' })

        // Update job status
        await sb.from('jobs').update({ status: 'partially_accepted' }).eq('id', doc.job_id)
      }

      if (doc.job_id) {
        await sb.from('job_events').insert({
          job_id: doc.job_id,
          event_type: doc.run_label ? 'quote_run_declined' : 'quote_declined',
          detail_json: {
            document_id: doc.id,
            run_label: doc.run_label || null,
            reason: body.reason || '',
            reason_label: body.reason_label || body.reason || '',
            comment: body.comment || '',
            declined_at: new Date().toISOString(),
          },
        })
      }

      // Also log to business_events for analytics (price elasticity, win-rate per suburb)
      if (doc.job_id) {
        let quotedAmount = null
        try {
          const p = typeof doc.jobs?.pricing_json === 'string' ? JSON.parse(doc.jobs.pricing_json) : doc.jobs?.pricing_json
          quotedAmount = p?.totalIncGST || p?.total || null
        } catch {}
        await insertCapturedEvidence(sb, {
          event_type: 'quote.declined',
          entity_type: 'job',
          entity_id: doc.job_id,
          detail_json: {
            document_id: doc.id,
            reason: body.reason || '',
            reason_label: body.reason_label || '',
            comment: body.comment || '',
            job_type: doc.jobs?.type || null,
            suburb: doc.jobs?.site_suburb || null,
            job_number: doc.jobs?.job_number || null,
            quoted_amount: quotedAmount,
          },
        }).then(() => {}, () => {}) // non-blocking
      }

      // CAP0-DECLINE-STATUS-CASCADE — canonical job.status_changed event for the
      // quoted -> declined transition. Mirrors the canonical pair pattern used
      // by send-quote/send for the draft -> quoted transition. Awaited via
      // safeBusinessEventInsert so transient Supabase failures are logged
      // [canonical-event-fail] rather than silently dropped.
      if (declineTransitioned && doc.job_id) {
        const nowIso = new Date().toISOString()
        await safeBusinessEventInsert(sb, {
          event_type: 'job.status_changed',
          source: 'send-quote',
          occurred_at: nowIso,
          recorded_at: nowIso,
          entity_type: 'job',
          entity_id: doc.job_id,
          correlation_id: doc.job_id,
          job_id: doc.job_id,
          payload: {
            entity: { id: doc.job_id, name: doc.jobs?.job_number || '' },
            changes: { status: { from: 'quoted', to: 'lost' } },
            related_entities: [{ type: 'job_document', id: doc.id }],
          },
          metadata: { reason: 'quote_declined', handler: 'send-quote/decline' },
          schema_version: '1.0',
        }, { handler: 'send-quote/decline', job_id: doc.job_id })
      }

      // ── Record scoper notification via business_event ──
      if (doc.job_id) {
        const reasonLabel = body.reason_label || body.reason || 'No reason given'
        const clientName = doc.jobs?.job_number ? `${doc.jobs.job_number}` : 'Unknown'
        await insertCapturedEvidence(sb, {
          event_type: 'quote.declined.notify_scoper',
          entity_type: 'job',
          entity_id: doc.job_id,
          detail_json: {
            reason: reasonLabel,
            comment: body.comment || '',
            job_number: doc.jobs?.job_number || null,
            client_name: clientName,
            message: `Quote declined by client. Reason: ${reasonLabel}. ${body.comment ? 'Comment: ' + body.comment : ''}Call them now?`,
          },
        }).then(() => {}, () => {})
      }

      return jsonResponse({ success: true, message: 'Quote declined' }, 200, corsHeaders)
    }

    // ── SEND PER-RUN FENCING QUOTES (multi-neighbour) ──
    if (path === 'send-runs' && req.method === 'POST') {
      const requestBody = await req.json()
      const requestRefusal = sendRunsRequestRefusal(requestBody)
      if (requestRefusal) return jsonResponse(requestRefusal.body, requestRefusal.status, corsHeaders)
      // JP-24 slice 1b: the run documents are rendered from the same sealed
      // revision the producer names; read it now, before any send await, with
      // its frozen scope and pricing (D1 fix F1). The link names the whole-job
      // revision, not a run share of it.
      const sourceScopeRevisionReadRuns = startNamedScopeRevisionRead(sb, requestBody.source_scope_revision_id, { withFrozenBlobs: true })
      if (!RESEND_API_KEY) {
        return jsonResponse({ error: 'Email service not configured — contact admin' }, 503, corsHeaders)
      }
      const { job_id, message, run_pdfs } = requestBody
      // run_pdfs: optional map { 'REAR': 'https://...pdf', 'LHS': 'https://...pdf' }

      // Load job with contacts and pricing
      const { data: job, error: jobErr } = await sb.from('jobs')
        .select('*, job_contacts(*)')
        .eq('id', job_id)
        .single()
      if (jobErr || !job) {
        const refused = quoteSendMissingOrForeignRefusal(
          sendAuthMode,
          true,
          { ok: true },
          'Job not found',
        )
        return jsonResponse(refused!.body, refused!.status, corsHeaders)
      }

      {
        const tenant = quoteSendTenantAccess(sendAuthMode, sendAuthUser?.orgId, job.org_id)
        const refused = quoteSendMissingOrForeignRefusal(
          sendAuthMode,
          false,
          tenant,
          'Job not found',
        )
        if (refused) {
          return jsonResponse(refused.body, refused.status, corsHeaders)
        }
      }

      // MCP supplies this scope marker; legacy clients omit it. Check after
      // tenant access and before pricing, claims, documents, or provider sends.
      const scopeRefusal = sendRunsJobTypeRefusal(requestBody, job.type)
      if (scopeRefusal) return jsonResponse(scopeRefusal.body, scopeRefusal.status, corsHeaders)

      // D1 fix F1: a send naming sealed revision A builds every run document,
      // the crew packs and the release record from A's frozen scope and
      // pricing, not from the live job. An unprovable named revision refuses
      // here, before any claim or email.
      let ownerPriceRuns: OwnerPriceGate
      // No type annotation: send_runs_request_test runs this prelude as plain JS.
      let runsSealedRevisionId = null
      let runsSealedSource = null
      let approvedRunPdfs: Map<string, Uint8Array> = new Map()
      {
        const sealedRuns = sealedSendSource(await sourceScopeRevisionReadRuns, job.id)
        runsSealedSource = sealedRuns
        if (sealedRuns.kind === 'sealed') runsSealedRevisionId = sealedRuns.revision_id
        if (sealedRuns.kind === 'refused') {
          console.log('[send-quote] send-runs sealed revision refused', JSON.stringify({
            job_id: job.id, code: sealedRuns.body.code, reason: sealedRuns.body.reason,
          }))
          return jsonResponse(sealedRuns.body, sealedRuns.status, corsHeaders)
        }
        // TK-S28: no run price reaches a customer without the owner-approved
        // price on the named saved revision. Before any claim or email.
        ownerPriceRuns = await ownerPriceGate(sb, job.id, sealedRuns)
        if (ownerPriceRuns.kind === 'refused') {
          console.log('[send-quote] send-runs owner price approval refused', JSON.stringify({
            job_id: job.id, code: ownerPriceRuns.body.code,
          }))
          return jsonResponse(ownerPriceRuns.body, ownerPriceRuns.status, corsHeaders)
        }
        // An approved saved revision: every run PDF must be one the revision
        // recorded before the owner's price decision. Read once here; the
        // email carries these bytes, never the URL. Before any claim or email.
        if (ownerPriceRuns.kind === 'approved') {
          const checkedRunPdfs = await approvedQuotePdfsByLabel(ownerPriceRuns, run_pdfs)
          if (!checkedRunPdfs.ok) {
            console.log('[send-quote] send-runs quote PDF refused', JSON.stringify({
              job_id: job.id, code: checkedRunPdfs.body.code,
            }))
            return jsonResponse(checkedRunPdfs.body, checkedRunPdfs.status, corsHeaders)
          }
          approvedRunPdfs = checkedRunPdfs.byLabel
        }
        const runsSource = quoteSendBuildSource(sealedRuns, job)
        job.scope_json = runsSource.scope_json
        job.pricing_json = runsSource.pricing_json
      }

      const pj = typeof job.pricing_json === 'string' ? JSON.parse(job.pricing_json) : (job.pricing_json || {})
      const runs = pj.runs || []
      if (runs.length === 0) return jsonResponse({ error: 'No runs in pricing_json' }, 400, corsHeaders)

      // ── Server-side pricing gate (same contract as the single-doc send path) ──
      {
        const gateErr = quotePricingGateError(pj)
        if (gateErr) return jsonResponse({ error: gateErr }, 400, corsHeaders)
        // Each party is quoted only what is on the runs: they must add up to the job.
        const addUp = runsDoNotAddUpRefusal(pj)
        if (addUp) {
          console.log('[send-quote] send-runs runs do not add up', JSON.stringify({
            job_id: job.id, runs_total_inc: addUp.body.runs_total_inc, job_total_inc: addUp.body.job_total_inc,
          }))
          return jsonResponse(addUp.body, addUp.status, corsHeaders)
        }
      }

      const contacts = job.job_contacts || []
      const primaryContact = contacts.find((c: any) => c.is_primary) || { client_name: job.client_name, client_email: job.client_email }

      const jobClaim = await claimJobSendRuns(sb, job.id)
      if (jobClaim.status === 'error') {
        return jsonResponse({ error: 'Failed to claim quote send for this job' }, 500, corsHeaders)
      }
      if (jobClaim.status !== 'claimed') {
        return jsonResponse({
          error: 'Quote send already in progress for this job',
          code: 'send_runs_in_progress',
        }, 409, corsHeaders)
      }

      try {
      // Ruling 18 K2: a fence or patio bundle goes only from its sealed,
      // newest revision, with run PDFs recorded on it. Judged under the job
      // claim, before any document is made or emailed: refused while the
      // switch is on (the finally below releases the claim), recorded and
      // sent as today while it is off (sealed_send_guard.ts).
      // Switch on and passed: each checked run PDF, pinned at its content
      // address. The run documents link to the copies and the email attaches
      // the checked bytes, never the caller's URL (null while the switch is off).
      let sealedRunPdfs: Map<string, { bytes: Uint8Array, url: string }> | null = null
      {
        const sealedGuardRuns = await judgeSealedSend(sb, {
          path: 'send-runs', job_id: job.id, job_type: job.type, sealed: runsSealedSource, run_pdfs,
        }, { storageBaseUrl: SUPABASE_URL })
        if (sealedGuardRuns.kind === 'miss') {
          await recordSealedSendMiss(sb, sealedGuardRuns, {
            job_id: job.id, path: 'send-runs', document_id: null,
            sender_mode: sendAuthMode, sender_user_id: sendAuthUser?.id ?? null,
            caller: sealedSendCaller(req, requestBody),
          })
          if (sealedGuardRuns.switch_on) {
            console.log('[send-quote] send-runs sealed send refused', JSON.stringify({
              job_id: job.id, code: sealedGuardRuns.body.code, reason: sealedGuardRuns.reason,
            }))
            return jsonResponse(sealedGuardRuns.body, sealedGuardRuns.status, corsHeaders)
          }
        }
        if (sealedGuardRuns.kind === 'pass' && sealedGuardRuns.switch_on && sealedGuardRuns.verified_run_pdfs) {
          sealedRunPdfs = new Map()
          for (const [label, pdf] of sealedGuardRuns.verified_run_pdfs) {
            const pinned = await pinSealedQuotePdf(sb, job.id, pdf)
            if (!pinned.ok) {
              const failed = sealedCopyFailed(runsSealedRevisionId)
              await recordSealedSendMiss(sb, failed, {
                job_id: job.id, path: 'send-runs', document_id: null,
                sender_mode: sendAuthMode, sender_user_id: sendAuthUser?.id ?? null,
                caller: sealedSendCaller(req, requestBody),
              })
              console.log('[send-quote] send-runs sealed copy not made', JSON.stringify({ job_id: job.id }))
              return jsonResponse(failed.body, failed.status, corsHeaders)
            }
            sealedRunPdfs.set(label, { bytes: pdf.bytes, url: pinned.url })
          }
        }
      }
      const { data: existingQuoteRows, error: existingQuoteError } = await sb.from('job_documents')
        .select('id, type, run_label, job_contact_id, sent_to_client, sent_at, created_at, version, send_claimed_at, share_token, quote_number, superseded_at, accepted_at, data_snapshot_json')
        .eq('job_id', job.id)
        .eq('type', 'quote')
        .is('superseded_at', null)
      if (existingQuoteError) {
        console.error('[send-quote] send-runs existing quote read failed:', existingQuoteError.message || String(existingQuoteError))
        return jsonResponse({ error: 'Failed to load existing quote documents' }, 500, corsHeaders)
      }
      const existingQuoteDocs: SendRunExistingDocument[] = Array.isArray(existingQuoteRows)
        ? existingQuoteRows.filter((row: SendRunExistingDocument) => typeof row?.id === 'string' && row.id)
        : []

      // One job_document per run per party. Reuse an existing published or
      // unpublished row for that job+run+contact so a retry cannot mint a
      // second pack. Concurrent callers are fenced by the job claim above.
      const createdDocs: any[] = []
      const publishedExistingDocs: any[] = []
      const claimedDocs: QuoteSendDocumentClaim[] = []
      const keepProviderKeyIds = new Set<string>()
      const markSendRunsProviderAttempt = (
        docs: Array<{ id?: string | null } | null | undefined> | null | undefined,
      ) => {
        for (const doc of docs || []) {
          const id = typeof doc?.id === 'string' ? doc.id.trim() : ''
          if (id) keepProviderKeyIds.add(id)
        }
      }
      const revertSendRunsDocumentClaims = async (
        claims: QuoteSendDocumentClaim[],
        forceKeep = false,
      ) => {
        const keep: QuoteSendDocumentClaim[] = []
        const clear: QuoteSendDocumentClaim[] = []
        for (const claim of claims) {
          if (forceKeep || keepProviderKeyIds.has(claim.id)) keep.push(claim)
          else clear.push(claim)
        }
        if (keep.length) {
          const kept = await revertQuoteDocumentSendClaims(sb, keep, 'keep_provider_key')
          if (kept.error) return kept
        }
        if (clear.length) {
          return await revertQuoteDocumentSendClaims(sb, clear, 'pre_send')
        }
        return { error: null }
      }
      const emailsByRecipient: Record<string, { name: string, email: string, docs: any[], runs: any[] }> = {}

      const rememberExisting = (doc: SendRunExistingDocument) => {
        if (!existingQuoteDocs.some((row) => row.id === doc.id)) existingQuoteDocs.push(doc)
      }
      const addRecipientDoc = (
        email: string | null | undefined,
        name: string | null | undefined,
        doc: { id?: string; share_token?: string | null; quote_number?: string | null },
        run: any,
      ) => {
        const dest = quoteSendRecipientKey(email)
        if (!dest || !doc?.id) return
        if (!emailsByRecipient[dest]) {
          emailsByRecipient[dest] = { name: name || '', email: dest, docs: [], runs: [] }
        }
        emailsByRecipient[dest].docs.push(doc)
        emailsByRecipient[dest].runs.push(run)
      }
      const claimWorkingDoc = async (doc: { id?: string }): Promise<'claimed' | 'unavailable' | 'error'> => {
        if (typeof doc?.id !== 'string' || !doc.id) return 'error'
        const claimed = await claimQuoteDocumentSendForGroupedRuns(sb, doc.id)
        if (claimed.status === 'claimed') {
          claimedDocs.push(claimed)
          createdDocs.push(doc)
          return 'claimed'
        }
        return claimed.status
      }
      const refuseWorkingClaim = async (status: 'unavailable' | 'error') => {
        const released = await revertQuoteDocumentSendClaims(sb, claimedDocs)
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claims')
          || (status === 'error'
            ? jsonResponse({ error: 'Failed to claim quote document for send' }, 500, corsHeaders)
            : jsonResponse({
              error: 'Quote send already in progress for this job',
              code: 'send_runs_in_progress',
            }, 409, corsHeaders))
      }
      const abortAfterDocumentClaimRelease = async (
        forceKeep: boolean,
        fallback: Response,
      ): Promise<Response> => {
        const released = await revertSendRunsDocumentClaims(claimedDocs, forceKeep)
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release quote send claims')
          || fallback
      }

      for (const run of runs) {
        const neighbour = run.neighbour_id ? contacts.find((c: any) => !c.is_primary && c.assigned_runs?.includes?.(run.run_label)) : null

        // Client document for this run
        const runPdfUrl = sealedRunPdfs?.get(run.run_label)?.url || run_pdfs?.[run.run_label] || null
        const clientKey = { runLabel: normaliseQuoteRunLabel(run.run_label) || '', jobContactId: primaryContact.id || null }
        const clientResolution = resolveSendRunDocument(existingQuoteDocs, clientKey)
        let clientDoc: any = null
        if (clientResolution.action === 'use_published') {
          clientDoc = clientResolution.document
          publishedExistingDocs.push(clientDoc)
        } else if (clientResolution.action === 'reuse_unpublished') {
          clientDoc = clientResolution.document
          const clientClaim = await claimWorkingDoc(clientDoc)
          if (clientClaim !== 'claimed') return await refuseWorkingClaim(clientClaim)
          const clientEmail = primaryContact.client_email || job.client_email
          addRecipientDoc(clientEmail, primaryContact.client_name || job.client_name, clientDoc, run)
        } else {
          const clientQuoteNumber = await mintSendRunQuoteNumber(
            sb,
            sendRunQuoteNumberFallback({
              jobNumber: job.job_number,
              runLabel: run.run_label,
              party: 'client',
            }),
          )
          const { data: insertedClient } = await persistSendRunRows(sb, 'job_documents', {
            job_id: job.id,
            type: 'quote',
            run_label: run.run_label,
            job_contact_id: primaryContact.id || null,
            quote_number: clientQuoteNumber,
            pdf_url: runPdfUrl,
            sent_to_client: false,
            sent_at: null,
            data_snapshot_json: { run },
          }).select('id, share_token, quote_number, run_label, data_snapshot_json').single()
          clientDoc = insertedClient
            ? { ...insertedClient, run_label: insertedClient.run_label, data_snapshot_json: insertedClient.data_snapshot_json || { run } }
            : null
          if (clientDoc) {
            rememberExisting({
              id: clientDoc.id,
              type: 'quote',
              run_label: normaliseQuoteRunLabel(run.run_label),
              job_contact_id: primaryContact.id || null,
              sent_to_client: false,
              sent_at: null,
              share_token: clientDoc.share_token,
              quote_number: clientDoc.quote_number,
              superseded_at: null,
              accepted_at: null,
            })
            const insertedClientClaim = await claimWorkingDoc(clientDoc)
            if (insertedClientClaim !== 'claimed') return await refuseWorkingClaim(insertedClientClaim)
            const clientEmail = primaryContact.client_email || job.client_email
            addRecipientDoc(clientEmail, primaryContact.client_name || job.client_name, clientDoc, run)
          }
        }

        if (clientDoc) {
          await persistSendRunRows(sb, 'run_acceptances', {
            job_id: job.id,
            job_contact_id: primaryContact.id || contacts[0]?.id,
            job_document_id: clientDoc.id,
            run_label: run.run_label,
            status: 'pending',
          }).then(() => {}, () => {})
        }

        // Neighbour document for this run (if neighbour exists)
        if (neighbour && neighbour.client_email) {
          const neighbourKey = { runLabel: normaliseQuoteRunLabel(run.run_label) || '', jobContactId: neighbour.id || null }
          const neighbourResolution = resolveSendRunDocument(existingQuoteDocs, neighbourKey)
          let nbDoc: any = null
          if (neighbourResolution.action === 'use_published') {
            nbDoc = neighbourResolution.document
            publishedExistingDocs.push(nbDoc)
          } else if (neighbourResolution.action === 'reuse_unpublished') {
            nbDoc = neighbourResolution.document
            const neighbourClaim = await claimWorkingDoc(nbDoc)
            if (neighbourClaim !== 'claimed') return await refuseWorkingClaim(neighbourClaim)
            addRecipientDoc(neighbour.client_email, neighbour.client_name, nbDoc, run)
          } else {
            const neighbourQuoteNumber = await mintSendRunQuoteNumber(
              sb,
              sendRunQuoteNumberFallback({
                jobNumber: job.job_number,
                runLabel: run.run_label,
                party: 'neighbour',
              }),
            )
            const { data: insertedNeighbour } = await persistSendRunRows(sb, 'job_documents', {
              job_id: job.id,
              type: 'quote',
              run_label: run.run_label,
              job_contact_id: neighbour.id,
              quote_number: neighbourQuoteNumber,
              pdf_url: runPdfUrl,
              sent_to_client: false,
              sent_at: null,
              data_snapshot_json: { run },
            }).select('id, share_token, quote_number, run_label, data_snapshot_json').single()
            nbDoc = insertedNeighbour
              ? { ...insertedNeighbour, run_label: insertedNeighbour.run_label, data_snapshot_json: insertedNeighbour.data_snapshot_json || { run } }
              : null
            if (nbDoc) {
              rememberExisting({
                id: nbDoc.id,
                type: 'quote',
                run_label: normaliseQuoteRunLabel(run.run_label),
                job_contact_id: neighbour.id,
                sent_to_client: false,
                sent_at: null,
                share_token: nbDoc.share_token,
                quote_number: nbDoc.quote_number,
                superseded_at: null,
                accepted_at: null,
              })
              const insertedNeighbourClaim = await claimWorkingDoc(nbDoc)
              if (insertedNeighbourClaim !== 'claimed') return await refuseWorkingClaim(insertedNeighbourClaim)
              addRecipientDoc(neighbour.client_email, neighbour.client_name, nbDoc, run)
            }
          }

          if (nbDoc) {
            await persistSendRunRows(sb, 'run_acceptances', {
              job_id: job.id,
              job_contact_id: neighbour.id,
              job_document_id: nbDoc.id,
              run_label: run.run_label,
              status: 'pending',
            }).then(() => {}, () => {})
          }
        }

        // Write structured run_line_items for AI queryability
        const itemRows = (run.items || []).map((item: any, idx: number) => ({
          org_id: DEFAULT_ORG_ID,
          job_id: job.id,
          run_label: run.run_label,
          job_contact_id: neighbour?.id || null,
          description: item.description,
          quantity: item.quantity || 1,
          unit: item.unit || null,
          unit_price_ex: item.unit_price_ex || 0,
          line_total_ex: item.line_total_ex || 0,
          allocation: item.allocation || 'shared',
          split_pct: item.split_pct ?? 50,
          allocation_note: item.allocation_note || null,
          client_amount_ex: item.client_amount_ex || 0,
          neighbour_amount_ex: item.neighbour_amount_ex || 0,
          sort_order: idx,
        }))
        if (itemRows.length > 0) {
          // Clear existing items for this run, then insert fresh
          await sb.from('run_line_items').delete().eq('job_id', job.id).eq('run_label', run.run_label)
          await persistSendRunRows(sb, 'run_line_items', itemRows)
        }
      }

      // Switch on: every run document about to be emailed links to its run's
      // pinned copy, including one reused from an earlier attempt that still
      // links to an older upload. A row that cannot be written refuses.
      if (sealedRunPdfs) {
        const idsByUrl = new Map<string, string[]>()
        for (const recipient of Object.values(emailsByRecipient)) {
          recipient.docs.forEach((d: any, i: number) => {
            const url = sealedRunPdfs?.get(recipient.runs[i]?.run_label)?.url
            if (url && typeof d?.id === 'string') idsByUrl.set(url, [...(idsByUrl.get(url) || []), d.id])
          })
        }
        for (const [url, ids] of idsByUrl) {
          if (!await linkDocumentsToSealedCopy(sb, [...new Set(ids)], url)) {
            const failed = sealedCopyFailed(runsSealedRevisionId)
            await recordSealedSendMiss(sb, failed, {
              job_id: job.id, path: 'send-runs', document_id: null,
              sender_mode: sendAuthMode, sender_user_id: sendAuthUser?.id ?? null,
              caller: sealedSendCaller(req, requestBody),
            })
            return await abortAfterDocumentClaimRelease(false, jsonResponse(failed.body, failed.status, corsHeaders))
          }
        }
      }

      // Documents already published on an earlier call with no owner price
      // decision: move a record a failure left claimed to sent. Never resends.
      if (ownerPriceRuns.kind === 'legacy_unapproved') {
        for (const published of publishedExistingDocs) {
          if (typeof published?.id !== 'string') continue
          await markUnapprovedLegacySendSent(sb, {
            send_key: unapprovedSendKeyForDocument(published.id),
            job_id: job.id, path: 'send-runs', document_id: published.id,
          })
        }
      }

      // ── Cap 0 quote_revision precompute for /send-runs (Job Release Packet V1) ──
      // Per Codex stop-gate review (task-molbo0d5-4v6crc) we record the
      // quote_revisions row ONLY at the release moment (post-Resend success +
      // jobs.status flip), not pre-Resend. This precomputes the per-run scope
      // summary + neighbour flag + first-client-doc reference that the
      // post-flip recordReleasedQuoteRevision call needs.
      const firstClientDocForRev = createdDocs[0] || publishedExistingDocs[0] || null
      const anyRunPdfUrl = (sealedRunPdfs && [...sealedRunPdfs.values()][0]?.url) ||
        (run_pdfs && Object.values(run_pdfs).find((u): u is string => typeof u === 'string' && u.length > 0)) || ''
      const runsScopeSummary = runs.map((r: any) => ({
        run_label: String(r.run_label),
        run_name: r.run_name ? String(r.run_name) : null,
        neighbour_id: r.neighbour_id ? String(r.neighbour_id) : null,
        items_count: Array.isArray(r.items) ? r.items.length : 0,
      }))
      const anyNeighbourBound = runs.some((r: any) => !!r.neighbour_id)

      // Send emails grouped by recipient
      const viewBaseUrl = customerSendQuoteUrl(CUSTOMER_HOST, SUPABASE_URL, 'view')
      // Customer 3D view: a third button only when the sealed revision this
      // send releases has a saved customer model (customer_model.ts).
      const runsHasModel = await scopeRevisionHasCustomerModel(sb, runsSealedRevisionId)
      let emailsSent = 0
      let primarySent = false
      const successfulEmails: string[] = []
      const primaryEmail = quoteSendRecipientKey(primaryContact.client_email || job.client_email)

      for (const [email, recipient] of Object.entries(emailsByRecipient)) {
        const runLinks = recipient.docs.map((doc: any, i: number) => {
          const run = recipient.runs[i]
          return `<a href="${viewBaseUrl}?token=${doc.share_token}" style="display:block;padding:12px 16px;margin:8px 0;background:#f8f9fa;border-radius:8px;border-left:3px solid #F15A29;text-decoration:none;color:#293C46;font-weight:600;">${run.run_name || run.run_label || 'Fence run'} - View &amp; Accept &rarr;</a>`
        }).join('')
        // The recipient's own first quote token: never another party's link.
        const model3dToken = runsHasModel ? recipient.docs.find((d: any) => d?.share_token)?.share_token : null
        const emailHtml = buildRunsQuoteEmail({
          recipientName: recipient.name,
          message: message || '',
          suburb: job.site_suburb || '',
          runCount: recipient.runs.length,
          runLinks,
          model3dUrl: model3dToken ? customer3dLink(CUSTOMER_3D_PAGE_URL, model3dToken, CUSTOMER_HOST, 'fence') : null,
        })

        try {
          // Build attachments from PDFs (if available)
          const attachments: any[] = []
          if (run_pdfs) {
            for (const run of recipient.runs) {
              const pdfUrl = run_pdfs[run.run_label || '']
              const filename = `Quote_${job.job_number || 'SWF'}_${run.run_label || 'RUN'}.pdf`
              if (ownerPriceRuns.kind === 'approved' || sealedRunPdfs) {
                // Only bytes checked against the revision (owner approval, or
                // the sealed-send guard with its switch on); never the URL.
                const checkedBytes = approvedRunPdfs.get(run.run_label || '') ||
                  sealedRunPdfs?.get(run.run_label || '')?.bytes
                if (checkedBytes) {
                  attachments.push({ content: quotePdfBase64(checkedBytes), filename })
                }
              } else if (pdfUrl) {
                attachments.push({ path: pdfUrl, filename })
              }
            }
          }

          const emailPayload: any = {
            from: `${FROM_NAME} <${FROM_EMAIL}>`,
            reply_to: getClientReplyTo(job?.type, job?.job_number),
            to: [email],
            cc: [getDivisionInbox(job.type), 'admin@secureworkswa.com.au'],
            subject: `Your Fencing Quote - ${job.job_number || ''} - SecureWorks Group`,
            html: emailHtml,
          }
          if (attachments.length > 0) emailPayload.attachments = attachments

          const jobLease = await touchJobSendRunsClaim(sb, job.id, jobClaim.claimed_at)
          const jobLeaseOutcome = classifySendClaimLease(jobLease)
          if (jobLeaseOutcome === 'error') {
            console.error(
              '[send-quote] send-runs job lease refresh failed:',
              jobLease.error?.message || String(jobLease.error),
            )
            return await abortAfterDocumentClaimRelease(
              true,
              jsonResponse({ error: 'Failed to refresh quote send claim' }, 500, corsHeaders),
            )
          }
          if (jobLeaseOutcome === 'lost') {
            return await abortAfterDocumentClaimRelease(
              false,
              jsonResponse({
                error: 'Quote send already in progress for this job',
                code: 'send_runs_in_progress',
              }, 409, corsHeaders),
            )
          }
          if (jobLease.claimed_at) jobClaim.claimed_at = jobLease.claimed_at
          const groupedLease = await touchGroupedQuoteDocumentSendClaims(
            sb,
            claimedDocs,
            [
              ...claimedDocs.map((claim) => claim.id),
              ...recipient.docs.map((doc: { id?: string }) => doc?.id),
            ],
          )
          if (groupedLease.outcome === 'error') {
            console.error(
              '[send-quote] send-runs document lease refresh failed:',
              groupedLease.error?.message || String(groupedLease.error),
            )
            return await abortAfterDocumentClaimRelease(
              true,
              jsonResponse({ error: 'Failed to refresh quote send claim' }, 500, corsHeaders),
            )
          }
          if (groupedLease.outcome !== 'owned') continue
          const groupSend = await ensureQuoteGroupEmailSendKey(sb, {
            jobId: job.id,
            recipientEmail: email,
            documentIds: recipient.docs.map((doc: { id?: string }) => doc?.id),
          })
          if (groupSend.status === 'error' || groupSend.status !== 'ready') {
            console.error(
              '[send-quote] send-runs group send record failed:',
              groupSend.status === 'error' ? groupSend.error : groupSend.status,
            )
            return await abortAfterDocumentClaimRelease(
              true,
              jsonResponse({ error: 'Failed to load quote group send record' }, 500, corsHeaders),
            )
          }

          // A send with no owner price decision is recorded for each of this
          // email's documents before it goes, best effort: a record that
          // cannot be written is logged and the email goes as today.
          const recipientDocIds = recipient.docs
            .map((doc: { id?: string }) => doc?.id)
            .filter((id: unknown): id is string => typeof id === 'string')
          if (ownerPriceRuns.kind === 'legacy_unapproved') {
            for (const docId of recipientDocIds) {
              await claimUnapprovedLegacySend(sb, {
                send_key: unapprovedSendKeyForDocument(docId),
                job_id: job.id, path: 'send-runs', document_id: docId,
                scope_revision_id: ownerPriceRuns.scope_revision_id,
              })
            }
          }

          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${RESEND_API_KEY}`,
              ...resendIdempotencyHeaders(groupSend.resend_idempotency_key),
            },
            body: JSON.stringify(emailPayload)
          })
          if (resendRes.ok) {
            if (ownerPriceRuns.kind === 'legacy_unapproved') {
              for (const docId of recipientDocIds) {
                await markUnapprovedLegacySendSent(sb, {
                  send_key: unapprovedSendKeyForDocument(docId),
                  job_id: job.id, path: 'send-runs', document_id: docId,
                })
              }
            }
            markSendRunsProviderAttempt(recipient.docs)
            emailsSent++
            successfulEmails.push(email)
            if (primaryEmail && email === primaryEmail) primarySent = true
          } else if (!resendResponseIsDefinitivePreSendRejection(resendRes.status)) {
            markSendRunsProviderAttempt(recipient.docs)
          } else {
            const retired = await retireQuoteGroupEmailSendKey(sb, {
              jobId: job.id,
              recipientEmail: email,
              resendIdempotencyKey: groupSend.resend_idempotency_key,
            })
            if (retired.status !== 'retired') {
              console.error(
                '[send-quote] send-runs group send record retire failed:',
                retired.status === 'error' ? retired.error : retired.status,
              )
              return await abortAfterDocumentClaimRelease(
                true,
                jsonResponse({ error: 'Failed to retire quote group send key' }, 500, corsHeaders),
              )
            }
          }
        } catch (e: any) {
          markSendRunsProviderAttempt(recipient.docs)
          console.log(`[send-runs] Failed to email ${email}:`, e.message)
        }
      }

      // Stamp sent_at / sent_to_client per successful recipient, not from
      // the primary result alone. Neighbour docs stay unpublished when that
      // email failed; a neighbour-only success still publishes those docs.
      // Job draft→quoted requires durable primary-client publication (ADR),
      // not only a newly successful primary email. A stamp failure after
      // Resend success fails the handler and reverts unpublished claims so a
      // retry publishes the same documents instead of minting twins.
      const publishedDocIds = documentIdsPublishedForSuccessfulSends(
        Object.values(emailsByRecipient),
        successfulEmails,
      )
      if (publishedDocIds.length > 0) {
        const sentAt = new Date().toISOString()
        const publishedClaims = claimsForDocumentIds(claimedDocs, publishedDocIds)
        const publishedDocs = createdDocs.filter((d: any) => publishedDocIds.includes(d.id))
        if (
          publishedDocs.length !== publishedDocIds.length ||
          publishedClaims.length !== publishedDocIds.length
        ) {
          return await abortAfterDocumentClaimRelease(
            true,
            jsonResponse({ error: 'Failed to persist quote trade pack' }, 500, corsHeaders),
          )
        }
        const persisted = await persistTradePacksWhileHoldingSendClaims(sb, {
          documents: publishedDocs.map((d: any) => ({
            id: d.id,
            quote_number: d.quote_number || null,
            sent_at: sentAt,
            claim_token: publishedClaims.find((claim) => claim.id === d.id)?.token || null,
            run_label: d.run_label || null,
            run_snapshot: d.data_snapshot_json?.run ?? null,
          })),
          jobType: job.type,
          scopeJson: job.scope_json,
          pricingJson: pj,
          customer: {
            name: job.client_name,
            phone: job.client_phone,
            email: job.client_email,
            site_address: job.site_address,
            site_suburb: job.site_suburb,
          },
        })
        if (persisted.status === 'lease_error' || persisted.status === 'lease_lost') {
          return await abortAfterDocumentClaimRelease(
            true,
            jsonResponse({ error: 'Failed to refresh quote send claim' }, 500, corsHeaders),
          )
        }
        if (persisted.status !== 'persisted') {
          return await abortAfterDocumentClaimRelease(
            true,
            jsonResponse({ error: 'Failed to persist quote trade pack' }, 500, corsHeaders),
          )
        }
        const published = await publishQuoteDocumentsSendOrRevertWhileHolding(
          sb,
          publishedClaims,
          new Date(sentAt),
        )
        if (!published.published) {
          const leaseFailed = published.lease === 'error' || published.lease === 'lost'
          return await abortAfterDocumentClaimRelease(
            true,
            jsonResponse({
              error: published.release_error
                ? 'Failed to release quote send claims'
                : leaseFailed
                ? 'Failed to refresh quote send claim'
                : 'Failed to record quote send publication',
            }, 500, corsHeaders),
          )
        }
        // Successful recipients are published. Failed-recipient claims stay
        // unpublished and must be released now, or the neighbour stays locked
        // until the 15m TTL. Token-fenced revert cannot clear a published row.
        // Attempted leftovers keep the first provider key; never-fetched
        // leftovers may clear it.
        const leftoverClaims = claimsNotInDocumentIds(claimedDocs, publishedDocIds)
        if (leftoverClaims.length > 0) {
          const leftover = await revertSendRunsDocumentClaims(leftoverClaims)
          if (leftover.error) {
            console.error('[send-quote] send-runs leftover claim revert failed:', leftover.error.message || String(leftover.error))
            return jsonResponse({ error: 'Failed to release leftover quote send claims' }, 500, corsHeaders)
          }
        }
      } else if (claimedDocs.length > 0) {
        const released = await revertSendRunsDocumentClaims(claimedDocs)
        if (released.error) {
          console.error('[send-quote] send-runs claim revert failed:', released.error.message || String(released.error))
          return jsonResponse({ error: 'Failed to release quote send claims' }, 500, corsHeaders)
        }
      }


      const sendOutcome = sendRunsSendOutcome({
        emailsSent,
        recipientsAssembled: Object.keys(emailsByRecipient).length,
        publishedExistingCount: publishedExistingDocs.length,
        claimedCount: claimedDocs.length,
      })
      if (!sendOutcome.success) {
        return jsonResponse({
          success: false,
          error: sendOutcome.error,
          code: sendOutcome.code,
          emails_sent: emailsSent,
        }, sendOutcome.httpStatus, corsHeaders)
      }

      // Retire each party's older duplicate run documents, keeping only the
      // document that is published for that party now. Old duplicate links
      // then forward to the party's current quote instead of staying
      // separately acceptable. A failed write is loud (500); the retry takes
      // the already-published path and finishes the retirement.
      {
        const retired = await retireOtherPublishedPartyRunDocuments(sb, {
          jobId: job.id,
          keepIds: [
            ...publishedDocIds,
            ...publishedExistingDocs.map((d: any) => d?.id).filter((id: unknown) => typeof id === 'string'),
          ],
        })
        if (!retired.ok) {
          console.error('[send-quote] send-runs party retirement failed:', retired.error)
          return jsonResponse({
            error: 'Failed to supersede prior quote documents',
            code: 'quote_supersede_failed',
          }, 500, corsHeaders)
        }
        if (retired.retiredIds.length) {
          console.log(`[send-quote] send-runs retired ${retired.retiredIds.length} older party run document(s) for job ${job.id}`)
        }
      }

      // Per ADR 2026-04-27: 'quoted' = quote sent to the primary client.
      // A neighbour-only success does NOT release the quote.
      // Use durable publication: a primary email this request, OR a current
      // already-published primary document (including alreadyComplete retry
      // after a prior partial publication). Never regress an already
      // accepted / scheduled / in_progress / complete / invoiced job.
      // We gate canonical emits on the UPDATE's affected-row count (not a pre-select),
      // so a concurrent writer that moved the job out of 'draft' between read and write
      // cannot cause a false canonical release event.
      let transitioned = false
      const primaryPublicationSatisfied = sendRunsPrimaryClientPublicationSatisfied({
        primarySentThisRequest: primarySent,
        publishedExistingDocs,
        primaryJobContactId: primaryContact.id || null,
      })
      if (primaryPublicationSatisfied) {
        const { data: updatedRows } = await sb.from('jobs')
          .update({ status: 'quoted', quoted_at: new Date().toISOString() })
          .eq('id', job.id)
          .eq('status', 'draft')
          .select('id')
        transitioned = Array.isArray(updatedRows) && updatedRows.length > 0
      } else {
        console.log(`[send-runs] Primary client publication not satisfied (primaryEmail=${primaryEmail || '(none)'}, emailsSent=${emailsSent}, publishedExisting=${publishedExistingDocs.length}). Leaving job unquoted.`)
      }

      // Analytics event (preserved): records the runs-bundle send attempt regardless of outcome.
      // job_id is now the row uuid (was previously job_number || id, which wrote a number string
      // into a uuid column). This adjustment ships with the send-runs release-truth refactor.
      insertCapturedEvidence(sb, {
        event_type: 'quote.runs_sent',
        source: 'send-quote',
        occurred_at: new Date().toISOString(),
        recorded_at: new Date().toISOString(),
        entity_type: 'job',
        entity_id: job.id,
        job_id: job.id,
        payload: {
          run_count: runs.length,
          docs_created: createdDocs.length,
          emails_sent: emailsSent,
          primary_sent: primarySent,
          released: transitioned,
          job_number: job.job_number,
        },
        metadata: {},
      }).then(() => {}, () => {})

      // Canonical release events — only when this call's UPDATE actually flipped
      // the job from 'draft' to 'quoted'. Resends on an already-quoted/accepted/etc.
      // job no-op the UPDATE (zero affected rows) and emit nothing here.
      if (transitioned) {
        const nowIso = new Date().toISOString()
        const totalIncGST = pj?.totalIncGST ?? pj?.total ?? pj?.grandTotal ?? 0
        const firstClientDoc = createdDocs[0]

        // ── Loop 3 / P2 V2 augmentation prep (send-runs) ──
        let v2InputsRuns: Omit<V2AugmentationInput, 'release_id'> | null = null
        try {
          const [{ data: contactRows }, { data: mediaRows }] = await Promise.all([
            sb.from('job_contacts')
              .select('id, contact_type, is_primary, contact_label, client_name, client_email, client_phone, assigned_runs, share_percentage')
              .eq('job_id', job.id),
            sb.from('job_media')
              .select('id, type, phase, storage_url, label, taken_at, lat, lng')
              .eq('job_id', job.id),
          ])
          v2InputsRuns = {
            job_id: job.id,
            version: 1,
            released_via: 'send-quote/send-runs',
            released_at: nowIso,
            released_by_user_id: (job as any).created_by ?? null,
            job_row: {
              id: job.id,
              type: job.type ?? 'fencing',
              org_id: (job as any).org_id ?? DEFAULT_ORG_ID,
              client_name: job.client_name ?? null,
              client_email: job.client_email ?? null,
              client_phone: (job as any).client_phone ?? null,
              site_address: job.site_address ?? null,
              site_suburb: job.site_suburb ?? null,
              site_lat: (job as any).site_lat ?? null,
              site_lng: (job as any).site_lng ?? null,
              job_number: job.job_number ?? null,
              ghl_contact_id: (job as any).ghl_contact_id ?? null,
              xero_contact_id: (job as any).xero_contact_id ?? null,
              scope_json: (job as any).scope_json ?? null,
              pricing_json: pj ?? null,
              notes: (job as any).notes ?? null,
            },
            contacts: contactRows ?? [],
            media: mediaRows ?? [],
            quote_pdf_url: anyRunPdfUrl,
            quote_pdf_size_bytes: null,
            email_subject: 'Your fencing quote from SecureWorks Group',
            email_custom_message: '',
            email_template_version: 'v1',
            scoper_name: 'The SecureWorks Team',
            resend_message_id: null,
            primary_recipient_email: primaryContact.client_email || job.client_email || '',
            per_contact_pdfs: [],
            terms_valid_days: 30,
            terms_payment_terms: getDepositTermsString(getDepositPct(job.type, job.pricing_json)),
            terms_deposit_pct: getDepositPct(job.type, job.pricing_json),
            scoper_user_id: (job as any).created_by ?? null,
            scoper_user_name: null,
            scoped_at: null,
            override_operator_allowlist: [],
            pdf_sha256: '',
            email_html_sha256: '',
          }
        } catch (e: any) {
          console.error('[v2-augmentation-prefetch-fail]', JSON.stringify({
            job_id: job.id,
            handler: 'send-quote/send-runs',
            error: e?.message ?? String(e),
            note: 'V2 columns left NULL; V1 release-truth path proceeds',
          }))
        }

        // Cap 0 quote_revisions: record the released row HERE for /send-runs.
        // Atomic with the release moment. One revision per call regardless of
        // run count; manifest captures all runs in scope_snapshot.runs[].
        let releasedRevisionIdRuns: string | null = null
        if (firstClientDocForRev?.id) {
          releasedRevisionIdRuns = await recordReleasedQuoteRevision(sb, {
            job_id: job.id,
            job_document_id: firstClientDocForRev.id,
            version: 1,
            recipient_email: primaryContact.client_email || job.client_email || '',
            recipient_label: primaryContact.client_name || null,
            build_kind: 'fence',
            neighbours_required: anyNeighbourBound,
            scope: {
              client_name: job.client_name || null,
              site_address: job.site_address || null,
              site_suburb: job.site_suburb || null,
              job_type: job.type || 'fencing',
              job_number: job.job_number || null,
              runs: runsScopeSummary,
            },
            pricing_json: pj,
            pdf_url: anyRunPdfUrl,
            released_via: 'send-quote/send-runs',
            org_id: DEFAULT_ORG_ID,
            v2_inputs: v2InputsRuns,
            source_scope_revision: sourceScopeRevisionReadRuns,
          }, { handler: 'send-quote/send-runs', job_id: job.id })
        }
        // Customer 3D view: every run document of this call names the call's
        // release, so each recipient's own token reaches the sealed model.
        if (runsHasModel && releasedRevisionIdRuns) {
          await stampRunDocumentsRelease(
            sb,
            [...createdDocs, ...publishedExistingDocs].map((d: any) => d?.id),
            releasedRevisionIdRuns,
            { job_id: job.id },
          )
        }

        // N2 — see send-quote/send above. Structured body_preview so the
        // extractor pre-filter doesn't skip with "quote quote.sent <UUID>".
        const qsBodyPreviewRuns = [
          `Quote ${job.job_number || ''} → ${job.client_name || ''} (${job.type || 'fencing'})`.trim(),
          totalIncGST ? `$${Number(totalIncGST).toFixed(2)} inc GST` : '',
          job.site_address ? `at ${job.site_address}` : '',
          job.site_suburb || '',
          runs.length > 1 ? `${runs.length} runs` : '',
        ].filter(Boolean).join(' · ').slice(0, 400)
        await safeBusinessEventInsert(sb, {
          event_type: 'quote.sent',
          source: 'send-quote',
          occurred_at: nowIso,
          recorded_at: nowIso,
          entity_type: 'job',
          entity_id: job.id,
          correlation_id: job.id,
          job_id: job.id,
          body_preview: qsBodyPreviewRuns,
          payload: {
            document_id: firstClientDoc?.id || null,
            quote_revision_id: releasedRevisionIdRuns,
            job_number: job.job_number || null,
            job_type: job.type || 'fencing',
            sent_to: primaryContact.client_email || job.client_email,
            total_inc_gst: totalIncGST,
            run_count: runs.length,
            docs_created: createdDocs.length,
          },
          metadata: { handler: 'send-quote/send-runs' },
          schema_version: '1.0',
        }, { handler: 'send-quote/send-runs', job_id: job.id })

        await safeBusinessEventInsert(sb, {
          event_type: 'job.status_changed',
          source: 'send-quote',
          occurred_at: nowIso,
          recorded_at: nowIso,
          entity_type: 'job',
          entity_id: job.id,
          correlation_id: job.id,
          job_id: job.id,
          payload: {
            entity: { id: job.id, name: job.job_number || job.client_name || '' },
            changes: { status: { from: 'draft', to: 'quoted' } },
            financial: { amount: totalIncGST },
            related_entities: [
              ...createdDocs.slice(0, 5).map((d: any) => ({ type: 'job_document', id: d.id })),
              ...(releasedRevisionIdRuns ? [{ type: 'quote_revision', id: releasedRevisionIdRuns }] : []),
            ],
          },
          metadata: { reason: 'quote_sent_runs', handler: 'send-quote/send-runs' },
          schema_version: '1.0',
        }, { handler: 'send-quote/send-runs', job_id: job.id })
      }

      const responseDocs = [...publishedExistingDocs, ...createdDocs]
      return jsonResponse({
        success: true,
        already_sent: sendOutcome.alreadyComplete === true,
        runs_sent: runs.length,
        documents_created: createdDocs.length,
        emails_sent: emailsSent,
        documents: responseDocs.map((d: any) => ({ id: d.id, token: d.share_token })),
      }, 200, corsHeaders)
      } finally {
        const released = await clearJobSendRunsClaim(sb, job.id, jobClaim.claimed_at)
        if (released.error) {
          console.error(
            '[send-quote] send-runs job claim release failed:',
            released.error.message || String(released.error),
          )
          return jsonResponse({ error: 'Failed to release job send-runs claim' }, 500, corsHeaders)
        }
      }
    }

    // ── SEND BRANDED INVOICE EMAIL ──
    if (path === 'send-invoice' && req.method === 'POST') {
      const body = await req.json()
      const xero_invoice_id = body?.xero_invoice_id
      const job_id = body?.job_id

      if (!xero_invoice_id || !job_id) {
        return jsonResponse({ error: 'xero_invoice_id and job_id required' }, 400, corsHeaders)
      }

      const access = await authorizeSendInvoiceAccess({
        authMode: sendAuthMode,
        callerOrgId: sendAuthUser?.orgId,
        bodyJobId: job_id,
        xeroInvoiceId: xero_invoice_id,
        deps: {
          loadInvoice: async () =>
            await sb.from('xero_invoices')
              .select('invoice_type,job_id,invoice_obligation_revision_id,ses_external_token,invoice_number,total,due_date')
              .eq('xero_invoice_id', xero_invoice_id)
              .maybeSingle(),
          loadJob: async (linkedJobId) =>
            await sb.from('jobs')
              .select('job_number, type, ghl_contact_id, org_id, client_email, client_name, site_address, site_suburb')
              .eq('id', linkedJobId)
              .maybeSingle(),
          inspectSealedJob: (linkedJobId) => inspectSealedSesJob(sb, linkedJobId),
        },
      })
      if (!access.ok) {
        return jsonResponse(access.body, access.status, corsHeaders)
      }
      const invoiceRecord = access.invoice
      const invoiceJob = access.job

      const delivery = resolveSendInvoiceDelivery({
        authMode: sendAuthMode,
        body,
        job: invoiceJob,
        invoice: invoiceRecord,
      })
      const {
        client_email,
        client_name,
        job_type,
        address,
        invoice_number,
        deposit_amount,
        payment_url,
        share_token,
        due_date,
      } = delivery
      if (!client_email) {
        return jsonResponse({ error: 'No email address found for this invoice job' }, 400, corsHeaders)
      }

      const invoiceClaim = await claimInvoiceEmailSend(
        sb,
        xero_invoice_id,
        invoiceRecord.job_id || job_id,
      )
      if (invoiceClaim.status === 'error') {
        return jsonResponse({ error: 'Failed to claim invoice email send' }, 500, corsHeaders)
      }
      if (invoiceClaim.status === 'already_sent') {
        return jsonResponse({ success: true, already_sent: true }, 200, corsHeaders)
      }
      if (invoiceClaim.status !== 'claimed') {
        return jsonResponse({
          error: 'Invoice email send already in progress',
          code: 'invoice_send_in_progress',
        }, 409, corsHeaders)
      }

      const firstName = (client_name || 'there').split(' ')[0]
      const typeName = job_type === 'fencing' ? 'fencing' : job_type === 'decking' ? 'decking' : 'patio'
      // No due date given: an invoice is due the day it is made (owner, 18 Dec 2026).
      const dueDate = due_date || new Date().toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney' })
      const depositFormatted = deposit_amount > 0
        ? '$' + Number(deposit_amount).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : ''

      // Build payment-confirmed URL (for "I've paid" button)
      const paymentConfirmedUrl = share_token
        ? `${customerSendQuoteUrl(CUSTOMER_HOST, BASE_URL, 'payment-confirmed')}?token=${share_token}`
        : ''

      const emailSubject = `Deposit Invoice ${invoice_number || ''} - SecureWorks Group`.trim()
      const emailHtml = buildInvoiceEmail({
        firstName,
        jobType: typeName,
        projectLabel: nextStepsProjectLabel(job_type),
        address: address || '',
        invoiceNumber: invoice_number || '',
        depositAmount: depositFormatted,
        dueDate,
        paymentUrl: payment_url || '',
        paymentConfirmedUrl,
      })

      let resendMessageId: string | null = null

      if (!RESEND_API_KEY) {
        const released = await revertInvoiceEmailSendClaim(sb, xero_invoice_id, invoiceClaim.claim.token)
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release invoice send claim')
          || jsonResponse({ error: 'Email service not configured — contact admin' }, 503, corsHeaders)
      }

      const invoiceLease = await touchInvoiceEmailSendClaim(
        sb,
        xero_invoice_id,
        invoiceClaim.claim.token,
      )
      const invoiceLeaseOutcome = classifySendClaimLease(invoiceLease)
      if (invoiceLeaseOutcome === 'error') {
        console.error(
          '[send-invoice] lease refresh failed:',
          invoiceLease.error?.message || String(invoiceLease.error),
        )
        const released = await revertInvoiceEmailSendClaim(
          sb,
          xero_invoice_id,
          invoiceClaim.claim.token,
          'keep_provider_key',
        )
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release invoice send claim')
          || jsonResponse({ error: 'Failed to refresh invoice send claim' }, 500, corsHeaders)
      }
      if (invoiceLeaseOutcome === 'lost') {
        return jsonResponse({ success: true, already_sent: true }, 200, corsHeaders)
      }

      let emailRes: Response
      try {
        emailRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            ...resendIdempotencyHeaders(invoiceClaim.claim.resend_idempotency_key),
          },
          body: JSON.stringify({
            from: `${FROM_NAME} <invoices@secureworksgroup.app>`,
            reply_to: getClientReplyTo(invoiceJob?.type || job_type, invoiceJob?.job_number),
            to: client_email,
            subject: emailSubject,
            html: emailHtml,
            cc: [getDivisionInbox(invoiceJob?.type || job_type), 'finance@secureworkswa.com.au'],
          }),
        })
      } catch (fetchErr) {
        const released = await revertInvoiceEmailSendClaim(
          sb,
          xero_invoice_id,
          invoiceClaim.claim.token,
          'keep_provider_key',
        )
        console.log('[send-invoice] Resend fetch threw (provider key kept):', (fetchErr as Error).message)
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release invoice send claim')
          || jsonResponse({ error: 'Email send failed', detail: 'network error' }, 502, corsHeaders)
      }

      if (emailRes.ok) {
        const resendData = await emailRes.json()
        resendMessageId = resendData.id
        await insertEmailEvent(sb, {
          emailType: 'invoice', jobId: invoiceRecord.job_id, recipient: client_email,
          subject: emailSubject, resendMessageId,
          status: 'sent',
          metadata: { xero_invoice_id, invoice_number, deposit_amount, client_name, job_type },
        })
        // Log to po_communications for client email thread
        sb.from('po_communications').insert({
          job_id: invoiceRecord.job_id, direction: 'outbound',
          from_email: 'invoices@secureworksgroup.app', to_email: client_email,
          subject: emailSubject, body_html: emailHtml,
          communication_type: 'client', sent_at: new Date().toISOString(),
          message_id: resendMessageId, delivery_status: 'sent',
        }).then(() => {}, () => {})
        // Log note to GHL contact
        logEmailToGHL(invoiceJob?.ghl_contact_id, emailSubject, client_email)
      } else {
        const errData = await emailRes.json().catch(() => ({}))
        console.log('[send-invoice] Resend failed:', JSON.stringify(errData))
        await insertEmailEvent(sb, {
          emailType: 'invoice', jobId: invoiceRecord.job_id, recipient: client_email,
          subject: emailSubject, status: 'failed',
          failureReason: errData.message || `HTTP ${emailRes.status}`,
          metadata: { xero_invoice_id, invoice_number, client_name },
        })
        const revertMode = resendResponseIsDefinitivePreSendRejection(emailRes.status)
          ? 'pre_send'
          : 'keep_provider_key'
        const released = await revertInvoiceEmailSendClaim(sb, xero_invoice_id, invoiceClaim.claim.token, revertMode)
        return claimReleaseFailureResponse(released, corsHeaders, 'Failed to release invoice send claim')
          || jsonResponse({ error: 'Email send failed', detail: errData.message }, 502, corsHeaders)
      }

      const published = await publishInvoiceEmailSendOrRevert(
        sb,
        xero_invoice_id,
        invoiceClaim.claim.token,
      )
      if (!published.published) {
        return jsonResponse({
          error: published.release_error
            ? 'Failed to release invoice send claim'
            : 'Failed to record invoice email send',
        }, 500, corsHeaders)
      }

      return jsonResponse({ success: true, resend_message_id: resendMessageId }, 200, corsHeaders)
    }

    // ── PAYMENT CONFIRMED ("I've paid" signal) ──
    if (path === 'payment-confirmed' && req.method === 'POST') {
      const token = url.searchParams.get('token')
      if (!token) return jsonResponse({ error: 'Token required' }, 400, corsHeaders)

      // Look up the document by share_token to find job + contact
      const { data: doc, error: docErr } = await sb
        .from('job_documents')
        .select('*, jobs(client_name, job_number, type, site_address, site_suburb), job_contacts(client_name)')
        .eq('share_token', token)
        .single()

      if (docErr || !doc) return await htmlResponse(errorPage('Invalid or expired link'))

      const contactName = doc.job_contacts?.client_name || doc.jobs?.client_name || 'Client'
      const firstName = contactName.split(' ')[0]

      // Insert job_event — this is an ops signal, not payment confirmation
      await sb.from('job_events').insert({
        job_id: doc.job_id,
        event_type: 'client_payment_claimed',
        detail_json: {
          client_name: contactName,
          job_number: doc.jobs?.job_number || null,
          claimed_at: new Date().toISOString(),
          share_token: token,
          message: `${contactName} clicked "I've paid" for ${doc.jobs?.job_number || 'unknown job'}`,
        },
      })

      // Insert business_event for Terminal D / daily-digest pickup
      await insertCapturedEvidence(sb, {
        event_type: 'payment.claimed',
        entity_type: 'job',
        entity_id: doc.job_id,
        detail_json: {
          client_name: contactName,
          job_number: doc.jobs?.job_number || null,
          job_type: doc.jobs?.type || null,
          address: [doc.jobs?.site_address, doc.jobs?.site_suburb].filter(Boolean).join(', '),
        },
      }).then(() => {}, () => {}) // non-blocking

      // Return branded success page
      return await htmlResponse(buildPaymentConfirmedPage(firstName))
    }

    // ── PAYMENT CONFIRMED (GET — for direct link clicks from email) ──
    if (path === 'payment-confirmed' && req.method === 'GET') {
      const token = url.searchParams.get('token')
      if (!token) return await htmlResponse(errorPage('Invalid link'))

      // Show a simple page with a confirm button that POSTs
      return await htmlResponse(buildPaymentConfirmPromptPage(token))
    }

    // ── UPLOAD PLANS — client uploads house plans for council process ──
    if (path === 'upload-plans' && req.method === 'GET') {
      // Only a real share token, for the job the link names (upload_plans.ts).
      const job = await resolveUploadPlansJob(sb, url.searchParams.get('token'), url.searchParams.get('job'))
      if (!job.ok) return new Response('Invalid link', { status: job.status, headers: corsHeaders })
      const addr = customerSiteLine(job.site?.site_address, job.site?.site_suburb)
      return new Response(buildUploadPlansPage(url.searchParams.get('token') || '', job.jobId, addr), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'text/html' },
      })
    }

    if (path === 'upload-plans' && req.method === 'POST') {
      // Refused (and nothing written) unless the token belongs to the job; success only once stored.
      const result = await handleUploadPlans({
        sb,
        store: async (filePath, bytes, contentType) => {
          try { await sb.storage.createBucket('job-documents', { public: true }) } catch { /* exists */ }
          const { error } = await sb.storage.from('job-documents').upload(filePath, bytes, { contentType, upsert: true })
          return { error }
        },
        publicUrl: (filePath) => sb.storage.from('job-documents').getPublicUrl(filePath)?.data?.publicUrl ?? null,
        recordEvidence: (row) => insertCapturedEvidence(sb, row as any),
        orgId: DEFAULT_ORG_ID,
      }, await req.json().catch(() => null))
      return jsonResponse(result.body, result.status, corsHeaders)
    }

    // ── NEIGHBOUR NUDGE SMS (T7 — gated, call via cron or manual trigger) ──
    if (path === 'neighbour-nudge' && req.method === 'POST') {
      const ENABLE_NUDGE = Deno.env.get('ENABLE_NEIGHBOUR_NUDGE') === 'true'
      if (!ENABLE_NUDGE) {
        return jsonResponse({ skipped: true, reason: 'ENABLE_NEIGHBOUR_NUDGE is not true' }, 200, corsHeaders)
      }

      // Find multi-contact jobs where A has paid but B hasn't opened in 4+ days
      const fourDaysAgo = new Date(Date.now() - 4 * 86400000).toISOString()

      // Get jobs with multiple contacts that have deposit invoices
      const { data: multiContactJobs } = await sb
        .from('job_contacts')
        .select('job_id')
        .not('job_id', 'is', null)

      if (!multiContactJobs || multiContactJobs.length === 0) {
        return jsonResponse({ nudges_sent: 0, reason: 'No multi-contact jobs found' }, 200, corsHeaders)
      }

      // Group by job_id, only keep jobs with 2+ contacts
      const jobCounts: Record<string, number> = {}
      multiContactJobs.forEach((jc: any) => { jobCounts[jc.job_id] = (jobCounts[jc.job_id] || 0) + 1 })
      const multiJobs = Object.keys(jobCounts).filter(jid => jobCounts[jid] > 1)

      let nudgesSent = 0

      for (const jobId of multiJobs) {
        // Check if nudge already sent for this job
        const { data: existing } = await sb
          .from('job_events')
          .select('id')
          .eq('job_id', jobId)
          .eq('event_type', 'neighbour_nudge_sent')
          .limit(1)
        if (existing && existing.length > 0) continue

        // Get all contacts for this job
        const { data: contacts } = await sb
          .from('job_contacts')
          .select('id, client_name, client_phone, ghl_contact_id, contact_label')
          .eq('job_id', jobId)

        if (!contacts || contacts.length < 2) continue

        // Get job details
        const { data: job } = await sb
          .from('jobs')
          .select('id, job_number, type, site_address, site_suburb')
          .eq('id', jobId)
          .single()

        // Check which contacts have paid (via xero_invoices PAID status)
        const { data: paidInvoices } = await sb
          .from('xero_invoices')
          .select('job_contact_id, status')
          .eq('job_id', jobId)
          .eq('status', 'PAID')
          .not('job_contact_id', 'is', null)

        const paidContactIds = new Set((paidInvoices || []).map((inv: any) => inv.job_contact_id))

        // Check which contacts' quote emails haven't been opened
        const { data: emailEvents } = await sb
          .from('email_events')
          .select('job_id, recipient, status, metadata, sent_at')
          .eq('job_id', jobId)
          .eq('email_type', 'invoice')

        for (const contact of contacts) {
          if (paidContactIds.has(contact.id)) continue // this one paid, skip

          // Check if their invoice email was sent > 4 days ago and never opened
          const contactEmail = emailEvents?.find((ev: any) =>
            ev.metadata?.client_name === contact.client_name && ev.status === 'sent' && ev.sent_at < fourDaysAgo
          )
          const wasOpened = emailEvents?.some((ev: any) =>
            ev.metadata?.client_name === contact.client_name && (ev.status === 'opened' || ev.status === 'delivered')
          )

          if (!contactEmail || wasOpened) continue

          // Found: unpaid contact whose email hasn't been opened in 4+ days
          // Find a paid contact to nudge
          const paidContact = contacts.find((c: any) => paidContactIds.has(c.id) && c.ghl_contact_id)
          if (!paidContact) continue

          const paidFirstName = paidContact.client_name?.split(' ')[0] || 'there'
          const unpaidAddress = job?.site_address || 'next door'

          const smsMessage = `Hi ${paidFirstName}, we have your deposit and we're ready to order materials. We're just waiting on the neighbour at ${unpaidAddress} to confirm their share. Sometimes a friendly knock helps get things moving!`

          // Send via GHL
          try {
            await fetch(`${SUPABASE_URL}/functions/v1/ghl-proxy?action=send_sms`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contactId: paidContact.ghl_contact_id,
                message: smsMessage,
              }),
            })

            // Guard: log so we never send twice for this job
            await sb.from('job_events').insert({
              job_id: jobId,
              event_type: 'neighbour_nudge_sent',
              detail_json: {
                nudged_contact: paidContact.client_name,
                waiting_on: contact.client_name,
                message: smsMessage,
              },
            })
            nudgesSent++
          } catch (e) {
            console.log('[neighbour-nudge] SMS failed:', (e as Error).message)
          }

          break // one nudge per job max
        }
      }

      return jsonResponse({ success: true, nudges_sent: nudgesSent }, 200, corsHeaders)
    }

    return jsonResponse({ error: 'Not found' }, 404, corsHeaders)

  } catch (err) {
    if (err instanceof XeroCooldownError) {
      return jsonResponse({ ok: false, code: err.code, error: err.message, ...err.details }, err.status, corsHeaders)
    }
    console.error('Send-quote error:', err)
    const message = err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
      ? err.message : ''
    return jsonResponse({ error: message || 'Internal error' }, 500, corsHeaders)
  }
})
}

// ════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════

function jsonResponse(data: any, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  })
}

function claimReleaseFailureResponse(
  released: { error?: { message?: string } | null } | null | undefined,
  corsHeaders: Record<string, string>,
  message: string,
): Response | null {
  if (!released?.error) return null
  console.error('[send-quote] claim release failed:', released.error.message || String(released.error))
  return jsonResponse({ error: message }, 500, corsHeaders)
}

// The superseded page's link to the party's current quote: today the address
// this request came in on; on our host when CUSTOMER_PUBLIC_HOST is set.
function currentQuoteViewBase(url: URL): string {
  return CUSTOMER_HOST ? `${CUSTOMER_HOST}/q/view` : `${url.origin}${url.pathname}`
}

async function htmlResponse(html: string) {
  // Supabase edge runtime forces text/plain on GET text/html responses (CSP sandbox).
  // Workaround: store HTML in public bucket, redirect to a viewer page that fetches it.
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  const pageId = crypto.randomUUID()
  const fileName = `pages/${pageId}.txt`
  try { await sb.storage.createBucket('quote-views', { public: true }) } catch { /* exists */ }
  await sb.storage.from('quote-views').upload(fileName, html, {
    contentType: 'text/plain',
    upsert: true,
  })
  const { data: urlData } = sb.storage.from('quote-views').getPublicUrl(fileName)
  const viewerUrl = customerViewerUrl(QUOTE_VIEWER_BASE, urlData.publicUrl, CUSTOMER_HOST)
  return Response.redirect(viewerUrl, 302)
}

// ════════════════════════════════════════════════════════════
// EMAIL TEMPLATE
// ════════════════════════════════════════════════════════════

// The fence runs quote email (/send-runs), one per recipient.
export function buildRunsQuoteEmail(opts: {
  recipientName: string
  message: string
  suburb: string
  runCount: number
  runLinks: string
  model3dUrl?: string | null
}): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#fff;">
<tr><td style="background:#F15A29;height:4px;"></td></tr>
<tr><td style="background:#293C46;padding:20px 32px;">
  <span style="color:#fff;font-size:18px;font-weight:700;">SecureWorks</span>
  <span style="color:rgba(255,255,255,0.6);font-size:16px;font-weight:400;margin-left:4px;">Group</span>
</td></tr>
<tr><td style="padding:32px;">
  <h1 style="margin:0 0 16px;color:#293C46;font-size:22px;">Your fencing quote is ready</h1>
  <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 16px;">Hi ${opts.recipientName},</p>
  ${opts.message ? `<p style="color:#333;font-size:15px;line-height:1.6;margin:0 0 16px;">${opts.message}</p>` : ''}
  <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 16px;">
    Thank you for giving us the opportunity to quote on your fencing project${opts.suburb ? ' in ' + opts.suburb : ''}.
    This job has ${opts.runCount} fence run${opts.runCount > 1 ? 's' : ''} - each with its own quote below.
  </p>
  ${opts.runLinks}
  ${customerModelEmailBlock({ what: 'fence', url: opts.model3dUrl })}
  <p style="color:#4C6A7C;font-size:13px;margin-top:24px;">Each quote is valid for 30 days. You can accept or decline each run independently.</p>
</td></tr>
<tr><td style="padding:16px 32px;border-top:1px solid #eee;text-align:center;">
  <p style="color:#999;font-size:12px;">SecureWorks Group Pty Ltd | ABN 64 689 223 416</p>
</td></tr>
</table></body></html>`
}

export function buildQuoteEmail(opts: {
  clientName: string
  viewUrl: string
  model3dUrl?: string | null
  model3dWhat?: 'patio' | 'fence'
  pdfUrl: string
  projectType: string
  suburb: string
  customMessage: string
  scoperName: string
}): string {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#fff;">
    <!-- Header -->
    <tr><td style="background:#F15A29;height:4px;"></td></tr>
    <tr><td style="background:#293C46;padding:20px 32px;">
      <span style="color:#fff;font-size:18px;font-weight:700;letter-spacing:0.5px;">SecureWorks</span>
      <span style="color:rgba(255,255,255,0.6);font-size:16px;font-weight:400;margin-left:4px;">Group</span>
    </td></tr>

    <!-- Body -->
    <tr><td style="padding:32px;">
      <h1 style="margin:0 0 16px;color:#293C46;font-size:22px;">${quoteEmailHeading(opts.projectType)}</h1>
      <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 16px;">
        Hi ${opts.clientName},
      </p>
      ${opts.customMessage ? `<p style="color:#333;font-size:15px;line-height:1.6;margin:0 0 16px;">${opts.customMessage}</p>` : ''}
      <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 24px;">
        Thank you for giving us the opportunity to quote on your ${quoteEmailProjectWords(opts.projectType)}${opts.suburb ? ' in ' + opts.suburb : ''}.
        You can view your detailed quote online, or download it as a PDF, using the buttons below.
      </p>

      <!-- CTA Button (view online) -->
      <table cellpadding="0" cellspacing="0" style="margin:0 auto 8px;">
        <tr><td style="background:#F15A29;border-radius:8px;">
          <a href="${opts.viewUrl}" style="display:inline-block;padding:14px 32px;color:#fff;text-decoration:none;font-size:16px;font-weight:600;">
            View Your Quote
          </a>
        </td></tr>
      </table>
      ${opts.pdfUrl ? `
      <!-- Download PDF Button -->
      <table cellpadding="0" cellspacing="0" style="margin:0 auto 24px;">
        <tr><td style="background:#293C46;border-radius:8px;">
          <a href="${opts.pdfUrl}" style="display:inline-block;padding:14px 32px;color:#fff;text-decoration:none;font-size:16px;font-weight:600;">
            Download your PDF quote
          </a>
        </td></tr>
      </table>` : ''}
      ${customerModelEmailBlock({ what: opts.model3dWhat ?? 'patio', url: opts.model3dUrl })}

      <hr style="border:none;border-top:1px solid #eee;margin:24px 0;">

      <p style="color:#4C6A7C;font-size:14px;line-height:1.6;margin:0 0 8px;">
        If you have any questions, don't hesitate to reach out. We're happy to walk through the quote with you.
      </p>
      <p style="color:#293C46;font-size:14px;font-weight:600;margin:0;">
        ${opts.scoperName}<br>
        <span style="font-weight:400;color:#4C6A7C;">SecureWorks Group</span><br>
        <a href="${quotePhoneHref(opts.projectType)}" style="color:#F15A29;text-decoration:none;">Call us</a> &nbsp;|&nbsp;
        <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;text-decoration:none;">Email</a>
      </p>
    </td></tr>

    <!-- Cross-sell footer -->
    <tr><td style="background:#293C46;padding:20px 32px;">
      <p style="color:#ffffff;font-size:13px;margin:0;text-align:center;line-height:1.6;">
        <strong>SecureWorks Group</strong> - Insulated Patios | Fencing &amp; Screening | Composite Decking<br>
        <span style="color:#F15A29;">Transform your entire outdoor space - ask us about a complete package</span>
      </p>
    </td></tr>

    <!-- Footer -->
    <tr><td style="background:#f5f5f7;padding:20px 32px;border-top:1px solid #eee;">
      <p style="color:#999;font-size:11px;margin:0;line-height:1.5;">
        SecureWorks Group Pty Ltd | ABN 64 689 223 416<br>
        This quote is valid for 30 days from the date of issue.
      </p>
    </td></tr>
  </table>
</body>
</html>`
}

// ════════════════════════════════════════════════════════════
// CLIENT-FACING QUOTE PAGE
// ════════════════════════════════════════════════════════════

function buildClientPage(doc: any, token: string, heroUrl: string | null = null, options: QuoteOptionsOffer | null = null, acceptWords: AcceptSentenceRead | null = null, saved: SavedWebPages | null = null): string {
  // heroUrl retained in signature for backwards compat but not rendered — PDF has its own cover
  const isAccepted = !!doc.accepted_at
  const isDeclined = !!doc.declined_at
  // Ruling 11 item 8: empty unless the released quote sealed the sentence.
  const acceptingLine = acceptSentenceHtml(acceptWords)
  // Ruling 19 addendum A: the one look (the gum-tree photo under the blue wash, the white logo, the glass bar) and no
  // PDF in a frame: the saved web page's own pages inline (3a, a quote with options), else the PDF's pages drawn as
  // pictures (3b). The same bar on every case; its Accept is the page's own confirm (and its ticked options).
  const pdfAddress = doc.pdf_url ? customerUrl(doc.pdf_url, CUSTOMER_HOST) : null
  const look = webLook({
    pdf: pdfAddress,
    accept: !isAccepted && !isDeclined ? "respondToQuote('accept')" : null,
  })
  const quotePages = saved ? savedPagesHtml(saved) : pdfPagesHtml(pdfAddress)

  let statusHtml = ''
  if (isAccepted) {
    statusHtml = '<div class="sw-status" style="color:#fff;border-left:4px solid #F15A29;padding:14px 20px;text-align:center;font-weight:600;margin-bottom:20px;font-size:15px;">Quote Accepted. Thank you! We\'ll be in touch shortly.</div>'
  } else if (isDeclined) {
    statusHtml = '<div class="sw-status" style="color:rgba(255,255,255,.85);padding:14px 20px;text-align:center;font-weight:600;margin-bottom:20px;font-size:15px;">Quote Declined</div>'
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your Quote - SecureWorks Group</title>
  ${saved ? saved.head : ''}
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif; background: #1E2A30; color: #fff; min-height: 100vh; }
    /* ── Actions / chrome below the quote's pages ── */
    .container { max-width: 960px; margin: 0 auto; padding: 20px 20px 40px; }
    /* Status banner */
    /* ── Accept / Decline ── */
    .actions-card { background: #293C46; border-radius: 12px; padding: 24px 28px; margin-bottom: 16px; }
    .btn { display: inline-block; padding: 13px 32px; border-radius: 8px; font-size: 15px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; text-align: center; width: 100%; margin-bottom: 8px; font-family: inherit; }
    /* Ruling 19 addendum A: Accept in the bar's orange, Decline a quiet ghost, both square-cornered like the bar's. */
    .btn-accept { background: linear-gradient(180deg,#FF6A3A 0%,#F15A29 58%,#E5501F 100%); color: #fff; text-transform: uppercase; font-weight: 800; letter-spacing: 1px; border-radius: 2px; }
    ${ACCEPT_HELD_CSS}
    .btn-decline { background: transparent; color: rgba(255,255,255,.75); border: 1px solid rgba(255,255,255,.28); border-radius: 2px; }
    .accept-sentence { color: #fff; font-size: 15px; font-weight: 600; line-height: 1.45; margin-bottom: 14px; }
    .btn:hover { opacity: 0.88; }
    /* Decline form */
    .decline-form { margin-top: 16px; padding: 20px; background: rgba(255,59,48,0.08); border: 1px solid rgba(255,59,48,0.25); border-radius: 8px; }
    .decline-form p { color: rgba(255,255,255,0.85); }
    .decline-label { display:flex;align-items:center;gap:10px;padding:10px 12px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);border-radius:6px;cursor:pointer;font-size:14px;color:rgba(255,255,255,0.9); }
    .decline-textarea { width:100%;padding:10px;border:1px solid rgba(255,255,255,0.15);border-radius:6px;font-size:14px;font-family:inherit;resize:vertical;min-height:60px;margin-bottom:12px;background:rgba(255,255,255,0.07);color:#fff; }
    .decline-textarea::placeholder { color:rgba(255,255,255,0.35); }
    /* Supporting docs */
    .card { background: #293C46; border-radius: 12px; padding: 24px 28px; margin-bottom: 16px; }
    .card h3 { color: #fff; font-size: 15px; margin-bottom: 14px; }
    /* Contact + footer */
    .contact-card { background: #293C46; border-radius: 12px; padding: 20px 28px; margin-bottom: 16px; text-align: center; }
    .contact-card p { color: rgba(255,255,255,0.6); font-size: 14px; margin-bottom: 8px; }
    .contact-card a { color: #F15A29; font-weight: 600; text-decoration: none; }
    .footer { text-align: center; color: rgba(255,255,255,0.55); font-size: 12px; padding: 20px 0 32px; }
    /* Confirm overlay */
    .confirm-overlay { display:none;position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:1000;align-items:center;justify-content:center; }
    .confirm-overlay.active { display:flex; }
    .confirm-box { background:#293C46;border-radius:14px;padding:32px;max-width:400px;width:90%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.5);color:#fff; }
    .confirm-box h3 { color:#fff;font-size:18px;margin-bottom:8px; }
    .confirm-box p { color:rgba(255,255,255,0.65);font-size:14px;margin-bottom:20px; }
    ${options ? QUOTE_OPTIONS_CSS : ''}
    ${WEB_LOOK_CSS}
  </style>
</head>
<body class="sw-web${saved?.bodyClass ? ` ${saved.bodyClass}` : ''}">
  ${look.backdrop}
  ${look.header}

  <!-- An accepted or declined quote says so first, above its pages, on a phone's first screen -->
  ${statusHtml ? `<div class="container sw-status-top" style="padding-bottom:0">${statusHtml}</div>` : ''}

  <!-- The quote's own pages: the saved web page's (3a) or the PDF's drawn as pictures (3b); never a frame -->
  ${quotePages}

  <!-- Actions + chrome -->
  <div class="container">
    ${!isAccepted && !isDeclined && options ? buildQuoteOptionsCard(options) : ''}

    ${!isAccepted && !isDeclined ? `
    <div class="actions-card">
      <p style="color:rgba(255,255,255,0.7);font-size:14px;margin-bottom:16px;">Happy with the quote? Accept below to confirm and we'll be in touch to schedule your project.</p>
      ${acceptingLine}
      <button class="btn btn-accept" onclick="respondToQuote('accept')">Accept Quote</button>
      <button class="btn btn-decline" onclick="showDeclineForm()">Decline</button>
    </div>
    <div id="declineForm" class="decline-form" style="display:none;margin-bottom:16px;">
      <p style="font-size:15px;font-weight:600;margin-bottom:8px;">We'd appreciate your feedback</p>
      <p style="font-size:13px;opacity:0.7;margin-bottom:14px;">This helps us improve our service. Select the main reason:</p>
      <div id="declineReasons" style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px;">
        <label class="decline-label"><input type="radio" name="declineReason" value="price" style="accent-color:#F15A29;"> Price too high</label>
        <label class="decline-label"><input type="radio" name="declineReason" value="timeline" style="accent-color:#F15A29;"> Timeline doesn't work</label>
        <label class="decline-label"><input type="radio" name="declineReason" value="competitor" style="accent-color:#F15A29;"> Going with another company</label>
        <label class="decline-label"><input type="radio" name="declineReason" value="scope_changed" style="accent-color:#F15A29;"> Project scope changed</label>
        <label class="decline-label"><input type="radio" name="declineReason" value="not_proceeding" style="accent-color:#F15A29;"> Not proceeding at all</label>
        <label class="decline-label"><input type="radio" name="declineReason" value="other" style="accent-color:#F15A29;"> Other</label>
      </div>
      <textarea id="declineComment" class="decline-textarea" placeholder="Any additional feedback? (optional)"></textarea>
      <div style="display:flex;gap:8px;">
        <button class="btn" style="background:#FF3B30;color:#fff;flex:1;" onclick="submitDecline()">Confirm Decline</button>
        <button class="btn" style="background:rgba(255,255,255,0.08);color:rgba(255,255,255,0.7);flex:1;border:1px solid rgba(255,255,255,0.15);" onclick="hideDeclineForm()">Cancel</button>
      </div>
    </div>
    ` : ''}

    ${buildSupportingDocsHtml(doc, 'dark')}

    <div class="contact-card">
      <p>Questions about your quote?</p>
      <a href="${quotePhoneHref(doc.jobs?.type)}">Call Us</a> &nbsp;|&nbsp;
      <a href="mailto:admin@secureworkswa.com.au">Email</a>
    </div>

    <div class="footer">
      SecureWorks Group Pty Ltd | ABN 64 689 223 416<br>
      This quote is valid for 30 days from the date of issue.
    </div>
  </div>
  ${look.bar}

  <script>
    function showDeclineForm() {
      document.getElementById('declineForm').style.display = 'block';
    }
    function hideDeclineForm() {
      document.getElementById('declineForm').style.display = 'none';
    }
    async function submitDecline() {
      var selected = document.querySelector('input[name="declineReason"]:checked');
      if (!selected) { alert('Please select a reason before declining.'); return; }
      var reason = selected.value;
      var comment = (document.getElementById('declineComment').value || '').trim();
      await respondToQuote('decline', { reason: reason, comment: comment });
    }
    function showAcceptConfirm() {
      var overlay = document.createElement('div');
      overlay.className = 'confirm-overlay active';
      overlay.innerHTML = '<div class="confirm-box">' +
        '<div style="font-size:36px;margin-bottom:12px">&#9989;</div>' +
        '<h3 style="color:#fff;font-size:18px;margin-bottom:8px">Accept this quote?</h3>' +
        '<p style="color:rgba(255,255,255,.75);font-size:14px;margin-bottom:20px">This confirms your agreement to the terms and conditions included.</p>' +
        acceptConfirmOptionsLine() +
        '<div style="display:flex;gap:8px">' +
        '<button onclick="this.closest(\\'.confirm-overlay\\').remove()" style="flex:1;padding:12px;border:1px solid rgba(255,255,255,.28);border-radius:2px;background:transparent;color:rgba(255,255,255,.75);font-size:15px;cursor:pointer;font-family:inherit">Cancel</button>' +
        '<button onclick="this.closest(\\'.confirm-overlay\\').remove();doAccept()" style="flex:1;padding:12px;border:none;border-radius:2px;background:linear-gradient(180deg,#FF6A3A 0%,#F15A29 58%,#E5501F 100%);color:#fff;font-size:14px;font-weight:800;letter-spacing:1px;text-transform:uppercase;cursor:pointer;font-family:inherit">Yes, Accept</button>' +
        '</div></div>';
      document.body.appendChild(overlay);
    }
    // Director 18:59 (scope-engine-v2 PR 1295): an Accept reply lost, cut off or a server fault is an outcome not known:
    // never told as a failure, and Accept is never offered again in this visit (web_quote.ts acceptHeldScript).
    ${acceptHeldScript({ stateUrl: PAGE_SEND_QUOTE_BASE + 'view?token=' + token + '&state=1', phone: quotePhone(doc.jobs?.type) })}
    function doAccept() { respondToQuote('accept_confirmed'); }
    // Ruling 14: the ticked options and their figures, when the quote offers any.
    function acceptConfirmOptionsLine() {
      if (typeof currentOptionFigures !== 'function') return '';
      var f = currentOptionFigures();
      if (!f) return '';
      var n = tickedOptionIds().length;
      return '<p style="color:rgba(255,255,255,.85);font-size:14px;margin-bottom:20px">' +
        (n ? (n === 1 ? '1 option added. ' : n + ' options added. ') : 'No options added. ') +
        'Total ' + f.total + ', deposit ' + f.deposit + '.</p>';
    }

    // One acceptance in flight at a time (money14's review of 1449): set in the same tick as the confirmed press, before
    // the request leaves, so a double tap, a double click or Enter and a click send exactly one. Only a refusal (4xx,
    // send-quote's answer to this attempt) frees it; an outcome not known keeps it and holds (swHoldAccept).
    var swAccepting = false;
    function swAcceptButtons(off) {
      document.querySelectorAll('.btn-accept,.sw-web-accept').forEach(function (x) { x.disabled = off; });
    }
    async function respondToQuote(action, declineData) {
      if ((action === 'accept' || action === 'accept_confirmed') && (swAccepting || swAcceptHeld())) return;
      if (action === 'accept') {
        showAcceptConfirm(); return;
      }
      if (action === 'accept_confirmed') { action = 'accept'; swAccepting = true; swAcceptButtons(true); }

      // Show processing overlay for accept
      if (action === 'accept') {
        var overlay = document.createElement('div');
        overlay.id = 'processingOverlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(255,255,255,0.95);z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;';
        overlay.innerHTML = '<div style="width:40px;height:40px;border:4px solid #D4DEE4;border-top-color:#F15A29;border-radius:50%;animation:spin 0.8s linear infinite;"></div><div style="color:#293C46;font-size:16px;font-weight:600;">Confirming your acceptance...</div><div style="color:#4C6A7C;font-size:13px;">This may take 10-15 seconds</div>';
        var style = document.createElement('style');
        style.textContent = '@keyframes spin{to{transform:rotate(360deg)}}';
        document.head.appendChild(style);
        document.body.appendChild(overlay);
      }

      var payload = {};
      if (action === 'accept' && typeof tickedOptionIds === 'function') {
        payload = { option_ids: tickedOptionIds() };
      }
      if (action === 'decline' && declineData) {
        payload = {
          reason: declineData.reason,
          reason_label: { price: 'Price too high', timeline: 'Timeline doesn\\'t work', competitor: 'Going with another company', scope_changed: 'Project scope changed', not_proceeding: 'Not proceeding at all', other: 'Other' }[declineData.reason] || declineData.reason,
          comment: declineData.comment || ''
        };
      }

      try {
        var res = await fetch('${PAGE_SEND_QUOTE_BASE}' + action + '?token=${token}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          if (action === 'accept') {
            var html;
            try { html = await res.text(); } catch (cut) { html = null; }
            if (!html || !/<html|<body/i.test(html)) { swHoldAccept(); return; }
            document.open();
            document.write(html);
            document.close();
          } else {
            window.location.reload();
          }
        } else if (action === 'accept' && res.status >= 500) {
          swHoldAccept();
        } else {
          var po = document.getElementById('processingOverlay'); if (po) po.remove();
          if (action === 'accept') { swAccepting = false; swAcceptButtons(false); }
          var ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            var data = await res.json();
            alert(data.error || 'Something went wrong');
          } else {
            alert('Something went wrong. Please try again.');
          }
        }
      } catch(e) {
        if (action === 'accept') { swHoldAccept(); return; }
        var po = document.getElementById('processingOverlay'); if (po) po.remove();
        alert('Failed to send response. Please try again.');
      }
    }
  </script>
</body>
</html>`
}

// The customer quote page as the view route builds it, for web_quote_test.ts and the picture generator (no network).
export const _buildClientPageForTest = buildClientPage

// ════════════════════════════════════════════════════════════
// PER-RUN FENCING QUOTE PAGE (multi-neighbour)
// ════════════════════════════════════════════════════════════

function buildRunQuotePage(doc: any, token: string, run: any, job: any, viewerType: string, acceptWords: AcceptSentenceRead | null = null): string {
  // Ruling 11 item 8: empty unless the released quote sealed this run's words.
  const acceptingLine = acceptSentenceHtml(acceptWords)
  const clientName = job?.client_name || 'Customer'
  const clientAddress = job?.site_address || ''
  const suburb = job?.site_suburb || ''
  const jobNumber = job?.job_number || ''
  const runLabel = run.run_label || ''
  const runName = run.run_name || runLabel
  const neighbourName = run.neighbour_name || null
  const neighbourAddress = run.neighbour_address || ''
  const hasNeighbour = !!neighbourName
  const isAccepted = !!doc.accepted_at
  const isDeclined = !!doc.declined_at
  const quoteRef = `${jobNumber}-${runLabel}`

  const items = run.items || []
  const totals = run.totals || {}

  // Format currency
  const f = (n: number) => n != null ? n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00'

  let statusHtml = ''
  if (isAccepted) {
    statusHtml = '<div style="background:#34C75920;color:#34C759;padding:16px;border-radius:8px;text-align:center;font-weight:600;margin-bottom:24px;">Quote Accepted - Thank you!</div>'
  } else if (isDeclined) {
    statusHtml = '<div style="background:#FF3B3020;color:#FF3B30;padding:16px;border-radius:8px;text-align:center;font-weight:600;margin-bottom:24px;">Quote Declined</div>'
  }

  // Build line items table
  let itemRows = ''
  items.forEach((item: any) => {
    const allocNote = item.allocation === 'client_only' ? `<br><span style="color:#4C6A7C;font-size:11px;font-style:italic;">Client's cost in full</span>`
      : item.allocation === 'neighbour_only' ? `<br><span style="color:#4C6A7C;font-size:11px;font-style:italic;">${neighbourName ? neighbourName + "'s" : "Neighbour's"} cost in full</span>`
      : ''
    const noteText = item.allocation_note ? `<br><span style="color:#4C6A7C;font-size:11px;font-style:italic;">${item.allocation_note}</span>` : ''

    itemRows += `<tr>
      <td style="padding:10px 12px;border-bottom:1px solid #eee;font-size:13px;">${item.description || ''}${allocNote}${noteText}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #eee;text-align:right;font-size:13px;white-space:nowrap;">${item.quantity || ''} ${item.unit || ''}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #eee;text-align:right;font-size:13px;">$${f(item.line_total_ex)}</td>
    </tr>`
  })

  // Parties section
  const partiesHtml = hasNeighbour ? `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:20px;">
      <div style="background:#f8f9fa;padding:12px;border-radius:6px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#4C6A7C;margin-bottom:4px;">Client</div>
        <div style="font-weight:600;color:#293C46;">${clientName}</div>
        <div style="font-size:12px;color:#4C6A7C;">${clientAddress}</div>
      </div>
      <div style="background:#f8f9fa;padding:12px;border-radius:6px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#4C6A7C;margin-bottom:4px;">Adjoining Owner</div>
        <div style="font-weight:600;color:#293C46;">${neighbourName}</div>
        <div style="font-size:12px;color:#4C6A7C;">${neighbourAddress}</div>
      </div>
    </div>
  ` : `
    <div style="background:#f8f9fa;padding:12px;border-radius:6px;margin-bottom:20px;">
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#4C6A7C;margin-bottom:4px;">Client</div>
      <div style="font-weight:600;color:#293C46;">${clientName}</div>
      <div style="font-size:12px;color:#4C6A7C;">${clientAddress}</div>
    </div>
  `

  // Cost summary
  const summaryHtml = hasNeighbour ? `
    <div style="margin-top:24px;padding:20px;background:#293C46;border-radius:8px;color:#fff;">
      <div style="display:flex;justify-content:space-between;margin-bottom:12px;">
        <span>Run Total (ex GST)</span><span style="font-weight:600;">$${f(totals.run_total_ex)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-bottom:8px;padding:8px 0;border-top:1px solid rgba(255,255,255,0.15);">
        <span>${clientName}'s Share (ex GST)</span><span style="font-weight:600;">$${f(totals.client_share_ex)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-bottom:12px;">
        <span>${neighbourName}'s Share (ex GST)</span><span style="font-weight:600;">$${f(totals.neighbour_share_ex)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;padding-top:12px;border-top:1px solid rgba(255,255,255,0.3);font-size:18px;">
        <span style="font-weight:700;">Total inc GST</span><span style="font-weight:700;color:#F15A29;">$${f(totals.run_total_inc)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:4px;font-size:13px;opacity:0.8;">
        <span>${clientName}: $${f(totals.client_share_inc)}</span>
        <span>${neighbourName}: $${f(totals.neighbour_share_inc)}</span>
      </div>
    </div>
  ` : `
    <div style="margin-top:24px;padding:20px;background:#293C46;border-radius:8px;color:#fff;">
      <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
        <span>Subtotal (ex GST)</span><span style="font-weight:600;">$${f(totals.run_total_ex)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
        <span>GST (10%)</span><span>$${f((totals.run_total_inc || 0) - (totals.run_total_ex || 0))}</span>
      </div>
      <div style="display:flex;justify-content:space-between;padding-top:12px;border-top:1px solid rgba(255,255,255,0.3);font-size:18px;">
        <span style="font-weight:700;">Total inc GST</span><span style="font-weight:700;color:#F15A29;">$${f(totals.run_total_inc)}</span>
      </div>
    </div>
  `

  // Disclaimers
  const disclaimers = `
    <div style="margin-top:24px;font-size:11px;color:#4C6A7C;line-height:1.6;">
      <div style="font-weight:600;margin-bottom:8px;">Terms & Conditions</div>
      <ol style="padding-left:16px;">
        <li style="margin-bottom:4px;"><strong>Boundary verification</strong> - The client is responsible for confirming the boundary location. SecureWorks Group is not liable for fencing installed in the wrong position.</li>
        <li style="margin-bottom:4px;"><strong>Permits & approvals</strong> - Any required permits or council approvals are excluded unless specifically itemised above.</li>
        <li style="margin-bottom:4px;"><strong>Site conditions</strong> - Pricing assumes standard sand/loam conditions. Rock excavation, if encountered, will be charged at $45 per hole.</li>
        <li style="margin-bottom:4px;"><strong>Variations</strong> - Any changes to the scope of work will be quoted separately and require written approval before proceeding.</li>
        <li style="margin-bottom:4px;"><strong>Underground services</strong> - The client is responsible for obtaining a Dial Before You Dig report and marking all underground services on-site prior to works commencing.</li>
        <li style="margin-bottom:4px;"><strong>Payment</strong> - Deposit required on acceptance per the accepted quote. Balance due on completion.</li>
      </ol>
      <div style="margin-top:8px;">This quote is valid for 30 days from the date of issue.</div>
    </div>
  `

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${quoteRef} - ${runName} - SecureWorks Group</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif; background: #f5f5f7; color: #333; }
    .header { background: #293C46; padding: 16px 24px; display:flex; justify-content:space-between; align-items:center; }
    .header-brand { color: #fff; font-size: 18px; font-weight: 700; }
    .header-brand span { color: rgba(255,255,255,0.6); font-weight: 400; }
    .header-ref { color: rgba(255,255,255,0.6); font-size: 13px; }
    .container { max-width: 720px; margin: 0 auto; padding: 24px 16px; }
    .card { background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); margin-bottom: 16px; }
    h1 { color: #293C46; font-size: 22px; margin-bottom: 4px; }
    .run-badge { display: inline-block; background: #F15A29; color: #fff; padding: 3px 10px; border-radius: 4px; font-size: 11px; font-weight: 700; letter-spacing: 0.5px; margin-bottom: 12px; }
    .subtitle { color: #4C6A7C; font-size: 14px; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; padding: 10px 12px; background: #f8f9fa; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: #4C6A7C; border-bottom: 2px solid #293C46; }
    th:last-child { text-align: right; }
    .btn { display: inline-block; padding: 14px 32px; border-radius: 8px; font-size: 16px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; text-align: center; width: 100%; margin-bottom: 8px; }
    .btn-accept { background: #34C759; color: #fff; }
    .btn-decline { background: #f5f5f7; color: #FF3B30; border: 1px solid #FF3B30; }
    .btn:hover { opacity: 0.9; }
    .accept-sentence { color: #293C46; font-size: 15px; font-weight: 600; line-height: 1.45; margin-bottom: 14px; }
    .footer { text-align: center; color: #999; font-size: 12px; padding: 24px; }
    @media print {
      body { background: #fff; }
      .no-print { display: none !important; }
      .card { box-shadow: none; border: 1px solid #eee; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-brand">SecureWorks <span>Group</span></div>
    <div class="header-ref">${quoteRef}</div>
  </div>
  <div class="container">
    <div class="card">
      <div class="run-badge">${runLabel}</div>
      <h1>${runName}</h1>
      <p class="subtitle">${quoteRef}${suburb ? ' - ' + suburb : ''}</p>

      ${statusHtml}
      ${partiesHtml}

      <table>
        <thead>
          <tr>
            <th>Description</th>
            <th style="text-align:right;">Qty</th>
            <th style="text-align:right;">Amount (ex GST)</th>
          </tr>
        </thead>
        <tbody>
          ${itemRows}
        </tbody>
      </table>

      ${summaryHtml}
      ${disclaimers}

      ${!isAccepted && !isDeclined ? `
      <div class="no-print" style="margin-top:24px;padding-top:24px;border-top:1px solid #eee;">
        <p style="color:#4C6A7C;font-size:14px;margin-bottom:16px;">Happy with this quote? Accept below to confirm.</p>
        ${acceptingLine}
        <button class="btn btn-accept" onclick="respondToQuote('accept')">Accept Quote</button>
        <button class="btn btn-decline" onclick="respondToQuote('decline')">Decline</button>
      </div>
      ` : ''}
    </div>

    <div class="card no-print" style="text-align:center;">
      <p style="color:#4C6A7C;font-size:14px;">Questions about your quote?</p>
      <p style="margin-top:8px;">
        <a href="${quotePhoneHref(job?.type)}" style="color:#F15A29;font-weight:600;text-decoration:none;">Call Us</a> &nbsp;|&nbsp;
        <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;font-weight:600;text-decoration:none;">Email</a>
      </p>
    </div>

    <div class="footer">
      SecureWorks Group Pty Ltd | ABN 64 689 223 416<br>
      This quote is valid for 30 days from the date of issue.
    </div>
  </div>

  <script>
    async function respondToQuote(action) {
      if (action === 'accept' && !confirm('Accept this quote? This confirms your agreement to the terms and conditions.')) return;
      if (action === 'decline') {
        var reason = prompt('Could you tell us why? (optional)');
        try {
          var res = await fetch('${PAGE_SEND_QUOTE_BASE}' + action + '?token=${token}', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: reason || '' })
          });
          if (res.ok) window.location.reload();
          else alert('Something went wrong. Please try again.');
        } catch(e) { alert('Failed. Please try again.'); }
        return;
      }
      try {
        var res = await fetch('${PAGE_SEND_QUOTE_BASE}' + action + '?token=${token}', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        if (res.ok) {
          var ct = res.headers.get('content-type') || '';
          if (ct.includes('text/html')) {
            document.open(); document.write(await res.text()); document.close();
          } else {
            window.location.reload();
          }
        } else { alert('Something went wrong. Please try again.'); }
      } catch(e) { alert('Failed. Please try again.'); }
    }
  </script>
</body>
</html>`
}

// ════════════════════════════════════════════════════════════
// PER-RUN ACCEPTANCE CONFIRMATION PAGES
// ════════════════════════════════════════════════════════════

export function buildRunAcceptedPage(job: any, run: any, acceptorName: string, opts: { invoiceFailed?: boolean } = {}): string {
  const deposit = runDepositLines(opts)
  const jobNumber = job?.job_number || ''
  const runName = run?.run_name || run?.run_label || 'Fence'
  const suburb = job?.site_suburb || ''

  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Quote Accepted - SecureWorks Group</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;background:#f5f5f7;color:#333}.header{background:#293C46;padding:16px 24px}.header-brand{color:#fff;font-size:18px;font-weight:700}.container{max-width:600px;margin:0 auto;padding:24px 16px}.card{background:#fff;border-radius:12px;padding:32px;box-shadow:0 2px 8px rgba(0,0,0,0.08);text-align:center;margin-bottom:16px}.footer{text-align:center;color:#999;font-size:12px;padding:24px}</style>
</head><body>
<div class="header"><div class="header-brand">SecureWorks <span style="color:rgba(255,255,255,0.6);font-weight:400">Group</span></div></div>
<div class="container">
  <div class="card">
    <div style="font-size:48px;margin-bottom:16px">✅</div>
    <h1 style="color:#293C46;font-size:22px;margin-bottom:8px">${runName} - Accepted</h1>
    <p style="color:#4C6A7C;font-size:15px;margin-bottom:24px">${jobNumber}${suburb ? ', ' + suburb : ''}</p>
    <div style="background:#34C75915;border:1px solid #34C75930;border-radius:8px;padding:16px;margin-bottom:24px;">
      <p style="color:#34C759;font-weight:600;font-size:15px;">Both parties have confirmed this run.</p>
      <p style="color:#4C6A7C;font-size:13px;margin-top:8px;">${deposit.note}</p>
    </div>
    <div style="text-align:left;background:#f8f9fa;padding:16px;border-radius:8px;">
      <p style="font-weight:600;color:#293C46;margin-bottom:8px;">What happens next?</p>
      <ol style="color:#4C6A7C;font-size:14px;line-height:2;padding-left:20px;">
        <li>${deposit.firstStep}</li>
        <li>We'll order materials once deposits are received</li>
        <li>Our team will be in touch to schedule the installation</li>
      </ol>
    </div>
  </div>
  <div class="card" style="text-align:center;">
    <p style="color:#4C6A7C;font-size:14px;">Questions?</p>
    <p style="margin-top:8px;"><a href="${quotePhoneHref(job?.type)}" style="color:#F15A29;font-weight:600;text-decoration:none;">Call Us</a> &nbsp;|&nbsp; <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;font-weight:600;text-decoration:none;">Email</a></p>
  </div>
  <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416</div>
</div></body></html>`
}

function buildWaitingPage(job: any, run: any, acceptorName: string, runLabel: string): string {
  const jobNumber = job?.job_number || ''
  const runName = run?.run_name || runLabel || 'Fence'
  const suburb = job?.site_suburb || ''
  const clientAddress = job?.site_address || ''
  const neighbourAddress = run?.neighbour_address || ''
  const boundaryDesc = [clientAddress, neighbourAddress].filter(Boolean).join(' & ')

  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Quote Accepted - SecureWorks Group</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;background:#f5f5f7;color:#333}.header{background:#293C46;padding:16px 24px}.header-brand{color:#fff;font-size:18px;font-weight:700}.container{max-width:600px;margin:0 auto;padding:24px 16px}.card{background:#fff;border-radius:12px;padding:32px;box-shadow:0 2px 8px rgba(0,0,0,0.08);margin-bottom:16px}.footer{text-align:center;color:#999;font-size:12px;padding:24px}</style>
</head><body>
<div class="header"><div class="header-brand">SecureWorks <span style="color:rgba(255,255,255,0.6);font-weight:400">Group</span></div></div>
<div class="container">
  <div class="card" style="text-align:center;">
    <div style="font-size:48px;margin-bottom:16px">👍</div>
    <h1 style="color:#293C46;font-size:22px;margin-bottom:8px">Thank You, ${acceptorName}</h1>
    <p style="color:#4C6A7C;font-size:15px;margin-bottom:20px;">You've accepted the quote for the <strong>${runName}</strong>.</p>

    ${boundaryDesc ? `<div style="background:#f8f9fa;padding:10px 14px;border-radius:6px;margin-bottom:20px;font-size:13px;color:#4C6A7C;">
      <strong>Boundary:</strong> ${boundaryDesc}
    </div>` : ''}

    <div style="background:#3498DB10;border:1px solid #3498DB25;border-radius:8px;padding:20px;margin-bottom:24px;text-align:left;">
      <p style="color:#293C46;font-weight:600;font-size:15px;margin-bottom:10px;">Waiting on the other property owner</p>
      <p style="color:#4C6A7C;font-size:14px;line-height:1.6;margin-bottom:12px;">
        Because this is a shared boundary fence, both property owners need to confirm the quote before work can begin.
        The other party has received the same quote with the agreed cost split.
      </p>
      <p style="color:#4C6A7C;font-size:14px;line-height:1.6;">
        We'll follow up with them if we haven't heard back within a few days. You don't need to do anything. We'll email you as soon as both parties are confirmed.
      </p>
    </div>

    <div style="text-align:left;background:#f8f9fa;padding:16px;border-radius:8px;margin-bottom:20px;">
      <p style="font-weight:600;color:#293C46;margin-bottom:8px;">What happens once both parties accept?</p>
      <ol style="color:#4C6A7C;font-size:14px;line-height:2;padding-left:20px;">
        <li>Both parties receive a deposit invoice with a secure payment link</li>
        <li>Once deposits are received, we order materials</li>
        <li>Our team gets in touch to schedule the installation</li>
        <li>Typical turnaround: 2&ndash;4 weeks from deposit to completion</li>
      </ol>
    </div>

    <div style="background:#F15A2908;border:1px solid #F15A2920;border-radius:8px;padding:14px;text-align:left;">
      <p style="color:#293C46;font-size:13px;line-height:1.5;">
        <strong>Already spoken to your neighbour?</strong> If they're happy to proceed, let them know to check their email for the quote link.
        If they have any questions, they're welcome to call us directly.
      </p>
    </div>
  </div>

  <div class="card" style="text-align:center;">
    <p style="color:#4C6A7C;font-size:14px;">Questions about your fencing project?</p>
    <p style="margin-top:8px;">
      <a href="${quotePhoneHref(job?.type)}" style="color:#F15A29;font-weight:600;text-decoration:none;">Call ${quotePhone(job?.type)}</a> &nbsp;|&nbsp;
      <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;font-weight:600;text-decoration:none;">Email Us</a>
    </p>
  </div>

  <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416<br>${jobNumber}${suburb ? ' - ' + suburb : ''}</div>
</div></body></html>`
}

// ════════════════════════════════════════════════════════════
// VARIATION CLIENT PAGE
// ════════════════════════════════════════════════════════════

function buildMultiOptionPage(docs: any[], job: any, activeToken: string): string {
  const clientName = job?.client_name || 'Customer'
  const suburb = job?.site_suburb || ''
  const projectType = job?.type || 'patio'

  const optionCards = docs.map((d: any) => {
    const qn = d.quote_number || ''
    const isAccepted = !!d.accepted_at
    const isDeclined = !!d.declined_at
    const isActive = d.share_token === activeToken
    const snapshot = d.data_snapshot_json || {}
    const price = snapshot.totalIncGST || snapshot.total || ''
    const priceStr = price ? '$' + Number(price).toLocaleString('en-AU', { minimumFractionDigits: 0 }) : ''

    let statusBadge = ''
    if (isAccepted) statusBadge = '<span style="color:#34C759;font-weight:600;">Accepted ✓</span>'
    else if (isDeclined) statusBadge = '<span style="color:#FF3B30;">Declined</span>'

    const optionLabel = `Option ${docs.indexOf(d) + 1}`
    const activePill = isActive ? `<span style="display:inline-block;background:rgba(241,90,41,0.15);color:#F15A29;font-size:11px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;padding:3px 9px;border-radius:20px;margin-left:8px;vertical-align:middle;">Linked</span>` : ''

    return `<div style="border:${isActive ? '2px solid #F15A29' : '1px solid rgba(255,255,255,0.12)'};border-radius:12px;padding:20px;margin-bottom:14px;background:#293C46;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px;">
        <div>
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:rgba(255,255,255,0.45);margin-bottom:4px;">${optionLabel}${activePill}</div>
          <div style="font-weight:700;font-size:17px;color:#fff;line-height:1.2;">${qn || 'Quote'}</div>
          ${priceStr ? `<div style="font-size:26px;font-weight:800;color:#F15A29;margin-top:6px;line-height:1;">${priceStr} <span style="font-size:12px;color:rgba(255,255,255,0.5);font-weight:400;">inc GST</span></div>` : ''}
        </div>
        ${statusBadge}
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${d.html_url
          ? `<a href="${customerViewerUrl(QUOTE_VIEWER_BASE, d.html_url, CUSTOMER_HOST)}" target="_blank" style="display:block;width:100%;padding:12px;text-align:center;background:#F15A29;color:#fff;border-radius:8px;text-decoration:none;font-size:15px;font-weight:600;box-sizing:border-box;">View Quote</a>`
          : `<a href="${d.pdf_url ? customerUrl(d.pdf_url, CUSTOMER_HOST) + '#view=Fit&toolbar=0' : '#'}" target="_blank" style="display:block;width:100%;padding:12px;text-align:center;background:#F15A29;color:#fff;border-radius:8px;text-decoration:none;font-size:15px;font-weight:600;box-sizing:border-box;">View PDF</a>`}
        ${!isAccepted && !isDeclined ? `<button onclick="respondToQuote('accept','${d.share_token}')" style="display:block;width:100%;padding:12px;background:#34C759;color:#fff;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;font-family:inherit;">Accept This Option</button>` : ''}
      </div>
    </div>`
  }).join('')

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Your Quotes - SecureWorks Group</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;background:#1E2A30;color:#fff;min-height:100vh}
  .accent{height:3px;background:#F15A29}
  .header{background:#293C46;padding:16px 28px;border-bottom:3px solid #F15A29}
  .header-brand{color:#fff;font-size:18px;font-weight:700;letter-spacing:0.3px}
  .header-brand span{color:rgba(255,255,255,0.5);font-weight:400}
  .container{max-width:680px;margin:0 auto;padding:28px 16px 48px}
  .card{background:#293C46;border-radius:12px;padding:24px;margin-bottom:16px}
  .footer{text-align:center;color:rgba(255,255,255,0.3);font-size:12px;padding:24px}
  @media(max-width:480px){
    .header{padding:14px 16px}
    .container{padding:20px 12px 40px}
    .card{padding:20px 16px}
  }
</style></head><body>
<div class="header"><div class="header-brand">SecureWorks <span>Group</span></div></div>
<div class="container">
  <div class="card">
    <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#F15A29;margin-bottom:10px;">SecureWorks Group</div>
    <h1 style="color:#fff;font-size:22px;font-weight:800;margin-bottom:4px;line-height:1.2;">We've prepared ${docs.length} quote option${docs.length !== 1 ? 's' : ''} for you</h1>
    <p style="color:rgba(255,255,255,0.55);font-size:14px;margin-top:4px;">${clientName}${suburb ? ', ' + suburb : ''}</p>
    <p style="color:rgba(255,255,255,0.6);font-size:13px;margin-top:12px;line-height:1.6;">Review each option below and tap <strong style="color:#fff;">View</strong> to see the full details. When you're ready, tap <strong style="color:#fff;">Accept This Option</strong> to confirm your choice.</p>
  </div>
  ${optionCards}
  <div class="card" style="text-align:center;">
    <p style="color:rgba(255,255,255,0.6);font-size:14px;">Questions? We're here to help.</p>
    <p style="margin-top:8px;"><a href="${quotePhoneHref(job?.type)}" style="color:#F15A29;font-weight:600;text-decoration:none;">Call Us</a> &nbsp;|&nbsp; <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;font-weight:600;text-decoration:none;">Email</a></p>
  </div>
  <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416</div>
</div>
<script>
async function respondToQuote(action, token) {
  if (!confirm('Accept this quote option? The other options will be superseded.')) return;
  try {
    var res = await fetch('${PAGE_SEND_QUOTE_BASE}accept?token=' + token, {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}'
    });
    if (res.ok) {
      var html = await res.text();
      document.open(); document.write(html); document.close();
    } else { alert('Failed. Please try again.'); }
  } catch(e) { alert('Network error. Please try again.'); }
}
</script></body></html>`
}

function buildVariationPage(variation: any, token: string): string {
  const job = variation.jobs || {}
  const jobNum = job.job_number || ''
  const clientName = job.client_name || 'Client'
  const amount = variation.amount ? `$${Number(variation.amount).toFixed(2)}` : 'See details'
  const gstNote = variation.gst_included ? '(inc GST)' : '(ex GST)'
  const isAccepted = !!variation.accepted_at
  const isDeclined = !!variation.declined_at

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Variation - ${jobNum}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0;background:#F8F6F3;color:#1A2332}
  .header{background:#293C46;padding:24px;text-align:center}
  .header h1{color:#fff;font-size:20px;margin:0}
  .header p{color:rgba(255,255,255,0.7);font-size:14px;margin:4px 0 0}
  .card{max-width:500px;margin:24px auto;background:#fff;border-radius:12px;box-shadow:0 2px 8px rgba(0,0,0,0.08);padding:24px}
  .amount{font-size:28px;font-weight:800;color:#F15A29;margin:16px 0 4px}
  .gst{font-size:13px;color:#7C8898}
  .reason{display:inline-block;padding:4px 10px;background:#EDF1F4;border-radius:6px;font-size:12px;font-weight:600;color:#4C6A7C;margin:8px 0}
  .desc{font-size:15px;line-height:1.6;color:#4C6A7C;margin:16px 0}
  .btn{display:block;width:100%;padding:14px;border:none;border-radius:10px;font-size:16px;font-weight:700;cursor:pointer;margin-bottom:8px;font-family:inherit}
  .btn-accept{background:#27AE60;color:#fff}
  .btn-decline{background:#fff;color:#E74C3C;border:2px solid #E74C3C}
  .status{text-align:center;padding:16px;font-size:15px;font-weight:600}
  .status.accepted{color:#27AE60} .status.declined{color:#E74C3C}
</style></head><body>
<div class="header"><h1>Variation Request</h1><p>${jobNum} - ${clientName}</p></div>
<div class="card">
  <div style="font-size:13px;color:#7C8898;margin-bottom:4px">Variation #${variation.variation_number || 1}</div>
  <div style="font-size:12px;color:#7C8898">${variation.reason ? `Reason: ${variation.reason.replace(/_/g, ' ')}` : ''}</div>
  <div class="amount">${amount}</div>
  <div class="gst">${gstNote}</div>
  <div class="desc">${variation.description || 'No description provided'}</div>
  ${variation.photo_url ? `<img src="${variation.photo_url}" style="width:100%;border-radius:8px;margin:12px 0" alt="Variation photo">` : ''}
  ${isAccepted ? '<div class="status accepted">✓ Accepted</div>' :
    isDeclined ? '<div class="status declined">✗ Declined</div>' :
    `<button class="btn btn-accept" onclick="respondVariation('accept')">Accept Variation</button>
     <button class="btn btn-decline" onclick="respondVariation('decline')">Decline</button>`}
</div>
<script>
async function respondVariation(action) {
  if (action === 'accept' && !confirm('Accept this variation?')) return;
  try {
    const res = await fetch('/functions/v1/send-quote/' + action + '?token=${token}&type=variation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    if (res.ok) { location.reload(); } else { alert('Failed. Please try again.'); }
  } catch { alert('Network error.'); }
}
</script></body></html>`
}

// ════════════════════════════════════════════════════════════
// SUPPORTING DOCUMENTS
// ════════════════════════════════════════════════════════════

const SUPPORTING_DOC_META: Record<string, { title: string; description: string }> = {
  solarspan_brochure: { title: 'SolarSpan Product Brochure', description: 'Technical specifications and benefits of SolarSpan insulated panels' },
  warranty_guide: { title: 'Warranty Guide', description: 'Coverage details and warranty terms' },
  colour_chart: { title: 'Colorbond Colour Chart', description: 'Available roof, ceiling, and post colours' },
}

function buildSupportingDocsHtml(doc: any, theme: 'light' | 'dark' = 'light'): string {
  const snapshot = doc.data_snapshot_json
  const docs = snapshot?.supporting_docs
  if (!docs || !Array.isArray(docs) || docs.length === 0) return ''

  const isDark = theme === 'dark'
  const rowBorder = isDark ? 'rgba(255,255,255,0.08)' : '#f0f0f0'
  const iconBg = isDark ? 'rgba(255,255,255,0.1)' : '#EDF1F4'
  const titleColor = isDark ? '#fff' : '#293C46'
  const descColor = isDark ? 'rgba(255,255,255,0.5)' : '#4C6A7C'
  const headingColor = isDark ? '#fff' : '#293C46'

  const items = docs.map((key: string) => {
    const meta = SUPPORTING_DOC_META[key] || { title: key, description: '' }
    // Static URLs — these PDFs are uploaded once to Supabase Storage
    // For now, show info-only until the PDFs are actually uploaded
    return `<div style="padding:12px 0;border-bottom:1px solid ${rowBorder};display:flex;align-items:center;gap:12px;">
      <div style="width:36px;height:36px;background:${iconBg};border-radius:6px;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
        <span style="font-size:18px;">📄</span>
      </div>
      <div>
        <div style="font-weight:600;color:${titleColor};font-size:14px;">${meta.title}</div>
        <div style="color:${descColor};font-size:12px;">${meta.description}</div>
      </div>
    </div>`
  }).join('')

  return `<div class="card">
    <h3 style="color:${headingColor};font-size:16px;margin-bottom:12px;">Supporting Documents</h3>
    ${items}
  </div>`
}

// ════════════════════════════════════════════════════════════
// XERO QUOTE CREATION
// ════════════════════════════════════════════════════════════

async function getXeroToken(sb: any): Promise<{ accessToken: string; tenantId: string } | null> {
  const { data: token } = await sb
    .from('xero_tokens')
    .select('access_token, tenant_id, expires_at')
    .eq('org_id', DEFAULT_ORG_ID)
    .single()

  if (!token || !token.access_token) return null

  // Check if expired (token refresh is handled by pg_cron every 20 min)
  if (new Date(token.expires_at) < new Date()) {
    console.log('[send-quote] Xero token expired — quote will be skipped')
    return null
  }

  return { accessToken: token.access_token, tenantId: token.tenant_id }
}

async function createXeroQuote(sb: any, job: any, doc?: any, requestFetch?: typeof fetch): Promise<string | null> {
  const xeroAuth = await getXeroToken(sb)
  if (!xeroAuth) return null

  const pricing = job.pricing_json || {}
  const totalIncGST = pricing.totalIncGST || 0
  if (totalIncGST <= 0) return null

  // Build description with full job metadata baked in
  const typeName = job.type === 'fencing' ? 'Fencing' : job.type === 'patio' ? 'Patio' : job.type === 'decking' ? 'Decking' : 'Project'
  const scopeDesc = pricing.job_description || `${typeName} Installation`
  const location = [job.site_address, job.site_suburb].filter(Boolean).join(', ')

  // Rich line description: SWP-25042 | Patio | 8m × 4m Insulated Patio | 123 Main St | John Smith
  const metaParts = [job.job_number, typeName, scopeDesc, location, job.client_name].filter(Boolean)
  const richDesc = metaParts.join(' | ')

  // Tracking category for Xero reporting (Division: Patios/Fencing/Decking)
  const divisionOption = job.job_number
    ? (() => {
        const pfx = (job.job_number || '').slice(0, 3).toUpperCase()
        if (pfx === 'SWP') return 'Patios'
        if (pfx === 'SWF') return 'Fencing'
        if (pfx === 'SWD') return 'Decking'
        return 'General'
      })()
    : 'General'
  const tracking = [{ Name: 'Division', Option: divisionOption }]

  // Account code by job type (all 200 by default — update if bookkeeper wants separation)
  const accountCode = '200'

  // Build line items from pricing_json.items if available, otherwise single line
  const lineItems: any[] = []
  if (Array.isArray(pricing.items) && pricing.items.length > 0) {
    for (const item of pricing.items) {
      lineItems.push({
        Description: item.description || scopeDesc,
        Quantity: item.quantity || 1,
        UnitAmount: item.unit_price || item.unitPrice || 0,
        AccountCode: accountCode,
        TaxType: 'OUTPUT',
        Tracking: tracking,
      })
    }
  } else {
    // Single line item: use ex-GST amount
    const exGST = pricing.totalExGST || pricing.total || Math.round(totalIncGST / 1.1 * 100) / 100
    lineItems.push({
      Description: richDesc,
      Quantity: 1,
      UnitAmount: exGST,
      AccountCode: accountCode,
      TaxType: 'OUTPUT',
      Tracking: tracking,
    })
  }

  const expiryDate = new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0]

  const quotePayload = {
    Quotes: [{
      Contact: { ContactID: job.xero_contact_id },
      QuoteNumber: (doc?.quote_number) || job.job_number || undefined,
      Reference: job.job_number || undefined,
      Status: 'SENT',
      ExpiryDate: expiryDate,
      Title: `${typeName} — ${job.job_number || 'Quote'}`,
      Summary: richDesc,
      LineItems: lineItems,
    }],
  }

  // Existing keyed quote PUT, single attempt. Transport maintenance shares the
  // same app/tenant row as ops-api and sync; authentication stays unchanged.
  const guardedFetch = requestFetch ?? createXeroCooldownFetch({
    store: createOrgConfigXeroCooldownStore(sb),
    orgId: DEFAULT_ORG_ID,
    appKey: () => (_xeroAppKey ??= xeroAppKey(XERO_CLIENT_ID)),
    timeoutMs: 90_000,
    onPersistenceFailure: () => console.warn('[send-quote] Xero cooldown persistence failed; shared protection is degraded'),
  })
  let resp: Response
  try {
    resp = await guardedFetch(`${XERO_API_BASE}/Quotes`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${xeroAuth.accessToken}`,
        'Xero-tenant-id': xeroAuth.tenantId,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Idempotency-Key': `${job.id}-xero-quote-${doc?.quote_number || 'v1'}`,
      },
      body: JSON.stringify(quotePayload),
    })
  } catch (error) {
    if (error instanceof XeroCooldownError) throw error
    throw new XeroQuoteWriteError('unknown', { provider_call_made: true })
  }

  if (resp.status === 429) throw xeroRateLimitError(resp)

  const responseDetails = { ...xeroRateLimitDetails(resp), provider_call_made: true }
  if (!resp.ok) {
    void resp.body?.cancel().catch(() => {})
    const rejected = resp.status >= 400 && resp.status < 500 && resp.status !== 408
    throw new XeroQuoteWriteError(rejected ? 'failed' : 'unknown', responseDetails)
  }

  let result: any
  try {
    result = await resp.json()
  } catch {
    throw new XeroQuoteWriteError('unknown', responseDetails)
  }
  const quote = result?.Quotes?.[0]
  if (quote?.HasValidationErrors === true || quote?.ValidationErrors?.length > 0) {
    throw new XeroQuoteWriteError('failed', responseDetails)
  }
  if (!Array.isArray(result?.Quotes) || result.Quotes.length !== 1 || typeof quote?.QuoteID !== 'string' || !quote.QuoteID.trim()) {
    throw new XeroQuoteWriteError('unknown', responseDetails)
  }
  return quote.QuoteID
}


export const _createXeroQuoteForTest = createXeroQuote

// ════════════════════════════════════════════════════════════
// NEXT STEPS PAGE (shown after quote acceptance)
// ════════════════════════════════════════════════════════════

export function buildNextStepsPage(opts: {
  clientName: string
  projectType: string
  address: string
  depositAmount: number
  depositDescription: string
  paymentUrl: string
  invoiceNumber: string
  shareToken?: string
  bankBsb?: string
  bankAccount?: string
  bankName?: string
  isPatio?: boolean
  jobId?: string
  // The deposit invoice was asked for and not made: say it will be emailed, never that it was.
  invoiceFailed?: boolean
}): string {
  const firstName = opts.clientName?.split(' ')[0] || 'there'
  const projectLabel = nextStepsProjectLabel(opts.projectType)
  const depositFormatted = opts.depositAmount > 0
    ? '$' + opts.depositAmount.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : ''

  const payButton = depositPaymentLine({ paymentUrl: opts.paymentUrl, invoiceFailed: opts.invoiceFailed })

  // "I've paid" secondary button — links to payment-confirmed handler
  const paidButton = opts.shareToken
    ? `<a href="${customerSendQuoteUrl(CUSTOMER_HOST, BASE_URL, 'payment-confirmed')}?token=${opts.shareToken}" class="btn btn-paid">I've made my payment - let SecureWorks Group know</a>`
    : ''

  // Bank details section — only shown if configured
  const bankSection = (opts.bankBsb && opts.bankAccount) ? `
    <div class="bank-details">
      <h3>Or pay by direct bank transfer:</h3>
      <div class="bank-row"><span class="bank-label">Bank</span><span>${opts.bankName || 'SecureWorks Group'}</span></div>
      <div class="bank-row"><span class="bank-label">BSB</span><span>${opts.bankBsb}</span></div>
      <div class="bank-row"><span class="bank-label">Account</span><span>${opts.bankAccount}</span></div>
      <div class="bank-row"><span class="bank-label">Reference</span><span>${opts.invoiceNumber}</span></div>
    </div>` : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Quote Accepted - SecureWorks Group</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif; background: #f5f5f7; color: #333; }
    .header { background: #293C46; padding: 16px 24px; }
    .header-brand { color: #fff; font-size: 18px; font-weight: 700; }
    .header-brand span { color: rgba(255,255,255,0.6); font-weight: 400; }
    .container { max-width: 720px; margin: 0 auto; padding: 24px 16px; }
    .hero { text-align: center; margin-bottom: 24px; }
    .hero-icon { width: 64px; height: 64px; background: #34C759; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; margin-bottom: 16px; }
    .hero-icon svg { width: 32px; height: 32px; fill: #fff; }
    h1 { color: #293C46; font-size: 24px; margin-bottom: 8px; }
    .hero p { color: #4C6A7C; font-size: 15px; }
    .card { background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); margin-bottom: 16px; }
    .deposit-card { border-left: 4px solid #F15A29; }
    .deposit-amount { font-size: 36px; font-weight: 800; color: #293C46; margin: 12px 0; }
    .deposit-desc { color: #4C6A7C; font-size: 14px; margin-bottom: 20px; }
    .btn { display: inline-block; padding: 14px 32px; border-radius: 8px; font-size: 16px; font-weight: 600; text-decoration: none; text-align: center; width: 100%; }
    .btn-pay { background: #F15A29; color: #fff; }
    .btn-pay:hover { background: #d94e22; }
    .btn-paid { background: #f5f5f7; color: #4C6A7C; border: 1px solid #D4DEE4; font-size: 14px; margin-top: 12px; }
    .btn-paid:hover { background: #EDF1F4; }
    .bank-details { margin-top: 20px; padding-top: 20px; border-top: 1px solid #eee; }
    .bank-details h3 { color: #293C46; font-size: 15px; margin-bottom: 12px; }
    .bank-row { display: flex; justify-content: space-between; padding: 6px 0; font-size: 14px; }
    .bank-label { color: #4C6A7C; font-weight: 600; min-width: 80px; }
    .timeline { counter-reset: step; }
    .timeline li { position: relative; padding: 0 0 20px 36px; list-style: none; font-size: 14px; color: #4C6A7C; line-height: 1.5; }
    .timeline li:last-child { padding-bottom: 0; }
    .timeline li::before { counter-increment: step; content: counter(step); position: absolute; left: 0; top: 0; width: 24px; height: 24px; background: #293C46; color: #fff; border-radius: 50%; font-size: 12px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
    .timeline li:first-child::before { background: #F15A29; }
    .timeline li::after { content: ''; position: absolute; left: 11px; top: 24px; width: 2px; height: calc(100% - 24px); background: #eee; }
    .timeline li:last-child::after { display: none; }
    .footer { text-align: center; color: #999; font-size: 12px; padding: 24px; }
    .contact-card { text-align: center; }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-brand">SecureWorks <span>Group</span></div>
  </div>
  <div class="container">
    <div class="hero">
      <div class="hero-icon">
        <svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>
      </div>
      <h1>Quote Accepted!</h1>
      <p>Your ${projectLabel}${opts.address ? ' at ' + opts.address : ''} is confirmed.</p>
    </div>

    ${depositFormatted ? `
    <div class="card deposit-card">
      <p style="color:#4C6A7C;font-size:13px;text-transform:uppercase;letter-spacing:0.5px;font-weight:600;">Deposit Required</p>
      <div class="deposit-amount">${depositFormatted}</div>
      <p class="deposit-desc">${opts.depositDescription || 'Deposit to confirm your booking and secure scheduling.'}</p>
      ${payButton}
      ${bankSection}
      ${paidButton}
    </div>
    ` : `
    <div class="card">
      ${noDepositAmountLine({ invoiceFailed: opts.invoiceFailed })}
    </div>
    `}

    <div class="card">
      <h3 style="color:#293C46;font-size:16px;margin-bottom:16px;">What happens next?</h3>
      <ol class="timeline">
        <li><strong>Deposit received</strong> - we confirm your booking</li>
        ${opts.isPatio ? `
        <li><strong>Send us your house plans</strong> - so we can start engineering</li>
        <li><strong>Engineering drawings</strong> - our engineer prepares structural plans</li>
        <li><strong>Council approval</strong> - we handle the entire process (typically 6 to 8 weeks)</li>
        ` : ''}
        <li><strong>Materials ordered</strong> - lead time is around 2 weeks</li>
        <li><strong>Build day!</strong> - our crew arrives and gets to work</li>
      </ol>
    </div>

    ${opts.isPatio && opts.shareToken ? `
    <div class="card" style="border-left:4px solid #293C46;">
      <div style="text-align:center;margin-bottom:12px;">
        <span style="font-size:28px;">📋</span>
        <h3 style="color:#293C46;font-size:16px;margin-top:8px;">Speed things up - send us your house plans now</h3>
        <p style="color:#4C6A7C;font-size:13px;margin-top:4px;">We need your original house plans (showing the house footprint) to start the engineering and council process.</p>
      </div>
      <div id="planUploadArea" style="border:2px dashed #D4DEE4;border-radius:8px;padding:24px;text-align:center;cursor:pointer;transition:border-color 0.2s">
        <div style="font-size:18px;margin-bottom:4px;">📎</div>
        <div style="font-size:14px;font-weight:600;color:#293C46;">Drag files here or tap to upload</div>
        <div style="font-size:12px;color:#999;margin-top:4px;">Accepted: PDF, JPG, PNG (max 20MB)</div>
        <input type="file" id="planFileInput" accept=".pdf,.jpg,.jpeg,.png" multiple style="display:none">
      </div>
      <div id="planUploadStatus" style="display:none;text-align:center;padding:16px;">
        <div style="font-size:24px;margin-bottom:8px;">✅</div>
        <div style="font-size:15px;font-weight:600;color:#34C759;">Plans received!</div>
        <div style="font-size:13px;color:#4C6A7C;">We'll start the engineering process and keep you updated.</div>
      </div>
      <div style="text-align:center;margin-top:12px;">
        <p style="font-size:12px;color:#999;">Or email them to: <a href="mailto:plans@secureworkswa.com.au" style="color:#F15A29;">plans@secureworkswa.com.au</a></p>
        <p style="font-size:11px;color:#999;margin-top:4px;">Not sure where to find them? Check your original build pack, or request a copy from your local council.</p>
      </div>
    </div>
    <script>
      // The plan upload's listeners live here, not in inline handlers, so the page also works where only its own script
      // may run (the saved web quote shows this page in place under its script policy, scope-engine-v2 PR 1295).
      (function () {
        var area = document.getElementById('planUploadArea'), input = document.getElementById('planFileInput');
        if (!area || !input) return;
        area.addEventListener('click', function (e) { if (e.target !== input) input.click(); });
        area.addEventListener('dragover', function (e) { e.preventDefault(); area.style.borderColor = '#F15A29'; });
        area.addEventListener('dragleave', function () { area.style.borderColor = '#D4DEE4'; });
        area.addEventListener('drop', function (e) { e.preventDefault(); area.style.borderColor = '#D4DEE4'; handlePlanDrop(e); });
        input.addEventListener('change', function () { handlePlanUpload(input.files); });
      })();
      async function handlePlanUpload(files) {
        if (!files || files.length === 0) return;
        var area = document.getElementById('planUploadArea');
        var status = document.getElementById('planUploadStatus');
        area.innerHTML = '<div style="color:#4C6A7C;font-size:13px;">Uploading...</div>';
        try {
          for (var i = 0; i < files.length; i++) {
            var file = files[i];
            var reader = new FileReader();
            await new Promise(function(resolve, reject) {
              reader.onload = function() {
                var base64 = reader.result.split(',')[1];
                fetch('${PAGE_SEND_QUOTE_BASE}upload-plans', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    token: '${opts.shareToken}',
                    job_id: '${opts.jobId || ''}',
                    filename: file.name,
                    content_base64: base64,
                    content_type: file.type || 'application/pdf'
                  })
                }).then(function(r) { return r.json(); }).then(function(data) {
                  if (data.error || data.success !== true) reject(new Error(data.error || 'upload_failed'));
                  else resolve(data);
                }).catch(reject);
              };
              reader.onerror = reject;
              reader.readAsDataURL(file);
            });
          }
          area.style.display = 'none';
          status.style.display = '';
        } catch (e) {
          area.innerHTML = '<div style="color:#E74C3C;">Upload failed: ' + e.message + '. Try emailing to plans@secureworkswa.com.au instead.</div>';
        }
      }
      function handlePlanDrop(e) {
        handlePlanUpload(e.dataTransfer.files);
      }
    </script>
    ` : ''}

    <div class="card contact-card">
      <p style="color:#4C6A7C;font-size:14px;">Questions? We're here to help.</p>
      <p style="margin-top:8px;">
        <a href="${quotePhoneHref(opts.projectType)}" style="color:#F15A29;font-weight:600;text-decoration:none;">Call Us</a> &nbsp;|&nbsp;
        <a href="mailto:admin@secureworkswa.com.au" style="color:#F15A29;font-weight:600;text-decoration:none;">Email</a>
      </p>
    </div>

    <div class="footer">
      SecureWorks Group Pty Ltd | ABN 64 689 223 416
    </div>
  </div>
</body>
</html>`
}

// ════════════════════════════════════════════════════════════
// BRANDED INVOICE EMAIL TEMPLATE (T3 + T8 referral footer)
// ════════════════════════════════════════════════════════════

export function buildInvoiceEmail(opts: {
  firstName: string
  jobType: string
  // "your <this>": a general job's says "project", never "patio project" (division_routing.ts).
  projectLabel: string
  address: string
  invoiceNumber: string
  depositAmount: string
  dueDate: string
  paymentUrl: string
  paymentConfirmedUrl: string
}): string {
  const payButton = opts.paymentUrl
    ? `<table cellpadding="0" cellspacing="0" width="100%"><tr><td style="background:#F15A29;border-radius:6px;text-align:center;">
        <a href="${opts.paymentUrl}" style="display:inline-block;padding:14px 32px;color:#fff;text-decoration:none;font-size:16px;font-weight:600;width:100%;box-sizing:border-box;">Pay Now</a>
      </td></tr></table>`
    : ''

  const paidButton = opts.paymentConfirmedUrl
    ? `<p style="text-align:center;margin-top:12px;">
        <a href="${opts.paymentConfirmedUrl}" style="color:#4C6A7C;font-size:13px;text-decoration:underline;">Already paid? Let us know &rarr;</a>
      </p>`
    : ''

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <style>
    :root { color-scheme: light; }
    @media (prefers-color-scheme: dark) {
      .email-body, .email-card, .email-invoice-card { background-color: #ffffff !important; color: #293C46 !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;" class="email-body">
    <!-- Orange accent bar -->
    <tr><td style="background:#F15A29;height:4px;"></td></tr>
    <!-- Dark header -->
    <tr><td style="background:#293C46;padding:20px 32px;">
      <span style="color:#ffffff;font-size:18px;font-weight:700;letter-spacing:0.5px;">SecureWorks</span>
      <span style="color:rgba(255,255,255,0.6);font-size:16px;font-weight:400;margin-left:4px;">Group</span>
      <br><span style="color:rgba(255,255,255,0.45);font-size:11px;">ABN 64 689 223 416</span>
    </td></tr>

    <!-- Body -->
    <tr><td style="padding:32px;background:#ffffff;" class="email-card">
      <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 16px;">
        Hi ${opts.firstName},
      </p>
      <p style="color:#4C6A7C;font-size:15px;line-height:1.6;margin:0 0 24px;">
        Your deposit invoice for your ${opts.projectLabel}${opts.address ? ' at ' + opts.address : ''} is ready.
      </p>

      <!-- Invoice card with orange left border -->
      <table cellpadding="0" cellspacing="0" width="100%" style="border-left:4px solid #F15A29;background:#FCFBFA;margin-bottom:24px;" class="email-invoice-card">
        <tr><td style="padding:20px 24px;">
          <p style="color:#4C6A7C;font-size:11px;text-transform:uppercase;letter-spacing:1px;font-weight:700;margin:0 0 12px;">Deposit Invoice</p>
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr><td style="color:#4C6A7C;font-size:14px;padding:4px 0;">Invoice:</td><td style="color:#293C46;font-size:14px;font-weight:600;text-align:right;">#${opts.invoiceNumber}</td></tr>
            <tr><td style="color:#4C6A7C;font-size:14px;padding:4px 0;">Amount:</td><td style="color:#293C46;font-size:20px;font-weight:700;text-align:right;">${opts.depositAmount}</td></tr>
            <tr><td style="color:#4C6A7C;font-size:14px;padding:4px 0;">Due:</td><td style="color:#293C46;font-size:14px;font-weight:600;text-align:right;">${opts.dueDate}</td></tr>
          </table>
          <div style="margin-top:20px;">
            ${payButton}
            ${paidButton}
          </div>
        </td></tr>
      </table>

      <p style="color:#4C6A7C;font-size:13px;line-height:1.6;margin:0 0 24px;">
        Credit card payments include a 1.75% processing fee. Bank transfers have no additional fee.
      </p>

      <!-- T8: Referral footer -->
      <div style="background:#FDF2EE;padding:16px;border-radius:8px;margin-bottom:24px;">
        <p style="color:#293C46;font-size:14px;font-weight:600;margin:0 0 4px;">Know someone who needs a patio, deck, or fence?</p>
        <p style="color:#4C6A7C;font-size:13px;margin:0;">
          Send them our way and tell them you referred them. If they book, you both get a $100 Bunnings voucher.
        </p>
      </div>

      <hr style="border:none;border-top:1px solid #eee;margin:0 0 24px;">

      <p style="color:#4C6A7C;font-size:14px;line-height:1.6;margin:0 0 8px;">
        Questions? Call <a href="${getDivisionPhoneHref(opts.jobType)}" style="color:#F15A29;text-decoration:none;font-weight:600;">${getDivisionPhone(opts.jobType)}</a> or reply to this email.
      </p>
    </td></tr>

    <!-- Cross-sell footer -->
    <tr><td style="background:#293C46;padding:20px 32px;">
      <p style="color:#ffffff;font-size:13px;margin:0;text-align:center;line-height:1.6;">
        <strong>SecureWorks Group</strong> - Insulated Patios | Fencing &amp; Screening | Composite Decking<br>
        <span style="color:#F15A29;">Transform your entire outdoor space - ask us about a complete package</span>
      </p>
    </td></tr>

    <!-- Footer -->
    <tr><td style="background:#f5f5f7;padding:20px 32px;border-top:1px solid #eee;">
      <p style="color:#999;font-size:11px;margin:0;line-height:1.5;">
        SecureWorks Group Pty Ltd | ABN 64 689 223 416
      </p>
    </td></tr>
  </table>
</body>
</html>`
}

// ════════════════════════════════════════════════════════════
// PAYMENT CONFIRMED PAGES (T4)
// ════════════════════════════════════════════════════════════

function buildPaymentConfirmedPage(firstName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Payment Noted - SecureWorks Group</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif; background: #f5f5f7; color: #333; }
    .header { background: #293C46; padding: 16px 24px; }
    .header-brand { color: #fff; font-size: 18px; font-weight: 700; }
    .header-brand span { color: rgba(255,255,255,0.6); font-weight: 400; }
    .container { max-width: 720px; margin: 0 auto; padding: 24px 16px; text-align: center; }
    .card { background: #fff; border-radius: 12px; padding: 32px 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .icon { width: 64px; height: 64px; background: #34C759; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; margin-bottom: 16px; }
    .icon svg { width: 32px; height: 32px; fill: #fff; }
    h1 { color: #293C46; font-size: 22px; margin-bottom: 12px; }
    p { color: #4C6A7C; font-size: 15px; line-height: 1.6; }
    .footer { color: #999; font-size: 12px; padding: 24px; }
  </style>
</head>
<body>
  <div class="header"><div class="header-brand">SecureWorks <span>Group</span></div></div>
  <div class="container">
    <div class="card">
      <div class="icon"><svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg></div>
      <h1>Thanks ${firstName}!</h1>
      <p>We've notified the team. We'll confirm receipt and be in touch to schedule your project.</p>
    </div>
    <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416</div>
  </div>
</body>
</html>`
}

function buildUploadPlansPage(token: string, jobId: string, address: string): string {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Upload House Plans - SecureWorks Group</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;padding:0;background:#F8F6F3;color:#293C46}
  .header{background:#293C46;padding:16px 24px;color:#fff;font-size:18px;font-weight:700}
  .header span{color:rgba(255,255,255,0.6);font-weight:400}
  .container{max-width:500px;margin:24px auto;padding:0 16px}
  .card{background:#fff;border-radius:12px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,0.08);text-align:center}
  .dropzone{border:2px dashed #D4DEE4;border-radius:8px;padding:32px;cursor:pointer;transition:border-color 0.2s}
  .dropzone:hover{border-color:#F15A29}
  .btn{display:inline-block;padding:12px 24px;background:#F15A29;color:#fff;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer}
  .success{display:none;text-align:center;padding:24px}
  .footer{text-align:center;color:#999;font-size:11px;margin-top:24px}
</style></head><body>
<div class="header">SecureWorks <span>Group</span></div>
<div class="container">
  <div class="card">
    <h2 style="margin:0 0 8px">Upload Your House Plans</h2>
    <p style="color:#4C6A7C;font-size:14px;margin-bottom:20px">${address ? address + ': ' : ''}We need your original house plans to start engineering.</p>
    <div class="dropzone" id="dropzone" onclick="document.getElementById('fileInput').click()" ondragover="event.preventDefault();this.style.borderColor='#F15A29'" ondragleave="this.style.borderColor='#D4DEE4'" ondrop="event.preventDefault();this.style.borderColor='#D4DEE4';doUpload(event.dataTransfer.files)">
      <div style="font-size:24px;margin-bottom:8px">📎</div>
      <div style="font-weight:600">Drag files here or tap to upload</div>
      <div style="font-size:12px;color:#999;margin-top:4px">PDF, JPG, PNG - max 20MB</div>
      <input type="file" id="fileInput" accept=".pdf,.jpg,.jpeg,.png" multiple style="display:none" onchange="doUpload(this.files)">
    </div>
    <div class="success" id="success">
      <div style="font-size:36px;margin-bottom:12px">✅</div>
      <div style="font-size:18px;font-weight:700;color:#34C759">Plans received!</div>
      <div style="font-size:14px;color:#4C6A7C;margin-top:4px">We'll start the engineering process and keep you updated.</div>
    </div>
    <p style="font-size:12px;color:#999;margin-top:16px">Or email to: <a href="mailto:plans@secureworkswa.com.au" style="color:#F15A29">plans@secureworkswa.com.au</a></p>
  </div>
  <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416</div>
</div>
<script>
async function doUpload(files) {
  if (!files || !files.length) return;
  var dz = document.getElementById('dropzone');
  dz.innerHTML = '<div style="color:#4C6A7C">Uploading...</div>';
  try {
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var b64 = await new Promise(function(res, rej) {
        var r = new FileReader(); r.onload = function() { res(r.result.split(',')[1]); }; r.onerror = rej; r.readAsDataURL(f);
      });
      var resp = await fetch('${PAGE_SEND_QUOTE_BASE}upload-plans', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({token:'${token}',job_id:'${jobId}',filename:f.name,content_base64:b64,content_type:f.type})
      });
      var data = await resp.json();
      if (!resp.ok || data.error || data.success !== true) throw new Error(data.error || 'upload_failed');
    }
    dz.style.display = 'none';
    document.getElementById('success').style.display = '';
  } catch(e) { dz.innerHTML = '<div style="color:#E74C3C">Upload failed: '+e.message+'</div>'; }
}
</script></body></html>`
}

function buildPaymentConfirmPromptPage(token: string): string {
  const postUrl = customerPaymentConfirmPostUrl(CUSTOMER_HOST, token)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Confirm Payment - SecureWorks Group</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif; background: #f5f5f7; color: #333; }
    .header { background: #293C46; padding: 16px 24px; }
    .header-brand { color: #fff; font-size: 18px; font-weight: 700; }
    .header-brand span { color: rgba(255,255,255,0.6); font-weight: 400; }
    .container { max-width: 720px; margin: 0 auto; padding: 24px 16px; text-align: center; }
    .card { background: #fff; border-radius: 12px; padding: 32px 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    h1 { color: #293C46; font-size: 22px; margin-bottom: 12px; }
    p { color: #4C6A7C; font-size: 15px; line-height: 1.6; margin-bottom: 20px; }
    .btn { display: inline-block; padding: 14px 32px; border-radius: 8px; font-size: 16px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; background: #F15A29; color: #fff; width: 100%; }
    .btn:hover { background: #d94e22; }
    .note { color: #999; font-size: 13px; margin-top: 16px; }
    .footer { color: #999; font-size: 12px; padding: 24px; }
  </style>
</head>
<body>
  <div class="header"><div class="header-brand">SecureWorks <span>Group</span></div></div>
  <div class="container">
    <div class="card">
      <h1>Made your payment?</h1>
      <p>Tap the button below to let our team know. This helps us process your project faster.</p>
      <button class="btn" onclick="confirmPayment()" id="confirmBtn">Yes, I've Made My Payment</button>
      <p class="note">This does not process a payment - it simply notifies our team.</p>
    </div>
    <div class="footer">SecureWorks Group Pty Ltd | ABN 64 689 223 416</div>
  </div>
  <script>
    async function confirmPayment() {
      var btn = document.getElementById('confirmBtn');
      btn.disabled = true;
      btn.textContent = 'Sending...';
      try {
        var res = await fetch('${postUrl}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (res.ok) {
          var html = await res.text();
          document.open(); document.write(html); document.close();
        } else {
          alert('Something went wrong. Please try again.');
          btn.disabled = false; btn.textContent = "Yes, I\\'ve Made My Payment";
        }
      } catch(e) {
        alert('Failed to send. Please try again.');
        btn.disabled = false; btn.textContent = "Yes, I\\'ve Made My Payment";
      }
    }
  </script>
</body>
</html>`
}

function errorPage(message: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SecureWorks Group</title></head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;">
  <div style="background:#fff;border-radius:12px;padding:40px;max-width:400px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <h1 style="color:#293C46;font-size:20px;margin-bottom:12px;">${message}</h1>
    <p style="color:#4C6A7C;font-size:14px;">Please contact SecureWorks Group if you need assistance.</p>
    <a href="mailto:admin@secureworkswa.com.au" style="display:inline-block;margin-top:16px;padding:10px 24px;background:#F15A29;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Contact Us</a>
  </div>
</body></html>`
}

// (M4 G-B1) Branded page shown when a client follows an old quote link after a
// revision has been sent. Never shows a stale price — links forward to the
// current live quote when one exists, or prompts them to call us if not.
function supersededQuotePage(clientName: string, currentUrl: string | null): string {
  const greeting = clientName ? `Hi ${clientName},` : 'Hi there,'
  const ctaBlock = currentUrl
    ? `<a href="${currentUrl}" style="display:inline-block;margin-top:20px;padding:12px 28px;background:#F15A29;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:15px;">View your current quote</a>`
    : `<p style="color:#4C6A7C;font-size:14px;margin-top:16px;">Please contact us and we will send you the latest version.</p>
    <a href="mailto:admin@secureworkswa.com.au" style="display:inline-block;margin-top:8px;padding:10px 24px;background:#F15A29;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Contact Us</a>`
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SecureWorks Group</title></head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;">
  <div style="background:#fff;border-radius:12px;padding:40px;max-width:440px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="width:48px;height:48px;background:#FFF3EE;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 16px;font-size:22px;">&#128260;</div>
    <h1 style="color:#293C46;font-size:20px;margin-bottom:8px;">This quote has been updated</h1>
    <p style="color:#4C6A7C;font-size:14px;margin-bottom:4px;">${greeting}</p>
    <p style="color:#4C6A7C;font-size:14px;">A newer version of your quote is available. The link you followed is no longer current.</p>
    ${ctaBlock}
  </div>
</body></html>`
}

import { insertCapturedEvidence } from "../_shared/evidence/capture_guard.ts";
import { automationLaneEnabled } from '../_shared/automation_switch.ts'
// ════════════════════════════════════════════════════════════
// SecureWorks — Xero Sync Edge Function
//
// Handles Xero Custom Connection OAuth (client_credentials),
// incremental invoice sync, P&L report sync, and contact matching.
//
// Deploy: supabase functions deploy xero-sync
// Secrets: XERO_CLIENT_ID, XERO_CLIENT_SECRET
//
// Actions (via ?action= query param):
//   token_refresh      — Refresh OAuth token (called by pg_cron every 20 min)
//   sync_invoices      — Incremental invoice sync (called every 15 min)
//   sync_reports       — Pull P&L + Aged Receivables (called daily 6am AWST)
//   sync_projects      — Pull all Xero Projects with per-job P&L (daily)
//   sync_tracking_pl   — Pull P&L by tracking category (monthly, for service type breakdown)
//   match_contacts     — Match GHL contacts to Xero contacts by email (daily 3am AWST)
//   backfill_invoices  — One-time full invoice fetch (?year=2025 for batching)
//   check_invoice_mirror: compare our invoice copy with Xero's open list now (also runs
//                        hourly inside sync_invoices); see xero_mirror_check.ts
//   sync_supplier_credit_notes: copy supplier credit notes (ACCPAYCREDIT) and their
//                        allocations, read only; off until xero_supplier_credit_notes_v1
//                        (also runs inside sync_invoices); see supplier_credit_notes.ts
// ════════════════════════════════════════════════════════════

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createOrgConfigXeroCooldownStore, createXeroCooldownFetch, XeroCooldownError, xeroAppKey } from '../_shared/xero_cooldown.ts'
import { logPausedRun } from './paused_run_log.ts'
import { createXeroSyncTransport } from './xero_transport.ts'
import { syncBankTransactionLines } from './bank_transactions.ts'
import { syncXeroAccounts } from './accounts.ts'
import { trackingOptionRows } from './tracking_options.ts'
import { claimDivisionLease, divisionSyncOfficeHours, releaseDivisionLease, renewDivisionLease, storeDivisionMonth } from './pl_by_division.ts'
import { reconcileStaleXeroInvoices } from './xero_invoice_reconciliation.ts'
import { runInvoiceMirrorCheck } from './xero_mirror_check.ts'
import { autoReleaseVoidedTradeInvoices } from '../ops-api/trade_invoice_voided_release.ts'
import { catchUpTradeBillStatusFromMirror, shouldBackfillTradeBillPdf, tradeBillAdjustmentsPatch, tradeBillStatusPatch, tradeBillSweepSnapshotPatch } from './trade_bill_status.ts'
import { applyDepositStamp, depositStampRelevant, xeroDateToIsoTimestamp } from './deposit_stamp.ts'
import { renderTradeInvoiceAuditPdf } from '../ops-api/trade_invoice_pdf.ts'
import { isTradeInvoiceRecurringDeductionXeroLine, isTradeInvoiceSuperXeroLine, validatePersistedTradeInvoiceMoney } from '../ops-api/trade_invoice_money.ts'
import { attachPdfToXeroInvoiceUntilAttached, distinctXeroPdfFilenames } from '../ops-api/xero_attachment.ts'
import { contactAddressUpdate, xeroAddressesFor } from '../_shared/xero_contact_address.ts'
import { incrementalModifiedSince } from './sync_window.ts'
import { syncSettlementEvidence } from './settlement_evidence.ts'
import { syncSupplierCreditNotes } from './supplier_credit_notes.ts'
import { checkDraftsApproved } from './draft_approval_check.ts'
import { billCostDocument, collectBillCostDocument } from './cost_lines.ts'
import { readBillMirrorVerdicts } from './trade_bill_mirror_rule.ts'
import { type LabourAccounts, labourAccounts, readPeopleAccounts } from '../_shared/people_accounts.ts'
import { handleCostLinesBackfill } from './cost_lines_backfill.ts'
import { syncCustomerAllocations } from './customer_allocations.ts'
import { placeRecentInvoiceEvidence } from './invoice_evidence_place.ts'
import { BILLS_WINDOW_COLUMNS, readBillsInWindow } from './bills_window_read.ts'
import { projectNameJobNumber, resolveProjectJobId } from './project_job_link.ts'
import { isCloseoutJobType } from '../_shared/job_paid_closeout.ts'
import { PREMATCH_ROWS_PER_RUN, readAll, runBillPrematch } from './bill_prematch_run.ts'
import { proposeSupplierCredits, SUPPLIER_CREDIT_DEFAULT_LIMIT, SUPPLIER_CREDIT_DRAFTS_FLAG } from './supplier_credit_propose.ts'
import { readSwitch } from '../_shared/switch_cache.ts'
import { buildDocumentIndex, DEAD_JOB_STATUSES, duplicateDocumentsOf, poIsDead, poNamedIn } from './bill_prematch.ts'
import { isDepositAdvanceJobType, isDepositInvoice } from '../_shared/job_deposit_paid.ts'
import { builderReferenceAnnotation, decideBuilderReference, loadBuilderReferenceCandidates } from './builder_reference_match.ts'
// serve is only started when this module is the process entrypoint so unit
// tests can import matchUnlinkedInvoices without binding a port.
import { parseBankSummary } from './bank_summary.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { matchPendingRequest, matchSweepRequest, readMatcherSwitch } from './match/match_run.ts'
import { readBillAttachments, readBillAttachmentsRequest } from './bill_attachments.ts'
import { creditSweepRequest, syncMatchStep, type SyncMatchStepReport } from './match/credit_run.ts'
import {
  buildMaterialsFactRow,
  buildQueueRow,
  DEFAULT_MATCH_CONFIG,
  extractJobNumber,
  amountIsKnown,
  agentPrematchAmountFollowsBill,
  existingFactVerdict,
  HELD_QUEUE_REASONS,
  JOB_NUMBER_RE,
  jobNumbersInText,
  newPlacementAllowed,
  matchBill,
  OWN_FACT_SOURCES,
  type BillInput,
  type MatchConfig,
  type POCandidate,
  type SuggestionReason,
  isInstallerBill,
} from './materials_ingest.ts'
import {
  sealedSesMoneyRefusal,
  type SealedSesJobRecord,
  type SealedSesMoneyRefusal,
} from '../_shared/sealed_ses_money_fence.ts'
import {
  ageBucketDaysOverdue,
  resolveXeroInvoiceDueDate,
} from './xero_age.ts'

const XERO_CLIENT_ID = Deno.env.get('XERO_CLIENT_ID') || ''
const XERO_CLIENT_SECRET = Deno.env.get('XERO_CLIENT_SECRET') || ''
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || ''
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
const DEFAULT_ORG_ID = '00000000-0000-0000-0000-000000000001'

const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token'

// Tracking category ID for "Business Unit" (Fencing, Patios, Group, etc.)
const TRACKING_CATEGORY_ID = '68b39e33-e803-4163-af8d-2e8955a1ce2a'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  })
}

type XeroInvoiceLinkRecord = {
  id?: string | null
  xero_invoice_id?: string | null
  invoice_number?: string | null
  invoice_type?: string | null
  job_id?: string | null
  invoice_obligation_revision_id?: string | null
  ses_external_token?: string | null
}

export async function sealedSesXeroLinkRefusal(
  _client: any,
  invoice: XeroInvoiceLinkRecord,
  _targetJob: string | SealedSesJobRecord,
  action: string,
): Promise<SealedSesMoneyRefusal | null> {
  // ACCPAY is explicitly outside the sales-invoice fence. A missing/unknown
  // type is not proof that the row is safe, so it must still be classified
  // against its SES bindings and source/target jobs.
  if (String(invoice.invoice_type || '').toUpperCase() === 'ACCPAY') {
    return null
  }

  if (invoice.invoice_obligation_revision_id || invoice.ses_external_token) {
    return sealedSesMoneyRefusal(action, {
      xero_invoice_id: invoice.xero_invoice_id || null,
      invoice_number: invoice.invoice_number || null,
      ses_release_binding: true,
    })
  }

  return null
}

async function linkContactInvoicesToJob(
  client: any,
  xeroContactId: string,
  targetJobId: string,
  action: string,
): Promise<SealedSesMoneyRefusal[]> {
  // Only invoices raised in this job's lifetime. A repeat client's unlinked
  // history used to be swept onto whichever job triggered the contact link.
  const { data: targetJob } = await client.from('jobs').select('created_at').eq('id', targetJobId).maybeSingle()
  const sinceDate = targetJob?.created_at
    ? new Date(new Date(targetJob.created_at).getTime() - 7 * 86400000).toISOString().slice(0, 10)
    : null
  let candidateQuery = client.from('xero_invoices')
    .select('id,xero_invoice_id,invoice_number,invoice_type,job_id,invoice_obligation_revision_id,ses_external_token')
    .eq('xero_contact_id', xeroContactId)
    .eq('org_id', DEFAULT_ORG_ID)
    .is('job_id', null)
  if (sinceDate) candidateQuery = candidateQuery.or(`invoice_date.is.null,invoice_date.gte.${sinceDate}`)
  const { data: invoices, error } = await candidateQuery
  if (error) {
    throw new Error(
      `The invoice link candidates could not be checked before ${action} (${error.message || 'unknown database error'}).`,
    )
  }

  const refusals: SealedSesMoneyRefusal[] = []
  const allowedInvoiceRowIds: string[] = []
  for (const invoice of invoices || []) {
    const refusal = await sealedSesXeroLinkRefusal(
      client,
      invoice,
      targetJobId,
      action,
    )
    if (refusal) {
      refusals.push(refusal)
    } else if (invoice.id) {
      allowedInvoiceRowIds.push(invoice.id)
    }
  }

  // A contact can own both trade bills and sales invoices. Link every allowed
  // row while leaving only the refused sealed/unknown ACCREC candidates
  // untouched; never make ACCPAY collateral damage of the SES fence.
  if (allowedInvoiceRowIds.length > 0) {
    await client.from('xero_invoices')
      .update({ job_id: targetJobId })
      .in('id', allowedInvoiceRowIds)
      .is('job_id', null)
  }
  return refusals
}

// Fetch with timeout — prevents hanging on unresponsive external APIs
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 30000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`Request to ${url.split('?')[0]} timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function createBillAttachmentXero(sb: ReturnType<typeof createClient>) {
  return {
    async list(invoiceId: string) {
      const { accessToken, tenantId } = await getToken(sb)
      const body = await xeroGet(`/Invoices/${encodeURIComponent(invoiceId)}/Attachments`, accessToken, tenantId)
      const rows = Array.isArray(body?.Attachments) ? body.Attachments : []
      return rows.map((row: any) => ({
        attachment_id: String(row?.AttachmentID || ''),
        file_name: typeof row?.FileName === 'string' ? row.FileName : null,
        mime_type: typeof row?.MimeType === 'string' ? row.MimeType : null,
        content_length: Number.isFinite(Number(row?.ContentLength)) ? Number(row?.ContentLength) : null,
      }))
    },
    async download(invoiceId: string, fileName: string) {
      const { accessToken, tenantId } = await getToken(sb)
      const response = await xeroSyncFetch(
        `https://api.xero.com/api.xro/2.0/Invoices/${encodeURIComponent(invoiceId)}/Attachments/${encodeURIComponent(fileName)}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Xero-tenant-id': tenantId,
            Accept: 'application/octet-stream',
          },
        },
      )
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`xero_attachment_http_${response.status}`)
      }
      return new Uint8Array(await response.arrayBuffer())
    },
  }
}

if (import.meta.main) serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS })

  const url = new URL(req.url)
  const action = url.searchParams.get('action') || ''
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)

  try {
    const lane = action === 'match_contacts' ? 'attribution' : null
    if (lane && !(await automationLaneEnabled(sb, lane))) {
      return json({ skipped: true, reason: 'automation_lane_disabled', lane })
    }
    switch (action) {
      case 'cost_lines_backfill_documents':
        return await handleCostLinesBackfill(req, sb, DEFAULT_ORG_ID, SUPABASE_SERVICE_KEY)
      case 'token_refresh':
        return json(await refreshToken(sb))
      case 'sync_invoices':
        return json(await syncInvoices(sb))
      case 'match_pending': {
        // P2-02.7: re-match bills waiting in match_queue, 50 at a time. One
        // query when nothing waits. POST with the exact service key. Proposals
        // only (match/match_run.ts); the sync drains the queue on its own.
        const out = await matchPendingRequest(req, sb, SUPABASE_SERVICE_KEY)
        return json(out.body, out.status)
      }
      case 'match_sweep': {
        // P2-02.7: bills waiting for a person with no open Reconcile item,
        // 50 a call, by document id descending. POST with the exact service
        // key; the caller passes back `next` as `?after=` until `done`.
        // Proposals only, behind reconcile_matcher_v1.
        const out = await matchSweepRequest(req, sb, SUPABASE_SERVICE_KEY)
        return json(out.body, out.status)
      }
      case 'read_bill_attachments': {
        // Supplier bill PDFs: email copy first, else Xero. Findings only.
        // Off until xero_bill_attachment_read_v1. POST with the exact service key.
        const out = await readBillAttachmentsRequest(req, sb, SUPABASE_SERVICE_KEY, {
          orgId: DEFAULT_ORG_ID,
          xero: {
            async list(invoiceId: string) {
              const { accessToken, tenantId } = await getToken(sb)
              const body = await xeroGet(`/Invoices/${encodeURIComponent(invoiceId)}/Attachments`, accessToken, tenantId)
              const rows = Array.isArray(body?.Attachments) ? body.Attachments : []
              return rows.map((row: any) => ({
                attachment_id: String(row?.AttachmentID || ''),
                file_name: typeof row?.FileName === 'string' ? row.FileName : null,
                mime_type: typeof row?.MimeType === 'string' ? row.MimeType : null,
                content_length: Number.isFinite(Number(row?.ContentLength)) ? Number(row.ContentLength) : null,
              }))
            },
            async download(invoiceId: string, fileName: string) {
              const { accessToken, tenantId } = await getToken(sb)
              const response = await xeroSyncFetch(
                `https://api.xero.com/api.xro/2.0/Invoices/${encodeURIComponent(invoiceId)}/Attachments/${encodeURIComponent(fileName)}`,
                {
                  headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Xero-tenant-id': tenantId,
                    Accept: 'application/octet-stream',
                  },
                },
              )
              if (!response.ok) {
                void response.body?.cancel().catch(() => {})
                throw new Error(`xero_attachment_http_${response.status}`)
              }
              return new Uint8Array(await response.arrayBuffer())
            },
          },
        })
        return json(out.body, out.status)
      }
      case 'credit_sweep': {
        // Supplier credit notes left unallocated (reason credit_not_allocated),
        // with no open Reconcile item, 50 a call. A credit that follows a bill
        // rides its bill and is never swept. POST with the exact service key;
        // pass back `next` as `?after=` until `done`. Proposals only. With
        // reconcile_matcher_v1 off it writes nothing (match/credit_run.ts).
        // The sync runs the same raiser after its bills (syncMatchStep).
        const out = await creditSweepRequest(req, sb, SUPABASE_SERVICE_KEY)
        return json(out.body, out.status)
      }
      case 'sync_reports':
        return json(await syncReports(sb))
      case 'sync_projects':
        return json(await syncProjects(sb))
      case 'sync_tracking_pl':
        return json(await syncTrackingPL(sb))
      case 'match_contacts':
        return json(await matchContacts(sb))
      case 'backfill_contacts':
        return json(await backfillContacts(sb))
      case 'backfill_invoices':
        return json(await backfillInvoices(sb, url.searchParams))
      case 'check_invoice_mirror':
        // Reads Xero and heals only our copy; never writes to Xero. Same as the hourly run.
        return json(await invoiceMirrorCheck(sb, true))
      case 'sync_purchase_orders':
        return json(await syncPurchaseOrders(sb))
      case 'sync_suppliers':
        return json(await syncSuppliers(sb))
      case 'create_or_find_contact': {
        if (req.method !== 'POST') return json({ error: 'POST required' }, 405)
        const body = await req.json()
        return json(await createOrFindContact(sb, body))
      }
      case 'match_invoices_by_reference':
        return json(await matchInvoicesByReference(sb))
      case 'sweep_contact_addresses': {
        const cap = parseInt(url.searchParams.get('limit') || String(CONTACT_ADDRESS_SWEEP_PER_RUN), 10)
        const { accessToken, tenantId } = await getToken(sb)
        return json(await sweepContactAddresses(sb, accessToken, tenantId, cap))
      }
      case 'backfill_xero_contacts': {
        const batchLimit = parseInt(url.searchParams.get('limit') || '10', 10)
        return json(await backfillXeroContacts(sb, batchLimit))
      }
      case 'sync_bank_balances':
        return json(await syncBankBalances(sb))
      case 'sync_aged_payables':
        return json(await syncAgedPayables(sb))
      case 'sync_supplier_credit_notes': {
        // Reads Xero only (TP-07 slice 1); off until xero_supplier_credit_notes_v1. Also runs inside sync_invoices.
        const { accessToken, tenantId } = await getToken(sb)
        return json(await syncSupplierCreditNotes(sb as any, DEFAULT_ORG_ID, tenantId,
          (path, params, headers) => xeroGet(path, accessToken, tenantId, params, headers)))
      }
      case 'sync_customer_allocations': {
        // Reads Xero only: re-reads into our copy each sales invoice whose credit note,
        // overpayment or prepayment allocations our copy lacks. Also runs hourly inside
        // sync_invoices; this skips the hourly gate.
        const { accessToken, tenantId } = await getToken(sb)
        const result = await syncCustomerAllocations(sb, DEFAULT_ORG_ID, tenantId,
          (path, params, headers) => xeroGet(path, accessToken, tenantId, params, headers),
          (invoiceId: string) => xeroGet(`/Invoices/${invoiceId}`, accessToken, tenantId, {}),
          undefined, depositStampHook(sb), true)
        await sb.from('webhook_log').insert({
          org_id: DEFAULT_ORG_ID, source: 'xero', event_type: 'sync_customer_allocations',
          payload: result, status: 'processed',
        })
        return json(result)
      }
      case 'sync_bank_transactions':
        return json(await syncBankTransactions(sb, { whole: true }))
      case 'ingest_materials_recent':
        // Scheduled every 15 minutes (xero-materials-ingest): the bills of the last 90 days, the
        // window every new bill falls in. The pre-match runs on its own schedule.
        return json(await ingestMaterialsActuals(sb, { windowDays: MATERIALS_RECENT_WINDOW_DAYS, prematch: false }))
      case 'ingest_materials_all':
        // Scheduled once a day (xero-materials-ingest-all): every bill, as the owner asked on 28 Oct.
        return json(await ingestMaterialsActuals(sb, { windowDays: MATERIALS_WINDOW_DAYS, prematch: false }))
      case 'bill_prematch':
        // Scheduled every 15 minutes (xero-bill-prematch), a share of the open bills each run.
        return json(await scheduledBillPrematch(sb))
      case 'ingest_materials': {
        // Manual materials-actuals ingest with its pre-match (the schedules above split the two).
        const windowDays = parseInt(url.searchParams.get('window_days') || String(MATERIALS_WINDOW_DAYS), 10)
        const limitParam = url.searchParams.get('limit')
        const limit = limitParam ? parseInt(limitParam, 10) : null
        // An explicit ?limit is a capped test run (no pre-match placements).
        return json(await ingestMaterialsActuals(sb, { windowDays, limit, capped: !!limitParam }))
      }
      default:
        return json({ error: 'Unknown action. Use: token_refresh, sync_invoices, sync_reports, sync_projects, sync_tracking_pl, match_contacts, backfill_contacts, backfill_invoices, sync_purchase_orders, sync_suppliers, create_or_find_contact, match_invoices_by_reference, backfill_xero_contacts, sync_bank_balances, sync_aged_payables, sync_supplier_credit_notes, sync_bank_transactions, ingest_materials, ingest_materials_recent, ingest_materials_all, bill_prematch, check_invoice_mirror, sync_customer_allocations, read_bill_attachments' }, 400)
    }
  } catch (err: any) {
    if (err instanceof XeroCooldownError) {
      return json({ ok: false, code: err.code, error: err.message, ...err.details }, err.status)
    }
    console.error(`xero-sync [${action}] error:`, err)
    // Log webhook error
    try {
      await sb.from('webhook_log').insert({
        org_id: DEFAULT_ORG_ID,
        source: 'xero',
        event_type: `sync_error_${action}`,
        payload: { error: err.message },
        status: 'failed',
        error_message: err.message,
      })
    } catch (_) { /* ignore log failure */ }
    return json({ error: err.message }, 500)
  }
})


// ════════════════════════════════════════════════════════════
// TOKEN REFRESH — Xero Custom Connection (client_credentials)
// ════════════════════════════════════════════════════════════

async function refreshToken(sb: any) {
  // Custom Connections use client_credentials grant — no user interaction needed.
  // Token is valid for 30 minutes; we refresh every 20 minutes.
  const credentials = btoa(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`)

  const resp = await fetchWithTimeout(XERO_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  }, 15000)

  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`Token refresh failed (${resp.status}): ${errText}`)
  }

  const token = await resp.json()

  // Get Xero tenant ID from /connections endpoint
  let tenantId = ''
  try {
    const connResp = await fetchWithTimeout('https://api.xero.com/connections', {
      headers: { 'Authorization': `Bearer ${token.access_token}` },
    }, 15000)
    if (connResp.ok) {
      const connections = await connResp.json()
      if (connections.length > 0) tenantId = connections[0].tenantId
    }
  } catch (e: any) {
    console.warn('Could not fetch tenant ID:', e.message)
  }

  const expiresAt = new Date(Date.now() + (token.expires_in - 60) * 1000).toISOString()

  // Upsert token
  const { error } = await sb.from('xero_tokens').upsert({
    org_id: DEFAULT_ORG_ID,
    access_token: token.access_token,
    refresh_token: token.refresh_token || null,
    token_type: token.token_type || 'Bearer',
    expires_at: expiresAt,
    tenant_id: tenantId,
    scopes: token.scope || '',
  }, { onConflict: 'org_id' })

  if (error) throw error

  return { success: true, expires_at: expiresAt, tenant_id: tenantId }
}


// ════════════════════════════════════════════════════════════
// GET VALID TOKEN — fetches stored token, refreshes if expired
// ════════════════════════════════════════════════════════════

async function getToken(sb: any): Promise<{ accessToken: string; tenantId: string }> {
  const { data: token, error } = await sb
    .from('xero_tokens')
    .select('*')
    .eq('org_id', DEFAULT_ORG_ID)
    .single()

  if (error || !token) {
    // No token stored — try initial refresh
    await refreshToken(sb)
    const { data: newToken } = await sb
      .from('xero_tokens')
      .select('*')
      .eq('org_id', DEFAULT_ORG_ID)
      .single()
    if (!newToken) throw new Error('No Xero token available. Run token_refresh first.')
    return { accessToken: newToken.access_token, tenantId: newToken.tenant_id }
  }

  // Check if expired (with 2-min buffer)
  if (new Date(token.expires_at) < new Date(Date.now() + 120000)) {
    await refreshToken(sb)
    const { data: refreshed } = await sb
      .from('xero_tokens')
      .select('*')
      .eq('org_id', DEFAULT_ORG_ID)
      .single()
    if (!refreshed) throw new Error('Token refresh failed — no token stored.')
    return { accessToken: refreshed.access_token, tenantId: refreshed.tenant_id }
  }

  return { accessToken: token.access_token, tenantId: token.tenant_id }
}


// ════════════════════════════════════════════════════════════
// XERO API HELPER
// ════════════════════════════════════════════════════════════

// Accounting and Projects share the same durable org/app/tenant hold as ops-api.
// The existing sync transport budget is 30s; no token/Connections route uses this.
let _xeroSyncFetch: typeof fetch | null = null
let _xeroAppKey: Promise<string> | null = null
const xeroSyncFetch: typeof fetch = (input, init) => {
  _xeroSyncFetch ??= createXeroCooldownFetch({
    store: createOrgConfigXeroCooldownStore(createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)),
    orgId: DEFAULT_ORG_ID,
    appKey: () => (_xeroAppKey ??= xeroAppKey(XERO_CLIENT_ID)),
    timeoutMs: 30_000,
    onPersistenceFailure: () => console.warn('[xero-sync] Xero cooldown persistence failed; shared protection is degraded'),
  })
  return _xeroSyncFetch(input, init)
}
const { get: xeroGet, getProjects: xeroProjectsGet, post: xeroPost } = createXeroSyncTransport(xeroSyncFetch)


// ════════════════════════════════════════════════════════════
// PARSE XERO DATE — converts /Date(1234567890000)/ → ISO string
// ════════════════════════════════════════════════════════════

function parseXeroDate(xeroDate: string | null | undefined): string | null {
  if (!xeroDate) return null
  const match = xeroDate.match(/\/Date\((\d+)([+-]\d+)?\)\//)
  if (!match) return null
  return new Date(parseInt(match[1], 10)).toISOString()
}


// ════════════════════════════════════════════════════════════
// SYNC INVOICES — incremental via If-Modified-Since
// ════════════════════════════════════════════════════════════

const TRADE_PDF_BACKFILL_PER_RUN = 15

// Render the audit PDF for a trade bill from the bill's own labour lines plus the
// persisted money split, and PUT it onto the bill. Returns true when attached.
async function attachTradeBillAuditPdf(inv: any, tradeInv: any, accessToken: string, tenantId: string): Promise<true | string> {
  try {
    const money = validatePersistedTradeInvoiceMoney(tradeInv)
    // The super minus line and a recurring deduction's minus line (for example
    // Ute hire) are rebuilt from the persisted money, never read as work lines.
    const labour = (inv.LineItems as any[]).filter((l) => !isTradeInvoiceSuperXeroLine(l) && !isTradeInvoiceRecurringDeductionXeroLine(l)).map((l) => ({
      Description: String(l.Description || ''),
      Quantity: Number(l.Quantity ?? 1),
      UnitAmount: Number(l.UnitAmount ?? 0),
      AccountCode: l.AccountCode,
      TaxType: l.TaxType,
    }))
    const audit = renderTradeInvoiceAuditPdf({
      submittedLines: labour,
      money,
      tradeName: tradeInv?.users?.name || inv.Contact?.Name || null,
      invoiceNumber: tradeInv.invoice_number || inv.Reference || 'trade-invoice',
    })
    await attachPdfToXeroInvoiceUntilAttached({
      invoiceId: inv.InvoiceID,
      filename: distinctXeroPdfFilenames(tradeInv.invoice_number || inv.Reference).audit,
      pdfBytes: audit.bytes,
      accessToken,
      tenantId,
      fetchImpl: xeroSyncFetch,
    })
    console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' PDF backfilled onto bill ' + inv.InvoiceID)
    return true
  } catch (pdfErr: any) {
    if (pdfErr instanceof XeroCooldownError) throw pdfErr
    const msg = String(pdfErr?.message || pdfErr)
    console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' PDF backfill skipped:', msg)
    return msg
  }
}

// Targeted sweep. The invoice sync is incremental (If-Modified-Since), so a bill
// that has sat untouched in Xero since it was pushed is never re-read by the
// loop above. Pull the cached "no attachment" trade bills by id and fix them.
// week_end / week_start / submitted_at / created_at: the money validator resolves
// the statutory super rate from the earnings date. Without them every backfill
// failed with SUPER_RATE_UNRESOLVED (2026-09-10).
const TRADE_PDF_SWEEP_COLUMNS = 'id, status, xero_bill_id, xero_bill_status, invoice_number, gst_on, super_rate, super_amount, gross_earned, net_pay, super_basis, super_base_ex, subtotal_ex, gst, total_inc, week_start, week_end, submitted_at, created_at, pdf_backfill_attempts, user_id, recurring_deduction_id, recurring_deduction_label, recurring_deduction_amount, users:user_id(name)'
const TRADE_PDF_BACKFILL_MAX_ATTEMPTS = 3
// ════════════════════════════════════════════════════════════
// CONTACT ADDRESS SWEEP (2026-09-10)
// Customer contacts our automation created before this date carry either no
// address or a STREET-only address with the raw Google string in line 1.
// Xero prints the POBOX address on invoices, so those clients get invoices
// with no address block. Each run reads a handful of linked contacts back
// from Xero and adds a split postal address where it is missing. A contact
// that already has a postal address is stamped so it is never re-read.
// ════════════════════════════════════════════════════════════
const CONTACT_ADDRESS_SWEEP_PER_RUN = 8

async function sweepContactAddresses(sb: any, accessToken: string, tenantId: string, cap = CONTACT_ADDRESS_SWEEP_PER_RUN) {
  const out = { checked: 0, updated: 0, skipped: 0, failed: 0, remaining: 0 }
  try {
    // Candidate contacts: linked to a job with an address, not yet verified.
    const { data: rows, error } = await sb
      .from('jobs')
      .select('id, xero_contact_id, site_address, site_suburb, scope_json')
      .eq('org_id', DEFAULT_ORG_ID)
      .not('xero_contact_id', 'is', null)
      .not('site_address', 'is', null)
      .is('xero_contact_address_checked_at', null)
      .order('created_at', { ascending: false })
      .limit(cap * 3)
    if (error) throw error
    const byContact = new Map<string, any>()
    for (const r of rows || []) if (!byContact.has(r.xero_contact_id)) byContact.set(r.xero_contact_id, r)
    const batch = Array.from(byContact.values()).slice(0, cap)
    out.remaining = Math.max(0, byContact.size - batch.length)

    for (const job of batch) {
      out.checked++
      const stamp = () => sb.from('jobs').update({ xero_contact_address_checked_at: new Date().toISOString() })
        .eq('org_id', DEFAULT_ORG_ID).eq('xero_contact_id', job.xero_contact_id).is('xero_contact_address_checked_at', null)
      try {
        const got = await xeroGet(`/Contacts/${job.xero_contact_id}`, accessToken, tenantId)
        const contact = got?.Contacts?.[0]
        if (!contact) { out.skipped++; await stamp(); continue }
        const client = (job.scope_json && job.scope_json.client) || {}
        const patch = contactAddressUpdate(contact, client.address || job.site_address, client.suburb || job.site_suburb)
        if (!patch) { out.skipped++; await stamp(); continue }
        await xeroPost('/Contacts', accessToken, tenantId, { Contacts: [patch] })
        out.updated++
        await stamp()
        console.log(`[xero-sync] contact address sweep: added postal address to ${contact.Name} (${job.xero_contact_id})`)
      } catch (e: any) {
        out.failed++
        console.warn('[xero-sync] contact address sweep failed for', job.xero_contact_id, e.message)
      }
    }
  } catch (e: any) {
    console.warn('[xero-sync] contact address sweep aborted:', e.message)
  }
  return out
}

async function sweepTradeBillPdfs(sb: any, accessToken: string, tenantId: string, cap = TRADE_PDF_BACKFILL_PER_RUN) {
  const out = { checked: 0, attached: 0, skipped: 0 }
  try {
    // Bills cached at push time carry no raw_json at all (HasAttachments is
    // null, not false), and the incremental sync never re-reads an untouched
    // bill, so they must be swept too. Each candidate costs one Xero GET; the
    // refreshed raw_json drops settled ones out of the next run.
    const { data: cached, error } = await sb.from('xero_invoices')
      .select('xero_invoice_id, raw_json')
      .eq('invoice_type', 'ACCPAY')
      .in('status', ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID'])
      .or('raw_json->>HasAttachments.eq.false,raw_json->>HasAttachments.is.null')
      .order('updated_at', { ascending: false, nullsFirst: false })
      .limit(60)
    if (error) throw error
    const ids = (cached || []).map((r: any) => String(r.xero_invoice_id)).filter(Boolean)
    if (!ids.length) return out
    const { data: tradeRows, error: tErr } = await sb.from('trade_invoices')
      .select(TRADE_PDF_SWEEP_COLUMNS).in('xero_bill_id', ids)
      .lt('pdf_backfill_attempts', TRADE_PDF_BACKFILL_MAX_ATTEMPTS)
    if (tErr) throw tErr
    for (const tradeInv of (tradeRows || [])) {
      if (out.attached >= cap) break
      out.checked++
      try {
        const live = await xeroGet(`/Invoices/${encodeURIComponent(tradeInv.xero_bill_id)}`, accessToken, tenantId)
        const inv = live?.Invoices?.[0]
        if (!inv) { out.skipped++; continue }
        if (!shouldBackfillTradeBillPdf(inv, tradeInv)) {
          // Already has one (or void): refresh the cached flag so it drops out of the sweep.
          // status, raw_json, line_items, sub_total, total, amount_due and amount_paid come from this one read, or nothing is written.
          const snapshot = tradeBillSweepSnapshotPatch(inv, new Date().toISOString())
          if (snapshot) await sb.from('xero_invoices').update(snapshot).eq('xero_invoice_id', inv.InvoiceID)
          out.skipped++
          continue
        }
        const attached = await attachTradeBillAuditPdf(inv, tradeInv, accessToken, tenantId)
        if (attached === true) {
          out.attached++
          // Same one read: a draft the office changed in Xero stores its new amount with
          // its new status. With no snapshot the row stays a candidate and the next run's
          // read (HasAttachments true) refreshes it; nothing is attached twice.
          const snapshot = tradeBillSweepSnapshotPatch(inv, new Date().toISOString(), { ...inv, HasAttachments: true })
          if (snapshot) await sb.from('xero_invoices').update(snapshot).eq('xero_invoice_id', inv.InvoiceID)
        } else {
          out.skipped++
          // A bill with no money split can never be rendered: park it for good.
          const permanent = /missing its super\/GST split/i.test(attached)
          await sb.from('trade_invoices').update({
            pdf_backfill_attempts: permanent ? 99 : (Number(tradeInv.pdf_backfill_attempts) || 0) + 1,
            pdf_backfill_last_error: attached.slice(0, 500),
          }).eq('id', tradeInv.id)
        }
      } catch (e: any) {
        if (e instanceof XeroCooldownError) throw e
        out.skipped++
        console.log('[xero-sync] Trade bill PDF sweep failed for ' + tradeInv.id + ':', e?.message || e)
      }
    }
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    console.log('[xero-sync] Trade bill PDF sweep degraded:', e?.message || e)
  }
  console.log('[xero-sync] Trade bill PDF sweep: ' + JSON.stringify(out))
  return out
}

// ── Paid close-out helpers (fencing and patio; ops-api job_closeout.ts owns the rule) ──

// The move switch, read once per run. Unreadable reads as off: today's rule then runs.
let closeoutMoveSwitch: Promise<boolean> | null = null
function closeoutMoveEnabled(sb: any): Promise<boolean> {
  closeoutMoveSwitch ??= (async () => {
    try {
      const { data, error } = await sb.from('job_closeout_settings')
        .select('get_review_move_enabled')
        .eq('id', 1)
        .maybeSingle()
      return !error && data?.get_review_move_enabled === true
    } catch {
      return false
    }
  })()
  return closeoutMoveSwitch
}

// The receipt switch (job_closeout_settings.receipt_sender_mode), read once per run.
// Unreadable reads as off: nothing is posted. ops-api job_receipt.ts owns every rule.
let receiptSwitch: Promise<boolean> | null = null
function receiptSenderOn(sb: any): Promise<boolean> {
  receiptSwitch ??= (async () => {
    try {
      const { data, error } = await sb.from('job_closeout_settings')
        .select('receipt_sender_mode')
        .eq('id', 1)
        .maybeSingle()
      return !error && (data?.receipt_sender_mode === 'dry_run' || data?.receipt_sender_mode === 'live')
    } catch {
      return false
    }
  })()
  return receiptSwitch
}

// The deposit advance switch (job_closeout_settings.deposit_advance_mode), read once per
// run. Unreadable reads as off: nothing is posted. ops-api job_deposit_advance.ts owns
// every rule, including what dry_run does.
let depositAdvanceSwitch: Promise<boolean> | null = null
function depositAdvanceOn(sb: any): Promise<boolean> {
  depositAdvanceSwitch ??= (async () => {
    try {
      const { data, error } = await sb.from('job_closeout_settings')
        .select('deposit_advance_mode')
        .eq('id', 1)
        .maybeSingle()
      return !error && (data?.deposit_advance_mode === 'dry_run' || data?.deposit_advance_mode === 'live')
    } catch {
      return false
    }
  })()
  return depositAdvanceSwitch
}

async function postOpsApi(action: string, body: Record<string, unknown>): Promise<any> {
  try {
    const resp = await fetch(`${SUPABASE_URL}/functions/v1/ops-api?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}` },
      body: JSON.stringify(body),
    })
    return await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

// The job's payment_received event and its evidence row, written when a paid job moves.
async function logJobPaymentReceived(sb: any, jobId: string, inv: any) {
  await sb.from('job_events').insert({
    job_id: jobId,
    event_type: 'payment_received',
    detail_json: {
      source: 'xero_sync',
      xero_invoice_id: inv.InvoiceID,
      invoice_number: inv.InvoiceNumber,
      amount_paid: inv.AmountPaid,
      fully_paid_on: inv.FullyPaidOnDate,
    },
  })
  if (await automationLaneEnabled(sb, 'capture')) {
    const { error: captureError } = await insertCapturedEvidence(sb, {
      event_type: 'invoice.payment_received', source: 'xero-sync',
      entity_type: 'invoice', entity_id: inv.InvoiceID,
      job_id: jobId, match_method: 'direct_job_id',
      channel: 'invoice', direction: 'internal',
      occurred_at: new Date().toISOString(),
      event_at: xeroDateToIsoTimestamp(inv.FullyPaidOnDate),
      provider_message_id: `xero:invoice:${inv.InvoiceID}:paid`,
      body_preview: `Xero marks invoice ${inv.InvoiceNumber || inv.InvoiceID} PAID.`,
      payload: { invoice_number: inv.InvoiceNumber, amount_paid: inv.AmountPaid,
        fully_paid_on: inv.FullyPaidOnDate || null },
    })
    if (captureError && captureError.code !== '23505') console.error('[xero-sync] payment evidence failed:', captureError.message)
  }
  console.log(`[xero-sync] Job ${jobId} fully paid — payment event logged`)
}

// The deposit stamp for an invoice re-read by id: one that moves from AUTHORISED to
// PAID is exactly the deposit the incremental list's If-Modified-Since window can
// pass over. Counts go to the run summary when one is given.
function depositStampHook(sb: any, counts?: { stamps: number; contradictions: number }) {
  return async (_invoiceId: string, payload: any) => {
    const verified = payload?.Invoices?.[0] ?? null
    if (!verified || !depositStampRelevant(verified)) return
    const stamped = await applyDepositStamp(sb, DEFAULT_ORG_ID, verified)
    if (counts && stamped?.action === 'stamped') counts.stamps++
    else if (counts && stamped?.action === 'contradiction_logged') counts.contradictions++
  }
}

async function syncInvoices(sb: any) {
  closeoutMoveSwitch = null
  receiptSwitch = null
  depositAdvanceSwitch = null
  const closeoutResults: { job_id: string; action: string }[] = []
  const depositResults: { job_id: string; action: string }[] = []
  const receiptResults: { xero_invoice_id: string; action: string }[] = []
  const { accessToken, tenantId } = await getToken(sb)
  let tradePdfBackfilled = 0
  const costLinesChanged = new Set<string>()
  // P2-02.7: the matcher switch, read once here. Off (or unreadable), the sync
  // makes no matcher read or write. On, the bills this sync changes are matched
  // after the Xero paging, in one bounded step (syncMatchStep: bills, then
  // unallocated supplier credits in what is left of the same 50 and 20 s).
  const matcher = await readMatcherSwitch(sb)
  const matchChanged = new Set<string>()
  let matchRun: SyncMatchStepReport | { switch: 'off'; error?: string } = { switch: 'off', ...(matcher.error ? { error: matcher.error } : {}) }
  let costLinesWritten = 0
  const costLinesErrors: string[] = []
  let costLinesOn = false
  let costEmployerSuperOn = false
  // The labour accounts (people_account_codes): unreadable or empty writes no cost lines this run.
  let costLabour: LabourAccounts = labourAccounts([])
  // Bills not written because only a trade invoice with no organisation holds them.
  let costMirrorStops = 0
  try {
    const { data, error } = await sb.from('feature_flags').select('enabled')
      .eq('flag_name', 'job_cost_lines_sync_v1').maybeSingle()
    if (error) throw error
    costLinesOn = data?.enabled === true
    if (costLinesOn) {
      const { data: superFlag, error: superError } = await sb.from('feature_flags').select('enabled')
        .eq('flag_name', 'job_cost_employer_super_v1').maybeSingle()
      if (superError) throw superError
      costEmployerSuperOn = superFlag?.enabled === true
      costLabour = (await readPeopleAccounts(sb)).labour
    }
  } catch (e) {
    costLinesOn = false
    const message = (e as Error).message
    costLinesErrors.push(message)
    console.error('[xero-sync] Cost line admission failed:', message)
  }

  // Find last Xero-side update time (not our sync time) for incremental fetch.
  // Using updated_at (Xero's UpdatedDateUTC) ensures we catch all changes
  // since the last time Xero actually modified an invoice, rather than
  // using synced_at which resets every sync cycle and misses old invoices.
  const { data: lastInvoice } = await sb
    .from('xero_invoices')
    .select('updated_at')
    .eq('org_id', DEFAULT_ORG_ID)
    .not('updated_at', 'is', null)
    .order('updated_at', { ascending: false })
    .limit(1)

  // Explicit cursor (xero_sync_state) advanced only after a run fetched every
  // type and page. Falls back to the newest local updated_at on first use.
  // Either way we look back a little further; see sync_window.ts.
  const runStartedAt = new Date().toISOString()
  const { data: cursorRow } = await sb.from('xero_sync_state').select('cursor_at').eq('key', 'sync_invoices').maybeSingle()
  const modifiedSince = incrementalModifiedSince(cursorRow?.cursor_at || lastInvoice?.[0]?.updated_at)

  let totalSynced = 0
  let depositStamps = 0
  let depositStampContradictions = 0
  const sesLinkRefusals: SealedSesMoneyRefusal[] = []
  const syncBoth = ['ACCREC', 'ACCPAY'] // Sales invoices + Bills

  for (const invoiceType of syncBoth) {
    let page = 1
    let hasMore = true

    while (hasMore) {
      // Statuses includes PAID + DELETED + VOIDED — so deletions in Xero
      // propagate to our local cache and stop showing in debt collection
      const params: Record<string, string> = {
        page: String(page),
        where: `Type=="${invoiceType}"`,
        Statuses: 'DRAFT,SUBMITTED,AUTHORISED,PAID,DELETED,VOIDED',
      }
      const extraHeaders: Record<string, string> = {}
      if (modifiedSince) {
        extraHeaders['If-Modified-Since'] = modifiedSince
      }

      const data = await xeroGet('/Invoices', accessToken, tenantId, params, extraHeaders)
      const invoices = data.Invoices || []

      if (invoices.length === 0) {
        hasMore = false
        break
      }

      const costDocuments: NonNullable<ReturnType<typeof billCostDocument>>[] = []
      // Supplier bills this page upserted; their cost documents are built after
      // the page, once the mirror rule has answered for all of them.
      const costBills: any[] = []
      // Upsert each invoice — preserve existing job_id linkage
      for (const inv of invoices) {
        // Check if this invoice already has a job link (set by createInvoice)
        let existingJobId: string | null = null
        let existingJobContactId: string | null = null
        const { data: existingRec } = await sb.from('xero_invoices')
          .select('job_id, job_contact_id, invoice_obligation_revision_id, ses_external_token')
          .eq('org_id', DEFAULT_ORG_ID)
          .eq('xero_invoice_id', inv.InvoiceID)
          .maybeSingle()
        if (existingRec) {
          existingJobId = existingRec.job_id
          existingJobContactId = existingRec.job_contact_id
        }

        const record: any = {
          org_id: DEFAULT_ORG_ID,
          xero_invoice_id: inv.InvoiceID,
          xero_contact_id: inv.Contact?.ContactID || null,
          contact_name: inv.Contact?.Name || null,
          invoice_number: inv.InvoiceNumber || null,
          invoice_type: inv.Type,
          status: inv.Status,
          reference: inv.Reference || null,
          currency_code: inv.CurrencyCode || 'AUD',
          sub_total: inv.SubTotal || 0,
          total_tax: inv.TotalTax || 0,
          total: inv.Total || 0,
          amount_due: inv.AmountDue || 0,
          amount_paid: inv.AmountPaid || 0,
          invoice_date: inv.DateString || null,
          due_date: inv.DueDateString || null,
          fully_paid_on: parseXeroDate(inv.FullyPaidOnDate) || null,
          line_items: inv.LineItems || [],
          raw_json: inv,
          updated_at: parseXeroDate(inv.UpdatedDateUTC) || new Date().toISOString(),
          synced_at: new Date().toISOString(),
        }

        // Preserve job linkage — don't let sync wipe links set by createInvoice
        if (existingJobId) record.job_id = existingJobId
        if (existingJobContactId) record.job_contact_id = existingJobContactId

        const { error } = await sb.from('xero_invoices').upsert(record, {
          onConflict: 'org_id,xero_invoice_id',
        })

        if (error) {
          console.error(`Failed to upsert invoice ${inv.InvoiceNumber}:`, error.message)
        } else {
          totalSynced++
          if (costLinesOn && record.invoice_type === 'ACCPAY') costBills.push(record)

          // Auto-link invoice to job via SW reference number in Reference field.
          // Matches patterns like SWP-25001, SWF-25002, SW1615, etc.
          const ref = inv.Reference || ''
          // Job numbers grew to six digits in 2026 (SWP-261376); the old
          // \d{3,5} cap matched the first five and never found the job.
          const swMatch = ref.match(/SWMS-\d{4,6}(?!\d)|SWRESTO-\d{4,6}(?!\d)|SW[A-Z]?-?\d{3,6}(?!\d)/i)
          if (swMatch) {
            const swNumber = swMatch[0].toUpperCase()
            const { data: job } = await sb.from('jobs')
              .select('id,type,job_number')
              .eq('org_id', DEFAULT_ORG_ID)
              .eq('job_number', swNumber)
              .maybeSingle()

            // Also check xero_projects for legacy Tradify SW numbers (e.g. "SW1615 15 Main St")
            if (!job) {
              const { data: xp } = await sb.from('xero_projects')
                .select('job_id')
                .eq('org_id', DEFAULT_ORG_ID)
                .ilike('project_name', `${swNumber}%`)
                .not('job_id', 'is', null)
                .limit(1)
                .maybeSingle()
              if (xp?.job_id) {
                const refusal = await sealedSesXeroLinkRefusal(
                  sb,
                  {
                    xero_invoice_id: inv.InvoiceID,
                    invoice_number: inv.InvoiceNumber,
                    invoice_type: inv.Type,
                    job_id: existingRec?.job_id || null,
                    invoice_obligation_revision_id: existingRec?.invoice_obligation_revision_id || null,
                    ses_external_token: existingRec?.ses_external_token || null,
                  },
                  xp.job_id,
                  'xero-sync/reference auto-link',
                )
                if (refusal) {
                  sesLinkRefusals.push(refusal)
                  console.warn('[xero-sync] sealed SES invoice link refused', refusal)
                } else {
                  await sb.from('xero_invoices')
                    .update({ job_id: xp.job_id })
                    .eq('xero_invoice_id', inv.InvoiceID)
                    .eq('org_id', DEFAULT_ORG_ID)
                    .is('job_id', null)
                }
              }
            } else {
              const refusal = await sealedSesXeroLinkRefusal(
                sb,
                {
                  xero_invoice_id: inv.InvoiceID,
                  invoice_number: inv.InvoiceNumber,
                  invoice_type: inv.Type,
                  job_id: existingRec?.job_id || null,
                  invoice_obligation_revision_id: existingRec?.invoice_obligation_revision_id || null,
                  ses_external_token: existingRec?.ses_external_token || null,
                },
                job,
                'xero-sync/reference auto-link',
              )
              if (refusal) {
                sesLinkRefusals.push(refusal)
                console.warn('[xero-sync] sealed SES invoice link refused', refusal)
              } else {
                await sb.from('xero_invoices')
                  .update({ job_id: job.id })
                  .eq('xero_invoice_id', inv.InvoiceID)
                  .eq('org_id', DEFAULT_ORG_ID)
                  .is('job_id', null)
              }
            }
          }

          // ── Deposit stamp: a PAID deposit invoice lands on jobs.deposit_at ──
          // Independent of the status automation below: it never moves the job,
          // it only records that the deposit money arrived, so the sales desks
          // and BOOKKEEPING read the same fact. Non-blocking.
          if (depositStampRelevant(inv)) {
            try {
              const stamped = await applyDepositStamp(sb, DEFAULT_ORG_ID, inv)
              if (stamped?.action === 'stamped') {
                depositStamps++
                console.log(`[xero-sync] Job ${stamped.job_number} deposit_at stamped ${stamped.deposit_at} (${stamped.source})`)
              } else if (stamped?.action === 'contradiction_logged') {
                depositStampContradictions++
              }
            } catch (e: any) {
              if (e instanceof XeroCooldownError) throw e
              console.error('[xero-sync] Deposit stamp failed:', (e as Error).message)
            }
          }

          // ── Deposit advance: a deposit invoice of a fencing or patio job changed (paid,
          // voided, a payment taken off). ops-api job_deposit_paid re-checks every deposit
          // on the job against our Xero copy and moves the job, or flags a lost deposit
          // (job_deposit_advance.ts). Switch off: nothing is posted. Non-blocking.
          if (inv.Type === 'ACCREC' && ['PAID', 'AUTHORISED', 'VOIDED', 'DELETED'].includes(String(inv.Status || '').toUpperCase()) &&
              await depositAdvanceOn(sb)) {
            try {
              const { data: depLink } = await sb.from('xero_invoices')
                .select('job_id')
                .eq('xero_invoice_id', inv.InvoiceID)
                .eq('org_id', DEFAULT_ORG_ID)
                .not('job_id', 'is', null)
                .maybeSingle()
              if (depLink?.job_id) {
                const { data: depJob } = await sb.from('jobs')
                  .select('id, type, deposit_invoice_id')
                  .eq('id', depLink.job_id)
                  .maybeSingle()
                if (depJob && isDepositAdvanceJobType(depJob.type) &&
                    isDepositInvoice({ xero_invoice_id: inv.InvoiceID, invoice_type: inv.Type, reference: inv.Reference || null }, depJob.deposit_invoice_id)) {
                  const advanced = await postOpsApi('job_deposit_paid', {
                    job_id: depJob.id,
                    xero_invoice_id: inv.InvoiceID,
                    source: 'xero_sync',
                  })
                  depositResults.push({ job_id: depJob.id, action: advanced?.action ?? advanced?.code ?? 'error' })
                  console.log(`[xero-sync] Job ${depJob.id} deposit advance: ${advanced?.action ?? advanced?.error}`)
                }
              }
            } catch (e: any) {
              if (e instanceof XeroCooldownError) throw e
              console.error('[xero-sync] Deposit advance failed:', (e as Error).message)
            }
          }

          // ── Auto-update job status when all invoices are PAID ──
          // Only for sales invoices (ACCREC) that are linked to a job
          if (inv.Type === 'ACCREC' && inv.Status === 'PAID') {
            // Find the job_id for this invoice
            const { data: invRecord } = await sb.from('xero_invoices')
              .select('job_id')
              .eq('xero_invoice_id', inv.InvoiceID)
              .eq('org_id', DEFAULT_ORG_ID)
              .not('job_id', 'is', null)
              .maybeSingle()

            if (invRecord?.job_id) {
              const paidInvoiceRefusal = await sealedSesXeroLinkRefusal(
                sb,
                {
                  xero_invoice_id: inv.InvoiceID,
                  invoice_number: inv.InvoiceNumber,
                  invoice_type: inv.Type,
                  job_id: invRecord.job_id,
                  invoice_obligation_revision_id: existingRec?.invoice_obligation_revision_id || null,
                  ses_external_token: existingRec?.ses_external_token || null,
                },
                invRecord.job_id,
                'xero-sync/payment automation',
              )
              if (paidInvoiceRefusal) {
                sesLinkRefusals.push(paidInvoiceRefusal)
                console.warn('[xero-sync] sealed SES payment automation refused', paidInvoiceRefusal)
                continue
              }
              // ── Paid-invoice receipt: every paid client invoice of a fencing or patio job,
              // deposits included, goes to ops-api job_receipt_paid, which decides (window,
              // holds, wrong party, the once-only claim) and has Xero email it.
              if (await receiptSenderOn(sb)) {
                const { data: receiptJob } = await sb.from('jobs')
                  .select('type')
                  .eq('id', invRecord.job_id)
                  .maybeSingle()
                if (receiptJob && isCloseoutJobType(receiptJob.type)) {
                  const receipt = await postOpsApi('job_receipt_paid', {
                    xero_invoice_id: inv.InvoiceID,
                    source: 'xero_sync',
                  })
                  receiptResults.push({ xero_invoice_id: inv.InvoiceID, action: receipt?.action ?? receipt?.code ?? 'error' })
                }
              }
              // Check if ALL invoices for this job are paid
              const { data: unpaid } = await sb.from('xero_invoices')
                .select('id')
                .eq('job_id', invRecord.job_id)
                .eq('invoice_type', 'ACCREC')
                .not('status', 'eq', 'PAID')
                .not('status', 'in', '("VOIDED","DELETED")')
                .limit(1)

              if (!unpaid || unpaid.length === 0) {
                // All invoices paid. A fencing or patio job, while the paid close-out
                // switch is on, goes to ops-api job_closeout_paid: the strict paid rule,
                // the holds and the move to get_review live there (job_closeout.ts).
                // Every other job, and fencing and patio while the switch is off, keeps
                // the rule below exactly: at 'invoiced' -> 'complete'.
                const { data: paidJob } = await sb.from('jobs')
                  .select('id, status, type')
                  .eq('id', invRecord.job_id)
                  .maybeSingle()
                if (paidJob && isCloseoutJobType(paidJob.type) && await closeoutMoveEnabled(sb)) {
                  const closeout = await postOpsApi('job_closeout_paid', {
                    job_id: paidJob.id,
                    source: 'xero_sync',
                    xero_invoice_id: inv.InvoiceID,
                  })
                  closeoutResults.push({ job_id: paidJob.id, action: closeout?.action ?? closeout?.code ?? 'error' })
                  console.log(`[xero-sync] Job ${paidJob.id} paid close-out: ${closeout?.action ?? closeout?.error}`)
                  if (closeout?.action === 'moved') await logJobPaymentReceived(sb, paidJob.id, inv)
                } else {
                  // All invoices paid — check if job is in 'invoiced' status
                  const { data: jobData } = await sb.from('jobs')
                    .select('id, status')
                    .eq('id', invRecord.job_id)
                    .eq('status', 'invoiced')
                    .maybeSingle()

                  if (jobData) {
                    // Route through ops-api so GHL stage sync fires automatically
                    try {
                      const opsUrl = `${SUPABASE_URL}/functions/v1/ops-api?action=update_job_status`
                      const opsResp = await fetch(opsUrl, {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                        },
                        body: JSON.stringify({
                          jobId: jobData.id,
                          status: 'complete',
                          source: 'xero_sync',
                        }),
                      })
                      const opsResult = await opsResp.json()
                      console.log(`[xero-sync] Job ${jobData.id} fully paid — status updated via ops-api:`, opsResult.job?.status || opsResult.error)
                    } catch (e) {
                      // Fallback: update directly if ops-api call fails
                      console.error(`[xero-sync] ops-api call failed, updating directly:`, (e as Error).message)
                      await sb.from('jobs')
                        .update({ status: 'complete', completed_at: new Date().toISOString() })
                        .eq('id', jobData.id)
                        .eq('status', 'invoiced')
                    }

                    await logJobPaymentReceived(sb, jobData.id, inv)
                  }
                }
              }
            }
          }

          // ── Trade invoice bill status — ACCPAY bills ──
          // Keyed on the bill id stored at push time (trade_invoices.xero_bill_id).
          // Mirrors Xero's status / AmountPaid / FullyPaidOnDate onto the row and
          // moves it to 'paid' when Xero says PAID. See trade_bill_status.ts for
          // why the old reference-text gate never matched a single bill.
          if (inv.Type === 'ACCPAY') {
            try {
              const { data: tradeInv } = await sb.from('trade_invoices')
                .select('id, status, xero_bill_status, amount_paid, paid_at, invoice_number, gst_on, super_rate, super_amount, gross_earned, net_pay, super_basis, super_base_ex, subtotal_ex, gst, total_inc, user_id, recurring_deduction_id, recurring_deduction_label, recurring_deduction_amount, xero_bill_total, xero_adjustments_ex, xero_adjustment_lines, users:user_id(name)')
                .eq('xero_bill_id', inv.InvoiceID)
                .maybeSingle()
              if (tradeInv) {
                // V10: what Xero pays and every change the office made to the
                // bill in Xero (trade_bill_status.ts). Its own write, so a
                // refused reading never holds back the paid status below.
                const adjustments = tradeBillAdjustmentsPatch(inv, tradeInv)
                if (adjustments) {
                  const { error: adjustErr } = await sb.from('trade_invoices').update(adjustments).eq('id', tradeInv.id)
                  if (adjustErr) console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' Xero changes write failed:', adjustErr.message)
                  else console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' Xero pays ' + adjustments.xero_bill_total + ', changes ' + adjustments.xero_adjustments_ex)
                }
                const patch = tradeBillStatusPatch(inv, tradeInv)
                if (patch) {
                  const { error: patchErr } = await sb.from('trade_invoices').update(patch).eq('id', tradeInv.id)
                  if (patchErr) console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' bill status write failed:', patchErr.message)
                  else console.log('[xero-sync] Trade invoice ' + tradeInv.id + ' bill status -> ' + JSON.stringify(patch))
                }
                // PDF backfill: a trade bill in Xero with no attachment gets the
                // audit PDF (labour at submitted amounts, super as one minus line)
                // rendered from the bill's own lines + the persisted money split.
                if (tradePdfBackfilled < TRADE_PDF_BACKFILL_PER_RUN && shouldBackfillTradeBillPdf(inv, tradeInv)) {
                  if (await attachTradeBillAuditPdf(inv, tradeInv, accessToken, tenantId)) tradePdfBackfilled++
                }
              }
            } catch (e: any) {
              if (e instanceof XeroCooldownError) throw e
              console.log('[xero-sync] Trade bill status check failed:', e)
            }
          }
        }
      }

      if (costBills.length) {
        // The one mirror rule (trade_bill_mirror_rule.ts), one call a page. An
        // unreadable answer writes no cost lines for this page: never "not a mirror".
        try {
          const verdicts = await readBillMirrorVerdicts(sb, DEFAULT_ORG_ID, costBills.map((r) => r.xero_invoice_id))
          for (const record of costBills) {
            if (verdicts.stopped.has(record.xero_invoice_id)) { costMirrorStops++; continue }
            collectBillCostDocument(record, {
              orgId: DEFAULT_ORG_ID, mirrorBillIds: verdicts.mirrors, employerSuperOn: costEmployerSuperOn, labour: costLabour,
            }, costDocuments, costLinesErrors)
          }
        } catch (e) {
          const message = (e as Error).message
          costLinesErrors.push(message)
          console.error('[xero-sync] Bill mirror rule failed:', message)
        }
      }
      if (costDocuments.length) {
        try {
          const { data, error } = await sb.rpc('job_cost_lines_upsert_documents', { p_docs: costDocuments })
          if (error) throw error
          costLinesWritten += Number(data?.lines_written ?? 0)
          for (const id of data?.changed ?? []) costLinesChanged.add(id)
          if (matcher.on) {
            for (const id of data?.changed ?? []) if (typeof id === 'string') matchChanged.add(id)
          }
        } catch (e) {
          const message = (e as Error).message
          costLinesErrors.push(message)
          console.error('[xero-sync] Bill cost lines failed:', message)
        }
      }
      // Xero returns max 100 per page
      hasMore = invoices.length === 100
      page++
    }
  }

  // Every type and page above completed without throwing: advance the cursor.
  await sb.from('xero_sync_state').upsert(
    { key: 'sync_invoices', cursor_at: runStartedAt, note: `synced ${totalSynced} since ${modifiedSince || 'the beginning'}`, updated_at: new Date().toISOString() },
    { onConflict: 'key' },
  )

  // A Xero pause from here to the log write still logs the run, as 'paused',
  // with the matcher's counts, and is thrown again (still 429). A pause during
  // the paging above, before the matcher, is not logged.
  return await logPausedRun(sb, DEFAULT_ORG_ID, () => ({
    synced: totalSynced,
    cost_lines: { lines_written: costLinesWritten, mirrors_stopped: costMirrorStops },
    cost_lines_changed: [...costLinesChanged],
    cost_lines_errors: costLinesErrors,
    cost_lines_match: matchRun,
    modified_since: modifiedSince,
  }), async () => {
    // Supplier bill PDFs (email copy first, else Xero) behind xero_bill_attachment_read_v1:
    // extract job number, PO and delivery address right before syncMatchStep so newly read
    // PDF findings feed matcher proposals in the same sync cycle. Bounded to 10 bills/run
    // and isolated so it can never fail syncInvoices.
    try {
      await readBillAttachments(sb, {
        orgId: DEFAULT_ORG_ID,
        limit: 10,
        xero: createBillAttachmentXero(sb),
      })
    } catch (e) {
      if (e instanceof XeroCooldownError) throw e
      console.error('[xero-sync] bill attachments step threw')
    }

    // P2-02.7: propose a job for the bills this sync changed, then queued and
    // waiting bills, then unallocated supplier credits (Follow-up 66), after the
    // paging and with one budget. Proposals only;
    // never fails the sync.
    if (matcher.on) {
      try {
        matchRun = await syncMatchStep(sb, { on: true, changed: [...matchChanged] })
      } catch {
        matchRun = { switch: 'off', error: 'match_step_threw' }
        console.error('[xero-sync] matcher step threw')
      }
    }

    // ── Paid close-out catch-up: invoiced and final_payment fencing and patio cards whose
    //    last invoice was paid before the card got there (switch on only; ops-api decides).
    let closeoutCatchUp: unknown = { ran: false, reason: 'switch_off' }
    if (await closeoutMoveEnabled(sb)) {
      closeoutCatchUp = await postOpsApi('job_closeout_catch_up', { source: 'job_closeout_catch_up' })
    }
    const closeout = { on_paid: closeoutResults, catch_up: closeoutCatchUp }

    // ── Deposit advance catch-up: accepted and awaiting_deposit fencing and patio cards whose
    //    deposits were paid before the card got there or before the switch was on, accepted
    //    cards whose deposit Xero marks sent (landed in Awaiting Deposit), and moved cards
    //    whose deposit was since voided (switch on only; ops-api decides).
    let depositCatchUp: unknown = { ran: false, reason: 'switch_off' }
    if (await depositAdvanceOn(sb)) {
      depositCatchUp = await postOpsApi('job_deposit_catch_up', { source: 'job_deposit_catch_up' })
    }
    const depositAdvance = { on_change: depositResults, catch_up: depositCatchUp }

    // ── Paid-invoice receipt catch-up: in-window paid invoices with no receipt claim yet
    //    (switch on only; ops-api job_receipt.ts decides).
    let receiptCatchUp: unknown = { ran: false, reason: 'sender_off' }
    if (await receiptSenderOn(sb)) {
      receiptCatchUp = await postOpsApi('job_receipt_catch_up', { source: 'job_receipt_catch_up' })
    }
    const receipts = { on_paid: receiptResults, catch_up: receiptCatchUp }

    // ── Trade bill PDFs: targeted sweep for bills the incremental loop never re-reads ──
    const tradePdfSweep = await sweepTradeBillPdfs(sb, accessToken, tenantId)
    // Crew bills paid in Xero that the incremental window passed over.
    let tradeBillCatchUp: unknown = null
    try { tradeBillCatchUp = await catchUpTradeBillStatusFromMirror(sb) } catch (e) { console.log('[xero-sync] trade bill catch-up failed:', (e as Error).message) }
    // Standing policy (owner, 6 Nov 2026): a trade bill voided or deleted in Xero
    // with nothing paid frees its week. Each bill is re-read from Xero first; one
    // with any payment or credit, or a group share, is left for the office.
    let tradeBillVoidRelease: unknown = null
    try {
      tradeBillVoidRelease = await autoReleaseVoidedTradeInvoices(sb, { getToken, xeroGet })
    } catch (e) {
      if (e instanceof XeroCooldownError) throw e
      console.log('[xero-sync] voided trade bill release failed:', (e as Error).message)
    }

    // ── Customer contacts created without a postal address: heal a few per run ──
    const contactAddressSweep = await sweepContactAddresses(sb, accessToken, tenantId)

    // ── Match unlinked invoices after sync ──
    const matchResult = await matchUnlinkedInvoicesOnChange(sb, totalSynced)

    // ── Invoice evidence onto its job (B-4) ──
    // Rows about an invoice that now has a job go to that job in this pass, so a payment
    // recorded before its invoice was linked follows the link above (B3). The reference
    // matcher's plan and review queue stay off until context_xero_evidence_place_v1.
    // Moves only evidence rows; never links an invoice. A failure never breaks the sync.
    let invoiceEvidence: unknown
    try {
      invoiceEvidence = await placeRecentInvoiceEvidence(sb)
    } catch (e: any) {
      invoiceEvidence = { ran: false, reason: 'error', error: (e as Error).message }
      console.error('[xero-sync] Invoice evidence placement error:', (e as Error).message)
    }

    // ── Materials-actuals ingestion (U3) and the bill pre-match run on their own schedules ──
    // (3 Nov 2026, migration 20261103170000: xero-materials-ingest, xero-bill-prematch and
    // xero-materials-ingest-all). Inside this run, with every bill read (#1184), they used up the
    // run's CPU time from 29 Oct: each run was stopped there, so the bank feed copy, the stale
    // invoice re-check and settlement capture below never ran and no proposal was written after 31 Oct.
    const materialsResult = { ran: false, reason: 'own_schedule' }

    // ── Bank-transactions sync (M9 data substrate) — early-enabled so real
    //    bank-feed SPEND lines accumulate for M9 receipt-pairing tolerances.
    //    Isolated like the materials step: any failure here can NEVER break the
    //    invoice sync. (syncBankTransactions can throw — unlike ingestMaterialsActuals
    //    which swallows internally — so the try/catch reproduces that isolation here.)
    let bankTxnResult: any
    try {
      bankTxnResult = await syncBankTransactions(sb)
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      bankTxnResult = { success: false, error: (e as Error).message }
      console.error('[xero-sync] Bank-transactions sync error:', (e as Error).message)
    }

    // ── Reconciliation: verify stale local invoices against Xero ──
    // Find local AUTHORISED/SUBMITTED invoices that haven't been synced in one hour
    // and check if they still exist in Xero with that status
    // One unverifiable invoice used to break the loop, and the same row is first
    // in every selection, so a single bad identity froze reconciliation forever.
    // reconcileStaleXeroInvoices continues past per-invoice provider failures,
    // records them, and only a cooldown or a token failure stops the batch.
    let reconciled = 0
    let reconciliationError: Record<string, unknown> | null = null
    let reconciliationSummary: Record<string, unknown> | null = null
    const stampCounts = { stamps: 0, contradictions: 0 }
    try {
      // A token failure here is a run-wide fact and still stops reconciliation.
      const { accessToken: at2, tenantId: tid2 } = await getToken(sb)
      const summary = await reconcileStaleXeroInvoices(
        sb,
        DEFAULT_ORG_ID,
        (invoiceId: string) => xeroGet(`/Invoices/${invoiceId}`, at2, tid2, {}),
        undefined,
        depositStampHook(sb, stampCounts),
      )
      reconciled = summary.reconciled
      reconciliationSummary = { ...summary }
      if (summary.failed > 0) reconciliationError = summary.last_error
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      reconciliationError = { error: e.message }
      console.error('[xero-sync] Reconciliation error:', (e as Error).message)
    }

    // ── Customer allocations (A4 V27): at most once an hour, re-read each sales invoice
    //    whose credit note, overpayment or prepayment allocations in Xero our copy lacks
    //    (customer_allocations.ts). Reads Xero only; a failure never breaks the sync.
    let customerAllocations: unknown
    try {
      const { accessToken: at3, tenantId: tid3 } = await getToken(sb)
      customerAllocations = await syncCustomerAllocations(sb, DEFAULT_ORG_ID, tid3,
        (path, params, headers) => xeroGet(path, at3, tid3, params, headers),
        (invoiceId: string) => xeroGet(`/Invoices/${invoiceId}`, at3, tid3, {}),
        undefined, depositStampHook(sb, stampCounts))
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      customerAllocations = { ran: false, reason: 'error', error: e.message }
      console.error('[xero-sync] Customer allocation check failed:', e.message)
    }
    depositStamps += stampCounts.stamps
    depositStampContradictions += stampCounts.contradictions

    // Independent payment/batch modification cursor. This capture never calls a
    // provider write or changes invoice amounts, attribution, debt or job state.
    // It runs after every existing step on purpose: a Xero cooldown it hits is
    // rethrown, and must not skip the deposit stamps or reconciliation above.
    let settlementEvidence: unknown
    try {
      settlementEvidence = await syncSettlementEvidence(sb, DEFAULT_ORG_ID, tenantId,
        (path, params, headers) => xeroGet(path, accessToken, tenantId, params, headers))
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      settlementEvidence = { success: false, error: e.message }
      console.error('[xero-sync] Settlement evidence capture failed:', e.message)
    }

    // Supplier credit notes (TP-07 slice 1): off until xero_supplier_credit_notes_v1.
    // Reads Xero only and copies ACCPAYCREDIT notes and their allocations; counts no
    // money. A failure never breaks the sync; a cooldown is rethrown like the step above.
    let supplierCreditNotes: unknown
    try {
      supplierCreditNotes = await syncSupplierCreditNotes(sb, DEFAULT_ORG_ID, tenantId,
        (path, params, headers) => xeroGet(path, accessToken, tenantId, params, headers))
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      supplierCreditNotes = { ran: false, reason: 'error', error: e.message }
      console.error('[xero-sync] Supplier credit note copy failed:', e.message)
    }

    // ── Mirror check: does our copy owe the same as Xero? At most once an hour. ──
    // Last on purpose: it reads Xero's open list, heals our copy where Xero says money is
    // owed and the copy disagrees, and records the result for the Debt tab. It never
    // throws, so it cannot break the sync or skip any step above.
    const mirrorCheck = await invoiceMirrorCheck(sb, false)

    // Log sync
    await sb.from('webhook_log').insert({
      org_id: DEFAULT_ORG_ID,
      source: 'xero',
      event_type: 'sync_invoices',
      payload: { synced: totalSynced, cost_lines: { lines_written: costLinesWritten, mirrors_stopped: costMirrorStops }, cost_lines_changed: [...costLinesChanged], cost_lines_errors: costLinesErrors, cost_lines_match: matchRun, mirror_check: mirrorCheck, deposit_stamps: depositStamps, deposit_stamp_contradictions: depositStampContradictions, reconciled, reconciliation_complete: !reconciliationError, reconciliation_error: reconciliationError, reconciliation: reconciliationSummary, customer_allocations: customerAllocations, modified_since: modifiedSince, ...matchResult, ses_link_refusals: sesLinkRefusals, materials: materialsResult, bank_txn_sync: bankTxnResult, settlement_evidence: settlementEvidence, supplier_credit_notes: supplierCreditNotes, trade_pdf_sweep: tradePdfSweep, trade_bill_catch_up: tradeBillCatchUp, trade_bill_void_release: tradeBillVoidRelease, contact_address_sweep: contactAddressSweep, invoice_evidence: invoiceEvidence, closeout, receipts, deposit_advance: depositAdvance },
      status: 'processed',
    })

    return { success: true, synced: totalSynced, cost_lines: { lines_written: costLinesWritten, mirrors_stopped: costMirrorStops }, cost_lines_changed: [...costLinesChanged], cost_lines_errors: costLinesErrors, cost_lines_match: matchRun, mirror_check: mirrorCheck, deposit_stamps: depositStamps, deposit_stamp_contradictions: depositStampContradictions, reconciled, reconciliation_complete: !reconciliationError, reconciliation_error: reconciliationError, reconciliation: reconciliationSummary, customer_allocations: customerAllocations, ...matchResult, ses_link_refusals: sesLinkRefusals, materials: materialsResult, bank_txn_sync: bankTxnResult, settlement_evidence: settlementEvidence, supplier_credit_notes: supplierCreditNotes, trade_pdf_sweep: tradePdfSweep, trade_bill_catch_up: tradeBillCatchUp, trade_bill_void_release: tradeBillVoidRelease, contact_address_sweep: contactAddressSweep, invoice_evidence: invoiceEvidence, closeout, receipts, deposit_advance: depositAdvance }
  })
}


// ════════════════════════════════════════════════════════════
// INVOICE MIRROR CHECK
//
// Compares our copy of open sales invoices with Xero's own open list and heals our copy
// from Xero by id (xero_mirror_check.ts). force = true skips the once-an-hour gate.
// ════════════════════════════════════════════════════════════

async function invoiceMirrorCheck(sb: any, force: boolean) {
  try {
    const { accessToken, tenantId } = await getToken(sb)
    return await runInvoiceMirrorCheck(sb, DEFAULT_ORG_ID, {
      listPage: (status, page) => xeroGet('/Invoices', accessToken, tenantId, {
        page: String(page),
        where: 'Type=="ACCREC"',
        Statuses: status,
      }),
      readInvoice: (invoiceId) => xeroGet(`/Invoices/${invoiceId}`, accessToken, tenantId, {}),
    }, { force })
  } catch (e: any) {
    // Only the token read can land here; the check itself never throws.
    console.error('[xero-sync] Mirror check could not start:', (e as Error).message)
    return { ran: false, reason: 'token_unavailable', error: (e as Error).message }
  }
}


// ════════════════════════════════════════════════════════════
// UNLINKED INVOICE MATCHING
//
// Runs after each invoice sync. Picks up invoices created directly
// in Xero (job_id is null) and attempts to auto-link them to jobs.
//
// Strategy 1: Reference field contains a job number (SWP-25029, etc.)
// Strategy 1b: No job number, but the builder's claim and PO name one job of the
//              invoice's trade (builder_reference_match.ts); several → flag
// Strategy 2: Contact name matches a single job's client_name exactly
// Strategy 3: Multiple client_name matches → flag for manual review
// ════════════════════════════════════════════════════════════

/** Exported for regression tests (M1 Strategy 2 / silent-400 guard). */
export async function matchUnlinkedInvoicesOnChange(client: any, totalSynced: number, now = new Date()) {
  let onChange = false
  try {
    const { data, error } = await client.from('feature_flags').select('enabled')
      .eq('flag_name', 'xero_unlinked_match_on_change_v1').maybeSingle()
    onChange = !error && data?.enabled === true
  } catch {
    // An unreadable switch preserves the existing every-run behaviour.
  }
  if (onChange && totalSynced === 0) {
    const { data, error } = await client.from('xero_sync_state').select('cursor_at')
      .eq('key', 'unlinked_match_last_run_at').maybeSingle()
    const lastRun = error ? NaN : Date.parse(data?.cursor_at ?? '')
    if (Number.isFinite(lastRun) && now.getTime() - lastRun <= 60 * 60 * 1000) {
      return { matched: 0, flagged: 0, skipped: 'no_change' }
    }
  }
  const result = await matchUnlinkedInvoices(client)
  if (result.success === false || result.degraded || result.error || result.builder_reference?.error) return result
  const { error } = await client.from('xero_sync_state').upsert({
    key: 'unlinked_match_last_run_at', cursor_at: now.toISOString(),
  }, { onConflict: 'key' })
  if (error) console.error('[xero-sync] Unlinked match timestamp write failed:', error.message)
  return result
}

export async function matchUnlinkedInvoices(client: any) {
  let matched = 0
  let flagged = 0
  const refusals: SealedSesMoneyRefusal[] = []
  try {
    // Invoices with no job_id, newest first, customer invoices ahead of the
    // 1,600-odd unlinked supplier bills. With no order the old 100-row cap was
    // filled by years-old bills and this week's invoices never reached here.
    // Customer invoices also bring their date and lines for the builder reference rule.
    const unlinkedQuery = (type: string, cap: number) => client.from('xero_invoices')
      .select(`id, xero_invoice_id, reference, contact_name, total, invoice_number, invoice_type, status, invoice_obligation_revision_id, ses_external_token${type === 'ACCREC' ? ', invoice_date, line_items' : ''}`)
      .is('job_id', null)
      .eq('invoice_type', type)
      .not('status', 'in', '("VOIDED","DELETED")')
      .order('invoice_date', { ascending: false, nullsFirst: false })
      .limit(cap)
    const { data: unlinkedSales } = await unlinkedQuery('ACCREC', 150)
    const { data: unlinkedBills } = await unlinkedQuery('ACCPAY', 100)
    const seenUnlinked = new Set<string>()
    const unlinked = [...(unlinkedSales || []), ...(unlinkedBills || [])].filter((inv: any) => {
      const key = String(inv.id || inv.xero_invoice_id)
      if (seenUnlinked.has(key)) return false
      seenUnlinked.add(key)
      return true
    })

    if (unlinked.length === 0) return { matched: 0, flagged: 0 }

    const jobs = await readAll<any>(() => client.from('jobs')
      .select('id, job_number, client_name, type, status, legacy, org_id, created_at').order('id'))
    if (!jobs) {
      console.error('[xero-sync] Unlinked match jobs unreadable')
      return { matched: 0, flagged: 0, error: 'jobs unreadable' }
    }
    const jobsByNumber = new Map<string, any[]>()
    const liveByName = new Map<string, any[]>()
    for (const job of jobs) {
      const numbered = jobsByNumber.get(job.job_number) || []
      numbered.push(job)
      jobsByNumber.set(job.job_number, numbered)
      if (job.org_id !== DEFAULT_ORG_ID || job.legacy !== false ||
          ['cancelled', 'lost', 'draft'].includes(job.status)) continue
      const name = String(job.client_name || '').toLowerCase()
      const named = liveByName.get(name) || []
      named.push(job)
      liveByName.set(name, named)
    }
    for (const named of liveByName.values()) {
      named.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    }
    // Both annotation producers use this prefix. Read once before any link so
    // a failed annotation read cannot turn into missing review evidence.
    const annotations = await readAll<any>(() => client.from('ai_annotations')
      .select('source_ref, status').like('source_ref', 'sync:unlinked:%').order('source_ref'))
    if (!annotations) {
      console.error('[xero-sync] Unlinked match annotations unreadable')
      return { matched: 0, flagged: 0, error: 'annotations unreadable' }
    }
    const anyRef = new Set(annotations.map((row) => row.source_ref))
    const activeRef = new Set(annotations.filter((row) => row.status === 'active').map((row) => row.source_ref))

    // One candidate read for every customer invoice in this pass. A failed read
    // links nothing by the builder rule; every other strategy runs as before.
    const builderRef = await loadBuilderReferenceCandidates(client, unlinkedSales || [])
    if (!builderRef.ready) console.error('[xero-sync] builder reference candidates unavailable:', builderRef.error)
    const builderRefResult = { ready: builderRef.ready, linked: 0, flagged: 0, error: builderRef.error ?? null }

    for (const inv of unlinked) {
      const ref = inv.reference || ''
      const contactName = inv.contact_name || ''

      // Strategy 1: Reference contains a job number (SWP-25029, SWF-25010, etc.)
      // UNIFIED with the sync-time linker via the shared canonical extractor —
      // the old /SW[PFDRIM]-\d{5}/i missed SWMS-##### (make-safe), SWB-##### and
      // 4-digit numbers, so make-safe/materials orders survived one pass but not
      // this one. extractJobNumber() catches SW(MS|<letter>)-#### uniformly.
      const jobNum = extractJobNumber(ref)
      if (jobNum) {
        const list = jobsByNumber.get(jobNum) || []
        const job = list.length === 1 ? list[0] : null

        if (job) {
          const refusal = await sealedSesXeroLinkRefusal(
            client,
            inv,
            job,
            'xero-sync/unlinked reference match',
          )
          if (refusal) {
            refusals.push(refusal)
            continue
          }

          // INT-14: a link only places an invoice that has no job; it never moves one.
          // A lost race (a job set since the read) links nothing and records nothing.
          const { data: linked, error: linkErr } = await client.from('xero_invoices')
            .update({ job_id: job.id, updated_at: new Date().toISOString() })
            .eq('id', inv.id)
            .is('job_id', null)
            .select('id')
          if (linkErr) {
            console.error(`[xero-sync] reference link failed for invoice ${inv.invoice_number}:`, linkErr.message)
            continue
          }
          if (!linked || linked.length === 0) continue

          if (await automationLaneEnabled(client, 'capture')) {
            await insertCapturedEvidence(client, {
              event_type: 'invoice.auto_linked',
              source: 'xero-sync',
              entity_type: 'invoice',
              entity_id: inv.xero_invoice_id,
              job_id: job.id,
              match_method: 'direct_reference',
              event_at: new Date().toISOString(),
              channel: 'system', direction: 'system',
              payload: { invoice_number: inv.invoice_number, job_number: job.job_number, method: 'reference_match' },
            }).then(() => undefined, () => undefined)
          }

          matched++
          continue
        }
      }

      // Strategy 1b: the builder's claim and PO (finish line B3). A customer invoice
      // with no job number, dated from 1 Jul 2026, links only to the one job left
      // after the trade and status checks. Otherwise its candidates go to a person
      // and the contact-name match is skipped: the builder's own reference already
      // says which jobs it can be. No builder reference or no candidate: as before.
      if (builderRef.ready && inv.invoice_type === 'ACCREC') {
        const decision = decideBuilderReference(inv, builderRef.rows)
        if (decision.outcome === 'link') {
          const refusal = await sealedSesXeroLinkRefusal(
            client,
            inv,
            decision.job_id,
            'xero-sync/unlinked builder reference match',
          )
          if (refusal) {
            refusals.push(refusal)
            continue
          }

          const { data: linked, error: linkErr } = await client.from('xero_invoices')
            .update({ job_id: decision.job_id, updated_at: new Date().toISOString() })
            .eq('id', inv.id)
            .is('job_id', null)
            .select('id')
          if (linkErr) {
            console.error(`[xero-sync] builder reference link failed for invoice ${inv.invoice_number}:`, linkErr.message)
            continue
          }
          if (!linked || linked.length === 0) continue

          if (await automationLaneEnabled(client, 'capture')) {
            await insertCapturedEvidence(client, {
              event_type: 'invoice.auto_linked',
              source: 'xero-sync',
              entity_type: 'invoice',
              entity_id: inv.xero_invoice_id,
              job_id: decision.job_id,
              match_method: 'direct_reference',
              event_at: new Date().toISOString(),
              channel: 'system', direction: 'system',
              payload: {
                invoice_number: inv.invoice_number,
                job_number: decision.job_number,
                method: 'builder_reference',
                rule: decision.evidence.rule,
                evidence: decision.evidence,
              },
            }).then(() => undefined, () => undefined)
          }

          // The invoice is placed: an item an earlier pass raised for a person to place it is
          // closed, so the Today list does not ask for a link that is already made.
          await client.from('ai_annotations')
            .update({
              status: 'resolved',
              resolved_at: new Date().toISOString(),
              resolved_by: 'auto',
              resolution: { value: 'auto_linked', text: `Linked to ${decision.job_number} by the builder reference rule`, job_id: decision.job_id },
            })
            .eq('source_ref', `sync:unlinked:${inv.xero_invoice_id}`)
            .eq('status', 'active')
            .then(() => undefined, () => undefined)

          matched++
          builderRefResult.linked++
          continue
        }

        if (decision.outcome === 'person') {
          // One item per invoice, ever: once a person has resolved or dismissed it,
          // the 15-minute sync does not raise it again.
          const annotation = builderReferenceAnnotation(inv, decision, DEFAULT_ORG_ID)
          if (!anyRef.has(annotation.source_ref)) {
            const { error } = await client.from('ai_annotations').insert(annotation)
            if (!error) {
              anyRef.add(annotation.source_ref)
              activeRef.add(annotation.source_ref)
            }
          }
          flagged++
          builderRefResult.flagged++
          continue
        }
      }

      // Strategy 2: Contact name matches a job client_name exactly
      if (contactName) {
        const jobs = (liveByName.get(contactName.toLowerCase()) || []).slice(0, 5)

        if (jobs && jobs.length === 1) {
          // Exact single match — high confidence, auto-link
          const refusal = await sealedSesXeroLinkRefusal(
            client,
            inv,
            jobs[0],
            'xero-sync/unlinked contact match',
          )
          if (refusal) {
            refusals.push(refusal)
            continue
          }

          const { data: linked, error: linkErr } = await client.from('xero_invoices')
            .update({ job_id: jobs[0].id, updated_at: new Date().toISOString() })
            .eq('id', inv.id)
            .is('job_id', null)
            .select('id')
          if (linkErr) {
            console.error(`[xero-sync] Strategy 2 link failed for invoice ${inv.invoice_number}:`, linkErr.message)
            continue
          }
          if (!linked || linked.length === 0) continue

          if (await automationLaneEnabled(client, 'capture')) {
            await insertCapturedEvidence(client, {
              event_type: 'invoice.auto_linked',
              source: 'xero-sync',
              entity_type: 'invoice',
              entity_id: inv.xero_invoice_id,
              job_id: null,
              match_method: 'none',
              event_at: new Date().toISOString(),
              channel: 'system', direction: 'system',
              metadata: { attribution_hint: { job_id: jobs[0].id, match_method: 'client_name_exact' } },
              payload: { invoice_number: inv.invoice_number, job_number: jobs[0].job_number, method: 'client_name_exact' },
            }).then(() => undefined, () => undefined)
          }

          matched++
          continue
        }

        if (jobs && jobs.length > 1) {
          // Write annotation instead of alert — shows in Inbox with resolution buttons
          const _srcRef = `sync:unlinked:${inv.xero_invoice_id}`
          if (!activeRef.has(_srcRef)) {
            const { error } = await client.from('ai_annotations').insert({
              org_id: '00000000-0000-0000-0000-000000000001',
              entity_type: 'invoice',
              entity_id: null,
              ui_location: 'today',
              annotation_type: 'unlinked_invoice',
              category: 'financial',
              title: `${inv.invoice_number} ($${Math.round(inv.total || 0).toLocaleString()}) matches ${jobs.length} jobs`,
              body: `"${contactName}" could be: ${jobs.map((j: any) => j.job_number).join(', ')}. Link manually.`,
              structured_data: {
                xero_invoice_id: inv.xero_invoice_id,
                invoice_number: inv.invoice_number,
                candidate_jobs: jobs.map((j: any) => ({ id: j.id, job_number: j.job_number, client_name: j.client_name })),
              },
              response_type: 'choice',
              response_options: jobs.slice(0, 4).map((j: any) => ({ value: 'link:' + j.id, label: 'Link to ' + j.job_number, style: 'primary' })).concat([
                { value: 'dismiss', label: 'Not Related', style: 'ghost' },
              ]),
              priority: 70,
              severity: 'amber',
              source: 'xero-sync',
              source_ref: _srcRef,
              confidence: 0.5,
            })
            if (!error) {
              anyRef.add(_srcRef)
              activeRef.add(_srcRef)
            }
          }

          flagged++
          continue
        }
      }

      // Strategy 3: No match found — leave unlinked
      // These could be direct Xero invoices not related to SW jobs
    }

    console.log(`[xero-sync] Invoice matching: ${matched} auto-linked (${builderRefResult.linked} by builder reference), ${flagged} flagged for review, ${refusals.length} sealed SES links refused`)
    return { matched, flagged, refused: refusals.length, refusals, builder_reference: builderRefResult }
  } catch (e: any) {
    console.error('[xero-sync] Invoice matching degraded:', (e as Error).message)
    return {
      success: false,
      degraded: true,
      error: (e as Error).message,
      matched,
      flagged,
      refused: refusals.length,
      refusals,
    }
  }
}


// ════════════════════════════════════════════════════════════
// MATERIALS ACTUALS — BILL INGESTION (U3, mission profit-materials-actuals)
//
// Orchestrator around the PURE decision core in materials_ingest.ts. Runs after
// each invoice sync. For every non-mirror ACCPAY bill in the window it lands a
// DERIVED materials fact (job_materials_facts) or a queue suggestion
// (materials_reconciliation_queue) — keyed by xero_invoice_id, reversible by
// delete, sources never mutated. All matching decisions live in matchBill(); the
// only logic here is I/O and the "never clobber a human decision" guards.
//
// HARD EXCLUSION: bills whose xero_invoice_id is a trade mirror
// (trade_invoices.xero_bill_id) can never become a fact.
// ════════════════════════════════════════════════════════════

// Every bill is read, not only the last 90 days (owner 28 Oct 2026: the AI
// bill reader places the older bills too; 720 bills older than 90 days had
// never reached a fact or Bills to place). Ten years is "all of them".
const MATERIALS_WINDOW_DAYS = 3650
// The scheduled 15-minute ingest reads the last 90 days; the daily run reads every bill.
const MATERIALS_RECENT_WINDOW_DAYS = 90

async function ingestMaterialsActuals(
  sb: any,
  opts: { windowDays?: number; limit?: number | null; capped?: boolean; config?: MatchConfig; prematch?: boolean } = {},
) {
  const windowDays = opts.windowDays ?? MATERIALS_WINDOW_DAYS
  // No cap by default: every bill in the window is read each run. A manual
  // ?action=ingest_materials&limit=N still caps a test run.
  const limit = opts.limit ?? null
  const config = opts.config ?? DEFAULT_MATCH_CONFIG
  const cutoff = new Date(Date.now() - windowDays * 86_400_000)
    .toISOString()
    .slice(0, 10)

  const result = {
    bills_in_window: 0,
    bill_pages: 0,
    scanned: 0,
    facts: 0,
    queued: 0,
    mirrors_excluded: 0,
    cleaned: 0,
    skipped_manual: 0,
  }

  try {
    // 0. The labour accounts (people_account_codes): unreadable or empty stops
    //    the step before any write (an installer bill is never read as materials).
    const labour = (await readPeopleAccounts(sb)).labour
    // 1. Mirror set — the hard exclusion key. Any ACCPAY bill whose id is a
    //    trade-invoice mirror can never be a materials fact.
    const mirrorSet = new Set<string>()
    {
      // Every read below must be whole: a failed or truncated read would hide a
      // mirror or a human placement, so it stops the step instead.
      const mirrors = await readAll<any>(() =>
        sb.from('trade_invoices').select('id, xero_bill_id').not('xero_bill_id', 'is', null).order('id')
      )
      if (!mirrors) throw new Error('trade invoice mirrors unreadable')
      for (const m of mirrors) {
        if (m.xero_bill_id) mirrorSet.add(m.xero_bill_id)
      }
    }

    // 2. Open PO candidates (all suppliers) — grouped by xero_contact_id. The PO
    //    anchor date is delivery_date if set, else created_at.
    const posByContact = new Map<string, POCandidate[]>()
    // Every issued PO, whoever it is for: a PO the bill names must agree with
    // the job this path would place it on.
    let namedPoPool: Array<{ po_number: string | null; job_id: string | null; xero_bill_id: string | null }> = []
    let blockedJobIds = new Set<string>() // jobs not won, or holding: never a cost by rule
    const jobNumberById = new Map<string, string>()
    const jobsByDigits = new Map<string, any[]>()
    {
      const pos = await readAll<any>(() =>
        sb.from('purchase_orders')
          .select('id, po_number, xero_contact_id, status, subtotal, total, job_id, xero_bill_id, delivery_date, created_at')
          .not('xero_contact_id', 'is', null)
          .is('xero_bill_id', null)
          .order('id')
      )
      if (!pos) throw new Error('purchase orders unreadable')
      const allPos = await readAll<any>(() =>
        sb.from('purchase_orders').select('id, po_number, job_id, status, xero_bill_id').order('id')
      )
      if (!allPos) throw new Error('purchase orders unreadable')
      // Drafts count here: a draft PO for another job still contradicts the reference.
      namedPoPool = allPos.filter((p: any) => !poIsDead(p))
      // A PO can only carry a cost to a job that was won and is not a holding
      // job, and only once it has been issued (never a draft).
      const notLiveJobs = await readAll<any>(() =>
        sb.from('jobs').select('id, job_number, status, do_not_schedule:metadata->do_not_schedule').eq('org_id', DEFAULT_ORG_ID).order('id')
      )
      if (!notLiveJobs) throw new Error('jobs unreadable')
      for (const j of notLiveJobs) {
        jobNumberById.set(j.id, j.job_number)
        const d = String(j.job_number || '').replace(/\D/g, '')
        if (d) {
          const list = jobsByDigits.get(d) || []
          list.push(j)
          jobsByDigits.set(d, list)
        }
      }
      blockedJobIds = new Set(
        notLiveJobs
          .filter((j: any) => DEAD_JOB_STATUSES.has(String(j.status || '').toLowerCase()) ||
            String(j.do_not_schedule ?? '').toLowerCase() === 'true')
          .map((j: any) => j.id),
      )
      for (const po of pos) {
        if (String(po.status || '').toLowerCase() === 'draft') continue
        if (!po.job_id || blockedJobIds.has(po.job_id)) continue
        const cand: POCandidate = {
          id: po.id,
          po_number: po.po_number,
          xero_contact_id: po.xero_contact_id,
          status: po.status,
          subtotal: po.subtotal,
          total: po.total,
          job_id: po.job_id,
          job_number: null,
          po_date: (po.delivery_date || po.created_at || '').slice(0, 10) || null,
          xero_bill_id: po.xero_bill_id,
        }
        const key = po.xero_contact_id as string
        if (!posByContact.has(key)) posByContact.set(key, [])
        posByContact.get(key)!.push(cand)
      }
    }

    // 2b. Every live supplier bill, so the same supplier document entered twice
    //     (even under two contacts, Metecno 1449582) is never placed by this path.
    const allSupplierBills = await readAll<any>(() =>
      sb.from('xero_invoices')
        .select('xero_invoice_id, invoice_number, xero_contact_id, contact_name, reference, sub_total, total, invoice_date, status, invoice_type')
        .eq('org_id', DEFAULT_ORG_ID).eq('invoice_type', 'ACCPAY').order('xero_invoice_id')
    )
    if (!allSupplierBills) throw new Error('supplier bills unreadable')
    const documentIndex = buildDocumentIndex(allSupplierBills)

    // 3. Candidate bills — ACCPAY, in window, not void/deleted. EVERY bill in
    //    the window, paged in a fixed order (CFO-12: a single .limit(500) read
    //    skipped bills once the window held more). A failed page stops the step.
    const billRead = await readBillsInWindow(sb, {
      orgId: DEFAULT_ORG_ID,
      cutoff,
      cap: limit,
      columns: `${BILLS_WINDOW_COLUMNS}, line_items, job_id`,
    })
    if (!billRead) throw new Error('bills in window unreadable')
    const bills = billRead.bills
    result.bills_in_window = bills.length
    result.bill_pages = billRead.pages

    // Existing derived rows in the window — so we respect human decisions and
    // never re-open a manually-resolved item.
    const factSourceById = new Map<string, string>() // xero_invoice_id -> automation_source
    const queueStatusById = new Map<string, string>() // xero_invoice_id -> status
    const queueAssignedById = new Map<string, string>() // xero_invoice_id -> assigned_by
    const queueReasonById = new Map<string, string>() // xero_invoice_id -> suggestion_reason
    const factJobById = new Map<string, string>() // xero_invoice_id -> job_id
    {
      const facts = await readAll<any>(() =>
        sb.from('job_materials_facts').select('id, xero_invoice_id, automation_source, job_id').order('id')
      )
      if (!facts) throw new Error('materials facts unreadable')
      for (const f of facts) {
        // A split bill has several rows (CFO-18): it is a person's placement,
        // so its manual_split source wins over any other row of the bill.
        if (factSourceById.get(f.xero_invoice_id) === 'manual_split') continue
        factSourceById.set(f.xero_invoice_id, f.automation_source)
        factJobById.set(f.xero_invoice_id, f.job_id)
      }
      const qrows = await readAll<any>(() =>
        sb.from('materials_reconciliation_queue').select('id, xero_invoice_id, status, assigned_by, suggestion_reason').order('id')
      )
      if (!qrows) throw new Error('materials queue unreadable')
      for (const q of qrows) {
        queueStatusById.set(q.xero_invoice_id, q.status)
        if (q.assigned_by) queueAssignedById.set(q.xero_invoice_id, q.assigned_by)
        if (q.suggestion_reason) queueReasonById.set(q.xero_invoice_id, q.suggestion_reason)
      }
    }

    for (const b of bills || []) {
      result.scanned++
      const bill: BillInput = {
        xero_invoice_id: b.xero_invoice_id,
        invoice_number: b.invoice_number,
        xero_contact_id: b.xero_contact_id,
        contact_name: b.contact_name,
        reference: b.reference,
        sub_total: b.sub_total,
        total: b.total,
        invoice_date: b.invoice_date,
        status: b.status,
        invoice_type: b.invoice_type,
      }

      // Mirror — exclude, and defensively remove this path's own stale facts.
      // A person's or the agent's placement is never deleted here (and the
      // delete is filtered by source, so a placement written since the read
      // survives): it is left for review.
      const ownSources = [...OWN_FACT_SOURCES]
      if (mirrorSet.has(bill.xero_invoice_id)) {
        result.mirrors_excluded++
        const src = factSourceById.get(bill.xero_invoice_id)
        if (src && !OWN_FACT_SOURCES.has(src)) {
          console.warn(`[materials] mirror ${bill.xero_invoice_id} has a ${src} fact — left untouched for review`)
        } else if (src) {
          await sb.from('job_materials_facts').delete()
            .eq('xero_invoice_id', bill.xero_invoice_id).in('automation_source', ownSources)
          result.cleaned++
        }
        continue
      }

      // Respect human resolutions: never clobber a manual fact or a queue row a
      // human has moved off 'open'.
      const manualSource = factSourceById.get(bill.xero_invoice_id)
      if (manualSource === 'manual_queue' || manualSource === 'manual_split') {
        result.skipped_manual++
        continue
      }
      // Only an issued bill can become a job's cost: a DRAFT or SUBMITTED bill
      // waits until Xero authorises it (no fact, no queue row yet).
      const billStatus = String(bill.status || '').toUpperCase()
      if (billStatus !== 'AUTHORISED' && billStatus !== 'PAID') {
        const counts = result as Record<string, unknown>
        counts.skipped_unissued = Number(counts.skipped_unissued || 0) + 1
        // This path's own fact on a bill that is not issued is removed. The
        // agent's placement went through a person-equivalent assign and is left
        // for review, like a person's.
        const src = factSourceById.get(bill.xero_invoice_id)
        if (src && OWN_FACT_SOURCES.has(src)) {
          await sb.from('job_materials_facts').delete()
            .eq('xero_invoice_id', bill.xero_invoice_id).in('automation_source', ownSources)
          result.cleaned++
        } else if (src) {
          console.warn(`[materials] unissued bill ${bill.xero_invoice_id} has a ${src} fact — left untouched for review`)
        }
        continue
      }

      const existingQueueStatus = queueStatusById.get(bill.xero_invoice_id)
      const installer = isInstallerBill(b.line_items, labour)
      // Agent-placed whole-bill facts keep their job. Their amount follows the
      // bill, the same step this path's own facts take on 'keep' (finish line
      // A2: a fact can sit behind an amended bill). A missing amount is not
      // written as 0. A person's fact and a split are not touched. The assigned
      // queue row's amounts follow too; its status and job do not.
      if (agentPrematchAmountFollowsBill({
        source: factSourceById.get(bill.xero_invoice_id),
        amountKnown: amountIsKnown(bill.sub_total),
        factJobId: factJobById.get(bill.xero_invoice_id),
      })) {
        const placedJob = factJobById.get(bill.xero_invoice_id) as string
        const nowIso = new Date().toISOString()
        const { error: aErr } = await sb.from('job_materials_facts')
          .update({
            amount_ex_gst: bill.sub_total,
            amount_inc_gst: bill.total ?? null,
            fact_date: bill.invoice_date,
            updated_at: nowIso,
          })
          .eq('xero_invoice_id', bill.xero_invoice_id)
          .eq('automation_source', 'agent_prematch')
          .eq('job_id', placedJob)
        if (aErr) {
          console.error(`[materials] agent fact amount refresh failed ${bill.xero_invoice_id}:`, aErr.message)
        } else {
          const counts = result as Record<string, unknown>
          counts.agent_amount_refreshed = Number(counts.agent_amount_refreshed || 0) + 1
        }
        if (existingQueueStatus === 'assigned') {
          const { error: qErr } = await sb.from('materials_reconciliation_queue')
            .update({
              sub_total: bill.sub_total,
              total: bill.total ?? null,
              invoice_date: bill.invoice_date,
              updated_at: nowIso,
            })
            .eq('xero_invoice_id', bill.xero_invoice_id)
            .eq('status', 'assigned')
          if (qErr) console.error(`[materials] agent queue amount refresh failed ${bill.xero_invoice_id}:`, qErr.message)
        }
        continue
      }
      if (existingQueueStatus && existingQueueStatus !== 'open') {
        result.skipped_manual++
        continue
      }


      // Resolve reference → job (the caller side of the pure function). The
      // same guards as the pre-match: never a job that was not won, a holding
      // job, or a number whose digits another job also carries (SWF-26328 and
      // SWP-26328); those go to Bills to place for a person.
      const token = extractJobNumber(bill.reference)
      const refTokens = jobNumbersInText(bill.reference)
      const lineTokens = jobNumbersInText(
        (Array.isArray(b.line_items) ? b.line_items : []).map((li: any) => li?.Description || '').join(' \n '),
      )
      let jobFromRef: { id: string; job_number: string } | null = null
      if (token && refTokens.size === 1) {
        const digits = token.replace(/\D/g, '')
        const rows = jobsByDigits.get(digits) || []
        const job = rows.find((j: any) => j.job_number === token)
        const live = job &&
          !DEAD_JOB_STATUSES.has(String(job.status || '').toLowerCase()) &&
          String(job.do_not_schedule ?? '').toLowerCase() !== 'true'
        if (job && live && rows.length === 1) jobFromRef = { id: job.id, job_number: job.job_number }
      }

      // An existing fact: this path never moves it to another job. It keeps its
      // own fact unless the bill now contradicts it, and then removes it (only
      // that fact, by source) so a person decides on the queue row below.
      // The job of every PO the bill names (null for a PO with no job).
      const billText = `${bill.reference || ''} \n ${(Array.isArray(b.line_items) ? b.line_items : []).map((li: any) => li?.Description || '').join(' \n ')}`
      // A PO linked to this bill counts the same as one it names.
      const namedPoJobs = namedPoPool
        .filter((p) => p.xero_bill_id === bill.xero_invoice_id || poNamedIn(p, billText))
        .map((p) => p.job_id ?? null)
      const existingSource = factSourceById.get(bill.xero_invoice_id)
      const factJobId = factJobById.get(bill.xero_invoice_id)
      // The same supplier document entered more than once: a person decides
      // which bill is real. No automatic path places any of them, and this
      // path's own earlier fact on one is taken off into a held row.
      const duplicateDocument = duplicateDocumentsOf(bill, documentIndex).length > 0
      if (duplicateDocument) {
        const counts = result as Record<string, unknown>
        counts.duplicate_documents_held = Number(counts.duplicate_documents_held || 0) + 1
      }
      const verdict = duplicateDocument && existingSource && OWN_FACT_SOURCES.has(existingSource)
        ? 'remove'
        : existingFactVerdict({
        source: existingSource,
        factJobId,
        factJobNumber: factJobId ? jobNumberById.get(factJobId) ?? null : null,
        factJobBlocked: !!factJobId && blockedJobIds.has(factJobId),
        refTokens,
        lineTokens,
        jobFromRefId: jobFromRef?.id ?? null,
        xeroJobId: b.job_id ?? null,
        namedPoJobIds: namedPoJobs,
        amountKnown: amountIsKnown(bill.sub_total),
      })
      if (verdict === 'not_ours') continue
      if (verdict === 'keep') {
        // The bill may have been amended in Xero: keep this path's own fact in
        // step with it (only while it is still that fact on that job).
        const { error: uErr } = await sb.from('job_materials_facts')
          .update({
            amount_ex_gst: bill.sub_total,
            amount_inc_gst: bill.total ?? null,
            fact_date: bill.invoice_date,
            updated_at: new Date().toISOString(),
          })
          .eq('xero_invoice_id', bill.xero_invoice_id)
          .eq('automation_source', existingSource as string)
          .eq('job_id', factJobId as string)
        if (uErr) console.error(`[materials] fact refresh failed ${bill.xero_invoice_id}:`, uErr.message)
        // An installer bill placed automatically before JP-12 reads as labour,
        // not materials (its placement stays; a person can move it).
        if (!uErr && installer) {
          const { error: lErr } = await sb.from('job_materials_facts')
            .update({ lane: 'labour' })
            .eq('xero_invoice_id', bill.xero_invoice_id)
            .eq('automation_source', existingSource as string)
            .eq('job_id', factJobId as string)
            .neq('lane', 'labour')
          if (lErr) console.error(`[materials] installer lane fix failed ${bill.xero_invoice_id}:`, lErr.message)
        }
        continue
      }
      // verdict 'remove': the fact is deleted only after the hold below is saved,
      // so a failed write can never leave the bill with neither fact nor hold.

      // A new placement only on one consistent job number (the reference), or on
      // the PO fallback when the bill names no job at all; after a removal, never
      // in the same pass. Anything else is a queue row for a person.
      // A bill held for a person (an earlier removal, or a Xero link conflict)
      // stays held until a person resolves its queue row.
      const heldReason = existingQueueStatus === 'open' ? queueReasonById.get(bill.xero_invoice_id) : undefined
      const held = !!heldReason && HELD_QUEUE_REASONS.has(heldReason)
      // Xero links the bill to a job, and the bill names job numbers, none of
      // them that job: a contradiction for a person, not for any automatic path.
      const xeroJobNumber = b.job_id ? jobNumberById.get(b.job_id) ?? null : null
      const named = new Set([...refTokens, ...lineTokens])
      const xeroLinkConflict = !!b.job_id && named.size > 0 &&
        !(xeroJobNumber && named.has(String(xeroJobNumber).toUpperCase()))
      const allowed = verdict === 'remove' || duplicateDocument
        ? { reference: false, poFallback: false }
        : newPlacementAllowed({
          refTokens,
          lineTokens,
          jobFromRefId: jobFromRef?.id ?? null,
          xeroJobId: b.job_id ?? null,
          held,
          amountKnown: amountIsKnown(bill.sub_total),
          namedPoJobIds: namedPoJobs,
        })
      const pos = allowed.poFallback && bill.xero_contact_id
        ? posByContact.get(bill.xero_contact_id) || []
        : []
      const m = matchBill(bill, {
        isMirror: false,
        installer,
        // An installer bill is only ever a suggestion, so it may name the job.
        jobFromRef: allowed.reference || installer ? jobFromRef : null,
        refToken: token ?? ([...refTokens, ...lineTokens][0] ?? null),
        pos,
        config,
      })

      if (m.outcome === 'fact') {
        // A bill is a fact XOR a queue row. Take the open row off first, and
        // only if it is still open: a person who filed it meanwhile wins.
        if (existingQueueStatus === 'open') {
          const { data: gone, error: dErr } = await sb.from('materials_reconciliation_queue').delete()
            .eq('xero_invoice_id', bill.xero_invoice_id).eq('status', 'open')
            .or(`suggestion_reason.is.null,suggestion_reason.not.in.(${[...HELD_QUEUE_REASONS].join(',')})`)
            .select('id')
          if (dErr || !Array.isArray(gone) || gone.length === 0) {
            result.skipped_manual++
            continue
          }
        }
        const row = buildMaterialsFactRow(bill, m, DEFAULT_ORG_ID)
        // Insert only: a fact written meanwhile (by a person, a split or the
        // agent) is never overwritten. One whole-bill row per bill is enforced
        // by a partial unique index (CFO-18), which PostgREST cannot name as an
        // upsert target, so a duplicate comes back as 23505 and is left alone.
        const { error: fErr } = await sb.from('job_materials_facts').insert(row)
        if (fErr?.code === '23505' || /split_refused|placed_by_split/.test(String(fErr?.message ?? ''))) {
          result.skipped_manual++
          continue
        }
        if (fErr) {
          // The bill has neither now; the next run sees no fact and no row and
          // decides it again from scratch.
          console.error(`[materials] fact upsert failed ${bill.xero_invoice_id}:`, fErr.message)
          continue
        }
        result.facts++
      } else if (m.outcome === 'queue') {
        // Why a person must decide: a removed fact, or a Xero link the bill's
        // job number does not back. Kept on the row so no automatic path places it.
        const holdReason: SuggestionReason | null = duplicateDocument
          ? 'duplicate_document'
          : verdict === 'remove'
          ? 'fact_contradicted'
          : held
          ? heldReason as SuggestionReason
          : xeroLinkConflict
          ? 'xero_link_conflict'
          : null
        const row = buildQueueRow(bill, holdReason ? { ...m, suggestionReason: holdReason } : m, DEFAULT_ORG_ID)
        // A new row is inserted only if none exists; an existing row is updated
        // only while still open. A person's decision made during this run stands.
        const write = existingQueueStatus === 'open'
          ? sb.from('materials_reconciliation_queue').update(row)
            .eq('xero_invoice_id', bill.xero_invoice_id).eq('status', 'open').select('id')
          : sb.from('materials_reconciliation_queue')
            .upsert(row, { onConflict: 'xero_invoice_id', ignoreDuplicates: true }).select('id')
        const { data: written, error: qErr } = await write
        if (qErr) {
          console.error(`[materials] queue write failed ${bill.xero_invoice_id}:`, qErr.message)
          continue
        }
        if (!Array.isArray(written) || written.length === 0) {
          // Someone else wrote the row first: re-read it next run, change nothing now.
          result.skipped_manual++
          continue
        }
        if (verdict === 'remove') {
          await sb.from('job_materials_facts').delete()
            .eq('xero_invoice_id', bill.xero_invoice_id).eq('automation_source', existingSource as string)
          result.cleaned++
        }
        result.queued++
      }
      // skip_mirror / skip_non_accpay: nothing to do (guards above already handled).
    }

    // 5. This path's own facts outside this run's window or cap: a fact on a
    //    supplier document entered more than once is taken off into a held row
    //    too, so an older automatic cost never stays beside its duplicate.
    {
      const seenNow = new Set((bills || []).map((b: any) => b.xero_invoice_id))
      const docById = new Map(allSupplierBills.map((r: any) => [r.xero_invoice_id, r]))
      for (const [id, src] of factSourceById) {
        if (seenNow.has(id) || !OWN_FACT_SOURCES.has(src)) continue
        const doc: any = docById.get(id)
        if (!doc) continue
        const st = String(doc.status || '').toUpperCase()
        if (st === 'VOIDED' || st === 'DELETED') continue
        if (duplicateDocumentsOf(doc, documentIndex).length === 0) continue
        const qs = queueStatusById.get(id)
        if (qs && qs !== 'open') continue // a person's decision stands
        const factJobId = factJobById.get(id) ?? null
        const row = buildQueueRow(doc as BillInput, {
          outcome: 'queue',
          suggestedJobId: factJobId,
          suggestedJobNumber: factJobId ? jobNumberById.get(factJobId) ?? null : null,
          suggestionConfidence: 'low',
          suggestionReason: 'duplicate_document',
        }, DEFAULT_ORG_ID)
        const write = qs === 'open'
          ? sb.from('materials_reconciliation_queue').update(row).eq('xero_invoice_id', id).eq('status', 'open').select('id')
          : sb.from('materials_reconciliation_queue').upsert(row, { onConflict: 'xero_invoice_id', ignoreDuplicates: true }).select('id')
        const { data: written, error: qErr } = await write
        if (qErr || !Array.isArray(written) || written.length === 0) {
          if (qErr) console.error(`[materials] duplicate hold failed ${id}:`, qErr.message)
          continue
        }
        // Only after the hold is saved: the fact goes, filtered by its own source.
        const { data: gone, error: dErr } = await sb.from('job_materials_facts').delete()
          .eq('xero_invoice_id', id).eq('automation_source', src).select('id')
        const counts = result as Record<string, unknown>
        if (dErr || !Array.isArray(gone)) {
          // Held row saved, fact still there: reported, and retried next run.
          console.error(`[materials] duplicate fact removal failed ${id}:`, dErr?.message)
          counts.duplicate_fact_removal_failed = Number(counts.duplicate_fact_removal_failed || 0) + 1
          continue
        }
        if (gone.length === 0) continue // removed or changed meanwhile: nothing claimed
        result.cleaned++
        counts.duplicate_facts_held = Number(counts.duplicate_facts_held || 0) + 1
      }
    }

    // JP-12: an installer bill a machine placed before JP-12 is held for a
    // person in Bills to place (installer_confirm), so its job can be
    // confirmed. Adds or re-opens queue rows only. Before the pre-match, which
    // never places a held row.
    if (!opts.capped) {
      const { data: holds, error: hErr } = await sb.rpc('materials_recon_installer_holds')
      if (hErr) console.error('[materials] installer holds failed:', hErr.message)
      else (result as Record<string, unknown>).installer_holds = holds
    }

    // Bill pre-match (JP-06): after the queue upsert, close bills voided or
    // deleted in Xero, propose a job (or not job related) for each open bill,
    // and place the confident ones. Isolated: it can never fail the ingest.
    let prematch: unknown
    try {
      // A capped manual run (?limit=N) is a test of the ingest only: it never
      // starts the organisation-wide pre-match and its placements.
      prematch = opts.capped
        ? { ran: false, reason: 'capped_manual_run' }
        : opts.prematch === false
        ? { ran: false, reason: 'own_schedule' }
        : await runBillPrematch(sb, { orgId: DEFAULT_ORG_ID })
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      prematch = { ran: false, reason: 'error', error: (e as Error).message }
      console.error('[materials] bill pre-match failed:', (e as Error).message)
    }
    ;(result as Record<string, unknown>).prematch = prematch

    await sb.from('webhook_log').insert({
      org_id: DEFAULT_ORG_ID,
      source: 'xero',
      event_type: 'ingest_materials',
      payload: { window_days: windowDays, ...result },
      status: 'processed',
    }).then(() => undefined, () => undefined)

    console.log(`[materials] ingest: ${JSON.stringify(result)}`)
    return { success: true, ...result }
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    console.error('[materials] ingest failed:', (e as Error).message)
    return { success: false, error: (e as Error).message, ...result }
  }
}

export const _ingestMaterialsActualsForTest = ingestMaterialsActuals

// The scheduled bill pre-match (JP-06) on its own: a share of the open bills each run, new bills
// first, the turn moving every 15 minutes. Logged like the ingest so a stopped run shows.
async function scheduledBillPrematch(sb: any) {
  let prematch: unknown
  try {
    prematch = await runBillPrematch(sb, {
      orgId: DEFAULT_ORG_ID,
      maxRows: PREMATCH_ROWS_PER_RUN,
      turn: Math.floor(Date.now() / 900_000),
    })
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    prematch = { ran: false, reason: 'error', error: (e as Error).message }
    console.error('[materials] bill pre-match failed:', (e as Error).message)
  }
  const creditsOn = await readSwitch(sb, SUPPLIER_CREDIT_DRAFTS_FLAG)
  const supplierCredits = await proposeSupplierCredits(sb, DEFAULT_ORG_ID, {
    limit: SUPPLIER_CREDIT_DEFAULT_LIMIT,
  })
  const payload = creditsOn ? { prematch, supplier_credits: supplierCredits } : { prematch }
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'bill_prematch',
    payload,
    status: 'processed',
  }).then(() => undefined, () => undefined)
  console.log(`[materials] bill pre-match: ${JSON.stringify(payload)}`)
  return creditsOn
    ? { success: true, prematch, supplier_credits: supplierCredits }
    : { success: true, prematch }
}

export const _scheduledBillPrematchForTest = scheduledBillPrematch


// ════════════════════════════════════════════════════════════
// BACKFILL INVOICES — one-time full fetch (no If-Modified-Since)
//
// Pulls ALL ACCREC + ACCPAY invoices from Xero, paginating through
// every page. Use ?year=2025 to filter by calendar year if the full
// fetch times out. Upserts via the existing unique constraint on
// (org_id, xero_invoice_id) so it's safe to run multiple times.
// ════════════════════════════════════════════════════════════

async function backfillInvoices(sb: any, searchParams: URLSearchParams) {
  const { accessToken, tenantId } = await getToken(sb)
  const year = searchParams.get('year')

  let totalSynced = 0
  let totalPages = 0
  const syncBoth = ['ACCREC', 'ACCPAY']

  for (const invoiceType of syncBoth) {
    let page = 1
    let hasMore = true

    // Fetch each status separately — Xero excludes PAID by default and
    // the Statuses query param has URL-encoding issues with commas.
    // Using the where clause is more reliable.
    const statusesToSync = ['AUTHORISED', 'PAID', 'DRAFT', 'SUBMITTED']

    for (const invStatus of statusesToSync) {
    let page = 1
    let hasMore = true

    while (hasMore) {
      let where = `Type=="${invoiceType}" AND Status=="${invStatus}"`
      if (year) {
        const y = parseInt(year, 10)
        where += ` AND Date >= DateTime(${y},1,1) AND Date < DateTime(${y + 1},1,1)`
      }

      const params: Record<string, string> = {
        page: String(page),
        where,
      }

      // No If-Modified-Since header — we want everything
      const data = await xeroGet('/Invoices', accessToken, tenantId, params)
      const invoices = data.Invoices || []

      if (invoices.length === 0) {
        hasMore = false
        break
      }

      // Upsert each invoice — preserve existing job linkage
      for (const inv of invoices) {
        let existingJobId: string | null = null
        let existingJobContactId: string | null = null
        const { data: existingRec } = await sb.from('xero_invoices')
          .select('job_id, job_contact_id')
          .eq('org_id', DEFAULT_ORG_ID)
          .eq('xero_invoice_id', inv.InvoiceID)
          .maybeSingle()
        if (existingRec) {
          existingJobId = existingRec.job_id
          existingJobContactId = existingRec.job_contact_id
        }

        const record: any = {
          org_id: DEFAULT_ORG_ID,
          xero_invoice_id: inv.InvoiceID,
          xero_contact_id: inv.Contact?.ContactID || null,
          contact_name: inv.Contact?.Name || null,
          invoice_number: inv.InvoiceNumber || null,
          invoice_type: inv.Type,
          status: inv.Status,
          reference: inv.Reference || null,
          currency_code: inv.CurrencyCode || 'AUD',
          sub_total: inv.SubTotal || 0,
          total_tax: inv.TotalTax || 0,
          total: inv.Total || 0,
          amount_due: inv.AmountDue || 0,
          amount_paid: inv.AmountPaid || 0,
          invoice_date: inv.DateString || null,
          due_date: inv.DueDateString || null,
          fully_paid_on: parseXeroDate(inv.FullyPaidOnDate) || null,
          line_items: inv.LineItems || [],
          raw_json: inv,
          updated_at: parseXeroDate(inv.UpdatedDateUTC) || new Date().toISOString(),
          synced_at: new Date().toISOString(),
        }

        if (existingJobId) record.job_id = existingJobId
        if (existingJobContactId) record.job_contact_id = existingJobContactId

        const { error } = await sb.from('xero_invoices').upsert(record, {
          onConflict: 'org_id,xero_invoice_id',
        })

        if (error) {
          console.error(`Backfill: failed to upsert invoice ${inv.InvoiceNumber}:`, error.message)
        } else {
          totalSynced++
        }
      }

      totalPages++
      hasMore = invoices.length === 100
      page++
    }
    } // end statusesToSync loop
  }

  // Log the backfill
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'backfill_invoices',
    payload: { synced: totalSynced, pages: totalPages, year: year || 'all' },
    status: 'processed',
  })

  return { success: true, synced: totalSynced, pages: totalPages, year: year || 'all' }
}


// ════════════════════════════════════════════════════════════
// SYNC REPORTS — P&L + Aged Receivables
// ════════════════════════════════════════════════════════════

async function syncReports(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)
  const now = new Date()
  const results: Record<string, boolean> = {}

  // ── Profit & Loss (current month) ──
  try {
    const fromDate = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0]
    const toDate = now.toISOString().split('T')[0]

    const plData = await xeroGet('/Reports/ProfitAndLoss', accessToken, tenantId, {
      fromDate,
      toDate,
      standardLayout: 'true',
    })

    await sb.from('xero_reports').upsert({
      org_id: DEFAULT_ORG_ID,
      report_type: 'profit_and_loss',
      report_date: toDate,
      period_start: fromDate,
      period_end: toDate,
      report_json: plData,
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,report_type,report_date' })

    results.profit_and_loss = true
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    console.error('P&L sync failed:', e.message)
    results.profit_and_loss = false
  }

  // ── P&L (previous month for comparison) ──
  try {
    const prevFrom = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().split('T')[0]
    const prevTo = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().split('T')[0]

    const plPrev = await xeroGet('/Reports/ProfitAndLoss', accessToken, tenantId, {
      fromDate: prevFrom,
      toDate: prevTo,
      standardLayout: 'true',
    })

    await sb.from('xero_reports').upsert({
      org_id: DEFAULT_ORG_ID,
      report_type: 'profit_and_loss',
      report_date: prevTo,
      period_start: prevFrom,
      period_end: prevTo,
      report_json: plPrev,
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,report_type,report_date' })

    results.profit_and_loss_prev = true
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    console.error('Previous P&L sync failed:', e.message)
    results.profit_and_loss_prev = false
  }

  // ── P&L (YTD) ──
  try {
    const ytdFrom = `${now.getFullYear()}-01-01`
    const ytdTo = now.toISOString().split('T')[0]

    const plYtd = await xeroGet('/Reports/ProfitAndLoss', accessToken, tenantId, {
      fromDate: ytdFrom,
      toDate: ytdTo,
      standardLayout: 'true',
    })

    await sb.from('xero_reports').upsert({
      org_id: DEFAULT_ORG_ID,
      report_type: 'profit_and_loss_ytd',
      report_date: ytdTo,
      period_start: ytdFrom,
      period_end: ytdTo,
      report_json: plYtd,
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,report_type,report_date' })

    results.profit_and_loss_ytd = true
  } catch (e: any) {
    if (e instanceof XeroCooldownError) throw e
    console.error('YTD P&L sync failed:', e.message)
    results.profit_and_loss_ytd = false
  }

  // ── Aged Receivables (calculated from synced invoices) ──
  try {
    // Pull all ACCREC invoices with outstanding amounts
    const { data: outstanding } = await sb
      .from('xero_invoices')
      .select('contact_name, xero_contact_id, invoice_number, total, amount_due, due_date, invoice_date, status')
      .eq('org_id', DEFAULT_ORG_ID)
      .eq('invoice_type', 'ACCREC')
      .gt('amount_due', 0)
      .in('status', ['AUTHORISED', 'SENT'])

    const today = now.getTime()
    const DAY_MS = 86400000

    // Build per-contact aged buckets
    const contactMap: Record<string, {
      contact_name: string, xero_contact_id: string,
      current: number, days_1_30: number, days_31_60: number, days_61_90: number, days_90_plus: number,
      total: number, invoices: any[]
    }> = {}

    for (const inv of (outstanding || [])) {
      const dueDate = inv.due_date ? new Date(inv.due_date).getTime() : today
      const daysOverdue = Math.max(0, Math.floor((today - dueDate) / DAY_MS))
      const key = inv.xero_contact_id || inv.contact_name || 'Unknown'

      if (!contactMap[key]) {
        contactMap[key] = {
          contact_name: inv.contact_name || 'Unknown',
          xero_contact_id: inv.xero_contact_id || '',
          current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_90_plus: 0,
          total: 0, invoices: [],
        }
      }
      const c = contactMap[key]
      const amt = Number(inv.amount_due) || 0

      if (daysOverdue <= 0) c.current += amt
      else if (daysOverdue <= 30) c.days_1_30 += amt
      else if (daysOverdue <= 60) c.days_31_60 += amt
      else if (daysOverdue <= 90) c.days_61_90 += amt
      else c.days_90_plus += amt

      c.total += amt
      c.invoices.push({
        invoice_number: inv.invoice_number,
        amount_due: amt,
        due_date: inv.due_date,
        days_overdue: daysOverdue,
      })
    }

    // Summary totals
    const contacts = Object.values(contactMap).sort((a, b) => b.total - a.total)
    const totals = contacts.reduce((t, c) => ({
      current: t.current + c.current,
      days_1_30: t.days_1_30 + c.days_1_30,
      days_31_60: t.days_31_60 + c.days_31_60,
      days_61_90: t.days_61_90 + c.days_61_90,
      days_90_plus: t.days_90_plus + c.days_90_plus,
      total: t.total + c.total,
    }), { current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_90_plus: 0, total: 0 })

    const arReport = { contacts, totals, generated_at: now.toISOString() }

    await sb.from('xero_reports').upsert({
      org_id: DEFAULT_ORG_ID,
      report_type: 'aged_receivables',
      report_date: now.toISOString().split('T')[0],
      period_start: now.toISOString().split('T')[0],
      period_end: now.toISOString().split('T')[0],
      report_json: arReport,
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,report_type,report_date' })

    results.aged_receivables = true
  } catch (e: any) {
    console.error('Aged Receivables sync failed:', e.message)
    results.aged_receivables = false
  }

  // Log
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'sync_reports',
    payload: results,
    status: 'processed',
  })

  return { success: true, results }
}


// ════════════════════════════════════════════════════════════
// SYNC PROJECTS — Pull all Xero Projects with per-job P&L
//
// Xero Projects contain revenue + expenses per project.
// Project names follow "SWF-26764 Address" (older: "SW1234 Address").
// Matched to internal jobs by the job number in the name when it resolves to
// exactly one job, else via xero_contact_id → contact_matches
// (project_job_link.ts). Writes xero_projects only.
// ════════════════════════════════════════════════════════════

async function syncProjects(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)

  // Fetch all projects (paginate — max 50 per page)
  let allProjects: any[] = []
  let page = 1
  while (true) {
    const data = await xeroProjectsGet('/projects', accessToken, tenantId, {
      pageSize: '50',
      page: String(page),
    })
    const items = data.items || []
    allProjects = allProjects.concat(items)
    if (items.length < 50) break
    page++
    if (page > 50) break // Safety: 2500 projects max
  }

  console.log(`Fetched ${allProjects.length} Xero projects`)

  // Get existing contact_matches for job linking (xero_contact_id → job_id)
  const { data: contactMatches } = await sb
    .from('contact_matches')
    .select('xero_contact_id, job_id')
    .eq('org_id', DEFAULT_ORG_ID)
    .not('xero_contact_id', 'is', null)
    .not('job_id', 'is', null)

  // Build lookup: xero_contact_id → job_id
  const contactToJob = new Map<string, string>()
  for (const cm of (contactMatches || [])) {
    if (cm.xero_contact_id && cm.job_id) {
      contactToJob.set(cm.xero_contact_id, cm.job_id)
    }
  }

  // Job numbers named by the projects, resolved to job ids. A number that
  // matches more than one job stays ambiguous and never links by name. A
  // failed read throws: syncing on would rewrite every name-linked project
  // back to its contact match.
  const nameTokens = [...new Set(
    allProjects.map((p: any) => projectNameJobNumber(p.name)).filter((t: string | null): t is string => !!t),
  )]
  const jobIdsByNumber = new Map<string, string[]>()
  for (let i = 0; i < nameTokens.length; i += 100) {
    const chunk = nameTokens.slice(i, i + 100)
    const { data: jobRows, error: jobErr } = await sb
      .from('jobs')
      .select('id, job_number')
      .eq('org_id', DEFAULT_ORG_ID)
      .in('job_number', chunk)
    if (jobErr) throw new Error(`syncProjects: job number lookup failed: ${jobErr.message}`)
    for (const row of (jobRows || [])) {
      const ids = jobIdsByNumber.get(row.job_number) ?? []
      ids.push(row.id)
      jobIdsByNumber.set(row.job_number, ids)
    }
  }

  // Extract SW job number from project name (e.g. "SW1334 15 Cloudberry Crescent")
  const extractJobNumber = (name: string): string | null => {
    const match = name.match(/^(SW\d{3,5})/i)
    return match ? match[1].toUpperCase() : null
  }

  let upserted = 0
  let matched = 0
  let matchedByName = 0

  for (const proj of allProjects) {
    const val = (field: any) => field?.value ?? 0

    const jobNumber = extractJobNumber(proj.name || '')
    const { jobId, method: linkMethod } = resolveProjectJobId({
      name: proj.name,
      contactId: proj.contactId,
      jobIdsByNumber,
      contactToJob,
    })

    const record = {
      org_id: DEFAULT_ORG_ID,
      xero_project_id: proj.projectId,
      xero_contact_id: proj.contactId || null,
      project_name: proj.name || '',
      status: proj.status || 'INPROGRESS',
      total_invoiced: val(proj.totalInvoiced),
      total_expenses: val(proj.totalExpenseAmount),
      total_to_be_invoiced: val(proj.totalToBeInvoiced),
      deposit: val(proj.deposit),
      credit_note_amount: val(proj.creditNoteAmount),
      project_amount_invoiced: val(proj.projectAmountInvoiced),
      task_amount_invoiced: val(proj.taskAmountInvoiced),
      expense_amount_invoiced: val(proj.expenseAmountInvoiced),
      expense_amount_to_be_invoiced: val(proj.expenseAmountToBeInvoiced),
      job_id: jobId || null,
      job_number: jobNumber,
      synced_at: new Date().toISOString(),
    }

    const { error } = await sb.from('xero_projects').upsert(record, {
      onConflict: 'org_id,xero_project_id',
    })

    if (error) {
      console.error(`Failed to upsert project ${proj.name}:`, error.message)
    } else {
      upserted++
      if (jobId) matched++
      if (linkMethod === 'project_name_job_number') matchedByName++
    }
  }

  // Log
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'sync_projects',
    payload: { total: allProjects.length, upserted, matched_to_jobs: matched, matched_by_name: matchedByName },
    status: 'processed',
  })

  return {
    success: true,
    total_projects: allProjects.length,
    upserted,
    matched_to_jobs: matched,
    matched_by_name: matchedByName,
    in_progress: allProjects.filter((p: any) => p.status === 'INPROGRESS').length,
    closed: allProjects.filter((p: any) => p.status === 'CLOSED').length,
  }
}


// ════════════════════════════════════════════════════════════
// SYNC TRACKING P&L — P&L broken down by Business Unit
//
// Uses the "Business Unit" tracking category to get revenue/costs
// per service type (Fencing, Patios, Reno, Insurance, Roofing).
// Fetches monthly P&L for last 12 months.
// ════════════════════════════════════════════════════════════

export async function syncTrackingPL(sb: any, readXero = xeroGet, clock = () => new Date()) {
  const { accessToken, tenantId } = await getToken(sb)
  const now = clock()
  const results: any[] = []

  let storeAccounts = false
  if (!divisionSyncOfficeHours(now)) {
    try {
      const { data, error } = await sb.from('feature_flags').select('enabled')
        .eq('flag_name', 'division_tieout_v1').maybeSingle()
      if (error) throw error
      storeAccounts = data?.enabled === true
    } catch {
      console.error('[xero-sync] division_tieout_switch_unreadable')
    }
  }
  let accountRows = 0
  let accountMonths = 0
  // One run at a time stores division months (pl_by_division.ts). Asked only
  // when the switch would store: with it off nothing here runs.
  let leaseRunId: string | null = null
  let leaseHeld = false
  if (storeAccounts) {
    leaseRunId = crypto.randomUUID()
    const claim = await claimDivisionLease(sb, leaseRunId, now)
    leaseHeld = claim === 'claimed'
    if (claim === 'held') console.error('[xero-sync] division_accounts_lease_held')
    if (claim === 'failed') console.error('[xero-sync] division_accounts_lease_unwritable')
  }

  let optionsSynced: number | null = null
  try {
    const cats = await readXero('/TrackingCategories', accessToken, tenantId, { includeArchived: 'true' })
    const rows = trackingOptionRows(cats, DEFAULT_ORG_ID, TRACKING_CATEGORY_ID, now.toISOString())
    if (rows.length > 0) {
      const { error } = await sb.from('xero_tracking_options').upsert(rows, { onConflict: 'org_id,option_id' })
      if (error) throw error
    }
    optionsSynced = rows.length
  } catch (error) {
    console.error('[xero-sync] tracking options not stored', error)
  }

  try {
    // Fetch P&L by tracking category for last 12 months (one month at a time)
    for (let i = 0; i < 12; i++) {
      const monthStart = new Date(now.getFullYear(), now.getMonth() - i, 1)
      const monthEnd = new Date(now.getFullYear(), now.getMonth() - i + 1, 0)
      const fromDate = monthStart.toISOString().split('T')[0]
      const toDate = monthEnd.toISOString().split('T')[0]

      try {
        const plData = await readXero('/Reports/ProfitAndLoss', accessToken, tenantId, {
          fromDate,
          toDate,
          trackingCategoryID: TRACKING_CATEGORY_ID,
          standardLayout: 'true',
        })

        // Parse the report to extract per-unit figures
        const report = plData?.Reports?.[0]
        if (!report) continue

        // Get column headers (tracking category options)
        const headerRow = report.Rows?.find((r: any) => r.RowType === 'Header')
        const columns = (headerRow?.Cells || []).map((c: any) => c.Value).filter((v: string) => v)

        // Parse income and cost sections
        const parsed: Record<string, { revenue: number; costs: number; gross_profit: number }> = {}
        for (const col of columns) {
          parsed[col] = { revenue: 0, costs: 0, gross_profit: 0 }
        }

        for (const section of (report.Rows || [])) {
          if (section.Title === 'Income' || section.Title === 'Less Cost of Sales') {
            for (const row of (section.Rows || [])) {
              if (row.RowType === 'SummaryRow') {
                // Summary row has totals
                const cells = row.Cells || []
                const label = cells[0]?.Value || ''
                if (label.includes('Total Income') || label.includes('Total Cost')) {
                  for (let c = 1; c < cells.length && c - 1 < columns.length; c++) {
                    const val = parseFloat(cells[c]?.Value || '0')
                    const unit = columns[c - 1]
                    if (!parsed[unit]) continue
                    if (label.includes('Income')) parsed[unit].revenue = val
                    else parsed[unit].costs = val
                  }
                }
              }
            }
          }
          // Gross Profit row
          if (section.RowType === 'Section' && !section.Title) {
            for (const row of (section.Rows || [])) {
              const label = row.Cells?.[0]?.Value || ''
              if (label === 'Gross Profit') {
                for (let c = 1; c < (row.Cells?.length || 0) && c - 1 < columns.length; c++) {
                  const val = parseFloat(row.Cells[c]?.Value || '0')
                  const unit = columns[c - 1]
                  if (parsed[unit]) parsed[unit].gross_profit = val
                }
              }
            }
          }
        }

        // Store as a report
        const totals = await sb.from('xero_reports').upsert({
          org_id: DEFAULT_ORG_ID,
          report_type: 'pl_by_tracking',
          report_date: toDate,
          period_start: fromDate,
          period_end: toDate,
          report_json: { columns, data: parsed, raw: plData },
          synced_at: new Date().toISOString(),
        }, { onConflict: 'org_id,report_type,report_date' })

        if (storeAccounts && leaseHeld && !divisionSyncOfficeHours(clock())) {
          try {
            if (totals.error) throw totals.error
            if (!(await renewDivisionLease(sb, leaseRunId!, clock()))) {
              leaseHeld = false
              console.error('[xero-sync] division_accounts_lease_lost')
              throw new Error('division_accounts_lease_lost')
            }
            accountRows += await storeDivisionMonth(sb, report, DEFAULT_ORG_ID, fromDate, now.toISOString())
            accountMonths++
          } catch {
            console.error('[xero-sync] division_account_month_not_stored', fromDate)
          }
        }

        results.push({ month: fromDate, columns: Object.keys(parsed), status: 'ok' })
      } catch (e: any) {
        if (e instanceof XeroCooldownError) throw e
        console.error(`Tracking P&L sync failed for ${fromDate}:`, e.message)
        results.push({ month: fromDate, status: 'error', error: e.message })
      }
    }
  } finally {
    if (leaseRunId) await releaseDivisionLease(sb, leaseRunId, clock())
  }

  // P3-01.10: drafts Xero now shows approved, from our own copy only. Its own
  // try/catch: a failure here never fails the tracking P&L sync.
  let draftsChecked: unknown
  try {
    draftsChecked = await checkDraftsApproved(sb, DEFAULT_ORG_ID, now.toISOString())
  } catch (e: any) {
    console.error('[xero-sync] draft approval check failed', e?.name || 'error')
    draftsChecked = { ok: false, error: 'draft_check_threw' }
  }

  // Log
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'sync_tracking_pl',
    payload: { months_synced: results.filter(r => r.status === 'ok').length, results },
    status: 'processed',
  })

  return {
    success: true,
    months_synced: results.filter(r => r.status === 'ok').length,
    options_synced: optionsSynced,
    ...(storeAccounts ? { account_rows: accountMonths === 12 ? accountRows : null } : {}),
    months_failed: results.filter(r => r.status === 'error').length,
    results,
    drafts_checked: draftsChecked,
  }
}


// ════════════════════════════════════════════════════════════
// MATCH CONTACTS — link GHL contacts to Xero contacts by email
// Enhanced: normalized names, surname+initial matching, unmatched logging
// ════════════════════════════════════════════════════════════

async function matchContacts(sb: any) {
  // Find unmatched contact_matches (no xero_contact_id yet)
  const { data: unmatched, error: fetchErr } = await sb
    .from('contact_matches')
    .select('id, email, client_name, phone, job_id')
    .eq('org_id', DEFAULT_ORG_ID)
    .is('xero_contact_id', null)

  if (fetchErr) throw fetchErr
  if (!unmatched || unmatched.length === 0) {
    return { success: true, matched: 0, message: 'No unmatched contacts' }
  }

  // Fetch ALL Xero contacts (more efficient than per-contact lookups)
  const { accessToken, tenantId } = await getToken(sb)
  const allXeroContacts: any[] = []
  let page = 1

  while (true) {
    const result = await xeroGet('/Contacts', accessToken, tenantId, { page: String(page) })
    const contacts = result.Contacts || []
    for (const c of contacts) allXeroContacts.push(c)
    if (contacts.length < 100) break
    page++
    if (page > 20) break  // Safety limit: 2000 contacts max
  }

  // Strip titles, lowercase, trim — "Mrs. Jane Smith" → "jane smith"
  const normName = (s: string) => {
    return s
      .replace(/^(mr\.?|mrs\.?|ms\.?|dr\.?|miss)\s+/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  // Build lookup maps (plain objects instead of Map for Deno compat)
  const xeroByEmail: Record<string, any> = {}
  const xeroByNormName: Record<string, any> = {}
  const xeroByLastFirst: Record<string, any> = {}  // "smith|jane" → contact
  const xeroByPhone: Record<string, any> = {}      // normalised phone → contact

  // Normalise AU phone numbers: strip spaces/dashes/parens, convert +614→04
  const normPhone = (p: string) => {
    let n = p.replace(/[\s\-()]+/g, '')
    if (n.startsWith('+61')) n = '0' + n.slice(3)
    if (n.startsWith('61') && n.length === 11) n = '0' + n.slice(2)
    return n
  }

  for (const xc of allXeroContacts) {
    if (xc.EmailAddress) {
      const key = xc.EmailAddress.toLowerCase()
      if (!xeroByEmail[key]) xeroByEmail[key] = xc
    }
    // Index by phone number (check all phone types)
    for (const ph of (xc.Phones || [])) {
      if (ph.PhoneNumber) {
        const norm = normPhone(ph.PhoneNumber)
        if (norm.length >= 8 && !xeroByPhone[norm]) xeroByPhone[norm] = xc
      }
    }
    if (xc.Name) {
      const norm = normName(xc.Name)
      if (!xeroByNormName[norm]) xeroByNormName[norm] = xc

      // Index by surname + first name for person names
      const parts = norm.split(' ').filter(Boolean)
      if (parts.length >= 2) {
        const last = parts[parts.length - 1]
        const first = parts[0]
        if (last.length >= 3) {
          const key = last + '|' + first
          if (!xeroByLastFirst[key]) xeroByLastFirst[key] = xc
        }
      }
    }
  }

  // Match unmatched contacts: email → phone → normalized name → surname+initial
  let matchCount = 0
  const unmatchedLog: string[] = []
  const sesLinkRefusals: SealedSesMoneyRefusal[] = []

  for (const contact of unmatched) {
    let xeroMatch = null
    let method = ''

    // Pass 1: Email match (most reliable)
    if (contact.email) {
      xeroMatch = xeroByEmail[contact.email.toLowerCase()] || null
      if (xeroMatch) method = 'email'
    }

    // Pass 1.5: Phone match (reliable — unique identifier)
    if (!xeroMatch && contact.phone) {
      const norm = normPhone(contact.phone)
      if (norm.length >= 8) {
        xeroMatch = xeroByPhone[norm] || null
        if (xeroMatch) method = 'phone'
      }
    }

    // Pass 2: Normalized name match
    if (!xeroMatch && contact.client_name) {
      const norm = normName(contact.client_name)
      xeroMatch = xeroByNormName[norm] || null
      if (xeroMatch) method = 'normalized_name'
    }

    // Pass 3: Surname + first name/initial match
    if (!xeroMatch && contact.client_name) {
      const norm = normName(contact.client_name)
      const parts = norm.split(' ').filter(Boolean)
      if (parts.length >= 2) {
        const last = parts[parts.length - 1]
        const first = parts[0]
        if (last.length >= 3) {
          // Try exact surname + first name
          xeroMatch = xeroByLastFirst[last + '|' + first] || null
          if (xeroMatch) method = 'surname_firstname'

          // Try first initial — only if single match for that surname
          if (!xeroMatch) {
            const prefix = last + '|'
            const surnameKeys = Object.keys(xeroByLastFirst).filter(k => k.startsWith(prefix))
            if (surnameKeys.length === 1) {
              const candidateFirst = surnameKeys[0].split('|')[1]
              if (candidateFirst && first && candidateFirst[0] === first[0]) {
                xeroMatch = xeroByLastFirst[surnameKeys[0]]
                method = 'surname_initial'
              }
            }
          }
        }
      }
    }

    if (xeroMatch) {
      await sb
        .from('contact_matches')
        .update({
          xero_contact_id: xeroMatch.ContactID,
          matched_at: new Date().toISOString(),
        })
        .eq('id', contact.id)

      // Link invoices from this Xero contact to the job
      if (contact.job_id) {
        sesLinkRefusals.push(...await linkContactInvoicesToJob(
          sb,
          xeroMatch.ContactID,
          contact.job_id,
          'xero-sync/contact match',
        ))
      }

      matchCount++
    } else {
      unmatchedLog.push((contact.client_name || '?') + ' (' + (contact.email || 'no email') + ')')
    }
  }

  // Write unmatched contacts to webhook_log for visibility
  if (unmatchedLog.length > 0) {
    try {
      await sb.from('webhook_log').insert({
        org_id: DEFAULT_ORG_ID,
        source: 'xero',
        event_type: 'unmatched_contacts',
        payload: { count: unmatchedLog.length, contacts: unmatchedLog.slice(0, 100) },
        status: 'processed',
      })
    } catch (_) { /* non-critical */ }
  }

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'match_contacts',
    payload: {
      total_unmatched: unmatched.length,
      matched: matchCount,
      still_unmatched: unmatchedLog.length,
      xero_contacts_fetched: allXeroContacts.length,
      ses_link_refusals: sesLinkRefusals,
    },
    status: 'processed',
  })

  return {
    success: true,
    matched: matchCount,
    total_checked: unmatched.length,
    still_unmatched: unmatchedLog.length,
    xero_contacts: allXeroContacts.length,
    refused: sesLinkRefusals.length,
    refusals: sesLinkRefusals,
  }
}


// ════════════════════════════════════════════════════════════
// BACKFILL CONTACTS — One-time: create contact_matches from existing jobs
// ════════════════════════════════════════════════════════════

async function backfillContacts(sb: any) {
  // Get all jobs that have email or phone (skip test/junk entries)
  const { data: jobs, error: jobErr } = await sb
    .from('jobs')
    .select('id, client_name, client_email, client_phone, ghl_opportunity_id, created_at')
    .eq('org_id', DEFAULT_ORG_ID)
    .not('status', 'eq', 'cancelled')  // Skip cancelled jobs

  if (jobErr) throw jobErr
  if (!jobs || jobs.length === 0) {
    return { success: true, created: 0, message: 'No jobs to backfill' }
  }

  // Get existing contact_matches job_ids to avoid duplicates
  const { data: existing } = await sb
    .from('contact_matches')
    .select('job_id')
    .eq('org_id', DEFAULT_ORG_ID)

  const existingJobIds = new Set((existing || []).map((e: any) => e.job_id))

  // Build contact_matches rows for jobs not already matched
  const rows = []
  for (const job of jobs) {
    if (existingJobIds.has(job.id)) continue
    if (!job.client_email && !job.client_phone && !job.client_name) continue

    // Skip junk entries (phone numbers as names, "test", etc.)
    const name = (job.client_name || '').trim()
    if (name.length < 3) continue
    if (/^[\d\s()+\-]+$/.test(name)) continue  // Phone number as name
    if (/^test/i.test(name)) continue

    rows.push({
      org_id: DEFAULT_ORG_ID,
      ghl_contact_id: job.ghl_opportunity_id || null,
      job_id: job.id,
      email: job.client_email || null,
      phone: job.client_phone || null,
      client_name: name,
      lead_source: 'unknown',  // Can't determine retroactively
    })
  }

  if (rows.length === 0) {
    return { success: true, created: 0, message: 'No eligible jobs to backfill' }
  }

  // Insert in batches of 100
  let created = 0
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100)
    const { error: insertErr } = await sb.from('contact_matches').insert(batch)
    if (insertErr) {
      console.error(`Batch insert error at offset ${i}:`, insertErr.message)
    } else {
      created += batch.length
    }
  }

  // Don't auto-run matchContacts here — it hits Xero API per contact
  // and can blow compute limits. Call match_contacts separately after.

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'backfill_contacts',
    payload: {
      total_jobs: jobs.length,
      eligible: rows.length,
      created,
    },
    status: 'processed',
  })

  return {
    success: true,
    total_jobs: jobs.length,
    eligible: rows.length,
    created,
    message: 'Run match_contacts separately to link to Xero',
  }
}


// ════════════════════════════════════════════════════════════
// SYNC PURCHASE ORDERS — Pull POs from Xero, upsert to purchase_orders table
// ════════════════════════════════════════════════════════════

async function syncPurchaseOrders(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)

  // Get last sync time for incremental fetch
  const { data: lastPO } = await sb
    .from('purchase_orders')
    .select('synced_at')
    .eq('org_id', DEFAULT_ORG_ID)
    .not('xero_po_id', 'is', null)
    .order('synced_at', { ascending: false })
    .limit(1)
    .single()

  const headers: Record<string, string> = {}
  if (lastPO?.synced_at) {
    headers['If-Modified-Since'] = new Date(lastPO.synced_at).toUTCString()
  }

  const result = await xeroGet('/PurchaseOrders', accessToken, tenantId, {
    Statuses: 'DRAFT,SUBMITTED,AUTHORISED,BILLED',
  }, headers)

  const purchaseOrders = result?.PurchaseOrders || []
  let upserted = 0

  for (const po of purchaseOrders) {
    // Map Xero status to our status
    const statusMap: Record<string, string> = {
      'DRAFT': 'draft',
      'SUBMITTED': 'submitted',
      'AUTHORISED': 'authorised',
      'BILLED': 'billed',
      'DELETED': 'deleted',
    }
    const status = statusMap[po.Status] || 'draft'

    // Build line items
    const lineItems = (po.LineItems || []).map((li: any) => ({
      description: li.Description || '',
      quantity: li.Quantity || 0,
      unit_price: li.UnitAmount || 0,
      account_code: li.AccountCode || '',
      tax_amount: li.TaxAmount || 0,
      line_amount: li.LineAmount || 0,
    }))

    // Try to match to a job via Reference field (SW number pattern)
    let jobId = null
    const ref = po.Reference || po.PurchaseOrderNumber || ''
    const swMatch = ref.match(/SW\d+/i)
    if (swMatch) {
      const { data: matchedJobs } = await sb
        .from('xero_projects')
        .select('job_id')
        .ilike('project_name', `%${swMatch[0]}%`)
        .limit(1)
        .single()
      if (matchedJobs) jobId = matchedJobs.job_id
    }

    const deliveryDate = po.DeliveryDate
      ? new Date(po.DeliveryDate.match(/\/Date\((\d+)/)?.[1] ? parseInt(po.DeliveryDate.match(/\/Date\((\d+)/)[1]) : po.DeliveryDate).toISOString().slice(0, 10)
      : null

    const { error } = await sb.from('purchase_orders').upsert({
      org_id: DEFAULT_ORG_ID,
      xero_po_id: po.PurchaseOrderID,
      po_number: po.PurchaseOrderNumber || `XPO-${po.PurchaseOrderID.slice(0, 8)}`,
      supplier_name: po.Contact?.Name || 'Unknown',
      xero_contact_id: po.Contact?.ContactID || null,
      status,
      line_items: lineItems,
      subtotal: po.SubTotal || 0,
      tax: po.TotalTax || 0,
      total: po.Total || 0,
      delivery_date: deliveryDate,
      reference: po.Reference || null,
      job_id: jobId,
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,xero_po_id', ignoreDuplicates: false })

    if (!error) upserted++
  }

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'sync_purchase_orders',
    payload: { total: purchaseOrders.length, upserted },
    status: 'processed',
  })

  return { success: true, total: purchaseOrders.length, upserted }
}


// ════════════════════════════════════════════════════════════
// SYNC SUPPLIERS — Pull supplier contacts from Xero
// ════════════════════════════════════════════════════════════

async function syncSuppliers(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)

  const result = await xeroGet('/Contacts', accessToken, tenantId, {
    where: 'IsSupplier==true',
    includeArchived: 'false',
  })

  const contacts = result?.Contacts || []
  let upserted = 0

  for (const c of contacts) {
    const phone = c.Phones?.find((p: any) => p.PhoneType === 'DEFAULT')?.PhoneNumber
      || c.Phones?.find((p: any) => p.PhoneNumber)?.PhoneNumber
      || null

    const { error } = await sb.from('suppliers').upsert({
      org_id: DEFAULT_ORG_ID,
      xero_contact_id: c.ContactID,
      name: c.Name || '',
      email: c.EmailAddress || null,
      phone,
      is_active: c.ContactStatus === 'ACTIVE',
      synced_at: new Date().toISOString(),
    }, { onConflict: 'org_id,xero_contact_id' })

    if (!error) upserted++
  }

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'sync_suppliers',
    payload: { total: contacts.length, upserted },
    status: 'processed',
  })

  return { success: true, total_contacts: contacts.length, upserted }
}


// ════════════════════════════════════════════════════════════
// CREATE OR FIND XERO CONTACT — for scope complete automation
//
// Searches Xero by email, then name. Creates a new contact if
// not found. Updates contact_matches and jobs.xero_contact_id.
// ════════════════════════════════════════════════════════════

async function createOrFindContact(sb: any, body: any) {
  const { name, email, phone, address, suburb, job_id, ghl_contact_id } = body

  if (!name) throw new Error('name is required')

  const { accessToken, tenantId } = await getToken(sb)
  let xeroContact: any = null
  let created = false

  // Search by email first (most reliable, targeted query — not fetching all contacts)
  if (email) {
    try {
      const emailResult = await xeroGet('/Contacts', accessToken, tenantId, {
        where: `EmailAddress=="${email}"`,
      })
      const matches = emailResult.Contacts || []
      if (matches.length > 0) {
        xeroContact = matches[0]
        console.log(`[xero-sync] Found Xero contact by email: ${xeroContact.Name} (${xeroContact.ContactID})`)
      }
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      console.warn('[xero-sync] Email search failed:', e.message)
    }
  }

  // Search by name if email didn't match
  if (!xeroContact && name) {
    try {
      const nameResult = await xeroGet('/Contacts', accessToken, tenantId, {
        where: `Name=="${name.replace(/"/g, '')}"`,
      })
      const matches = nameResult.Contacts || []
      if (matches.length > 0) {
        xeroContact = matches[0]
        console.log(`[xero-sync] Found Xero contact by name: ${xeroContact.Name} (${xeroContact.ContactID})`)
      }
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      console.warn('[xero-sync] Name search failed:', e.message)
    }
  }

  // Create new contact if not found
  if (!xeroContact) {
    const newContact: any = {
      Name: name,
    }
    if (email) newContact.EmailAddress = email
    if (phone) {
      newContact.Phones = [{ PhoneType: 'MOBILE', PhoneNumber: phone }]
    }
    // Postal (what Xero prints on invoices) and street, split into fields.
    const newAddresses = xeroAddressesFor(address, suburb)
    if (newAddresses.length) newContact.Addresses = newAddresses

    const result = await xeroPost('/Contacts', accessToken, tenantId, {
      Contacts: [newContact],
      _idempotencyKey: `create-contact-${name.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 50)}-${job_id || 'no-job'}`,
    })

    xeroContact = result.Contacts?.[0]
    if (!xeroContact) throw new Error('Xero contact creation returned no data')
    created = true
    console.log(`[xero-sync] Created Xero contact: ${xeroContact.Name} (${xeroContact.ContactID})`)
  }

  const xeroContactId = xeroContact.ContactID

  // Found an existing contact with no postal address: give it ours. Existing
  // contacts used to be left blank forever, so invoices printed no address.
  let addressUpdated = false
  if (!created) {
    const addrPatch = contactAddressUpdate(xeroContact, address, suburb)
    if (addrPatch) {
      try {
        await xeroPost('/Contacts', accessToken, tenantId, { Contacts: [addrPatch] })
        addressUpdated = true
        console.log(`[xero-sync] Added postal address to Xero contact ${xeroContact.Name} (${xeroContactId})`)
      } catch (e: any) {
        console.warn('[xero-sync] Contact address update failed:', e.message)
      }
    }
  }

  // Update the job's xero_contact_id
  if (job_id) {
    await sb.from('jobs')
      .update({ xero_contact_id: xeroContactId })
      .eq('id', job_id)
      .eq('org_id', DEFAULT_ORG_ID)
  }

  // Update existing contact_matches row or insert new one
  if (ghl_contact_id || job_id) {
    // Try to find existing row by job_id first, then by ghl_contact_id
    let existingMatch = null
    if (job_id) {
      const { data } = await sb.from('contact_matches')
        .select('id')
        .eq('org_id', DEFAULT_ORG_ID)
        .eq('job_id', job_id)
        .limit(1)
        .maybeSingle()
      existingMatch = data
    }
    if (!existingMatch && ghl_contact_id) {
      const { data } = await sb.from('contact_matches')
        .select('id')
        .eq('org_id', DEFAULT_ORG_ID)
        .eq('ghl_contact_id', ghl_contact_id)
        .limit(1)
        .maybeSingle()
      existingMatch = data
    }

    if (existingMatch) {
      // Update existing row with Xero contact link
      await sb.from('contact_matches')
        .update({
          xero_contact_id: xeroContactId,
          matched_at: new Date().toISOString(),
          email: email || undefined,
          phone: phone || undefined,
        })
        .eq('id', existingMatch.id)
    } else {
      // Insert new contact_matches row
      await sb.from('contact_matches').insert({
        org_id: DEFAULT_ORG_ID,
        ghl_contact_id: ghl_contact_id || null,
        job_id: job_id || null,
        email: email || null,
        phone: phone || null,
        client_name: name,
        xero_contact_id: xeroContactId,
        matched_at: new Date().toISOString(),
      })
    }
  }

  // Link any existing invoices from this Xero contact to the job
  let sesLinkRefusals: SealedSesMoneyRefusal[] = []
  if (job_id) {
    sesLinkRefusals = await linkContactInvoicesToJob(
      sb,
      xeroContactId,
      job_id,
      'xero-sync/create-or-find contact link',
    )
  }

  // Log it
  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'create_or_find_contact',
    payload: {
      name,
      email,
      xero_contact_id: xeroContactId,
      created,
      address_updated: addressUpdated,
      job_id,
      ses_link_refusals: sesLinkRefusals,
    },
    status: 'processed',
  })

  return {
    success: true,
    xero_contact_id: xeroContactId,
    created,
    address_updated: addressUpdated,
    contact_name: xeroContact.Name,
    refused: sesLinkRefusals.length,
    refusals: sesLinkRefusals,
  }
}


// ════════════════════════════════════════════════════════════
// MATCH INVOICES BY REFERENCE — backfill job_id on invoices
// that have SW-XXXX in the reference field but no job_id.
// ════════════════════════════════════════════════════════════

async function matchInvoicesByReference(sb: any) {
  // Find invoices with SW-like references that have no job_id
  const { data: invoices, error: invErr } = await sb
    .from('xero_invoices')
    .select('id, xero_invoice_id, invoice_number, invoice_type, reference, contact_name, invoice_obligation_revision_id, ses_external_token')
    .eq('org_id', DEFAULT_ORG_ID)
    .is('job_id', null)
    .not('reference', 'is', null)

  if (invErr) throw invErr
  if (!invoices || invoices.length === 0) {
    return { success: true, matched: 0, message: 'No unmatched invoices with references' }
  }

  // Filter to only those with SW-like references
  const swPattern = /SWMS-\d{4,6}(?!\d)|SWRESTO-\d{4,6}(?!\d)|SW[A-Z]?-?\d{3,6}(?!\d)/i
  const candidates = invoices.filter((inv: any) => swPattern.test(inv.reference || ''))

  if (candidates.length === 0) {
    return { success: true, matched: 0, total_checked: invoices.length, message: 'No SW references found' }
  }

  let matched = 0
  const matchLog: string[] = []
  const sesLinkRefusals: SealedSesMoneyRefusal[] = []

  for (const inv of candidates) {
    const swMatch = (inv.reference || '').match(swPattern)
    if (!swMatch) continue

    const swNumber = swMatch[0].toUpperCase()

    // Try jobs.job_number first (new system)
    const { data: job } = await sb.from('jobs')
      .select('id,type,job_number')
      .eq('org_id', DEFAULT_ORG_ID)
      .eq('job_number', swNumber)
      .maybeSingle()

    if (job) {
      const refusal = await sealedSesXeroLinkRefusal(
        sb,
        inv,
        job,
        'xero-sync/match invoices by reference',
      )
      if (refusal) {
        sesLinkRefusals.push(refusal)
        continue
      }
      // INT-14: only an invoice still without a job is linked; one already on a job is kept.
      const { data: linked, error: linkErr } = await sb.from('xero_invoices')
        .update({ job_id: job.id })
        .eq('id', inv.id)
        .is('job_id', null)
        .select('id')
      if (linkErr) {
        console.error(`[xero-sync] match by reference failed for ${inv.invoice_number}:`, linkErr.message)
        continue
      }
      if (!linked || linked.length === 0) continue
      matched++
      matchLog.push(`${inv.reference} → job ${swNumber} (job_number)`)
      continue
    }

    // Fall back to xero_projects name match (legacy Tradify numbers)
    const { data: xp } = await sb.from('xero_projects')
      .select('job_id')
      .eq('org_id', DEFAULT_ORG_ID)
      .ilike('project_name', `${swNumber}%`)
      .not('job_id', 'is', null)
      .limit(1)
      .maybeSingle()

    if (xp?.job_id) {
      const refusal = await sealedSesXeroLinkRefusal(
        sb,
        inv,
        xp.job_id,
        'xero-sync/match invoices by project reference',
      )
      if (refusal) {
        sesLinkRefusals.push(refusal)
        continue
      }
      const { data: linked, error: linkErr } = await sb.from('xero_invoices')
        .update({ job_id: xp.job_id })
        .eq('id', inv.id)
        .is('job_id', null)
        .select('id')
      if (linkErr) {
        console.error(`[xero-sync] match by project reference failed for ${inv.invoice_number}:`, linkErr.message)
        continue
      }
      if (!linked || linked.length === 0) continue
      matched++
      matchLog.push(`${inv.reference} → job via xero_projects (${swNumber})`)
    }
  }

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'match_invoices_by_reference',
    payload: {
      total_invoices_checked: invoices.length,
      sw_references_found: candidates.length,
      matched,
      matches: matchLog.slice(0, 50),
      ses_link_refusals: sesLinkRefusals,
    },
    status: 'processed',
  })

  return {
    success: true,
    matched,
    sw_references_found: candidates.length,
    total_checked: invoices.length,
    matches: matchLog.slice(0, 50),
    refused: sesLinkRefusals.length,
    refusals: sesLinkRefusals,
  }
}


// ════════════════════════════════════════════════════════════
// BACKFILL XERO CONTACTS — for active/won jobs without xero_contact_id.
// Creates or finds Xero contacts for jobs that have client details.
// Batches with delays to respect Xero rate limits (60 req/min).
// ════════════════════════════════════════════════════════════

async function backfillXeroContacts(sb: any, batchLimit = 10) {
  // Get active jobs that have client details but no xero_contact_id.
  // Process in small batches to avoid Supabase Edge Function compute limits.
  // Call repeatedly with ?limit=10 (default) until no eligible jobs remain.
  const { data: jobs, error: jobErr } = await sb
    .from('jobs')
    .select('id, client_name, client_email, client_phone, site_address, site_suburb, ghl_contact_id')
    .eq('org_id', DEFAULT_ORG_ID)
    .is('xero_contact_id', null)
    .in('status', ['complete', 'in_progress', 'accepted', 'scheduled', 'invoiced', 'quoted'])
    .not('client_name', 'is', null)
    .limit(batchLimit * 2)  // Fetch extra to account for filtered-out junk

  if (jobErr) throw jobErr
  if (!jobs || jobs.length === 0) {
    return { success: true, created: 0, found: 0, failed: 0, remaining: 0, message: 'No eligible jobs' }
  }

  // Filter out junk entries
  const eligible = jobs.filter((j: any) => {
    const name = (j.client_name || '').trim()
    if (name.length < 3) return false
    if (/^[\d\s()+\-]+$/.test(name)) return false  // Phone number as name
    if (/^test/i.test(name)) return false
    return true
  }).slice(0, batchLimit)

  let created = 0
  let found = 0
  let failed = 0

  for (let i = 0; i < eligible.length; i++) {
    const job = eligible[i]

    // Rate limit: pause every 5 jobs to stay under 60 req/min
    if (i > 0 && i % 5 === 0) {
      await new Promise(r => setTimeout(r, 3000))
    }

    try {
      const result = await createOrFindContact(sb, {
        name: job.client_name.trim(),
        email: job.client_email || undefined,
        phone: job.client_phone || undefined,
        address: job.site_address || undefined,
        suburb: job.site_suburb || undefined,
        job_id: job.id,
        ghl_contact_id: job.ghl_contact_id || undefined,
      })

      if (result.created) created++
      else found++
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      console.error(`[xero-sync] backfill contact failed for job ${job.id} (${job.client_name}):`, e.message)
      failed++
    }
  }

  await sb.from('webhook_log').insert({
    org_id: DEFAULT_ORG_ID,
    source: 'xero',
    event_type: 'backfill_xero_contacts',
    payload: {
      total_eligible: eligible.length,
      created,
      found,
      failed,
    },
    status: 'processed',
  })

  // Count remaining eligible jobs (rough — doesn't filter junk names)
  const { count: remainingCount } = await sb
    .from('jobs')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', DEFAULT_ORG_ID)
    .is('xero_contact_id', null)
    .in('status', ['complete', 'in_progress', 'accepted', 'scheduled', 'invoiced', 'quoted'])
    .not('client_name', 'is', null)

  return {
    success: true,
    processed: eligible.length,
    created,
    found,
    failed,
    remaining: Math.max(0, (remainingCount || 0) - eligible.length + failed),
    message: (remainingCount || 0) > eligible.length
      ? `Processed ${eligible.length}. ~${remainingCount! - eligible.length} remaining — run again with ?action=backfill_xero_contacts&limit=${batchLimit}`
      : 'All eligible jobs processed',
  }
}


// ════════════════════════════════════════════════════════════
// BANK BALANCES — daily cash position snapshot
// ════════════════════════════════════════════════════════════

async function syncBankBalances(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)
  const now = new Date().toISOString()
  const today = now.split('T')[0]

  // Bank Summary for the one day: each account's Closing Balance at that date
  // (GET /Accounts has no balances). Without a period Xero reports the whole
  // month, and the second column is the Opening Balance, which is what this
  // stored until 19 Oct 2026 (CFO-14).
  const report = await xeroGet('/Reports/BankSummary', accessToken, tenantId, { fromDate: today, toDate: today })
  const { rows, closingColumn } = parseBankSummary(report)
  if (closingColumn === null) {
    // An unreadable report stores nothing: an unknown balance is never $0.
    console.error('[xero-sync] Bank Summary has no Closing Balance column; no balances stored')
    return { success: false, accounts_synced: 0, error: 'bank_summary_unreadable' }
  }
  let synced = 0
  for (const row of rows) {
    const { error } = await sb.from('xero_bank_balances').upsert({
      org_id: DEFAULT_ORG_ID,
      account_id: row.account_id,
      account_name: row.account_name,
      balance: row.balance,
      balance_date: today,
      synced_at: now,
    }, { onConflict: 'org_id,account_id,balance_date' })
    if (error) console.error(`[xero-sync] bank balance write failed ${row.account_name}:`, error.message)
    else synced++
  }
  console.log(`[xero-sync] Synced ${synced} bank closing balances from Bank Summary report`)
  // Nothing stored is a failed refresh, never a quiet success.
  if (synced === 0) return { success: false, accounts_synced: 0, error: rows.length ? 'bank_balance_writes_failed' : 'no_readable_balances' }
  return { success: true, accounts_synced: synced, accounts_skipped: rows.length - synced }
}


// ════════════════════════════════════════════════════════════
// AGED PAYABLES — what you owe suppliers
// ════════════════════════════════════════════════════════════

async function syncAgedPayables(sb: any) {
  const { accessToken, tenantId } = await getToken(sb)
  const now = new Date()
  const nowIso = now.toISOString()
  const today = nowIso.split('T')[0]

  // Page every outstanding AUTHORISED ACCPAY bill. A single unpaged GET stops
  // at Xero's 100-row page and under-reads aged payables vs the live ledger.
  const invoices: any[] = []
  for (let page = 1; page <= 50; page++) {
    const data = await xeroGet('/Invoices', accessToken, tenantId, {
      where: 'Type=="ACCPAY"&&Status=="AUTHORISED"',
      order: 'DueDate',
      page: String(page),
    })
    const batch = data.Invoices || []
    invoices.push(...batch)
    if (batch.length < 100) break
  }

  // Clear previous sync
  await sb.from('xero_aged_payables')
    .delete()
    .eq('org_id', DEFAULT_ORG_ID)
    .gte('synced_at', today + 'T00:00:00')

  // Calculate age buckets from invoice due dates
  let synced = 0
  for (const inv of invoices) {
    const amountDue = Number(inv.AmountDue || 0)
    if (amountDue <= 0) continue

    const dueDateObj = resolveXeroInvoiceDueDate(inv, now)
    const daysOverdue = Math.floor((now.getTime() - dueDateObj.getTime()) / 86400000)
    const bucket = ageBucketDaysOverdue(daysOverdue)
    const dueDate = inv.DueDateString || dueDateObj.toISOString()

    await sb.from('xero_aged_payables').insert({
      org_id: DEFAULT_ORG_ID,
      contact_name: inv.Contact?.Name || 'Unknown',
      contact_id: inv.Contact?.ContactID || null,
      amount_due: amountDue,
      age_bucket: bucket,
      invoice_number: inv.InvoiceNumber || null,
      due_date: dueDate ? dueDate.split('T')[0] : null,
      synced_at: nowIso,
    })
    synced++
  }

  console.log(`[xero-sync] Synced ${synced} aged payable entries from ACCPAY invoices`)
  return { success: true, entries_synced: synced }
}


// ════════════════════════════════════════════════════════════
// BANK TRANSACTIONS — reconciled transactions, with their lines
// ════════════════════════════════════════════════════════════

async function syncBankTransactions(sb: any, opts: { whole: boolean } = { whole: false }) {
  // The transaction copy as before, then the lines; rules in bank_transactions.ts.
  // whole (the daily job) also reads every line of the window and the chart of accounts.
  const { accessToken, tenantId } = await getToken(sb)
  const get = (path: string, params: Record<string, string>, headers: Record<string, string>) =>
    xeroGet(path, accessToken, tenantId, params, headers)
  const result: any = await syncBankTransactionLines(sb, DEFAULT_ORG_ID, tenantId, get, opts)
  if (result.skipped > 0) console.log('[xero-sync] Bank txn upsert error sample:', result.first_error)
  console.log(`[xero-sync] Synced ${result.transactions_synced} bank transactions (${result.skipped} skipped); lines ${JSON.stringify(result.lines)}`)
  if (opts.whole) {
    try {
      result.accounts = await syncXeroAccounts(sb, DEFAULT_ORG_ID, get)
    } catch (e: any) {
      if (e instanceof XeroCooldownError) throw e
      result.accounts = { ok: false, reason: (e as Error).message }
      console.error('[xero-sync] Chart of accounts sync error:', (e as Error).message)
    }
  }
  return result
}

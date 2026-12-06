// deno-lint-ignore-file no-explicit-any
// ════════════════════════════════════════════════════════════
// SecureScan Submission -> Private Draft Report Route (ops-api)
//
//   GET  ops-api?action=scan_job_submissions_pending[&submission_state=submitted][&limit=20]
//   POST ops-api?action=scan_job_claim_draft_report
//        { scan_job_id, job_id?, target_revision?, allow_capturing?, force? }
//   POST ops-api?action=scan_job_file_draft_report
//        { scan_job_id, job_id?, scan_revision, report_kind?, file_name,
//          storage_path, pdf_url, pdf_sha256, page_count, embedded_photo_count,
//          rulebook_version, editor_sha256?, completeness, actor? }
//
// Invariants:
//   - Works with the current SecureScan iOS app as-is (no app change required).
//   - Files ONLY private office-only drafts: job_documents.type = 'other',
//     visible_to_trades = false, sent_to_client = false,
//     metadata.restoration_document = 'securescan_draft_report'.
//   - Never writes makesafe_report, never emails/SMSes, never touches Xero.
//   - Revision-idempotent on (job_id, scan_job_id, scan_revision) at both
//     application level and DB partial unique index level.
//   - Incomplete submissions still produce honest private drafts with explicit
//     missing_items rather than fabricating readings or dimensions.
// ════════════════════════════════════════════════════════════

import {
  normaliseManifest,
  SecureScanActionError,
  stripInlinePhotoDataUrls,
  summariseScanJobRow,
} from './securescan_actions.ts'

export const SECURESCAN_DRAFT_DOCUMENT_KIND = 'securescan_draft_report'
export const SECURESCAN_DRAFT_RENDERER = 'securescan.reportHTMLFlat'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const VALID_SUBMISSION_STATES = new Set([
  'capturing',
  'submitted',
  'processing',
  'drafted',
  'reviewed',
  'failed',
])
const VALID_REPORT_KINDS = new Set(['initial', 'monitoring', 'final'])

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
}

function asList(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v)
    ? (v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[])
    : []
}

function cleanText(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function positiveInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
  if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) {
    const n = Number(v.trim())
    return Number.isInteger(n) && n > 0 ? n : null
  }
  return null
}

function nonNegativeInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v
  return null
}

export interface ScanCompletenessAssessment {
  status: 'complete' | 'incomplete'
  missing_items: string[]
  warnings: string[]
  counts: {
    rooms: number
    walls: number
    readings: number
    sources: number
    photo_files: number
    voice_notes: number
    photo_markups: number
  }
}

/**
 * Evaluates a SecureScan submission honestly without fabricating missing data.
 * A complete submission carries rooms/geometry, at least one moisture reading,
 * at least one photo file, and at least one voice/site note or structured finding.
 */
export function assessScanSubmissionCompleteness(
  row: Record<string, unknown>,
): ScanCompletenessAssessment {
  const plan = stripInlinePhotoDataUrls(row.plan)
  const rooms = asList(plan.rooms)
  const walls = asList(plan.walls)
  const markup = asObj(plan.markup)
  const readings = asList(markup.readings)
  const measuredReadings = readings.filter(
    (r) => typeof r.value === 'number' && Number.isFinite(r.value),
  )
  const sources = asList(markup.sources)
  const notes = asList(markup.notes)
  const photoMarkups = asList(markup.photoMarkups)
  const files = normaliseManifest(row.files)
  const photoFiles = files.filter((f) => f.kind === 'photo' || f.kind === 'photo_full')
  const reportObj = asObj(markup.report)
  const findingsObj = asObj(reportObj.findings)
  const hasFindings = Object.keys(findingsObj).length > 0

  const missing: string[] = []
  const warnings: string[] = []

  if (rooms.length === 0) {
    missing.push('Floor plan / room geometry not recorded in scan')
  }
  if (measuredReadings.length === 0) {
    missing.push('No numeric moisture readings recorded in scan')
  }
  if (photoFiles.length === 0) {
    missing.push('No site photos present in scan manifest')
  }
  if (notes.length === 0 && !hasFindings) {
    missing.push('No voice walk-through transcript or structured site findings recorded')
  }
  if (sources.length === 0) {
    warnings.push('No water source marker pinned on plan; source status remains unconfirmed')
  }
  if (rooms.length > 0 && walls.length === 0) {
    warnings.push('Room polygons exist without explicit wall elevation segments')
  }

  return {
    status: missing.length === 0 ? 'complete' : 'incomplete',
    missing_items: missing,
    warnings,
    counts: {
      rooms: rooms.length,
      walls: walls.length,
      readings: measuredReadings.length,
      sources: sources.length,
      photo_files: photoFiles.length,
      voice_notes: notes.length,
      photo_markups: photoMarkups.length,
    },
  }
}

export function resolveSubmissionTargetRevision(
  row: Record<string, unknown>,
  explicitTarget?: unknown,
): number {
  const explicit = positiveInt(explicitTarget)
  if (explicit) return explicit
  const subRev = positiveInt(row.submitted_revision)
  if (subRev) return subRev
  const rev = positiveInt(row.revision)
  return rev || 1
}

async function findExistingDraftReportDoc(
  client: any,
  jobId: string,
  scanJobId: string,
  scanRevision: number,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await client
    .from('job_documents')
    .select('id, job_id, type, version, file_name, pdf_url, storage_url, visible_to_trades, sent_to_client, metadata, created_at')
    .eq('job_id', jobId)
    .eq('type', 'other')
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw error
  const rows = Array.isArray(data) ? data : []
  for (const r of rows) {
    const obj = asObj(r)
    const meta = asObj(obj.metadata)
    if (
      cleanText(meta.restoration_document) === SECURESCAN_DRAFT_DOCUMENT_KIND &&
      cleanText(meta.scan_job_id) === scanJobId &&
      positiveInt(meta.scan_revision) === scanRevision
    ) {
      return obj
    }
  }
  return null
}

/**
 * GET ops-api?action=scan_job_submissions_pending[&submission_state=submitted][&limit=20]
 * Lists submitted SecureScan rows with completeness & existing draft status.
 */
export async function listPendingScanSubmissionsAction(
  client: any,
  params: URLSearchParams,
) {
  const stateParam = cleanText(params.get('submission_state') || 'submitted').toLowerCase()
  if (stateParam !== 'all' && !VALID_SUBMISSION_STATES.has(stateParam)) {
    throw new SecureScanActionError(
      'invalid_submission_state',
      `Invalid submission_state: ${stateParam}`,
      400,
    )
  }
  const rawLimit = Number(params.get('limit') || '20')
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 50) : 20

  let q = client
    .from('scan_jobs')
    .select(
      'id, org_id, job_id, title, site_address, plan, files, revision, submission_state, submitted_at, submitted_revision, created_at, updated_at, deleted_at',
    )
    .is('deleted_at', null)

  if (stateParam !== 'all') {
    q = q.eq('submission_state', stateParam)
  }

  const { data, error } = await q.order('submitted_at', { ascending: true }).limit(limit)
  if (error) throw error
  const rows = Array.isArray(data) ? data : []

  const submissions: Array<Record<string, unknown>> = []
  for (const rawRow of rows) {
    const row = asObj(rawRow)
    const summary = summariseScanJobRow(row)
    const targetRev = resolveSubmissionTargetRevision(row)
    const completeness = assessScanSubmissionCompleteness(row)
    const existing = summary.job_id
      ? await findExistingDraftReportDoc(client, summary.job_id, summary.id, targetRev)
      : null
    submissions.push({
      ...summary,
      target_revision: targetRev,
      completeness,
      already_drafted: Boolean(existing),
      existing_document_id: existing ? cleanText(existing.id) : null,
    })
  }

  return {
    ok: true,
    submission_state: stateParam,
    count: submissions.length,
    submissions,
  }
}

/**
 * POST ops-api?action=scan_job_claim_draft_report
 * Revision-idempotent claim & completeness gate before running reportHTMLFlat.
 */
export async function claimScanJobDraftReportAction(
  client: any,
  body: Record<string, unknown>,
) {
  const scanJobId = cleanText(body.scan_job_id || body.scanJobId)
  if (!UUID_RE.test(scanJobId)) {
    throw new SecureScanActionError('scan_job_id_invalid', 'scan_job_id must be a UUID', 400)
  }

  const { data: scanRow, error: scanErr } = await client
    .from('scan_jobs')
    .select(
      'id, org_id, job_id, title, site_address, plan, files, revision, submission_state, submitted_at, submitted_revision, created_at, updated_at, deleted_at',
    )
    .eq('id', scanJobId)
    .is('deleted_at', null)
    .maybeSingle()
  if (scanErr) throw scanErr
  if (!scanRow) {
    throw new SecureScanActionError('scan_job_not_found', 'SecureScan job not found', 404)
  }

  const row = asObj(scanRow)
  const summary = summariseScanJobRow(row)
  const jobId = cleanText(body.job_id || body.jobId) || summary.job_id || ''
  if (!jobId || !UUID_RE.test(jobId)) {
    throw new SecureScanActionError(
      'scan_job_unlinked',
      'SecureScan capture is not linked to a SecureSuite job (job_id required before drafting).',
      409,
    )
  }

  const { data: jobRow, error: jobErr } = await client
    .from('jobs')
    .select('id, job_number, site_address, metadata')
    .eq('id', jobId)
    .maybeSingle()
  if (jobErr) throw jobErr
  if (!jobRow) {
    throw new SecureScanActionError('job_not_found', 'Linked SecureSuite job not found', 404)
  }

  const allowCapturing = body.allow_capturing === true
  const force = body.force === true
  if (summary.submission_state === 'capturing' && !allowCapturing) {
    throw new SecureScanActionError(
      'scan_job_not_submitted',
      'SecureScan capture is still in capturing state; submit from the app or pass allow_capturing: true for a manual preview.',
      409,
    )
  }

  const targetRevision = resolveSubmissionTargetRevision(row, body.target_revision)
  const completeness = assessScanSubmissionCompleteness(row)

  const existing = await findExistingDraftReportDoc(client, jobId, scanJobId, targetRevision)
  if (existing && !force) {
    return {
      ok: true,
      status: 'already_drafted',
      duplicate: true,
      scan_job_id: scanJobId,
      job_id: jobId,
      job_number: cleanText(asObj(jobRow).job_number),
      scan_revision: targetRevision,
      submission_state: summary.submission_state,
      completeness,
      existing_document: {
        id: cleanText(existing.id),
        file_name: cleanText(existing.file_name),
        pdf_url: cleanText(existing.pdf_url) || cleanText(existing.storage_url),
        visible_to_trades: existing.visible_to_trades === true,
        created_at: cleanText(existing.created_at) || null,
        metadata: asObj(existing.metadata),
      },
    }
  }

  // Record processing state best-effort when transitioning from submitted/failed.
  if (summary.submission_state === 'submitted' || summary.submission_state === 'failed') {
    await client
      .from('scan_jobs')
      .update({ submission_state: 'processing' })
      .eq('id', scanJobId)
      .eq('submission_state', summary.submission_state)
  }

  const jobMeta = asObj(asObj(jobRow).metadata)
  return {
    ok: true,
    status: 'ready_to_render',
    duplicate: false,
    scan_job_id: scanJobId,
    job_id: jobId,
    job_number: cleanText(asObj(jobRow).job_number),
    site_address: cleanText(asObj(jobRow).site_address) || summary.site_address,
    builder_claim_ref: cleanText(jobMeta.builder_claim_ref) || cleanText(jobMeta.external_ref) || null,
    builder_po_number: cleanText(jobMeta.builder_po_number) || null,
    scan_revision: targetRevision,
    submission_state: summary.submission_state,
    completeness,
  }
}

/**
 * POST ops-api?action=scan_job_file_draft_report
 * Atomically files a PRIVATE office-only draft PDF (type = 'other',
 * visible_to_trades = false, sent_to_client = false) with revision idempotency.
 */
export async function fileScanJobDraftReportAction(
  client: any,
  body: Record<string, unknown>,
) {
  const scanJobId = cleanText(body.scan_job_id || body.scanJobId)
  if (!UUID_RE.test(scanJobId)) {
    throw new SecureScanActionError('scan_job_id_invalid', 'scan_job_id must be a UUID', 400)
  }

  const scanRevision = positiveInt(body.scan_revision)
  if (!scanRevision) {
    throw new SecureScanActionError('scan_revision_invalid', 'scan_revision must be a positive integer', 400)
  }

  const fileName = cleanText(body.file_name).slice(0, 180)
  const pdfUrl = cleanText(body.pdf_url)
  const storagePath = cleanText(body.storage_path)
  const pdfSha256 = cleanText(body.pdf_sha256).toLowerCase()
  const rulebookVersion = cleanText(body.rulebook_version)
  const pageCount = positiveInt(body.page_count)
  const embeddedPhotoCount = nonNegativeInt(body.embedded_photo_count)
  const reportKind = cleanText(body.report_kind || 'initial').toLowerCase()

  if (!fileName || !fileName.toLowerCase().endsWith('.pdf')) {
    throw new SecureScanActionError('file_name_invalid', 'file_name must be a .pdf filename', 400)
  }
  if (!pdfUrl || !/^https?:\/\//i.test(pdfUrl)) {
    throw new SecureScanActionError('pdf_url_invalid', 'pdf_url must be an https URL', 400)
  }
  if (!storagePath || storagePath.includes('..')) {
    throw new SecureScanActionError('storage_path_invalid', 'storage_path is required and cannot contain ..', 400)
  }
  if (!SHA256_RE.test(pdfSha256)) {
    throw new SecureScanActionError('pdf_sha256_invalid', 'pdf_sha256 must be a 64-character hex SHA-256 digest', 400)
  }
  if (!rulebookVersion) {
    throw new SecureScanActionError('rulebook_version_required', 'rulebook_version is required', 400)
  }
  if (!pageCount) {
    throw new SecureScanActionError('page_count_invalid', 'page_count must be a positive integer', 400)
  }
  if (embeddedPhotoCount === null) {
    throw new SecureScanActionError('embedded_photo_count_invalid', 'embedded_photo_count must be a non-negative integer', 400)
  }
  if (!VALID_REPORT_KINDS.has(reportKind)) {
    throw new SecureScanActionError('report_kind_invalid', `report_kind must be one of: initial, monitoring, final`, 400)
  }

  const { data: scanRow, error: scanErr } = await client
    .from('scan_jobs')
    .select('id, job_id, revision, submission_state, submitted_revision, deleted_at')
    .eq('id', scanJobId)
    .is('deleted_at', null)
    .maybeSingle()
  if (scanErr) throw scanErr
  if (!scanRow) {
    throw new SecureScanActionError('scan_job_not_found', 'SecureScan job not found', 404)
  }

  const scanObj = asObj(scanRow)
  const jobId = cleanText(body.job_id || body.jobId) || cleanText(scanObj.job_id)
  if (!jobId || !UUID_RE.test(jobId)) {
    throw new SecureScanActionError('scan_job_unlinked', 'job_id is required to file a draft report', 409)
  }

  // Application-level revision idempotency check.
  const existing = await findExistingDraftReportDoc(client, jobId, scanJobId, scanRevision)
  if (existing) {
    return {
      ok: true,
      status: 'already_drafted',
      duplicate: true,
      document_id: cleanText(existing.id),
      file_name: cleanText(existing.file_name),
      pdf_url: cleanText(existing.pdf_url) || cleanText(existing.storage_url),
      visible_to_trades: false,
      sent_to_client: false,
      scan_job_id: scanJobId,
      job_id: jobId,
      scan_revision: scanRevision,
    }
  }

  const completeness = asObj(body.completeness)
  const completenessStatus = cleanText(completeness.status) === 'complete' ? 'complete' : 'incomplete'
  const missingItems = Array.isArray(completeness.missing_items)
    ? completeness.missing_items.map((x) => cleanText(x)).filter(Boolean)
    : []
  const warnings = Array.isArray(completeness.warnings)
    ? completeness.warnings.map((x) => cleanText(x)).filter(Boolean)
    : []
  const actor = cleanText(body.actor) || 'securescan_draft_pipeline'
  const editorSha256 = cleanText(body.editor_sha256) || null

  const docMetadata: Record<string, unknown> = {
    restoration_document: SECURESCAN_DRAFT_DOCUMENT_KIND,
    draft: true,
    private: true,
    scan_job_id: scanJobId,
    scan_revision: scanRevision,
    report_kind: reportKind,
    renderer: SECURESCAN_DRAFT_RENDERER,
    rulebook_version: rulebookVersion,
    editor_sha256: editorSha256,
    pdf_sha256: pdfSha256,
    page_count: pageCount,
    embedded_photo_count: embeddedPhotoCount,
    storage_path: storagePath,
    actor,
    completeness: {
      status: completenessStatus,
      missing_items: missingItems,
      warnings,
    },
  }

  const { data: inserted, error: insertErr } = await client
    .from('job_documents')
    .insert({
      job_id: jobId,
      type: 'other',
      version: scanRevision,
      file_name: fileName,
      pdf_url: pdfUrl,
      storage_url: pdfUrl,
      visible_to_trades: false,
      sent_to_client: false,
      metadata: docMetadata,
    })
    .select('id, file_name, pdf_url, storage_url, visible_to_trades, sent_to_client, created_at')
    .single()

  if (insertErr) {
    // Handle concurrent race hitting job_documents_securescan_draft_revision_uidx (Postgres 23505).
    const pgCode = cleanText((insertErr as Record<string, unknown>).code)
    if (pgCode === '23505') {
      const winner = await findExistingDraftReportDoc(client, jobId, scanJobId, scanRevision)
      if (winner) {
        return {
          ok: true,
          status: 'already_drafted',
          duplicate: true,
          document_id: cleanText(winner.id),
          file_name: cleanText(winner.file_name),
          pdf_url: cleanText(winner.pdf_url) || cleanText(winner.storage_url),
          visible_to_trades: false,
          sent_to_client: false,
          scan_job_id: scanJobId,
          job_id: jobId,
          scan_revision: scanRevision,
        }
      }
    }
    throw insertErr
  }

  // Only advance scan_jobs.submission_state to 'drafted' if no newer submitted_revision arrived.
  const currentTargetRev = resolveSubmissionTargetRevision(scanObj)
  let updatedState = cleanText(scanObj.submission_state) || 'drafted'
  if (currentTargetRev <= scanRevision) {
    const { error: updErr } = await client
      .from('scan_jobs')
      .update({ submission_state: 'drafted' })
      .eq('id', scanJobId)
    if (!updErr) updatedState = 'drafted'
  }

  const gapSummary = missingItems.length > 0
    ? ` Incomplete capture items: ${missingItems.join('; ')}.`
    : ' Complete capture.'
  await client.from('job_events').insert({
    job_id: jobId,
    user_id: null,
    event_type: 'note',
    detail_json: {
      source: 'securescan_draft_report_route',
      category: SECURESCAN_DRAFT_DOCUMENT_KIND,
      scan_job_id: scanJobId,
      scan_revision: scanRevision,
      document_id: cleanText(asObj(inserted).id),
      rulebook_version: rulebookVersion,
      page_count: pageCount,
      embedded_photo_count: embeddedPhotoCount,
      completeness_status: completenessStatus,
      missing_items: missingItems,
      text:
        `Private SecureScan draft report filed (rev ${scanRevision}, ${pageCount} pages, ` +
        `${embeddedPhotoCount} embedded photos, rulebook ${rulebookVersion}, renderer ${SECURESCAN_DRAFT_RENDERER}).` +
        `${gapSummary} Office-only draft; nothing sent to builder or client.`,
    },
  })

  return {
    ok: true,
    status: 'drafted',
    duplicate: false,
    document_id: cleanText(asObj(inserted).id),
    file_name: cleanText(asObj(inserted).file_name),
    pdf_url: cleanText(asObj(inserted).pdf_url) || cleanText(asObj(inserted).storage_url),
    visible_to_trades: false,
    sent_to_client: false,
    scan_job_id: scanJobId,
    job_id: jobId,
    scan_revision: scanRevision,
    submission_state: updatedState,
    page_count: pageCount,
    embedded_photo_count: embeddedPhotoCount,
    rulebook_version: rulebookVersion,
    completeness: docMetadata.completeness,
  }
}

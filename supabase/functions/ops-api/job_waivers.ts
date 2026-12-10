// On-site job waivers: templates, validation, immutable storage, PDF filing,
// and audit trail. Linked directly to the job; saves to job_waivers, job_media
// (phase = 'signature'), job_documents (type = 'approval', visible_to_trades =
// true), and job_events. Never sends email or SMS automatically.

import {
  buildWaiverPdfFileName,
  renderJobWaiverPdf,
  type JobWaiverPdfInput,
  type RenderedJobWaiverPdf,
} from './job_waiver_render.ts'

export const JOB_WAIVER_TYPES = [
  'restoration_equipment',
  'invasive_access',
  'refusal_of_works',
  'general_waiver',
] as const

export type JobWaiverType = (typeof JOB_WAIVER_TYPES)[number]

export const JOB_WAIVER_SIGNER_ROLES = [
  'client',
  'homeowner',
  'tenant',
  'authorised_representative',
  'site_contact',
] as const

export type JobWaiverSignerRole = (typeof JOB_WAIVER_SIGNER_ROLES)[number]

export const JOB_WAIVER_SIGNER_ROLE_LABELS: Record<JobWaiverSignerRole, string> = {
  client: 'Client',
  homeowner: 'Homeowner / Property Owner',
  tenant: 'Tenant / Occupant',
  authorised_representative: 'Authorised Representative',
  site_contact: 'Site Contact',
}

export interface JobWaiverTemplate {
  type: JobWaiverType
  title: string
  short_label: string
  summary: string
  requires_custom_notes: boolean
  notes_placeholder: string
  clauses: string[]
}

export const JOB_WAIVER_TEMPLATES: readonly JobWaiverTemplate[] = [
  {
    type: 'restoration_equipment',
    title: 'Restoration Equipment & Structural Drying Waiver',
    short_label: 'Drying Equipment',
    summary: 'Covers power use, operating noise, keeping equipment switched on, and drying timeframes.',
    requires_custom_notes: false,
    notes_placeholder: 'Optional: list rooms, equipment placed, or any client requests.',
    clauses: [
      'I authorise SecureWorks Group to install, run, and monitor structural drying and dehumidification equipment (including air movers, dehumidifiers, and cavity drying equipment) at the property.',
      'I acknowledge that drying equipment uses household mains electricity and generates continuous operating noise and warm airflow while running.',
      'I agree not to switch off, unplug, relocate, cover, or tamper with installed drying equipment without first contacting SecureWorks Group. Switching equipment off may extend drying time, require additional site visits, or affect drying results.',
      'I acknowledge that drying timeframes depend on building materials, ambient conditions, and hidden moisture, and that follow-up moisture monitoring visits are required before equipment is removed.',
      'I will take reasonable care of SecureWorks Group equipment left on site and advise the office immediately if any unit trips power, leaks, or stops operating.',
    ],
  },
  {
    type: 'invasive_access',
    title: 'Invasive Access & Strip-Out Authorisation',
    short_label: 'Invasive Access',
    summary: 'Authorises removing wardrobes, carpet, skirting, or wall linings to access and dry affected areas.',
    requires_custom_notes: false,
    notes_placeholder: 'Optional: describe the exact wardrobe, wall, floor covering, or fixture being accessed.',
    clauses: [
      'I authorise SecureWorks Group to carry out invasive access, removal, or strip-out works required to inspect, dry, or make safe the affected area (such as removing built-in cabinetry or wardrobes, lifting floor coverings, removing skirting boards, or opening wall, ceiling, or floor linings).',
      'I acknowledge that removing fixed joinery, tiles, trims, floor coverings, or wall linings may cause incidental damage to adjoining paint, plaster, silicone, or older fixtures even when reasonable care is taken.',
      'I acknowledge that reinstatement, repainting, re-tiling, or replacement of removed fixtures is not included in emergency attendance or drying works unless separately quoted and approved.',
      'I acknowledge that further hidden moisture, mould, structural defects, or non-compliant building work may be uncovered once the area is opened, and any additional works will be documented and quoted separately.',
    ],
  },
  {
    type: 'refusal_of_works',
    title: 'Refusal of Recommended Works / Client Direction Disclaimer',
    short_label: 'Refusal of Works',
    summary: 'Records when a client declines recommended drying, strip-out, or repair steps.',
    requires_custom_notes: false,
    notes_placeholder: 'Recommended: note exactly which recommended works the client declined.',
    clauses: [
      'SecureWorks Group has explained the recommended inspection, access, strip-out, drying, or repair works for this site and the risks of not carrying them out.',
      'By my own direction, I have instructed SecureWorks Group not to proceed with some or all of the recommended works, as recorded in the site notes below.',
      'I acknowledge that declining or delaying recommended works may lead to ongoing moisture retention, secondary water damage, swelling, structural deterioration, odour, or microbial (mould) growth.',
      'I release SecureWorks Group from responsibility for secondary damage, incomplete drying, or further deterioration arising from my decision to decline or restrict the recommended works.',
    ],
  },
  {
    type: 'general_waiver',
    title: 'General On-Site Job Waiver',
    short_label: 'General Waiver',
    summary: 'For any job-specific client acknowledgement or site instruction (requires site notes).',
    requires_custom_notes: true,
    notes_placeholder: 'Required: clearly describe what is being waived or authorised on site.',
    clauses: [
      'I confirm that I am authorised to give site instructions and sign this waiver for the property named on this job.',
      'I acknowledge the site-specific conditions, access limitations, or client directions recorded in the site notes below.',
      'I authorise SecureWorks Group to proceed strictly in accordance with the recorded site notes and acknowledge that SecureWorks Group is not responsible for pre-existing defects or outcomes arising from the conditions noted below.',
    ],
  },
] as const

export const JOB_WAIVER_SIGNED_EVENT = 'job_waiver_signed'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10]
const MIN_SIGNATURE_BYTES = 100
const MAX_SIGNATURE_BYTES = 2 * 1024 * 1024
const CLOSED_JOB_STATUSES = new Set(['cancelled', 'deleted', 'archived'])

export class JobWaiverError extends Error {
  status: number
  code: string

  constructor(message: string, status = 400, code = 'invalid_waiver_request') {
    super(message)
    this.name = 'JobWaiverError'
    this.status = status
    this.code = code
  }
}

export function getJobWaiverTemplate(type: string): JobWaiverTemplate | null {
  const key = String(type || '').trim().toLowerCase()
  return JOB_WAIVER_TEMPLATES.find((t) => t.type === key) || null
}

function cleanSingleLine(v: unknown): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim()
}

function cleanMultiLine(v: unknown): string {
  return String(v ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
}

export function decodeSignaturePngDataUrl(dataUrl: unknown): {
  bytes: Uint8Array
  normalizedDataUrl: string
} {
  const raw = String(dataUrl ?? '').trim()
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw)
  if (!match) {
    throw new JobWaiverError('A valid PNG signature is required', 400, 'invalid_signature_format')
  }
  const b64 = match[1].replace(/\s+/g, '')
  let decoded: string
  try {
    decoded = atob(b64)
  } catch {
    throw new JobWaiverError('Signature data could not be decoded', 400, 'invalid_signature_base64')
  }
  if (decoded.length < MIN_SIGNATURE_BYTES) {
    throw new JobWaiverError('Signature appears empty. Ask the signer to sign clearly before saving.', 400, 'signature_too_small')
  }
  if (decoded.length > MAX_SIGNATURE_BYTES) {
    throw new JobWaiverError('Signature image is too large (max 2 MB)', 400, 'signature_too_large')
  }
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i)
  }
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      throw new JobWaiverError('Signature must be a valid PNG image', 400, 'invalid_signature_png')
    }
  }
  return { bytes, normalizedDataUrl: `data:image/png;base64,${b64}` }
}

export interface ValidatedJobWaiverInput {
  jobId: string
  requestId: string
  template: JobWaiverTemplate
  signerName: string
  signerRole: JobWaiverSignerRole
  acknowledged: true
  customNotes: string | null
  signatureBytes: Uint8Array
  signaturePngDataUrl: string
}

export function validateJobWaiverSubmission(body: Record<string, unknown> | null | undefined): ValidatedJobWaiverInput {
  const b = body && typeof body === 'object' ? body : {}
  const jobId = cleanSingleLine(b.job_id ?? b.jobId)
  if (!UUID_RE.test(jobId)) {
    throw new JobWaiverError('Valid job_id is required', 400, 'invalid_job_id')
  }

  const requestId = cleanSingleLine(b.request_id ?? b.requestId)
  if (!UUID_RE.test(requestId)) {
    throw new JobWaiverError('Valid request_id (UUID) is required', 400, 'invalid_request_id')
  }

  const template = getJobWaiverTemplate(String(b.waiver_type ?? b.waiverType ?? ''))
  if (!template) {
    throw new JobWaiverError('Please choose a valid waiver template', 400, 'invalid_waiver_type')
  }

  const signerName = cleanSingleLine(b.signer_name ?? b.signerName)
  if (signerName.length < 2 || signerName.length > 120) {
    throw new JobWaiverError('Signer full name must be between 2 and 120 characters', 400, 'invalid_signer_name')
  }

  const rawRole = cleanSingleLine((b.signer_role ?? b.signerRole) || 'client').toLowerCase()
  if (!JOB_WAIVER_SIGNER_ROLES.includes(rawRole as JobWaiverSignerRole)) {
    throw new JobWaiverError('Please choose a valid signer role', 400, 'invalid_signer_role')
  }
  const signerRole = rawRole as JobWaiverSignerRole

  if (b.acknowledged !== true) {
    throw new JobWaiverError('The signer must tick the acknowledgement box before saving', 400, 'acknowledgement_required')
  }

  const notes = cleanMultiLine(b.custom_notes ?? b.customNotes)
  if (notes.length > 4000) {
    throw new JobWaiverError('Site notes must be 4000 characters or fewer', 400, 'notes_too_long')
  }
  if (template.requires_custom_notes && notes.length < 10) {
    throw new JobWaiverError('General waivers require at least 10 characters of site notes describing what is being waived', 400, 'custom_notes_required')
  }

  const { bytes, normalizedDataUrl } = decodeSignaturePngDataUrl(b.signature_png ?? b.signaturePng)

  return {
    jobId,
    requestId,
    template,
    signerName,
    signerRole,
    acknowledged: true,
    customNotes: notes || null,
    signatureBytes: bytes,
    signaturePngDataUrl: normalizedDataUrl,
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function computeWaiverContentSha256(input: ValidatedJobWaiverInput): Promise<string> {
  const sigHash = await sha256Hex(input.signatureBytes)
  const canonical = JSON.stringify({
    job_id: input.jobId,
    waiver_type: input.template.type,
    title: input.template.title,
    clauses: input.template.clauses,
    custom_notes: input.customNotes || '',
    signer_name: input.signerName,
    signer_role: input.signerRole,
    acknowledged: true,
    signature_sha256: sigHash,
  })
  return await sha256Hex(new TextEncoder().encode(canonical))
}

export interface JobWaiverActor {
  userId: string
  orgId: string
  name: string
}

export interface SubmitJobWaiverDeps {
  renderPdf?: (input: JobWaiverPdfInput) => Promise<RenderedJobWaiverPdf>
  nowIso?: () => string
  newId?: () => string
}

export async function listJobWaiversAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  jobId: string,
  orgId: string,
) {
  const cleanJobId = cleanSingleLine(jobId)
  if (!UUID_RE.test(cleanJobId)) {
    throw new JobWaiverError('Valid job_id is required', 400, 'invalid_job_id')
  }

  const { data: job, error: jobErr } = await client
    .from('jobs')
    .select('id, org_id, job_number, site_address, site_suburb, client_name, status, type')
    .eq('id', cleanJobId)
    .maybeSingle()
  if (jobErr) throw jobErr
  if (!job || (orgId && job.org_id && String(job.org_id) !== String(orgId))) {
    throw new JobWaiverError('Job not found', 404, 'job_not_found')
  }

  const { data: waivers, error: listErr } = await client
    .from('job_waivers')
    .select(
      'id, job_id, waiver_type, title, clauses_json, custom_notes, signer_name, signer_role, acknowledged, signature_media_id, document_id, pdf_url, content_sha256, captured_by, captured_by_name, signed_at, created_at',
    )
    .eq('job_id', cleanJobId)
    .eq('org_id', job.org_id || orgId)
    .order('signed_at', { ascending: false })
  if (listErr) throw listErr

  return {
    ok: true,
    job: {
      id: job.id,
      job_number: job.job_number || '',
      site_address: job.site_address || '',
      site_suburb: job.site_suburb || '',
      client_name: job.client_name || '',
      status: job.status || '',
      type: job.type || '',
    },
    templates: JOB_WAIVER_TEMPLATES,
    signer_roles: JOB_WAIVER_SIGNER_ROLES.map((value) => ({
      value,
      label: JOB_WAIVER_SIGNER_ROLE_LABELS[value],
    })),
    waivers: Array.isArray(waivers) ? waivers : [],
  }
}

export async function submitJobWaiverAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  body: Record<string, unknown>,
  actor: JobWaiverActor,
  deps: SubmitJobWaiverDeps = {},
) {
  const input = validateJobWaiverSubmission(body)

  const { data: job, error: jobErr } = await client
    .from('jobs')
    .select('id, org_id, job_number, client_name, site_address, site_suburb, status, type')
    .eq('id', input.jobId)
    .maybeSingle()
  if (jobErr) throw jobErr
  if (!job || (actor.orgId && job.org_id && String(job.org_id) !== String(actor.orgId))) {
    throw new JobWaiverError('Job not found', 404, 'job_not_found')
  }

  const jobStatus = String(job.status || '').toLowerCase()
  if (CLOSED_JOB_STATUSES.has(jobStatus)) {
    throw new JobWaiverError('Cannot attach a waiver to a cancelled or archived job', 409, 'job_closed')
  }

  const effectiveOrgId = String(job.org_id || actor.orgId)
  const contentSha256 = await computeWaiverContentSha256(input)

  // Idempotency check on capture_request_id
  const { data: existing, error: existingErr } = await client
    .from('job_waivers')
    .select(
      'id, job_id, waiver_type, title, clauses_json, custom_notes, signer_name, signer_role, acknowledged, signature_media_id, document_id, pdf_url, content_sha256, captured_by, captured_by_name, signed_at, created_at',
    )
    .eq('capture_request_id', input.requestId)
    .maybeSingle()
  if (existingErr) throw existingErr
  if (existing) {
    if (String(existing.job_id) === input.jobId && String(existing.content_sha256) === contentSha256) {
      return {
        ok: true,
        idempotent_replay: true,
        waiver: existing,
        document: {
          id: existing.document_id,
          pdf_url: existing.pdf_url,
          file_name: buildWaiverPdfFileName(job.job_number || 'JOB', existing.waiver_type, existing.id),
        },
        emailed: false,
        sms_sent: false,
      }
    }
    throw new JobWaiverError(
      'This waiver request ID was already used with different details. Refresh and submit again.',
      409,
      'waiver_request_conflict',
    )
  }

  const waiverId = deps.newId ? deps.newId() : crypto.randomUUID()
  const signedAtIso = deps.nowIso ? deps.nowIso() : new Date().toISOString()
  const capturedByName = cleanSingleLine(actor.name) || 'SecureWorks Group Crew'
  const siteAddress = [job.site_address, job.site_suburb]
    .map((s) => cleanSingleLine(s))
    .filter(Boolean)
    .join(', ')

  // 1. Upload signature PNG to job-photos & record protected job_media row
  const sigPath = `${effectiveOrgId}/${job.id}/signatures/waiver-${waiverId}.png`
  const { error: sigUpErr } = await client.storage
    .from('job-photos')
    .upload(sigPath, input.signatureBytes, { contentType: 'image/png', upsert: false })
  if (sigUpErr) {
    throw new JobWaiverError('Could not save signature image: ' + sigUpErr.message, 500, 'signature_upload_failed')
  }
  const { data: sigUrlData } = client.storage.from('job-photos').getPublicUrl(sigPath)
  const sigPublicUrl = String(sigUrlData?.publicUrl || sigPath)

  const { data: mediaRow, error: mediaErr } = await client
    .from('job_media')
    .insert({
      job_id: job.id,
      type: 'photo',
      phase: 'signature',
      storage_url: sigPublicUrl,
      label: `Waiver signature - ${input.template.short_label}`,
      uploaded_by: actor.userId || null,
    })
    .select('id')
    .single()
  if (mediaErr || !mediaRow?.id) {
    throw new JobWaiverError('Could not record signature media: ' + (mediaErr?.message || 'insert failed'), 500, 'signature_media_failed')
  }

  // 2. Render signed A4 PDF and upload to job-documents
  const pdfRenderer = deps.renderPdf || renderJobWaiverPdf
  const rendered = await pdfRenderer({
    waiverId,
    waiverType: input.template.type,
    title: input.template.title,
    jobNumber: String(job.job_number || ''),
    siteAddress: siteAddress || 'Site address on job file',
    clientName: job.client_name ? String(job.client_name) : null,
    clauses: [...input.template.clauses],
    customNotes: input.customNotes,
    signerName: input.signerName,
    signerRoleLabel: JOB_WAIVER_SIGNER_ROLE_LABELS[input.signerRole],
    capturedByName,
    signedAtIso,
    contentSha256,
    signaturePngDataUrl: input.signaturePngDataUrl,
  })

  const pdfPath = `${effectiveOrgId}/${job.id}/waivers/${rendered.fileName}`
  const { error: pdfUpErr } = await client.storage
    .from('job-documents')
    .upload(pdfPath, rendered.bytes, { contentType: 'application/pdf', upsert: false })
  if (pdfUpErr) {
    throw new JobWaiverError('Could not save waiver PDF: ' + pdfUpErr.message, 500, 'pdf_upload_failed')
  }
  const { data: pdfUrlData } = client.storage.from('job-documents').getPublicUrl(pdfPath)
  const pdfPublicUrl = String(pdfUrlData?.publicUrl || '')
  if (!pdfPublicUrl) {
    throw new JobWaiverError('Could not resolve waiver PDF URL', 500, 'pdf_url_failed')
  }

  // File onto job_documents with type 'approval' (in job_documents_type_check
  // and visible to allocated trades when visible_to_trades = true).
  const { data: docRow, error: docErr } = await client
    .from('job_documents')
    .insert({
      job_id: job.id,
      type: 'approval',
      file_name: rendered.fileName,
      storage_url: pdfPath,
      pdf_url: pdfPublicUrl,
      visible_to_trades: true,
      data_snapshot_json: {
        source: 'on_site_waiver',
        waiver_id: waiverId,
        waiver_type: input.template.type,
        title: input.template.title,
        signer_name: input.signerName,
        signer_role: input.signerRole,
        content_sha256: contentSha256,
        signed_at: signedAtIso,
      },
    })
    .select('id, file_name, pdf_url')
    .single()
  if (docErr || !docRow?.id) {
    throw new JobWaiverError('Could not file waiver PDF on job: ' + (docErr?.message || 'insert failed'), 500, 'document_insert_failed')
  }

  // 3. Insert immutable job_waivers audit record
  const { data: waiverRow, error: waiverErr } = await client
    .from('job_waivers')
    .insert({
      id: waiverId,
      org_id: effectiveOrgId,
      job_id: job.id,
      waiver_type: input.template.type,
      title: input.template.title,
      clauses_json: input.template.clauses,
      custom_notes: input.customNotes,
      signer_name: input.signerName,
      signer_role: input.signerRole,
      acknowledged: true,
      signature_storage_path: sigPath,
      signature_media_id: mediaRow.id,
      document_id: docRow.id,
      pdf_url: pdfPublicUrl,
      content_sha256: contentSha256,
      capture_request_id: input.requestId,
      captured_by: actor.userId || null,
      captured_by_name: capturedByName,
      signed_at: signedAtIso,
    })
    .select(
      'id, job_id, waiver_type, title, clauses_json, custom_notes, signer_name, signer_role, acknowledged, signature_media_id, document_id, pdf_url, content_sha256, captured_by, captured_by_name, signed_at, created_at',
    )
    .single()
  if (waiverErr || !waiverRow) {
    throw new JobWaiverError('Could not save waiver record: ' + (waiverErr?.message || 'insert failed'), 500, 'waiver_insert_failed')
  }

  // 4. Non-blocking audit trail event on the job timeline
  try {
    const { error: evErr } = await client.from('job_events').insert({
      job_id: job.id,
      user_id: actor.userId || null,
      event_type: JOB_WAIVER_SIGNED_EVENT,
      detail_json: {
        waiver_id: waiverRow.id,
        waiver_type: input.template.type,
        title: input.template.title,
        signer_name: input.signerName,
        signer_role: input.signerRole,
        document_id: docRow.id,
        signature_media_id: mediaRow.id,
        content_sha256: contentSha256,
        emailed: false,
      },
    })
    if (evErr) {
      console.error('[ops-api] job waiver event insert failed:', evErr.message)
    }
  } catch (e) {
    console.error('[ops-api] job waiver event insert threw:', e instanceof Error ? e.message : String(e))
  }

  return {
    ok: true,
    idempotent_replay: false,
    waiver: waiverRow,
    document: {
      id: docRow.id,
      file_name: rendered.fileName,
      pdf_url: pdfPublicUrl,
    },
    emailed: false,
    sms_sent: false,
  }
}

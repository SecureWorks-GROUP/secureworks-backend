// On-site job waivers: templates, validation, immutable storage, PDF filing,
// and audit trail. Linked directly to the job; saves to job_waivers, job_media
// (phase = 'signature'), job_documents (type = 'approval', visible_to_trades =
// true), and job_events. Never sends email or SMS automatically.
//
// Two ways to sign (owner, 11 Dec 2026): in person on the technician's phone,
// or by a link the technician sends the client (job_waiver_links; the token is
// the credential). Both file through fileJobWaiver, so the record, the PDF and
// the audit trail are the same. Only the insured owner or their authorised
// representative may sign; a tenant never can (ML Builders, 4 Dec 2026).

import {
  buildWaiverPdfFileName,
  renderJobWaiverPdf,
  type JobWaiverPdfInput,
  type RenderedJobWaiverPdf,
} from './job_waiver_render.ts'

export const JOB_WAIVER_TYPES = [
  'authority_to_proceed',
  'restoration_equipment',
  'invasive_access',
  'refusal_of_works',
  'general_waiver',
] as const

export type JobWaiverType = (typeof JOB_WAIVER_TYPES)[number]

/** Roles offered to the signer. Only someone who can give authority. */
export const JOB_WAIVER_SIGNER_ROLES = [
  'insured',
  'authorised_representative',
] as const

/** Older roles still accepted (the old Trade app sends them); never offered. */
export const JOB_WAIVER_LEGACY_SIGNER_ROLES = ['client', 'homeowner'] as const

/** Never accepted: a tenant or occupant cannot give the owner's authority. */
export const JOB_WAIVER_REFUSED_SIGNER_ROLES = ['tenant', 'site_contact'] as const

export type JobWaiverSignerRole =
  | (typeof JOB_WAIVER_SIGNER_ROLES)[number]
  | (typeof JOB_WAIVER_LEGACY_SIGNER_ROLES)[number]

export const JOB_WAIVER_SIGNER_ROLE_LABELS: Record<JobWaiverSignerRole, string> = {
  insured: 'Insured property owner',
  authorised_representative: "Owner's authorised representative",
  client: 'Property owner',
  homeowner: 'Property owner',
}

export interface JobWaiverTemplate {
  type: JobWaiverType
  title: string
  short_label: string
  summary: string
  requires_custom_notes: boolean
  /** The technician signs too (in person, or before the link is sent). */
  requires_technician_signature: boolean
  notes_placeholder: string
  clauses: string[]
}

export const JOB_WAIVER_TEMPLATES: readonly JobWaiverTemplate[] = [
  {
    // From the authority page ML Builders' other restoration contractor uses
    // (Amber Rollo, 4 Dec 2026), in our own words: the insured and the
    // technician sign it every time we do invasive drying.
    type: 'authority_to_proceed',
    title: 'Authority to Proceed, Remove and Dispose',
    short_label: 'Authority to Proceed',
    summary: 'The insured owner authorises access, invasive drying and removal of items that cannot be saved. The insured and the technician both sign. Use it every time we do invasive drying.',
    requires_custom_notes: false,
    requires_technician_signature: true,
    notes_placeholder: 'Optional: rooms affected, what will be lifted or opened, items to be removed.',
    clauses: [
      'I am the insured owner of the property, or the owner\'s authorised representative, and I give SecureWorks Group access to the property to carry out the restoration works for this claim.',
      'I authorise SecureWorks Group to carry out any invasive works needed to dry, remediate or restore the property, such as lifting floor coverings, removing skirting or cabinetry, and opening wall, ceiling or floor linings.',
      'I authorise SecureWorks Group to remove and dispose of any contents, fixtures or building materials that cannot be saved.',
      'I am able to give this authority and I know of nothing that prevents me from giving it. A tenant or occupant who is not the owner cannot sign this form.',
      'I understand my insurer may not yet have approved the claim, and that removing and disposing of items does not mean the claim has been accepted.',
      'A list of the items removed will be given to my insurer, and a sample of any removed carpet or floor covering will be kept to show its quality, style and colour.',
    ],
  },
  {
    type: 'restoration_equipment',
    title: 'Restoration Equipment & Structural Drying Waiver',
    short_label: 'Drying Equipment',
    summary: 'Covers power use, operating noise, keeping equipment switched on, and drying timeframes.',
    requires_custom_notes: false,
    requires_technician_signature: false,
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
    requires_technician_signature: false,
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
    requires_technician_signature: false,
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
    requires_technician_signature: false,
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

export interface JobWaiverTechnicianSignature {
  name: string
  bytes: Uint8Array
  pngDataUrl: string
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
  technician: JobWaiverTechnicianSignature | null
}

export const SIGNER_NOT_AUTHORISED_MESSAGE =
  'Only the insured property owner or their authorised representative can sign. A tenant or occupant cannot.'

export function validateSignerRole(raw: unknown): JobWaiverSignerRole {
  const role = cleanSingleLine(raw || 'insured').toLowerCase()
  if ((JOB_WAIVER_REFUSED_SIGNER_ROLES as readonly string[]).includes(role)) {
    throw new JobWaiverError(SIGNER_NOT_AUTHORISED_MESSAGE, 400, 'signer_not_authorised')
  }
  if (
    !(JOB_WAIVER_SIGNER_ROLES as readonly string[]).includes(role) &&
    !(JOB_WAIVER_LEGACY_SIGNER_ROLES as readonly string[]).includes(role)
  ) {
    throw new JobWaiverError('Please choose who is signing', 400, 'invalid_signer_role')
  }
  return role as JobWaiverSignerRole
}

export function validateWaiverNotes(template: JobWaiverTemplate, raw: unknown): string | null {
  const notes = cleanMultiLine(raw)
  if (notes.length > 4000) {
    throw new JobWaiverError('Site notes must be 4000 characters or fewer', 400, 'notes_too_long')
  }
  if (template.requires_custom_notes && notes.length < 10) {
    throw new JobWaiverError('General waivers require at least 10 characters of site notes describing what is being waived', 400, 'custom_notes_required')
  }
  return notes || null
}

/**
 * The technician's signature. Required on a template that asks for it;
 * otherwise optional, but a signature always needs a name.
 */
export function validateTechnicianSignature(
  template: JobWaiverTemplate,
  name: unknown,
  png: unknown,
  fallbackName: string,
): JobWaiverTechnicianSignature | null {
  const hasPng = String(png ?? '').trim().length > 0
  if (!hasPng) {
    if (template.requires_technician_signature) {
      throw new JobWaiverError(
        'This form needs the technician\'s signature as well as the client\'s. Sign it in the SecureWorks Crew app.',
        400,
        'technician_signature_required',
      )
    }
    return null
  }
  const techName = cleanSingleLine(name) || cleanSingleLine(fallbackName)
  if (techName.length < 2 || techName.length > 120) {
    throw new JobWaiverError('Technician name must be between 2 and 120 characters', 400, 'invalid_technician_name')
  }
  let decoded
  try {
    decoded = decodeSignaturePngDataUrl(png)
  } catch (e) {
    if (e instanceof JobWaiverError) {
      throw new JobWaiverError('Technician signature: ' + e.message, 400, 'invalid_technician_signature')
    }
    throw e
  }
  return { name: techName, bytes: decoded.bytes, pngDataUrl: decoded.normalizedDataUrl }
}

export function validateJobWaiverSubmission(
  body: Record<string, unknown> | null | undefined,
  options: { technicianFallbackName?: string } = {},
): ValidatedJobWaiverInput {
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

  const signerRole = validateSignerRole(b.signer_role ?? b.signerRole)

  if (b.acknowledged !== true) {
    throw new JobWaiverError('The signer must tick the acknowledgement box before saving', 400, 'acknowledgement_required')
  }

  const customNotes = validateWaiverNotes(template, b.custom_notes ?? b.customNotes)

  const { bytes, normalizedDataUrl } = decodeSignaturePngDataUrl(b.signature_png ?? b.signaturePng)

  const technician = validateTechnicianSignature(
    template,
    b.technician_name ?? b.technicianName,
    b.technician_signature_png ?? b.technicianSignaturePng,
    options.technicianFallbackName || '',
  )

  return {
    jobId,
    requestId,
    template,
    signerName,
    signerRole,
    acknowledged: true,
    customNotes,
    signatureBytes: bytes,
    signaturePngDataUrl: normalizedDataUrl,
    technician,
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function computeWaiverContentSha256(
  input: ValidatedJobWaiverInput,
  via: { signedVia?: 'in_person' | 'link'; linkId?: string | null } = {},
): Promise<string> {
  const sigHash = await sha256Hex(input.signatureBytes)
  // deno-lint-ignore no-explicit-any
  const canonical: Record<string, any> = {
    job_id: input.jobId,
    waiver_type: input.template.type,
    title: input.template.title,
    clauses: input.template.clauses,
    custom_notes: input.customNotes || '',
    signer_name: input.signerName,
    signer_role: input.signerRole,
    acknowledged: true,
    signature_sha256: sigHash,
  }
  // Added only when present, so an in-person waiver with no technician
  // signature hashes exactly as it did before (retries stay idempotent).
  if (input.technician) {
    canonical.technician_name = input.technician.name
    canonical.technician_signature_sha256 = await sha256Hex(input.technician.bytes)
  }
  if (via.signedVia === 'link') {
    canonical.signed_via = 'link'
    canonical.link_id = via.linkId || ''
  }
  return await sha256Hex(new TextEncoder().encode(JSON.stringify(canonical)))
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
  newToken?: () => string
}

const WAIVER_SELECT =
  'id, job_id, waiver_type, title, clauses_json, custom_notes, signer_name, signer_role, acknowledged, signature_media_id, document_id, pdf_url, content_sha256, captured_by, captured_by_name, signed_at, created_at, technician_name, technician_signature_media_id, signed_via, link_id'

const LINK_SELECT =
  'id, org_id, job_id, waiver_type, custom_notes, token, create_request_id, technician_name, technician_signature_png, created_by, created_by_name, status, claim_request_id, waiver_id, expires_at, signed_at, cancelled_at, created_at'

/** Where the client opens a link. */
export const WAIVER_SIGN_PAGE_URL = 'https://secureworks-group.github.io/secureworks-ux/sign-waiver.html'
export const WAIVER_LINK_DAYS = 7

export function waiverLinkUrl(token: string): string {
  return `${WAIVER_SIGN_PAGE_URL}?t=${encodeURIComponent(token)}`
}

function newLinkToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function siteAddressOf(job: Record<string, unknown>): string {
  return [job.site_address, job.site_suburb]
    .map((s) => cleanSingleLine(s))
    .filter(Boolean)
    .join(', ')
}

function firstName(name: unknown): string {
  return cleanSingleLine(name).split(' ')[0] || ''
}

/** The text the technician sends with the link. Plain words, no dashes. */
export function waiverLinkMessage(opts: {
  clientName: string
  technicianName: string
  title: string
  siteAddress: string
  url: string
}): string {
  const hi = firstName(opts.clientName) ? `Hi ${firstName(opts.clientName)}, ` : 'Hi, '
  const who = firstName(opts.technicianName) ? `it's ${firstName(opts.technicianName)} from SecureWorks Group. ` : 'it\'s SecureWorks Group. '
  const where = opts.siteAddress ? ` for ${opts.siteAddress}` : ''
  return `${hi}${who}Please read and sign the ${opts.title}${where} here: ${opts.url}`
}

// deno-lint-ignore no-explicit-any
function publicLinkSummary(link: any) {
  const expired = link.status === 'pending' && Date.parse(link.expires_at) <= Date.now()
  return {
    id: link.id,
    waiver_type: link.waiver_type,
    status: expired ? 'expired' : link.status,
    url: link.status === 'pending' && !expired ? waiverLinkUrl(link.token) : null,
    technician_name: link.technician_name || null,
    created_by_name: link.created_by_name || null,
    waiver_id: link.waiver_id || null,
    expires_at: link.expires_at,
    signed_at: link.signed_at || null,
    created_at: link.created_at,
  }
}

// deno-lint-ignore no-explicit-any
async function loadJob(client: any, jobId: string, orgId: string | null) {
  const { data: job, error: jobErr } = await client
    .from('jobs')
    .select('id, org_id, job_number, client_name, client_phone, site_address, site_suburb, status, type')
    .eq('id', jobId)
    .maybeSingle()
  if (jobErr) throw jobErr
  if (!job || (orgId && job.org_id && String(job.org_id) !== String(orgId))) {
    throw new JobWaiverError('Job not found', 404, 'job_not_found')
  }
  return job
}

function assertJobOpen(job: Record<string, unknown>) {
  const jobStatus = String(job.status || '').toLowerCase()
  if (CLOSED_JOB_STATUSES.has(jobStatus)) {
    throw new JobWaiverError('Cannot attach a waiver to a cancelled or archived job', 409, 'job_closed')
  }
}

function signerRoleOptions() {
  return JOB_WAIVER_SIGNER_ROLES.map((value) => ({
    value,
    label: JOB_WAIVER_SIGNER_ROLE_LABELS[value],
  }))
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
  const job = await loadJob(client, cleanJobId, orgId)

  const { data: waivers, error: listErr } = await client
    .from('job_waivers')
    .select(WAIVER_SELECT)
    .eq('job_id', cleanJobId)
    .eq('org_id', job.org_id || orgId)
    .order('signed_at', { ascending: false })
  if (listErr) throw listErr

  const { data: links, error: linkErr } = await client
    .from('job_waiver_links')
    .select(LINK_SELECT)
    .eq('job_id', cleanJobId)
    .eq('org_id', job.org_id || orgId)
    .order('created_at', { ascending: false })
  if (linkErr) throw linkErr

  return {
    ok: true,
    job: {
      id: job.id,
      job_number: job.job_number || '',
      site_address: job.site_address || '',
      site_suburb: job.site_suburb || '',
      client_name: job.client_name || '',
      client_phone: job.client_phone || '',
      status: job.status || '',
      type: job.type || '',
    },
    templates: JOB_WAIVER_TEMPLATES,
    signer_roles: signerRoleOptions(),
    waivers: Array.isArray(waivers) ? waivers : [],
    links: (Array.isArray(links) ? links : [])
      .filter((l: Record<string, unknown>) => l.status !== 'cancelled')
      .map(publicLinkSummary),
  }
}

interface FileWaiverOptions {
  signedVia: 'in_person' | 'link'
  linkId: string | null
  signerIp: string | null
  signerUserAgent: string | null
}

/**
 * The one filing path. Saves the signature(s), renders and files the PDF,
 * writes the waiver record and the job event. Idempotent on input.requestId.
 */
async function fileJobWaiver(
  // deno-lint-ignore no-explicit-any
  client: any,
  // deno-lint-ignore no-explicit-any
  job: any,
  input: ValidatedJobWaiverInput,
  actor: JobWaiverActor,
  options: FileWaiverOptions,
  deps: SubmitJobWaiverDeps,
) {
  const effectiveOrgId = String(job.org_id || actor.orgId)
  const contentSha256 = await computeWaiverContentSha256(input, {
    signedVia: options.signedVia,
    linkId: options.linkId,
  })

  const { data: existing, error: existingErr } = await client
    .from('job_waivers')
    .select(WAIVER_SELECT)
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
  const siteAddress = siteAddressOf(job)

  // deno-lint-ignore no-explicit-any
  async function saveSignature(bytes: Uint8Array, path: string, label: string): Promise<{ id: any }> {
    const { error: upErr } = await client.storage
      .from('job-photos')
      .upload(path, bytes, { contentType: 'image/png', upsert: false })
    if (upErr) {
      throw new JobWaiverError('Could not save signature image: ' + upErr.message, 500, 'signature_upload_failed')
    }
    const { data: urlData } = client.storage.from('job-photos').getPublicUrl(path)
    const { data: row, error: mediaErr } = await client
      .from('job_media')
      .insert({
        job_id: job.id,
        type: 'photo',
        phase: 'signature',
        storage_url: String(urlData?.publicUrl || path),
        label,
        uploaded_by: actor.userId || null,
      })
      .select('id')
      .single()
    if (mediaErr || !row?.id) {
      throw new JobWaiverError('Could not record signature media: ' + (mediaErr?.message || 'insert failed'), 500, 'signature_media_failed')
    }
    return row
  }

  // 1. Signatures: the client's, then the technician's when given.
  const sigPath = `${effectiveOrgId}/${job.id}/signatures/waiver-${waiverId}.png`
  const mediaRow = await saveSignature(input.signatureBytes, sigPath, `Waiver signature - ${input.template.short_label}`)
  let techPath: string | null = null
  // deno-lint-ignore no-explicit-any
  let techMedia: any = null
  if (input.technician) {
    techPath = `${effectiveOrgId}/${job.id}/signatures/waiver-${waiverId}-technician.png`
    techMedia = await saveSignature(
      input.technician.bytes,
      techPath,
      `Technician signature - ${input.template.short_label}`,
    )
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
    technicianName: input.technician?.name || null,
    technicianSignaturePngDataUrl: input.technician?.pngDataUrl || null,
    signedVia: options.signedVia,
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
        technician_name: input.technician?.name || null,
        signed_via: options.signedVia,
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
      technician_name: input.technician?.name || null,
      technician_signature_storage_path: techPath,
      technician_signature_media_id: techMedia?.id || null,
      signed_via: options.signedVia,
      link_id: options.linkId,
      signer_ip: options.signerIp,
      signer_user_agent: options.signerUserAgent,
      document_id: docRow.id,
      pdf_url: pdfPublicUrl,
      content_sha256: contentSha256,
      capture_request_id: input.requestId,
      captured_by: actor.userId || null,
      captured_by_name: capturedByName,
      signed_at: signedAtIso,
    })
    .select(WAIVER_SELECT)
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
        technician_name: input.technician?.name || null,
        signed_via: options.signedVia,
        link_id: options.linkId,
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

export async function submitJobWaiverAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  body: Record<string, unknown>,
  actor: JobWaiverActor,
  deps: SubmitJobWaiverDeps = {},
) {
  const input = validateJobWaiverSubmission(body, { technicianFallbackName: actor.name })
  const job = await loadJob(client, input.jobId, actor.orgId)
  assertJobOpen(job)
  return await fileJobWaiver(client, job, input, actor, {
    signedVia: 'in_person',
    linkId: null,
    signerIp: null,
    signerUserAgent: null,
  }, deps)
}

// ── Sign by link ──

/**
 * The technician makes a link for the client. The technician signs first
 * when the form asks for it; the link carries that signature until the client
 * signs. Sends nothing: the app hands the link to the phone's own share sheet.
 */
export async function createWaiverLinkAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  body: Record<string, unknown>,
  actor: JobWaiverActor,
  deps: SubmitJobWaiverDeps = {},
) {
  const b = body && typeof body === 'object' ? body : {}
  const jobId = cleanSingleLine(b.job_id ?? b.jobId)
  if (!UUID_RE.test(jobId)) throw new JobWaiverError('Valid job_id is required', 400, 'invalid_job_id')
  const requestId = cleanSingleLine(b.request_id ?? b.requestId)
  if (!UUID_RE.test(requestId)) {
    throw new JobWaiverError('Valid request_id (UUID) is required', 400, 'invalid_request_id')
  }
  const template = getJobWaiverTemplate(String(b.waiver_type ?? b.waiverType ?? ''))
  if (!template) throw new JobWaiverError('Please choose a valid waiver template', 400, 'invalid_waiver_type')
  const customNotes = validateWaiverNotes(template, b.custom_notes ?? b.customNotes)
  const technician = validateTechnicianSignature(
    template,
    b.technician_name ?? b.technicianName,
    b.technician_signature_png ?? b.technicianSignaturePng,
    actor.name,
  )

  const job = await loadJob(client, jobId, actor.orgId)
  assertJobOpen(job)
  const siteAddress = siteAddressOf(job)
  const reply = (link: Record<string, unknown>, replay: boolean) => {
    const url = waiverLinkUrl(String(link.token))
    return {
      ok: true,
      idempotent_replay: replay,
      link: { ...publicLinkSummary(link), url },
      message_text: waiverLinkMessage({
        clientName: String(job.client_name || ''),
        technicianName: String(link.technician_name || actor.name || ''),
        title: template.title,
        siteAddress,
        url,
      }),
      client_phone: job.client_phone || null,
      sms_sent: false,
      emailed: false,
    }
  }

  const { data: existing, error: exErr } = await client
    .from('job_waiver_links')
    .select(LINK_SELECT)
    .eq('create_request_id', requestId)
    .maybeSingle()
  if (exErr) throw exErr
  if (existing) {
    if (String(existing.job_id) !== jobId || existing.waiver_type !== template.type) {
      throw new JobWaiverError('This request ID was already used for another link. Refresh and try again.', 409, 'waiver_request_conflict')
    }
    return reply(existing, true)
  }

  const now = deps.nowIso ? deps.nowIso() : new Date().toISOString()
  const expiresAt = new Date(Date.parse(now) + WAIVER_LINK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const { data: link, error: insErr } = await client
    .from('job_waiver_links')
    .insert({
      org_id: String(job.org_id || actor.orgId),
      job_id: job.id,
      waiver_type: template.type,
      custom_notes: customNotes,
      token: deps.newToken ? deps.newToken() : newLinkToken(),
      create_request_id: requestId,
      technician_name: technician?.name || null,
      technician_signature_png: technician?.pngDataUrl || null,
      created_by: actor.userId || null,
      created_by_name: cleanSingleLine(actor.name) || null,
      status: 'pending',
      expires_at: expiresAt,
    })
    .select(LINK_SELECT)
    .single()
  if (insErr || !link) {
    throw new JobWaiverError('Could not make the link: ' + (insErr?.message || 'insert failed'), 500, 'link_insert_failed')
  }

  try {
    await client.from('job_events').insert({
      job_id: job.id,
      user_id: actor.userId || null,
      event_type: 'job_waiver_link_created',
      detail_json: { link_id: link.id, waiver_type: template.type, expires_at: expiresAt, sms_sent: false },
    })
  } catch (e) {
    console.error('[ops-api] waiver link event insert threw:', e instanceof Error ? e.message : String(e))
  }

  return reply(link, false)
}

/** The technician or office stops a link that has not been signed. */
export async function cancelWaiverLinkAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  body: Record<string, unknown>,
  actor: JobWaiverActor,
) {
  const linkId = cleanSingleLine(body?.link_id ?? body?.linkId)
  if (!UUID_RE.test(linkId)) throw new JobWaiverError('Valid link_id is required', 400, 'invalid_link_id')
  const { data: updated, error } = await client
    .from('job_waiver_links')
    .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', linkId)
    .eq('org_id', actor.orgId)
    .eq('status', 'pending')
    .select('id, job_id, status')
  if (error) throw error
  if (!Array.isArray(updated) || updated.length === 0) {
    throw new JobWaiverError('That link is already signed or stopped.', 409, 'link_not_pending')
  }
  return { ok: true, link_id: linkId, status: 'cancelled' }
}

/** The job id behind a link, for the trade access check before cancelling. */
// deno-lint-ignore no-explicit-any
export async function waiverLinkJobId(client: any, linkId: string): Promise<string | null> {
  const id = cleanSingleLine(linkId)
  if (!UUID_RE.test(id)) return null
  const { data } = await client.from('job_waiver_links').select('job_id').eq('id', id).maybeSingle()
  return data?.job_id ? String(data.job_id) : null
}

// deno-lint-ignore no-explicit-any
async function loadLinkByToken(client: any, token: unknown) {
  const t = String(token ?? '').trim()
  if (t.length < 32 || t.length > 128 || !/^[A-Za-z0-9_-]+$/.test(t)) {
    throw new JobWaiverError('This link is not valid. Ask SecureWorks Group to send it again.', 404, 'link_not_found')
  }
  const { data: link, error } = await client
    .from('job_waiver_links')
    .select(LINK_SELECT)
    .eq('token', t)
    .maybeSingle()
  if (error) throw error
  if (!link) {
    throw new JobWaiverError('This link is not valid. Ask SecureWorks Group to send it again.', 404, 'link_not_found')
  }
  return link
}

// deno-lint-ignore no-explicit-any
async function signedCopyOf(client: any, waiverId: string | null) {
  if (!waiverId) return null
  const { data } = await client
    .from('job_waivers')
    .select('signer_name, signed_at, pdf_url')
    .eq('id', waiverId)
    .maybeSingle()
  return data ? { signer_name: data.signer_name, signed_at: data.signed_at, pdf_url: data.pdf_url } : null
}

/** What the client sees when they open the link. The token is the credential. */
export async function readWaiverLinkPublicAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  token: unknown,
) {
  const link = await loadLinkByToken(client, token)
  const template = getJobWaiverTemplate(link.waiver_type)
  if (!template) throw new JobWaiverError('This form is no longer available.', 410, 'template_retired')
  const job = await loadJob(client, String(link.job_id), String(link.org_id))
  const expired = link.status === 'pending' && Date.parse(link.expires_at) <= Date.now()
  const status = link.status === 'cancelled' ? 'cancelled' : expired ? 'expired' : link.status
  return {
    ok: true,
    status,
    company: {
      name: 'SecureWorks Group',
      phone: '+61 489 267 771',
      email: 'admin@secureworkswa.com.au',
    },
    job: {
      job_number: job.job_number || '',
      site_address: siteAddressOf(job),
      client_name: job.client_name || '',
    },
    waiver: {
      type: template.type,
      title: template.title,
      clauses: template.clauses,
      custom_notes: link.custom_notes || null,
    },
    technician_name: link.technician_name || link.created_by_name || null,
    technician_signed: Boolean(link.technician_signature_png),
    signer_roles: signerRoleOptions(),
    expires_at: link.expires_at,
    signed: link.status === 'signed' ? await signedCopyOf(client, link.waiver_id) : null,
  }
}

/** The client signs from the link. Files exactly as an in-person signing. */
export async function signWaiverLinkAction(
  // deno-lint-ignore no-explicit-any
  client: any,
  body: Record<string, unknown>,
  meta: { ip: string | null; userAgent: string | null },
  deps: SubmitJobWaiverDeps = {},
) {
  const b = body && typeof body === 'object' ? body : {}
  const link = await loadLinkByToken(client, b.token ?? b.t)
  const requestId = cleanSingleLine(b.request_id ?? b.requestId)
  if (!UUID_RE.test(requestId)) {
    throw new JobWaiverError('Please refresh the page and sign again.', 400, 'invalid_request_id')
  }
  if (link.status === 'cancelled') {
    throw new JobWaiverError('This link was stopped. Ask SecureWorks Group to send a new one.', 410, 'link_cancelled')
  }
  if (link.status === 'pending' && Date.parse(link.expires_at) <= Date.now()) {
    throw new JobWaiverError('This link has expired. Ask SecureWorks Group to send a new one.', 410, 'link_expired')
  }
  if ((link.status === 'signed' || link.status === 'signing') && link.claim_request_id !== requestId) {
    throw new JobWaiverError('This form has already been signed.', 409, 'link_already_signed')
  }

  const template = getJobWaiverTemplate(link.waiver_type)
  if (!template) throw new JobWaiverError('This form is no longer available.', 410, 'template_retired')
  const signerName = cleanSingleLine(b.signer_name ?? b.signerName)
  if (signerName.length < 2 || signerName.length > 120) {
    throw new JobWaiverError('Please type your full name', 400, 'invalid_signer_name')
  }
  const signerRole = validateSignerRole(b.signer_role ?? b.signerRole)
  if (b.acknowledged !== true) {
    throw new JobWaiverError('Please tick the box to say you have read and agree', 400, 'acknowledgement_required')
  }
  const signature = decodeSignaturePngDataUrl(b.signature_png ?? b.signaturePng)
  let technician: JobWaiverTechnicianSignature | null = null
  if (link.technician_signature_png) {
    const decoded = decodeSignaturePngDataUrl(link.technician_signature_png)
    technician = {
      name: String(link.technician_name || link.created_by_name || 'SecureWorks Group technician'),
      bytes: decoded.bytes,
      pngDataUrl: decoded.normalizedDataUrl,
    }
  }
  const input: ValidatedJobWaiverInput = {
    jobId: String(link.job_id),
    requestId,
    template,
    signerName,
    signerRole,
    acknowledged: true,
    customNotes: link.custom_notes || null,
    signatureBytes: signature.bytes,
    signaturePngDataUrl: signature.normalizedDataUrl,
    technician,
  }

  const job = await loadJob(client, String(link.job_id), String(link.org_id))
  assertJobOpen(job)

  // Claim the link so two people cannot both sign it.
  if (link.status === 'pending') {
    const { data: claimed, error: claimErr } = await client
      .from('job_waiver_links')
      .update({ status: 'signing', claim_request_id: requestId, updated_at: new Date().toISOString() })
      .eq('id', link.id)
      .eq('status', 'pending')
      .select('id')
    if (claimErr) throw claimErr
    if (!Array.isArray(claimed) || claimed.length === 0) {
      throw new JobWaiverError('This form has already been signed.', 409, 'link_already_signed')
    }
  }

  const actor: JobWaiverActor = {
    userId: String(link.created_by || ''),
    orgId: String(link.org_id),
    name: String(link.technician_name || link.created_by_name || 'SecureWorks Group'),
  }
  let filed
  try {
    filed = await fileJobWaiver(client, job, input, actor, {
      signedVia: 'link',
      linkId: String(link.id),
      signerIp: meta.ip ? cleanSingleLine(meta.ip).slice(0, 100) : null,
      signerUserAgent: meta.userAgent ? cleanSingleLine(meta.userAgent).slice(0, 400) : null,
    }, deps)
  } catch (e) {
    // Release the claim so the client can try again.
    await client
      .from('job_waiver_links')
      .update({ status: 'pending', claim_request_id: null, updated_at: new Date().toISOString() })
      .eq('id', link.id)
      .eq('status', 'signing')
      .eq('claim_request_id', requestId)
    throw e
  }

  const { error: doneErr } = await client
    .from('job_waiver_links')
    .update({
      status: 'signed',
      waiver_id: filed.waiver.id,
      signed_at: filed.waiver.signed_at,
      updated_at: new Date().toISOString(),
    })
    .eq('id', link.id)
    .eq('claim_request_id', requestId)
  if (doneErr) console.error('[ops-api] waiver link mark signed failed:', doneErr.message)

  return {
    ok: true,
    idempotent_replay: filed.idempotent_replay,
    signed: {
      signer_name: filed.waiver.signer_name,
      signed_at: filed.waiver.signed_at,
      pdf_url: filed.document.pdf_url,
    },
  }
}

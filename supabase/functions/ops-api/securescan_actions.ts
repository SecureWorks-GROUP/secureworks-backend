// ════════════════════════════════════════════════════════════
// SecureScan (LiDAR + Non-LiDAR Walk-through) read & photo promotion actions
//
//   GET  ops-api?action=scan_jobs_for_job[&job_id=<uuid>][&limit=20]
//   GET  ops-api?action=scan_job_detail&(scan_job_id=<uuid>|job_id=<uuid>)
//   POST ops-api?action=scan_job_promote_photos
//        { scan_job_id, job_id?, photos?: [{ path, label?, phase? }] }
//
// Lets operators and Claude/Jarvis read field scans, manual floor plans, voice
// transcripts, moisture readings, moisture physics totals, and signed photo/audio
// URLs directly off a SecureSuite job without manual file drops.
// ════════════════════════════════════════════════════════════

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SCAN_FILES_BUCKET = 'scan-files'
export const JOB_PHOTOS_BUCKET = 'job-photos'
export const SCAN_SIGNED_URL_SECONDS = 7200
export const SCAN_PROMOTE_MAX_PHOTOS = 40

export class SecureScanActionError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'SecureScanActionError'
    this.code = code
    this.status = status
  }
}

export interface ScanFileManifestEntry {
  path: string
  kind: string
  bytes: number | null
  sha256: string | null
  updated_at: string | null
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function asList(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[] : []
}

function cleanText(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function normaliseManifest(raw: unknown): ScanFileManifestEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ScanFileManifestEntry[] = []
  for (const item of raw) {
    const obj = asObj(item)
    const path = cleanText(obj.path)
    if (!path || path.includes('..')) continue
    out.push({
      path,
      kind: cleanText(obj.kind) || 'data',
      bytes: typeof obj.bytes === 'number' && Number.isFinite(obj.bytes) ? obj.bytes : null,
      sha256: cleanText(obj.sha256) || null,
      updated_at: cleanText(obj.updated_at) || null,
    })
  }
  return out
}

/** Strips any legacy inline `data:image/...;base64,...` strings from a plan before returning JSON. */
export function stripInlinePhotoDataUrls(planRaw: unknown): Record<string, unknown> {
  const plan = { ...asObj(planRaw) }
  if (!plan.markup || typeof plan.markup !== 'object') return plan
  const markup = { ...asObj(plan.markup) }

  const cleanPhotoVal = (val: unknown, fallbackPath: string | null): unknown => {
    if (typeof val === 'string' && val.toLowerCase().startsWith('data:image/')) {
      return fallbackPath
    }
    return val
  }

  const cleanEntry = (entry: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...entry }
    const id = cleanText(copy.id)
    const photoFile = cleanText(copy.photoFile) || (id ? `photos/${id}.jpg` : null)
    if ('photo' in copy) copy.photo = cleanPhotoVal(copy.photo, photoFile)
    if (Array.isArray(copy.history)) {
      copy.history = asList(copy.history).map((h, i) => ({
        ...h,
        ...('photo' in h ? { photo: cleanPhotoVal(h.photo, id ? `photos/${id}-h${i + 1}.jpg` : null) } : {}),
      }))
    }
    if (Array.isArray(copy.photos)) {
      copy.photos = asList(copy.photos).map((p, i) => ({
        ...p,
        ...('photo' in p ? { photo: cleanPhotoVal(p.photo, id ? `photos/${id}-${i + 1}.jpg` : null) } : {}),
      }))
    }
    return copy
  }

  for (const key of ['readings', 'sources', 'removals', 'photoMarkups']) {
    if (Array.isArray(markup[key])) {
      markup[key] = asList(markup[key]).map(cleanEntry)
    }
  }
  if (markup.brand && typeof markup.brand === 'object' && !Array.isArray(markup.brand)) {
    const brand = { ...asObj(markup.brand) }
    if (typeof brand.logo === 'string' && brand.logo.toLowerCase().startsWith('data:image/')) {
      const ext = brand.logo.toLowerCase().startsWith('data:image/png') ? 'png' : 'jpg'
      brand.logo = cleanText(brand.logoFile) || `photos/brand-logo.${ext}`
    }
    markup.brand = brand
  }
  plan.markup = markup
  return plan
}

/** Builds a compact summary of a `scan_jobs` row for listings and Claude orientation. */
export function summariseScanJobRow(row: Record<string, unknown>) {
  const plan = stripInlinePhotoDataUrls(row.plan)
  const rooms = asList(plan.rooms)
  const walls = asList(plan.walls)
  const markup = asObj(plan.markup)
  const readings = asList(markup.readings)
  const sources = asList(markup.sources)
  const removals = asList(markup.removals)
  const equipment = asList(markup.equipment)
  const notes = asList(markup.notes)
  const affected = asList(markup.affected)
  const visits = asList(markup.visits)
  const photoMarkups = asList(markup.photoMarkups)
  const reportFindings = asObj(asObj(markup.report).findings)
  const files = normaliseManifest(row.files)
  const moistureSolved = asObj(asObj(markup.moistureModel).solved)
  const totalAreaM2 = Math.round(
    rooms.reduce((sum, r) => sum + (typeof r.area === 'number' && Number.isFinite(r.area) ? r.area : 0), 0) * 100,
  ) / 100

  const photoFiles = files.filter((f) => f.kind === 'photo' || f.kind === 'photo_full')
  const audioFiles = files.filter((f) => f.kind === 'audio')
  const scanSource = cleanText(plan.scanSource) || (files.some((f) => f.kind === 'room' || f.kind === 'model') ? 'lidar' : (rooms.length > 0 ? 'manual' : 'photos_only'))

  return {
    id: cleanText(row.id),
    org_id: cleanText(row.org_id),
    job_id: cleanText(row.job_id) || null,
    title: cleanText(row.title),
    site_address: cleanText(row.site_address),
    revision: typeof row.revision === 'number' ? row.revision : 1,
    submission_state: cleanText(row.submission_state) || (cleanText(plan.submittedAt) ? 'submitted' : 'capturing'),
    submitted_at: cleanText(row.submitted_at) || cleanText(plan.submittedAt) || null,
    submitted_revision: typeof row.submitted_revision === 'number' ? row.submitted_revision : null,
    updated_at: cleanText(row.updated_at) || null,
    created_at: cleanText(row.created_at) || null,
    scan_source: scanSource,
    room_count: rooms.length,
    wall_count: walls.length,
    total_area_m2: totalAreaM2,
    reading_count: readings.length,
    source_count: sources.length,
    removal_count: removals.length,
    equipment_count: equipment.length,
    affected_area_count: affected.length,
    visit_count: visits.length,
    photo_markup_count: photoMarkups.length,
    has_report_findings: Object.keys(reportFindings).length > 0,
    voice_note_count: notes.length,
    photo_file_count: photoFiles.length,
    audio_file_count: audioFiles.length,
    file_count: files.length,
    moisture_totals: Object.keys(asObj(moistureSolved.totals)).length > 0 ? moistureSolved.totals : null,
    second_source_likely: moistureSolved.secondSourceLikely === true,
  }
}

export function scanObjectPath(orgId: string, scanJobId: string, relPath: string): string {
  const cleanRel = relPath.replace(/^\/+/, '')
  if (!cleanRel || cleanRel.includes('..')) {
    throw new SecureScanActionError('invalid_file_path', `Unsafe file path: ${relPath}`, 400)
  }
  return `${orgId.toLowerCase()}/${scanJobId.toLowerCase()}/${cleanRel}`
}

export function buildPhotoLabelMap(plan: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>()
  const markup = asObj(plan.markup)
  for (const s of asList(markup.sources)) {
    const id = cleanText(s.id)
    const label = cleanText(s.label) || 'Water source'
    if (id) {
      map.set(`photos/${id}.jpg`, label)
      map.set(`photos/${id}-full.jpg`, label)
    }
    const pf = cleanText(s.photoFile)
    if (pf) map.set(pf, label)
  }
  for (const r of asList(markup.readings)) {
    const id = cleanText(r.id)
    const val = typeof r.value === 'number' && Number.isFinite(r.value) ? `${r.value}%` : ''
    const mat = cleanText(r.material)
    const note = cleanText(r.note)
    const label = [val, mat, note].filter(Boolean).join(' · ') || 'Site photo'
    if (id) {
      map.set(`photos/${id}.jpg`, label)
      map.set(`photos/${id}-full.jpg`, label)
    }
    const pf = cleanText(r.photoFile)
    if (pf) map.set(pf, label)
  }
  for (const rem of asList(markup.removals)) {
    const id = cleanText(rem.id)
    const baseLabel = [cleanText(rem.material) || cleanText(rem.item), cleanText(rem.note) || cleanText(rem.label)]
      .filter(Boolean).join(' · ') || 'Strip-out removal'
    if (id) {
      if (!map.has(`photos/${id}.jpg`)) map.set(`photos/${id}.jpg`, baseLabel)
      if (!map.has(`photos/${id}-full.jpg`)) map.set(`photos/${id}-full.jpg`, baseLabel)
    }
    const pf = cleanText(rem.photoFile)
    if (pf && !map.has(pf)) map.set(pf, baseLabel)
    if (Array.isArray(rem.photos)) {
      for (let i = 0; i < rem.photos.length; i++) {
        const entry = rem.photos[i]
        if (typeof entry === 'string') {
          const p = cleanText(entry)
          if (p && !p.toLowerCase().startsWith('data:') && !map.has(p)) map.set(p, baseLabel)
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const po = asObj(entry)
          const pLabel = cleanText(po.label) || cleanText(po.note) || baseLabel
          const pPath = cleanText(po.photoFile) || (cleanText(po.photo).toLowerCase().startsWith('data:') ? '' : cleanText(po.photo))
          if (pPath && !map.has(pPath)) map.set(pPath, pLabel)
          if (id && !map.has(`photos/${id}-${i + 1}.jpg`)) map.set(`photos/${id}-${i + 1}.jpg`, pLabel)
        }
      }
    }
  }
  for (const pm of asList(markup.photoMarkups)) {
    const id = cleanText(pm.id)
    const label = cleanText(pm.title) || cleanText(pm.label) || cleanText(pm.caption) || cleanText(pm.note) || 'Marked-up site photo'
    if (id) {
      if (!map.has(`photos/${id}.jpg`)) map.set(`photos/${id}.jpg`, label)
      if (!map.has(`photos/${id}-full.jpg`)) map.set(`photos/${id}-full.jpg`, label)
    }
    const pf = cleanText(pm.photoFile)
    if (pf && !map.has(pf)) map.set(pf, label)
    const p = cleanText(pm.photo)
    if (p && !p.toLowerCase().startsWith('data:') && !map.has(p)) map.set(p, label)
  }
  return map
}

export async function listScanJobsAction(client: any, params: URLSearchParams) {
  const jobId = cleanText(params.get('job_id') || params.get('jobId'))
  if (jobId && !UUID_RE.test(jobId)) {
    throw new SecureScanActionError('job_id_invalid', 'job_id must be a UUID', 400)
  }
  const rawLimit = Number(params.get('limit') || '20')
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 50) : 20

  let q = client
    .from('scan_jobs')
    .select('id, org_id, job_id, title, site_address, plan, files, revision, submission_state, submitted_at, submitted_revision, created_at, updated_at, deleted_at')
    .is('deleted_at', null)

  if (jobId) q = q.eq('job_id', jobId)

  const { data, error } = await q.order('updated_at', { ascending: false }).limit(limit)
  if (error) throw error
  const rows = Array.isArray(data) ? data : []
  return {
    ok: true,
    job_id: jobId || null,
    count: rows.length,
    scan_jobs: rows.map((r) => summariseScanJobRow(asObj(r))),
  }
}

export async function getScanJobDetailAction(client: any, params: URLSearchParams) {
  const scanJobId = cleanText(params.get('scan_job_id') || params.get('scanJobId') || params.get('id'))
  const jobId = cleanText(params.get('job_id') || params.get('jobId'))
  if (!scanJobId && !jobId) {
    throw new SecureScanActionError('missing_id', 'Provide scan_job_id or job_id', 400)
  }
  if (scanJobId && !UUID_RE.test(scanJobId)) {
    throw new SecureScanActionError('scan_job_id_invalid', 'scan_job_id must be a UUID', 400)
  }
  if (jobId && !UUID_RE.test(jobId)) {
    throw new SecureScanActionError('job_id_invalid', 'job_id must be a UUID', 400)
  }

  let q = client
    .from('scan_jobs')
    .select('id, org_id, job_id, title, site_address, plan, files, revision, submission_state, submitted_at, submitted_revision, created_at, updated_at, deleted_at')
    .is('deleted_at', null)

  if (scanJobId) {
    q = q.eq('id', scanJobId).limit(1)
  } else {
    q = q.eq('job_id', jobId).order('updated_at', { ascending: false }).limit(1)
  }

  const { data, error } = await q
  if (error) throw error
  const row = Array.isArray(data) ? data[0] : data
  if (!row) {
    throw new SecureScanActionError('scan_job_not_found', 'No SecureScan capture found for that ID', 404)
  }

  const rowObj = asObj(row)
  const summary = summariseScanJobRow(rowObj)
  const plan = stripInlinePhotoDataUrls(rowObj.plan)
  const markup = asObj(plan.markup)
  const files = normaliseManifest(rowObj.files)
  const labelMap = buildPhotoLabelMap(plan)
  const includeUrls = params.get('include_urls') !== 'false'

  const filesWithUrls: Array<Record<string, unknown>> = []
  for (const f of files) {
    const objectPath = scanObjectPath(summary.org_id, summary.id, f.path)
    let signedUrl: string | null = null
    if (includeUrls && ['photo', 'photo_full', 'audio', 'transcript', 'thumbnail', 'model'].includes(f.kind)) {
      const { data: signed, error: signErr } = await client.storage
        .from(SCAN_FILES_BUCKET)
        .createSignedUrl(objectPath, SCAN_SIGNED_URL_SECONDS)
      if (!signErr && signed?.signedUrl) signedUrl = signed.signedUrl
    }
    filesWithUrls.push({
      ...f,
      object_path: objectPath,
      label: labelMap.get(f.path) || null,
      signed_url: signedUrl,
    })
  }

  const voiceNotes = asList(markup.notes).map((n) => ({
    id: cleanText(n.id),
    t: cleanText(n.t),
    text: cleanText(n.text),
    source: cleanText(n.source) || 'voice',
    audio: cleanText(n.audio) || null,
  }))

  const rawFindings = asObj(markup.report).findings
  const reportFindings = rawFindings && typeof rawFindings === 'object' && !Array.isArray(rawFindings)
    ? (rawFindings as Record<string, unknown>)
    : null

  return {
    ok: true,
    summary,
    voice_notes: voiceNotes,
    transcript_text: voiceNotes.map((n) => n.text).filter(Boolean).join('\n'),
    rooms: asList(plan.rooms),
    walls: asList(plan.walls),
    openings: asList(plan.openings),
    readings: asList(markup.readings),
    sources: asList(markup.sources),
    removals: asList(markup.removals),
    equipment: asList(markup.equipment),
    affected: asList(markup.affected),
    visits: asList(markup.visits),
    photo_markups: asList(markup.photoMarkups),
    report_findings: reportFindings,
    moisture_model: asObj(markup.moistureModel),
    plan,
    files: filesWithUrls,
  }
}

export interface PromoteScanPhotosDeps {
  bindCycle: (client: any, jobId: string) => Promise<{ attendance_cycle_id: string; cycle_attribution: string } | null>
  defaultOrgId: string
}

export async function promoteScanPhotosAction(
  client: any,
  body: Record<string, unknown>,
  deps: PromoteScanPhotosDeps,
) {
  const scanJobId = cleanText(body.scan_job_id || body.scanJobId)
  if (!UUID_RE.test(scanJobId)) {
    throw new SecureScanActionError('scan_job_id_invalid', 'scan_job_id must be a UUID', 400)
  }

  const { data: scanRow, error: scanErr } = await client
    .from('scan_jobs')
    .select('id, org_id, job_id, plan, files, deleted_at')
    .eq('id', scanJobId)
    .is('deleted_at', null)
    .maybeSingle()
  if (scanErr) throw scanErr
  if (!scanRow) {
    throw new SecureScanActionError('scan_job_not_found', 'SecureScan job not found', 404)
  }

  const jobId = cleanText(body.job_id || body.jobId) || cleanText(scanRow.job_id)
  if (!UUID_RE.test(jobId)) {
    throw new SecureScanActionError('job_id_required', 'Link this scan to a SecureSuite job or pass job_id', 400)
  }

  const { data: jobRow, error: jobErr } = await client
    .from('jobs')
    .select('id, job_number')
    .eq('id', jobId)
    .maybeSingle()
  if (jobErr) throw jobErr
  if (!jobRow) {
    throw new SecureScanActionError('job_not_found', 'Target SecureSuite job not found', 404)
  }

  const manifest = normaliseManifest(scanRow.files)
  const manifestByPath = new Map(manifest.map((f) => [f.path, f]))
  const plan = stripInlinePhotoDataUrls(scanRow.plan)
  const labelMap = buildPhotoLabelMap(plan)

  // Choose requested photos, or default to best-res unique photos (preferring -full.jpg over preview).
  let requested: Array<{ path: string; label?: string; phase?: string }>
  if (Array.isArray(body.photos) && body.photos.length > 0) {
    requested = asList(body.photos).map((p) => ({
      path: cleanText(p.path),
      label: cleanText(p.label) || undefined,
      phase: cleanText(p.phase) || undefined,
    })).filter((p) => Boolean(p.path))
  } else {
    const fullPaths = manifest.filter((f) => f.kind === 'photo_full').map((f) => f.path)
    const fullBases = new Set(fullPaths.map((p) => p.replace(/-full\.jpg$/i, '.jpg')))
    const previewOnly = manifest
      .filter((f) => f.kind === 'photo' && !fullBases.has(f.path))
      .map((f) => f.path)
    requested = [...fullPaths, ...previewOnly].map((path) => ({ path }))
  }

  if (requested.length === 0) {
    return { ok: true, scan_job_id: scanJobId, job_id: jobId, promoted: [], skipped: [], count: 0 }
  }
  if (requested.length > SCAN_PROMOTE_MAX_PHOTOS) {
    throw new SecureScanActionError(
      'too_many_photos',
      `Promote at most ${SCAN_PROMOTE_MAX_PHOTOS} photos per call (got ${requested.length})`,
      400,
    )
  }

  // Idempotency: check existing job_media rows tagged from this scan_job_id.
  const { data: existingMedia } = await client
    .from('job_media')
    .select('id, notes')
    .eq('job_id', jobId)
    .ilike('notes', `%[securescan:${scanJobId}:%`)
  const alreadyPromoted = new Set<string>()
  for (const m of Array.isArray(existingMedia) ? existingMedia : []) {
    const notes = cleanText((m as Record<string, unknown>).notes)
    const match = notes.match(/\[securescan:[^:]+:([^\]]+)\]/)
    if (match?.[1]) alreadyPromoted.add(match[1])
  }

  const mediaCycle = await deps.bindCycle(client, jobId)
  const promoted: Array<{ path: string; media_id: string; storage_url: string; label: string }> = []
  const skipped: Array<{ path: string; reason: string }> = []

  for (const item of requested) {
    if (!manifestByPath.has(item.path)) {
      skipped.push({ path: item.path, reason: 'not_in_manifest' })
      continue
    }
    if (alreadyPromoted.has(item.path)) {
      skipped.push({ path: item.path, reason: 'already_promoted' })
      continue
    }

    const srcObjPath = scanObjectPath(cleanText(scanRow.org_id), scanJobId, item.path)
    const { data: blob, error: dlErr } = await client.storage.from(SCAN_FILES_BUCKET).download(srcObjPath)
    if (dlErr || !blob) {
      skipped.push({ path: item.path, reason: 'download_failed' })
      continue
    }
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const ext = item.path.toLowerCase().endsWith('.png') ? 'png' : 'jpg'
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg'
    const photoId = crypto.randomUUID()
    const destPath = `${deps.defaultOrgId}/${jobId}/photos/${photoId}.${ext}`

    const { error: upErr } = await client.storage
      .from(JOB_PHOTOS_BUCKET)
      .upload(destPath, bytes, { contentType: mime, upsert: false })
    if (upErr) throw upErr

    const { data: pub } = client.storage.from(JOB_PHOTOS_BUCKET).getPublicUrl(destPath)
    const label = item.label || labelMap.get(item.path) || 'SecureScan site photo'
    const phase = item.phase || 'inspection'
    const marker = `[securescan:${scanJobId}:${item.path}]`

    const insertRow: Record<string, unknown> = {
      job_id: jobId,
      type: 'photo',
      storage_url: pub.publicUrl,
      thumbnail_url: pub.publicUrl,
      label,
      phase,
      uploaded_by: null,
      notes: `Promoted from SecureScan ${marker}`,
    }
    if (mediaCycle) {
      insertRow.attendance_cycle_id = mediaCycle.attendance_cycle_id
      insertRow.cycle_attribution = mediaCycle.cycle_attribution
    }

    const { data: mediaRecord, error: mediaErr } = await client
      .from('job_media')
      .insert(insertRow)
      .select('id')
      .single()
    if (mediaErr) throw mediaErr

    await client.from('job_events').insert({
      job_id: jobId,
      user_id: null,
      event_type: 'photo_added',
      detail_json: {
        media_id: mediaRecord.id,
        phase,
        label,
        source: 'securescan',
        scan_job_id: scanJobId,
        scan_path: item.path,
      },
    })

    promoted.push({ path: item.path, media_id: mediaRecord.id, storage_url: pub.publicUrl, label })
  }

  return {
    ok: true,
    scan_job_id: scanJobId,
    job_id: jobId,
    job_number: jobRow.job_number,
    promoted,
    skipped,
    count: promoted.length,
  }
}

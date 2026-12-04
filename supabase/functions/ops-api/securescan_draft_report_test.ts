// deno-lint-ignore-file no-explicit-any
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import {
  assessScanSubmissionCompleteness,
  claimScanJobDraftReportAction,
  fileScanJobDraftReportAction,
  listPendingScanSubmissionsAction,
  SECURESCAN_DRAFT_DOCUMENT_KIND,
} from './securescan_draft_report.ts'
import { SecureScanActionError } from './securescan_actions.ts'

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SCAN_COMPLETE_ID = '11111111-1111-1111-1111-111111111111'
const SCAN_INCOMPLETE_ID = '33333333-3333-3333-3333-333333333333'
const SCAN_UNLINKED_ID = '44444444-4444-4444-4444-444444444444'
const JOB_ID = '22222222-2222-2222-2222-222222222222'
const VALID_SHA = 'a'.repeat(64)

function makeDeidentifiedCompleteScan(revision = 3) {
  return {
    id: SCAN_COMPLETE_ID,
    org_id: ORG_ID,
    job_id: JOB_ID,
    title: '14 Sample Crescent, Suburbia WA 6000 · SWRESTO-990001',
    site_address: '14 Sample Crescent, Suburbia WA 6000',
    revision,
    submission_state: 'submitted',
    submitted_at: '2026-12-04T01:00:00Z',
    submitted_revision: revision,
    created_at: '2026-12-04T00:30:00Z',
    updated_at: '2026-12-04T01:00:00Z',
    deleted_at: null,
    plan: {
      version: 2,
      scanSource: 'manual',
      submittedAt: '2026-12-04T01:00:00Z',
      rooms: [
        { id: 'r1', name: 'Utility Room', area: 6.0, polygon: [[0, 0], [3, 0], [3, 2], [0, 2]] },
      ],
      walls: [{ id: 'w1', a: [0, 0], b: [3, 0], height: 2.4 }],
      openings: [],
      markup: {
        notes: [
          { id: 'n1', t: '2026-12-04T00:45:00Z', text: 'Reported pipe fitting leak behind utility wall; occupant reports plumber tightened fitting.', source: 'voice' },
        ],
        sources: [
          { id: 's1', label: 'Reported pipe fitting leak', photoFile: 'photos/s1.jpg' },
        ],
        readings: [
          { id: 'm1', kind: 'reading', value: 52.4, material: 'wall', note: 'Lower corner base', photoFile: 'photos/m1-full.jpg' },
          { id: 'm2', kind: 'reading', value: 10.2, material: 'wall', note: 'Upper dry control', photoFile: 'photos/m2-full.jpg' },
        ],
        removals: [],
        equipment: [],
      },
    },
    files: [
      { path: 'photos/s1.jpg', kind: 'photo', bytes: 42000, sha256: '111', updated_at: '2026-12-04T00:40:00Z' },
      { path: 'photos/m1-full.jpg', kind: 'photo_full', bytes: 81000, sha256: '222', updated_at: '2026-12-04T00:42:00Z' },
      { path: 'photos/m2-full.jpg', kind: 'photo_full', bytes: 79000, sha256: '333', updated_at: '2026-12-04T00:43:00Z' },
    ],
  }
}

function makeDeidentifiedIncompleteScan(revision = 2) {
  return {
    id: SCAN_INCOMPLETE_ID,
    org_id: ORG_ID,
    job_id: JOB_ID,
    title: '22 Placeholder Ave, Exampletown WA 6001 · SWRESTO-990002',
    site_address: '22 Placeholder Ave, Exampletown WA 6001',
    revision,
    submission_state: 'submitted',
    submitted_at: '2026-12-04T01:15:00Z',
    submitted_revision: revision,
    created_at: '2026-12-04T01:10:00Z',
    updated_at: '2026-12-04T01:15:00Z',
    deleted_at: null,
    plan: {
      version: 2,
      scanSource: 'photos_only',
      submittedAt: '2026-12-04T01:15:00Z',
      rooms: [],
      walls: [],
      openings: [],
      markup: {
        notes: [],
        sources: [],
        readings: [],
        removals: [],
        equipment: [],
      },
    },
    files: [
      { path: 'photos/p1.jpg', kind: 'photo', bytes: 35000, sha256: '444', updated_at: '2026-12-04T01:12:00Z' },
    ],
  }
}

interface FakeDbState {
  scanJobs: Record<string, Record<string, unknown>>
  jobs: Record<string, Record<string, unknown>>
  documents: Array<Record<string, unknown>>
  events: Array<Record<string, unknown>>
  simulateUniqueViolationOnInsert?: boolean
}

function makeFakeClient(state: FakeDbState) {
  return {
    from(table: string) {
      if (table === 'scan_jobs') {
        const filters: Array<(row: Record<string, unknown>) => boolean> = []
        let pendingUpdate: Record<string, unknown> | null = null
        const b: any = {
          select() { return b },
          update(patch: Record<string, unknown>) {
            pendingUpdate = patch
            return b
          },
          is(col: string, val: unknown) {
            filters.push((r) => r[col] === val)
            return b
          },
          eq(col: string, val: unknown) {
            filters.push((r) => r[col] === val)
            if (pendingUpdate) {
              // Apply update lazily on await via thenable below.
            }
            return b
          },
          order() { return b },
          limit(n: number) {
            const rows = Object.values(state.scanJobs).filter((r) => filters.every((fn) => fn(r))).slice(0, n)
            return Promise.resolve({ data: rows, error: null })
          },
          maybeSingle() {
            const rows = Object.values(state.scanJobs).filter((r) => filters.every((fn) => fn(r)))
            return Promise.resolve({ data: rows[0] || null, error: null })
          },
          then(resolve: (v: unknown) => void) {
            if (pendingUpdate) {
              for (const r of Object.values(state.scanJobs)) {
                if (filters.every((fn) => fn(r))) {
                  Object.assign(r, pendingUpdate)
                }
              }
            }
            resolve({ data: null, error: null })
          },
        }
        return b
      }

      if (table === 'jobs') {
        let idFilter = ''
        const b: any = {
          select() { return b },
          eq(_col: string, val: string) {
            idFilter = val
            return b
          },
          maybeSingle() {
            return Promise.resolve({ data: state.jobs[idFilter] || null, error: null })
          },
        }
        return b
      }

      if (table === 'job_documents') {
        const filters: Array<(row: Record<string, unknown>) => boolean> = []
        const b: any = {
          select() { return b },
          eq(col: string, val: unknown) {
            filters.push((r) => r[col] === val)
            return b
          },
          order() { return b },
          limit(n: number) {
            const rows = state.documents.filter((r) => filters.every((fn) => fn(r))).slice(0, n)
            return Promise.resolve({ data: rows, error: null })
          },
          insert(row: Record<string, unknown>) {
            return {
              select() {
                return {
                  single() {
                    const meta = (row.metadata || {}) as Record<string, unknown>
                    const dup = state.documents.find((d) => {
                      const dm = (d.metadata || {}) as Record<string, unknown>
                      return d.job_id === row.job_id &&
                        d.type === 'other' &&
                        dm.restoration_document === SECURESCAN_DRAFT_DOCUMENT_KIND &&
                        dm.scan_job_id === meta.scan_job_id &&
                        dm.scan_revision === meta.scan_revision
                    })
                    if (dup || state.simulateUniqueViolationOnInsert) {
                      return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
                    }
                    const created = {
                      ...row,
                      id: `doc-${state.documents.length + 1}`,
                      created_at: '2026-12-04T01:05:00Z',
                    }
                    state.documents.push(created)
                    return Promise.resolve({ data: created, error: null })
                  },
                }
              },
            }
          },
        }
        return b
      }

      if (table === 'job_events') {
        return {
          insert(row: Record<string, unknown>) {
            state.events.push(row)
            return Promise.resolve({ data: row, error: null })
          },
        }
      }

      throw new Error(`Unexpected table: ${table}`)
    },
  }
}

Deno.test('complete submission claims, files private office-only draft, and blocks duplicates on same revision', async () => {
  const state: FakeDbState = {
    scanJobs: { [SCAN_COMPLETE_ID]: makeDeidentifiedCompleteScan(3) },
    jobs: {
      [JOB_ID]: {
        id: JOB_ID,
        job_number: 'SWRESTO-990001',
        site_address: '14 Sample Crescent, Suburbia WA 6000',
        metadata: { builder_claim_ref: 'CLM-99001', builder_po_number: 'PO-99001' },
      },
    },
    documents: [],
    events: [],
  }
  const client = makeFakeClient(state)

  // 1. Pending list finds the submitted scan
  const pending = await listPendingScanSubmissionsAction(client, new URLSearchParams({ submission_state: 'submitted' }))
  assertEquals(pending.count, 1)
  assertEquals((pending.submissions[0].completeness as Record<string, unknown>).status, 'complete')
  assertEquals(pending.submissions[0].already_drafted, false)

  // 2. Claim succeeds and moves submission_state to processing
  const claim1 = await claimScanJobDraftReportAction(client, { scan_job_id: SCAN_COMPLETE_ID })
  assertEquals(claim1.status, 'ready_to_render')
  assertEquals(claim1.duplicate, false)
  assertEquals(claim1.scan_revision, 3)
  assertEquals(state.scanJobs[SCAN_COMPLETE_ID].submission_state, 'processing')

  // 3. File private draft PDF
  const filed = await fileScanJobDraftReportAction(client, {
    scan_job_id: SCAN_COMPLETE_ID,
    job_id: JOB_ID,
    scan_revision: 3,
    report_kind: 'initial',
    file_name: 'SWRESTO-990001-rev3-initial-draft.pdf',
    storage_path: `securescan-drafts/${JOB_ID}/${SCAN_COMPLETE_ID}-rev3-initial-draft.pdf`,
    pdf_url: 'https://storage.example/job-documents/securescan-drafts/rev3.pdf',
    pdf_sha256: VALID_SHA,
    page_count: 8,
    embedded_photo_count: 3,
    rulebook_version: '2026-12-04',
    completeness: claim1.completeness,
  })
  assertEquals(filed.status, 'drafted')
  assertEquals(filed.duplicate, false)
  assertEquals(filed.visible_to_trades, false)
  assertEquals(filed.sent_to_client, false)
  assertEquals(state.scanJobs[SCAN_COMPLETE_ID].submission_state, 'drafted')
  assertEquals(state.documents.length, 1)
  assertEquals(state.documents[0].type, 'other')
  assertEquals(state.documents[0].visible_to_trades, false)
  assertEquals(state.events.length, 1)

  // 4. Duplicate claim for the same revision (3) is an idempotent no-op
  const claimDup = await claimScanJobDraftReportAction(client, { scan_job_id: SCAN_COMPLETE_ID })
  assertEquals(claimDup.status, 'already_drafted')
  assertEquals(claimDup.duplicate, true)
  assertEquals((claimDup.existing_document as Record<string, unknown>).id, filed.document_id)

  // 5. Duplicate file call for the same revision (3) creates zero duplicate rows/events
  const fileDup = await fileScanJobDraftReportAction(client, {
    scan_job_id: SCAN_COMPLETE_ID,
    job_id: JOB_ID,
    scan_revision: 3,
    report_kind: 'initial',
    file_name: 'SWRESTO-990001-rev3-initial-draft.pdf',
    storage_path: `securescan-drafts/${JOB_ID}/${SCAN_COMPLETE_ID}-rev3-initial-draft.pdf`,
    pdf_url: 'https://storage.example/job-documents/securescan-drafts/rev3.pdf',
    pdf_sha256: VALID_SHA,
    page_count: 8,
    embedded_photo_count: 3,
    rulebook_version: '2026-12-04',
    completeness: claim1.completeness,
  })
  assertEquals(fileDup.status, 'already_drafted')
  assertEquals(fileDup.duplicate, true)
  assertEquals(state.documents.length, 1)
  assertEquals(state.events.length, 1)

  // 6. Newer revision (4) after scan edit is cleanly admitted & filed separately
  state.scanJobs[SCAN_COMPLETE_ID].revision = 4
  state.scanJobs[SCAN_COMPLETE_ID].submitted_revision = 4
  state.scanJobs[SCAN_COMPLETE_ID].submission_state = 'submitted'
  const claimRev4 = await claimScanJobDraftReportAction(client, { scan_job_id: SCAN_COMPLETE_ID })
  assertEquals(claimRev4.status, 'ready_to_render')
  assertEquals(claimRev4.scan_revision, 4)

  const filedRev4 = await fileScanJobDraftReportAction(client, {
    scan_job_id: SCAN_COMPLETE_ID,
    job_id: JOB_ID,
    scan_revision: 4,
    report_kind: 'initial',
    file_name: 'SWRESTO-990001-rev4-initial-draft.pdf',
    storage_path: `securescan-drafts/${JOB_ID}/${SCAN_COMPLETE_ID}-rev4-initial-draft.pdf`,
    pdf_url: 'https://storage.example/job-documents/securescan-drafts/rev4.pdf',
    pdf_sha256: 'b'.repeat(64),
    page_count: 9,
    embedded_photo_count: 3,
    rulebook_version: '2026-12-04',
    completeness: claimRev4.completeness,
  })
  assertEquals(filedRev4.status, 'drafted')
  assertEquals(state.documents.length, 2)
  assertEquals(state.events.length, 2)
})

Deno.test('incomplete submission is classified honestly with missing_items and unlinked/capturing scans refuse cleanly', async () => {
  const incomplete = makeDeidentifiedIncompleteScan(2)
  const comp = assessScanSubmissionCompleteness(incomplete)
  assertEquals(comp.status, 'incomplete')
  assertEquals(comp.missing_items.length, 3)

  const state: FakeDbState = {
    scanJobs: {
      [SCAN_INCOMPLETE_ID]: incomplete,
      [SCAN_UNLINKED_ID]: {
        ...makeDeidentifiedIncompleteScan(1),
        id: SCAN_UNLINKED_ID,
        job_id: null,
      },
    },
    jobs: {
      [JOB_ID]: {
        id: JOB_ID,
        job_number: 'SWRESTO-990002',
        site_address: '22 Placeholder Ave, Exampletown WA 6001',
        metadata: {},
      },
    },
    documents: [],
    events: [],
  }
  const client = makeFakeClient(state)

  // Unlinked scan refuses cleanly with 409 scan_job_unlinked
  await assertRejects(
    () => claimScanJobDraftReportAction(client, { scan_job_id: SCAN_UNLINKED_ID }),
    SecureScanActionError,
    'not linked to a SecureSuite job',
  )

  // Linked incomplete submission still claims with honest missing_items
  const claimIncomplete = await claimScanJobDraftReportAction(client, { scan_job_id: SCAN_INCOMPLETE_ID })
  assertEquals(claimIncomplete.status, 'ready_to_render')
  assertEquals((claimIncomplete.completeness as Record<string, unknown>).status, 'incomplete')

  // Capturing scan refuses unless allow_capturing: true
  state.scanJobs[SCAN_INCOMPLETE_ID].submission_state = 'capturing'
  await assertRejects(
    () => claimScanJobDraftReportAction(client, { scan_job_id: SCAN_INCOMPLETE_ID }),
    SecureScanActionError,
    'capturing state',
  )
})

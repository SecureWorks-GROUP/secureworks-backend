import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import {
  buildPhotoLabelMap,
  getScanJobDetailAction,
  listScanJobsAction,
  promoteScanPhotosAction,
  SecureScanActionError,
  stripInlinePhotoDataUrls,
  summariseScanJobRow,
} from './securescan_actions.ts'

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SCAN_ID = '11111111-1111-1111-1111-111111111111'
const JOB_ID = '22222222-2222-2222-2222-222222222222'

const SAMPLE_ROW = {
  id: SCAN_ID,
  org_id: ORG_ID,
  job_id: JOB_ID,
  title: '12 Sample Rd, Gwelup · SWRESTO-261801',
  site_address: '12 Sample Rd, Gwelup',
  revision: 3,
  created_at: '2026-12-01T05:00:00Z',
  updated_at: '2026-12-01T05:10:00Z',
  deleted_at: null,
  plan: {
    version: 1,
    scanSource: 'manual',
    submittedAt: '2026-12-01T05:09:00Z',
    rooms: [
      { id: 'r1', name: 'Laundry', area: 4.32, polygon: [[0, 0], [2.4, 0], [2.4, 1.8], [0, 1.8]] },
    ],
    walls: [{ id: 'w1', a: [0, 0], b: [2.4, 0], height: 2.4 }],
    openings: [],
    markup: {
      notes: [
        { id: 'n1', t: '2026-12-01T05:02:00Z', text: 'Flexi hose burst under laundry trough', source: 'voice', audio: 'audio/001.m4a' },
      ],
      sources: [
        { id: 's1', label: 'Burst flexi hose', photo: 'data:image/jpeg;base64,/9j/AAAA', photoFile: 'photos/s1.jpg' },
      ],
      readings: [
        { id: 'm1', kind: 'reading', value: 57, material: 'wall', note: 'Behind laundry trough', photo: 'data:image/jpeg;base64,/9j/BBBB', photoFile: 'photos/m1.jpg' },
      ],
      removals: [],
      equipment: [],
      moistureModel: { solved: { totals: { wallLiningM2: { total: 2.4 } }, secondSourceLikely: false } },
    },
  },
  files: [
    { path: 'photos/m1.jpg', kind: 'photo', bytes: 12000, sha256: 'aaa', updated_at: '2026-12-01T05:05:00Z' },
    { path: 'photos/m1-full.jpg', kind: 'photo_full', bytes: 88000, sha256: 'bbb', updated_at: '2026-12-01T05:05:00Z' },
    { path: 'audio/001.m4a', kind: 'audio', bytes: 42000, sha256: 'ccc', updated_at: '2026-12-01T05:06:00Z' },
  ],
}

Deno.test('stripInlinePhotoDataUrls replaces base64 strings with relative photo paths', () => {
  const cleaned = stripInlinePhotoDataUrls(SAMPLE_ROW.plan)
  const markup = cleaned.markup as Record<string, unknown>
  const readings = markup.readings as Record<string, unknown>[]
  const sources = markup.sources as Record<string, unknown>[]
  assertEquals(readings[0].photo, 'photos/m1.jpg')
  assertEquals(sources[0].photo, 'photos/s1.jpg')
})

Deno.test('summariseScanJobRow extracts counts, manual source, submission state and labels', () => {
  const summary = summariseScanJobRow(SAMPLE_ROW)
  assertEquals(summary.scan_source, 'manual')
  assertEquals(summary.submission_state, 'submitted')
  assertEquals(summary.room_count, 1)
  assertEquals(summary.total_area_m2, 4.32)
  assertEquals(summary.voice_note_count, 1)
  assertEquals(summary.reading_count, 1)
  assertEquals(summary.photo_file_count, 2)
  const labels = buildPhotoLabelMap(stripInlinePhotoDataUrls(SAMPLE_ROW.plan))
  assertEquals(labels.get('photos/m1-full.jpg'), '57% · wall · Behind laundry trough')
})

Deno.test('listScanJobsAction and getScanJobDetailAction return transcript and signed URLs', async () => {
  const fakeClient = {
    from() {
      const builder: any = {
        select() { return builder },
        is() { return builder },
        eq() { return builder },
        order() { return builder },
        limit() { return Promise.resolve({ data: [SAMPLE_ROW], error: null }) },
      }
      return builder
    },
    storage: {
      from() {
        return {
          createSignedUrl(path: string) {
            return Promise.resolve({ data: { signedUrl: `https://signed.example/${path}` }, error: null })
          },
        }
      },
    },
  }

  const list = await listScanJobsAction(fakeClient, new URLSearchParams({ job_id: JOB_ID }))
  assertEquals(list.count, 1)
  assertEquals(list.scan_jobs[0].id, SCAN_ID)

  const detail = await getScanJobDetailAction(fakeClient, new URLSearchParams({ job_id: JOB_ID }))
  assertEquals(detail.transcript_text, 'Flexi hose burst under laundry trough')
  assertEquals(detail.files.length, 3)
  assertEquals(detail.files[1].signed_url, `https://signed.example/${ORG_ID}/${SCAN_ID}/photos/m1-full.jpg`)
  assertEquals(detail.files[1].label, '57% · wall · Behind laundry trough')
})

Deno.test('promoteScanPhotosAction promotes full-res photos once and skips already promoted', async () => {
  const insertedMedia: Record<string, unknown>[] = []
  const insertedEvents: Record<string, unknown>[] = []

  const fakeClient = {
    from(table: string) {
      if (table === 'scan_jobs') {
        const b: any = {
          select() { return b },
          eq() { return b },
          is() { return b },
          maybeSingle() { return Promise.resolve({ data: SAMPLE_ROW, error: null }) },
        }
        return b
      }
      if (table === 'jobs') {
        const b: any = {
          select() { return b },
          eq() { return b },
          maybeSingle() { return Promise.resolve({ data: { id: JOB_ID, job_number: 'SWRESTO-261801' }, error: null }) },
        }
        return b
      }
      if (table === 'job_media') {
        const b: any = {
          select() { return b },
          eq() { return b },
          ilike() { return Promise.resolve({ data: insertedMedia, error: null }) },
          insert(row: Record<string, unknown>) {
            const rec = { id: `media-${insertedMedia.length + 1}`, ...row }
            insertedMedia.push(rec)
            return {
              select() {
                return {
                  single() { return Promise.resolve({ data: { id: rec.id }, error: null }) },
                }
              },
            }
          },
        }
        return b
      }
      if (table === 'job_events') {
        return {
          insert(ev: Record<string, unknown>) {
            insertedEvents.push(ev)
            return Promise.resolve({ error: null })
          },
        }
      }
      throw new Error(`Unexpected table ${table}`)
    },
    storage: {
      from(bucket: string) {
        if (bucket === 'scan-files') {
          return {
            download() {
              return Promise.resolve({ data: new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), error: null })
            },
          }
        }
        return {
          upload() { return Promise.resolve({ error: null }) },
          getPublicUrl(path: string) { return { data: { publicUrl: `https://pub.example/${path}` } } },
        }
      },
    },
  }

  const deps = {
    bindCycle: () => Promise.resolve({ attendance_cycle_id: 'cycle-1', cycle_attribution: 'current_cycle' }),
    defaultOrgId: ORG_ID,
  }

  const first = await promoteScanPhotosAction(fakeClient, { scan_job_id: SCAN_ID }, deps)
  assertEquals(first.count, 1) // picks m1-full.jpg and deduplicates m1.jpg preview
  assertEquals(first.promoted[0].path, 'photos/m1-full.jpg')
  assertEquals(first.promoted[0].label, '57% · wall · Behind laundry trough')
  assertEquals(insertedEvents.length, 1)

  const second = await promoteScanPhotosAction(fakeClient, { scan_job_id: SCAN_ID }, deps)
  assertEquals(second.count, 0)
  assertEquals(second.skipped[0].reason, 'already_promoted')

  await assertRejects(
    () => promoteScanPhotosAction(fakeClient, { scan_job_id: 'not-a-uuid' }, deps),
    SecureScanActionError,
  )
})

Deno.test('V2 contract: strips brand.logo base64, selects submission lifecycle columns, surfaces V2 fields and labels removal/markup photos', async () => {
  const selectColumns: string[] = []
  const v2Row = {
    ...SAMPLE_ROW,
    submission_state: 'reviewed',
    submitted_at: '2026-12-03T01:00:00Z',
    submitted_revision: 3,
    plan: {
      ...SAMPLE_ROW.plan,
      markup: {
        ...SAMPLE_ROW.plan.markup,
        brand: { name: 'SecureWorks Group', logo: 'data:image/png;base64,iVBORw0KGgo=' },
        affected: [
          { id: 'a1', label: 'Hallway wet zone', indicative: true, method: 'scrub', polygon: [[0, 0], [2, 0], [2, 1], [0, 1]] },
        ],
        visits: [
          { id: 'v1', n: 1, type: 'initial', date: '2026-12-03' },
          { id: 'v2', n: 2, type: 'monitoring', date: '2026-12-06' },
        ],
        removals: [
          {
            id: 'rm1',
            material: 'plasterboard',
            note: 'Laundry wall A',
            photos: [{ photo: 'photos/rm1-1.jpg', label: 'Wet plasterboard strip-out' }],
          },
        ],
        photoMarkups: [
          { id: 'pm1', title: 'Vanity wall markup', photoFile: 'photos/pm1-full.jpg' },
        ],
        report: {
          findings: {
            cause: { title: 'Flexi hose under trough', status: 'confirmed', text: 'Confirmed leak.' },
            found: [{ area: 'Laundry', text: 'Elevated reading behind trough', readings: '1 (57%)' }],
          },
        },
      },
    },
    files: [
      ...SAMPLE_ROW.files,
      { path: 'photos/rm1-1.jpg', kind: 'photo', bytes: 24000, sha256: 'ddd', updated_at: '2026-12-03T01:05:00Z' },
      { path: 'photos/pm1-full.jpg', kind: 'photo_full', bytes: 64000, sha256: 'eee', updated_at: '2026-12-03T01:06:00Z' },
    ],
  }

  const cleaned = stripInlinePhotoDataUrls(v2Row.plan)
  const cleanedBrand = (cleaned.markup as Record<string, unknown>).brand as Record<string, unknown>
  assertEquals(cleanedBrand.logo, 'photos/brand-logo.png')

  const fakeClient = {
    from() {
      const builder: any = {
        select(cols: string) { selectColumns.push(cols); return builder },
        is() { return builder },
        eq() { return builder },
        order() { return builder },
        limit() { return Promise.resolve({ data: [v2Row], error: null }) },
      }
      return builder
    },
    storage: {
      from() {
        return {
          createSignedUrl(path: string) {
            return Promise.resolve({ data: { signedUrl: `https://signed.example/${path}` }, error: null })
          },
        }
      },
    },
  }

  const list = await listScanJobsAction(fakeClient, new URLSearchParams({ job_id: JOB_ID }))
  assertEquals(list.scan_jobs[0].submission_state, 'reviewed')
  assertEquals(list.scan_jobs[0].submitted_revision, 3)
  assertEquals(list.scan_jobs[0].affected_area_count, 1)
  assertEquals(list.scan_jobs[0].visit_count, 2)
  assertEquals(list.scan_jobs[0].photo_markup_count, 1)
  assertEquals(list.scan_jobs[0].has_report_findings, true)

  const detail = await getScanJobDetailAction(fakeClient, new URLSearchParams({ job_id: JOB_ID }))
  assertEquals(detail.affected.length, 1)
  assertEquals(detail.visits.length, 2)
  assertEquals(detail.photo_markups.length, 1)
  assertEquals(Boolean(detail.report_findings), true)
  assertEquals(detail.files.find((f) => f.path === 'photos/rm1-1.jpg')?.label, 'Wet plasterboard strip-out')
  assertEquals(detail.files.find((f) => f.path === 'photos/pm1-full.jpg')?.label, 'Vanity wall markup')
  assertEquals(selectColumns.every((c) => c.includes('submission_state') && c.includes('submitted_revision')), true)
})

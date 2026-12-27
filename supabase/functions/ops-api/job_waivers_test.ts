import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import {
  JOB_WAIVER_TEMPLATES,
  JOB_WAIVER_SIGNED_EVENT,
  JobWaiverError,
  createWaiverLinkAction,
  cancelWaiverLinkAction,
  listJobWaiversAction,
  readWaiverLinkPublicAction,
  signWaiverLinkAction,
  submitJobWaiverAction,
  validateJobWaiverSubmission,
  waiverLinkMessage,
} from './job_waivers.ts'
import {
  buildWaiverPdfFileName,
  formatWaiverAwstTimestamp,
  sanitiseWaiverPdfText,
} from './job_waiver_render.ts'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const JOB_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const REQ_ID = '44444444-4444-4444-8444-444444444444'
const WAIVER_ID = '55555555-5555-4555-8555-555555555555'

function makeValidPngDataUrl(): string {
  const bytes = new Uint8Array(128)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0)
  for (let i = 8; i < bytes.length; i++) bytes[i] = i % 251
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return `data:image/png;base64,${btoa(bin)}`
}

function makeFakeClient(initialJob?: Record<string, unknown> | null) {
  const state = {
    jobs: initialJob === null ? [] : [initialJob ?? {
      id: JOB_ID,
      org_id: ORG_ID,
      job_number: 'SWRESTO-261999',
      client_name: 'Sam Sample',
      site_address: '10 Test Street',
      site_suburb: 'Joondalup WA 6027',
      status: 'in_progress',
      type: 'restoration',
    }],
    job_waivers: [] as Array<Record<string, unknown>>,
    job_waiver_links: [] as Array<Record<string, unknown>>,
    job_media: [] as Array<Record<string, unknown>>,
    job_documents: [] as Array<Record<string, unknown>>,
    job_events: [] as Array<Record<string, unknown>>,
    uploads: [] as Array<{ bucket: string; path: string; contentType: string; size: number }>,
  }

  let seq = 1
  const nextUuid = () => `99999999-9999-4999-8999-${String(seq++).padStart(12, '0')}`

  const client = {
    storage: {
      from(bucket: string) {
        return {
          upload(path: string, bytes: Uint8Array, opts: { contentType: string }) {
            state.uploads.push({ bucket, path, contentType: opts.contentType, size: bytes.length })
            return Promise.resolve({ data: { path }, error: null })
          },
          getPublicUrl(path: string) {
            return { data: { publicUrl: `https://storage.example.test/${bucket}/${path}` } }
          },
        }
      },
    },
    from(table: string) {
      const filters: Array<{ col: string; val: unknown }> = []
      const rowsFor = () => (state as Record<string, unknown>)[table] as Array<Record<string, unknown>>
      const applyFilters = () =>
        rowsFor().filter((row) => filters.every((f) => String(row[f.col] ?? '') === String(f.val ?? '')))

      const query = {
        select(_cols: string) {
          return query
        },
        eq(col: string, val: unknown) {
          filters.push({ col, val })
          return query
        },
        order(_col: string, _opts?: Record<string, unknown>) {
          return Promise.resolve({ data: applyFilters(), error: null })
        },
        update(patch: Record<string, unknown>) {
          const upd = {
            eq(col: string, val: unknown) {
              filters.push({ col, val })
              return upd
            },
            select(_cols: string) {
              const hit = applyFilters()
              for (const row of hit) Object.assign(row, patch)
              return Promise.resolve({ data: hit.map((r) => ({ ...r })), error: null })
            },
            then(resolve: (v: unknown) => unknown) {
              const hit = applyFilters()
              for (const row of hit) Object.assign(row, patch)
              return Promise.resolve({ data: null, error: null }).then(resolve)
            },
          }
          return upd
        },
        maybeSingle() {
          const found = applyFilters()[0] ?? null
          return Promise.resolve({ data: found, error: null })
        },
        insert(payload: Record<string, unknown>) {
          const row = {
            id: payload.id || nextUuid(),
            created_at: '2026-12-04T02:00:00.000Z',
            ...payload,
          }
          rowsFor().push(row)
          const done = Promise.resolve({ data: row, error: null })
          return {
            select(_cols: string) {
              return {
                single: () => done,
              }
            },
            then: done.then.bind(done),
          }
        },
      }
      return query
    },
  }

  return { client, state }
}

Deno.test('job waivers: all 5 templates exist, use SecureWorks Group branding, and contain no em/en dashes', () => {
  assertEquals(JOB_WAIVER_TEMPLATES.map((t) => t.type), [
    'authority_to_proceed',
    'restoration_equipment',
    'invasive_access',
    'refusal_of_works',
    'general_waiver',
  ])
  for (const tpl of JOB_WAIVER_TEMPLATES) {
    const allText = [tpl.title, tpl.short_label, tpl.summary, tpl.notes_placeholder, ...tpl.clauses].join('\n')
    assertEquals(/[\u2013\u2014]/.test(allText), false, `Em/en dash found in ${tpl.type}`)
    assertEquals(/SecureWorks WA/i.test(allText), false, `Retired brand found in ${tpl.type}`)
  }
})

Deno.test('job waivers: validation rejects missing ack, bad signature bytes, and short general waiver notes', () => {
  const png = makeValidPngDataUrl()
  let errCode = ''
  try {
    validateJobWaiverSubmission({
      job_id: JOB_ID,
      request_id: REQ_ID,
      waiver_type: 'invasive_access',
      signer_name: 'Sam Sample',
      signer_role: 'homeowner',
      acknowledged: false,
      signature_png: png,
    })
  } catch (e) {
    errCode = e instanceof JobWaiverError ? e.code : ''
  }
  assertEquals(errCode, 'acknowledgement_required')

  errCode = ''
  try {
    validateJobWaiverSubmission({
      job_id: JOB_ID,
      request_id: REQ_ID,
      waiver_type: 'general_waiver',
      signer_name: 'Sam Sample',
      signer_role: 'client',
      acknowledged: true,
      custom_notes: 'too short',
      signature_png: png,
    })
  } catch (e) {
    errCode = e instanceof JobWaiverError ? e.code : ''
  }
  assertEquals(errCode, 'custom_notes_required')

  errCode = ''
  try {
    validateJobWaiverSubmission({
      job_id: JOB_ID,
      request_id: REQ_ID,
      waiver_type: 'restoration_equipment',
      signer_name: 'Sam Sample',
      signer_role: 'client',
      acknowledged: true,
      signature_png: `data:image/png;base64,${btoa('NOT_A_PNG_'.repeat(20))}`,
    })
  } catch (e) {
    errCode = e instanceof JobWaiverError ? e.code : ''
  }
  assertEquals(errCode, 'invalid_signature_png')
})

Deno.test('job waivers: submit files protected signature, visible PDF, audit record, event, and stays idempotent', async () => {
  const { client, state } = makeFakeClient()
  const png = makeValidPngDataUrl()
  const payload = {
    job_id: JOB_ID,
    request_id: REQ_ID,
    waiver_type: 'invasive_access',
    signer_name: 'Sam Sample',
    signer_role: 'homeowner',
    acknowledged: true,
    custom_notes: 'Remove built-in bedroom wardrobe to access wet wall cavity.',
    signature_png: png,
  }
  const actor = { userId: USER_ID, orgId: ORG_ID, name: 'Alex Crew' }
  const deps = {
    newId: () => WAIVER_ID,
    nowIso: () => '2026-12-04T02:15:00.000Z',
    renderPdf: (input: { jobNumber: string; waiverType: string; waiverId: string }) =>
      Promise.resolve({
        bytes: new TextEncoder().encode('%PDF-1.4 fake waiver pdf bytes'),
        fileName: buildWaiverPdfFileName(input.jobNumber, input.waiverType, input.waiverId),
      }),
  }

  const first = await submitJobWaiverAction(client, payload, actor, deps)
  assertEquals(first.ok, true)
  assertEquals(first.idempotent_replay, false)
  assertEquals(first.emailed, false)
  assertEquals(first.sms_sent, false)
  assertEquals(state.job_media.length, 1)
  assertEquals(state.job_media[0].phase, 'signature')
  assertEquals(state.job_documents.length, 1)
  assertEquals(state.job_documents[0].type, 'approval')
  assertEquals(state.job_documents[0].visible_to_trades, true)
  assertEquals(state.job_waivers.length, 1)
  assertEquals(state.job_events.length, 1)
  assertEquals(state.job_events[0].event_type, JOB_WAIVER_SIGNED_EVENT)
  assertEquals(state.uploads.map((u) => u.bucket), ['job-photos', 'job-documents'])

  // Identical retry with same request_id replays without duplicating writes
  const replay = await submitJobWaiverAction(client, payload, actor, deps)
  assertEquals(replay.idempotent_replay, true)
  assertEquals(state.job_waivers.length, 1)
  assertEquals(state.job_documents.length, 1)
  assertEquals(state.job_media.length, 1)

  // Conflicting payload on same request_id returns 409
  await assertRejects(
    () =>
      submitJobWaiverAction(
        client,
        { ...payload, signer_name: 'Different Person' },
        actor,
        deps,
      ),
    JobWaiverError,
    'already used with different details',
  )

  // List returns templates + newly signed waiver
  const listed = await listJobWaiversAction(client, JOB_ID, ORG_ID)
  assertEquals(listed.ok, true)
  assertEquals(listed.templates.length, 5)
  assertEquals(listed.signer_roles.map((r: { value: string }) => r.value), ['insured', 'authorised_representative'])
  assertEquals(listed.waivers.length, 1)
  assertEquals(listed.waivers[0].signer_name, 'Sam Sample')
})

Deno.test('job waivers: PDF helpers strip em dashes and format AWST timestamps', () => {
  assertEquals(sanitiseWaiverPdfText('Wall \u2014 dry \u2013 check'), 'Wall - dry - check')
  assertEquals(formatWaiverAwstTimestamp('2026-12-04T00:30:00.000Z'), '04 Dec 2026, 8:30 AM AWST')
  assertEquals(
    buildWaiverPdfFileName('SWRESTO-261999', 'invasive_access', WAIVER_ID),
    'Waiver_SWRESTO-261999_invasive_access_55555555.pdf',
  )
})

Deno.test('job waivers: a tenant or site contact can never sign', () => {
  for (const role of ['tenant', 'site_contact']) {
    let code = ''
    try {
      validateJobWaiverSubmission({
        job_id: JOB_ID,
        request_id: REQ_ID,
        waiver_type: 'invasive_access',
        signer_name: 'Sam Sample',
        signer_role: role,
        acknowledged: true,
        signature_png: makeValidPngDataUrl(),
      })
    } catch (e) {
      code = e instanceof JobWaiverError ? e.code : ''
    }
    assertEquals(code, 'signer_not_authorised', role)
  }
})

Deno.test('job waivers: the authority form needs the technician signature too', () => {
  const base = {
    job_id: JOB_ID,
    request_id: REQ_ID,
    waiver_type: 'authority_to_proceed',
    signer_name: 'Sam Sample',
    signer_role: 'insured',
    acknowledged: true,
    signature_png: makeValidPngDataUrl(),
  }
  let code = ''
  try {
    validateJobWaiverSubmission(base)
  } catch (e) {
    code = e instanceof JobWaiverError ? e.code : ''
  }
  assertEquals(code, 'technician_signature_required')
  const ok = validateJobWaiverSubmission(
    { ...base, technician_signature_png: makeValidPngDataUrl() },
    { technicianFallbackName: 'Jean Tech' },
  )
  assertEquals(ok.technician?.name, 'Jean Tech')
})

Deno.test('job waivers: a link is made, read, signed once, replays, and refuses a second signer', async () => {
  const { client, state } = makeFakeClient()
  const png = makeValidPngDataUrl()
  const actor = { userId: USER_ID, orgId: ORG_ID, name: 'Jean Tech' }
  const token = 'tok_' + 'a'.repeat(40)
  const deps = {
    newId: () => WAIVER_ID,
    newToken: () => token,
    nowIso: () => new Date().toISOString(),
    renderPdf: (input: { jobNumber: string; waiverType: string; waiverId: string }) =>
      Promise.resolve({
        bytes: new TextEncoder().encode('%PDF-1.4 fake'),
        fileName: buildWaiverPdfFileName(input.jobNumber, input.waiverType, input.waiverId),
      }),
  }
  const made = await createWaiverLinkAction(client, {
    job_id: JOB_ID,
    request_id: REQ_ID,
    waiver_type: 'authority_to_proceed',
    custom_notes: 'Lift carpet in bedroom 2.',
    technician_signature_png: png,
  }, actor, deps)
  assertEquals(made.ok, true)
  assertEquals(made.sms_sent, false)
  assertEquals(made.link.url, `https://sign.secureworksgroup.app/?t=${token}`)
  assertEquals(made.message_text.startsWith('Hi Sam, it\'s Jean from SecureWorks Group.'), true)
  assertEquals(/[\u2013\u2014]/.test(made.message_text), false)
  assertEquals(state.job_waivers.length, 0)

  const again = await createWaiverLinkAction(client, {
    job_id: JOB_ID,
    request_id: REQ_ID,
    waiver_type: 'authority_to_proceed',
    technician_signature_png: png,
  }, actor, deps)
  assertEquals(again.idempotent_replay, true)
  assertEquals(state.job_waiver_links.length, 1)

  const read = await readWaiverLinkPublicAction(client, token)
  assertEquals(read.status, 'pending')
  assertEquals(read.technician_signed, true)
  assertEquals(read.waiver.clauses.length, 6)
  assertEquals(JSON.stringify(read).includes('technician_signature_png'), false)

  const signBody = {
    token,
    request_id: '66666666-6666-4666-8666-666666666666',
    signer_name: 'Sam Sample',
    signer_role: 'insured',
    acknowledged: true,
    signature_png: png,
  }
  const signed = await signWaiverLinkAction(client, signBody, { ip: '203.0.113.5', userAgent: 'test' }, deps)
  assertEquals(signed.ok, true)
  assertEquals(state.job_waivers.length, 1)
  assertEquals(state.job_waivers[0].signed_via, 'link')
  assertEquals(state.job_waivers[0].technician_name, 'Jean Tech')
  assertEquals(state.job_waivers[0].signer_ip, '203.0.113.5')
  assertEquals(state.job_media.length, 2)
  assertEquals(state.job_waiver_links[0].status, 'signed')

  const replay = await signWaiverLinkAction(client, signBody, { ip: null, userAgent: null }, deps)
  assertEquals(replay.idempotent_replay, true)
  assertEquals(state.job_waivers.length, 1)

  await assertRejects(
    () => signWaiverLinkAction(client, { ...signBody, request_id: '77777777-7777-4777-8777-777777777777' }, { ip: null, userAgent: null }, deps),
    JobWaiverError,
    'already been signed',
  )
  await assertRejects(
    () => signWaiverLinkAction(client, { ...signBody, signer_role: 'tenant' }, { ip: null, userAgent: null }, deps),
    JobWaiverError,
    'tenant',
  )
  await assertRejects(
    () => cancelWaiverLinkAction(client, { link_id: state.job_waiver_links[0].id }, actor),
    JobWaiverError,
    'already signed',
  )
})

Deno.test('job waivers: link message reads plainly without a client name', () => {
  assertEquals(
    waiverLinkMessage({ clientName: '', technicianName: '', title: 'Authority to Proceed, Remove and Dispose', siteAddress: '', url: 'https://x' }),
    "Hi, it's SecureWorks Group. Please read and sign the Authority to Proceed, Remove and Dispose here: https://x",
  )
})

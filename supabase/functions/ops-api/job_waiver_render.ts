// Signed A4 PDF renderer for job waivers.
// Drawn on the shared report design (report_design.ts), so a signed waiver
// reads as one family with our reports and quotes: logo, orange rule, slate
// section bars, ruled facts, numbered clauses, the signatures, and the footer.
// Never uses em dashes or en dashes; all copy is ASCII-safe for jsPDF Helvetica.

import { REPORT_COLOURS, REPORT_PAGE, ReportCanvas } from './report_design.ts'
export interface JobWaiverPdfInput {
  waiverId: string
  waiverType: string
  title: string
  jobNumber: string
  siteAddress: string
  clientName: string | null
  clauses: string[]
  customNotes: string | null
  signerName: string
  signerRoleLabel: string
  capturedByName: string
  signedAtIso: string
  contentSha256: string
  signaturePngDataUrl: string
  /** The technician's signature, when the form asks for one. */
  technicianName?: string | null
  technicianSignaturePngDataUrl?: string | null
  /** In person on the technician's phone, or by a link sent to the client. */
  signedVia?: 'in_person' | 'link'
}

export interface RenderedJobWaiverPdf {
  bytes: Uint8Array
  fileName: string
}

/** Sanitise text for jsPDF standard Helvetica font and strip em/en dashes. */
export function sanitiseWaiverPdfText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x09\x0a\x20-\x7e]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/** Format an ISO timestamp in Perth AWST (UTC+8, no DST). */
export function formatWaiverAwstTimestamp(iso: string): string {
  const parsed = Date.parse(iso)
  const ms = Number.isNaN(parsed) ? Date.now() : parsed
  const awst = new Date(ms + 8 * 60 * 60 * 1000)
  const day = String(awst.getUTCDate()).padStart(2, '0')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mon = months[awst.getUTCMonth()] || 'Jan'
  const year = awst.getUTCFullYear()
  const rawHour = awst.getUTCHours()
  const ampm = rawHour >= 12 ? 'PM' : 'AM'
  const hour12 = rawHour % 12 || 12
  const min = String(awst.getUTCMinutes()).padStart(2, '0')
  return `${day} ${mon} ${year}, ${hour12}:${min} ${ampm} AWST`
}

/** Build a predictable, filesystem-safe PDF filename for a signed waiver. */
export function buildWaiverPdfFileName(jobNumber: string, waiverType: string, waiverId: string): string {
  const safeJob = sanitiseWaiverPdfText(jobNumber || 'JOB')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'JOB'
  const safeType = sanitiseWaiverPdfText(waiverType || 'waiver')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
  const shortId = String(waiverId || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toLowerCase() || 'signed'
  return `Waiver_${safeJob}_${safeType}_${shortId}.pdf`
}

export async function renderJobWaiverPdf(input: JobWaiverPdfInput): Promise<RenderedJobWaiverPdf> {
  // deno-lint-ignore no-import-prefix
  const { jsPDF } = await import('https://esm.sh/jspdf@2.5.1')
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  const t = sanitiseWaiverPdfText
  const signedAt = formatWaiverAwstTimestamp(input.signedAtIso)
  const signedDay = signedAt.split(',')[0]
  const viaLink = input.signedVia === 'link'

  const canvas = new ReportCanvas(doc, {
    kind: input.waiverType === 'authority_to_proceed' ? 'Signed Client Authority' : 'Signed Client Waiver',
    reference: t(input.jobNumber || 'Job'),
    referenceNote: `Signed ${signedDay}`,
    site: t(input.siteAddress).slice(0, 90),
  })
  canvas.hero()

  canvas.section('Job details', 30)
  const facts = [
    { label: 'Form', value: t(input.title), wide: true },
    { label: 'Job number', value: t(input.jobNumber || '-') },
    { label: 'Client on file', value: t(input.clientName || '-') },
    { label: 'Site', value: t(input.siteAddress), wide: true },
    { label: 'Signed by', value: t(input.signerName) },
    { label: 'Signing as', value: t(input.signerRoleLabel) },
    { label: 'Signed', value: t(signedAt) },
    {
      label: 'How signed',
      value: viaLink ? 'Online, by a link sent to the client' : "In person, on the technician's phone",
    },
  ]
  if (input.technicianName) facts.push({ label: 'Technician', value: t(input.technicianName) })
  facts.push({ label: 'Recorded by', value: t(input.capturedByName) })
  canvas.facts(facts, 4)

  canvas.section(t(input.title), 30)
  canvas.lead('By signing below, the person named above confirms:')
  canvas.steps(input.clauses.map((c) => t(c)))

  if (input.customNotes && t(input.customNotes)) {
    canvas.section('Site notes', 16)
    canvas.paragraph(t(input.customNotes))
  }

  // Signatures: the client's, and the technician's when given, side by side.
  canvas.section('Signatures', 62)
  const boxes: Array<{ heading: string; name: string; sub: string; png: string | null }> = [
    {
      heading: 'Insured owner or authorised representative',
      name: t(input.signerName),
      sub: `${t(input.signerRoleLabel)}  |  ${t(signedAt)}`,
      png: input.signaturePngDataUrl,
    },
  ]
  if (input.technicianName) {
    boxes.push({
      heading: 'SecureWorks Group technician',
      name: t(input.technicianName),
      sub: viaLink ? 'Signed when the link was sent' : t(signedAt),
      png: input.technicianSignaturePngDataUrl || null,
    })
  }
  const C = REPORT_COLOURS
  const P = REPORT_PAGE
  const gap = 6
  const boxH = 52
  const boxW = boxes.length === 2 ? (P.CONTENT_W - gap) / 2 : P.CONTENT_W / 2 + 10
  canvas.ensure(boxH + 4)
  const top = canvas.y + 3
  boxes.forEach((box, i) => {
    const x = P.MARGIN + i * (boxW + gap)
    doc.setDrawColor(...C.line)
    doc.setLineWidth(0.25)
    doc.rect(x, top, boxW, boxH, 'S')
    doc.setFillColor(...C.light)
    doc.rect(x, top, boxW, 7, 'F')
    doc.rect(x, top, boxW, 7, 'S')
    canvas.eyebrow(box.heading, x + 3, top + 4.8, C.slate, 7.8)
    const imgTop = top + 9
    const imgH = 26
    let drawn = false
    if (box.png) {
      const a = canvas.aspect({ data: box.png, format: 'PNG' })
      const w = Math.min(boxW - 8, imgH * a)
      const h = w / a
      drawn = canvas.drawImage(
        { data: box.png, format: 'PNG', alias: `waiver-sig-${i}` },
        x + 4,
        imgTop + (imgH - h) / 2,
        w,
        h,
      )
    }
    if (!drawn) {
      canvas.font(8.4, 'italic')
      canvas.colour(C.mid)
      doc.text('Signature not available', x + 4, imgTop + imgH / 2)
    }
    doc.setDrawColor(...C.mid)
    doc.line(x + 4, imgTop + imgH + 1.5, x + boxW - 4, imgTop + imgH + 1.5)
    canvas.font(9.4, 'bold')
    canvas.colour(C.slate)
    doc.text(box.name, x + 4, imgTop + imgH + 6.6)
    canvas.font(7.8)
    canvas.colour(C.mid)
    doc.text(doc.splitTextToSize(box.sub, boxW - 8), x + 4, imgTop + imgH + 11)
  })
  canvas.y = top + boxH + 2

  // The record line: small, under the signatures, so a one-page form stays one page.
  const record = doc.splitTextToSize(
    `Waiver ID ${t(input.waiverId)}. Content fingerprint (SHA-256) ${t(input.contentSha256)}. ` +
      'The fingerprint covers the wording, the notes, the names and the signatures, so any change to this record would change it. ' +
      'A copy is kept on the job file at SecureWorks Group.',
    P.CONTENT_W,
  )
  canvas.ensure(record.length * 3.3 + 3)
  canvas.font(7)
  canvas.colour(C.mid)
  doc.text(record, P.MARGIN, canvas.y + 3, { lineHeightFactor: 1.15 })
  canvas.y += record.length * 3.3 + 3

  canvas.finish({ endOfReport: false })

  const out = doc.output('arraybuffer') as ArrayBuffer
  return {
    bytes: new Uint8Array(out),
    fileName: buildWaiverPdfFileName(input.jobNumber, input.waiverType, input.waiverId),
  }
}

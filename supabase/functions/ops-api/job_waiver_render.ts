// Signed A4 PDF renderer for on-site job waivers.
// Produces a branded SecureWorks Group PDF with verbatim clauses, site notes,
// embedded client signature PNG, AWST timestamp, and SHA-256 integrity hash.
// Never uses em dashes or en dashes; all copy is ASCII-safe for jsPDF Helvetica.

import { REPORT_COMPANY } from './report_design.ts'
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
}

export interface RenderedJobWaiverPdf {
  bytes: Uint8Array
  fileName: string
}

const SLATE = '#293C46'
const MID = '#4C6A7C'
const LIGHT_BG = '#F0F4F7'
const BORDER = '#C3CED6'
const ORANGE = '#F15A29'
const DARK_TEXT = '#1B2830'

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
  const { jsPDF } = await import('https://esm.sh/jspdf@2.5.1')
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })

  const pageW = 210
  const pageH = 297
  const marginX = 16
  const contentW = pageW - marginX * 2
  const footerLimitY = 276
  let y = 0

  const jobNumber = sanitiseWaiverPdfText(input.jobNumber || 'Unnumbered Job')
  const title = sanitiseWaiverPdfText(input.title || 'On-Site Job Waiver')
  const siteAddress = sanitiseWaiverPdfText(input.siteAddress || 'Site address on job file')
  const clientName = sanitiseWaiverPdfText(input.clientName || '')
  const signerName = sanitiseWaiverPdfText(input.signerName)
  const signerRoleLabel = sanitiseWaiverPdfText(input.signerRoleLabel || 'Client')
  const capturedByName = sanitiseWaiverPdfText(input.capturedByName || 'SecureWorks Group Crew')
  const signedAtLabel = formatWaiverAwstTimestamp(input.signedAtIso)
  const shortRef = String(input.waiverId || '').replace(/-/g, '').slice(0, 10).toUpperCase() || 'WAIVER'
  const shortHash = String(input.contentSha256 || '').slice(0, 16)

  function drawHeader() {
    doc.setFillColor(ORANGE)
    doc.rect(0, 0, pageW, 4, 'F')

    doc.setFillColor(SLATE)
    doc.rect(0, 4, pageW, 24, 'F')

    doc.setFont('helvetica', 'bold')
    doc.setFontSize(14)
    doc.setTextColor('#FFFFFF')
    doc.text(REPORT_COMPANY.name, marginX, 14)

    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8.5)
    doc.setTextColor('#D8E2E8')
    doc.text(`ABN ${REPORT_COMPANY.abn} | ${REPORT_COMPANY.address}`, marginX, 20)
    doc.text(`${REPORT_COMPANY.email} | ${REPORT_COMPANY.phone}`, marginX, 24.5)

    doc.setFont('helvetica', 'bold')
    doc.setFontSize(9)
    doc.setTextColor('#FFFFFF')
    doc.text('ON-SITE CLIENT WAIVER', pageW - marginX, 14, { align: 'right' })

    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8.5)
    doc.setTextColor('#D8E2E8')
    doc.text(`Job: ${jobNumber}`, pageW - marginX, 20, { align: 'right' })
    doc.text(`Ref: ${shortRef}`, pageW - marginX, 24.5, { align: 'right' })

    y = 36
  }

  function ensureSpace(neededMm: number) {
    if (y + neededMm <= footerLimitY) return
    doc.addPage()
    drawHeader()
  }

  function drawSectionHeading(label: string) {
    ensureSpace(12)
    doc.setFillColor(LIGHT_BG)
    doc.setDrawColor(BORDER)
    doc.setLineWidth(0.25)
    doc.rect(marginX, y, contentW, 7.5, 'FD')
    doc.setFillColor(ORANGE)
    doc.rect(marginX, y, 2.2, 7.5, 'F')
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(9.5)
    doc.setTextColor(SLATE)
    doc.text(sanitiseWaiverPdfText(label).toUpperCase(), marginX + 5.5, y + 5.1)
    y += 11
  }

  drawHeader()

  // Document title
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(15)
  doc.setTextColor(SLATE)
  const titleLines = doc.splitTextToSize(title, contentW)
  doc.text(titleLines, marginX, y)
  y += titleLines.length * 6.2 + 3

  // Metadata box
  const metaRows: Array<[string, string]> = [
    ['Job Number', jobNumber],
    ['Site Address', siteAddress],
    ...(clientName ? [['Job Client', clientName] as [string, string]] : []),
    ['Date & Time Signed', signedAtLabel],
    ['Recorded On Site By', capturedByName],
  ]

  const metaMeasured = metaRows.map(([k, v]) => {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9)
    const lines = doc.splitTextToSize(v, contentW - 44)
    return { k, lines, h: Math.max(5.4, lines.length * 4.4 + 1.2) }
  })
  const metaBoxH = metaMeasured.reduce((sum, r) => sum + r.h, 0) + 5

  doc.setFillColor(LIGHT_BG)
  doc.setDrawColor(BORDER)
  doc.setLineWidth(0.25)
  doc.roundedRect(marginX, y, contentW, metaBoxH, 1.5, 1.5, 'FD')

  let my = y + 5.2
  for (const row of metaMeasured) {
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(8.5)
    doc.setTextColor(MID)
    doc.text(`${row.k}:`, marginX + 3.5, my)

    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9)
    doc.setTextColor(DARK_TEXT)
    doc.text(row.lines, marginX + 41, my)
    my += row.h
  }
  y += metaBoxH + 6

  // Verbatim waiver clauses
  drawSectionHeading('Waiver & Authorisation Terms')
  const clauses = (input.clauses || []).map((c) => sanitiseWaiverPdfText(c)).filter(Boolean)
  for (let i = 0; i < clauses.length; i++) {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9.5)
    const wrapped = doc.splitTextToSize(clauses[i], contentW - 8)
    const blockH = wrapped.length * 4.7 + 3
    ensureSpace(blockH + 2)

    doc.setFont('helvetica', 'bold')
    doc.setTextColor(ORANGE)
    doc.text(`${i + 1}.`, marginX + 1, y)

    doc.setFont('helvetica', 'normal')
    doc.setTextColor(DARK_TEXT)
    doc.text(wrapped, marginX + 7.5, y)
    y += blockH
  }
  y += 2

  // Site-specific notes
  drawSectionHeading('Site-Specific Notes & Scope Details')
  const notesClean = sanitiseWaiverPdfText(input.customNotes || '')
  const notesText = notesClean || 'No additional site-specific notes recorded.'
  doc.setFont('helvetica', notesClean ? 'normal' : 'italic')
  doc.setFontSize(9.5)
  const noteLines = doc.splitTextToSize(notesText, contentW - 7)
  const lineH = 4.7

  let idx = 0
  while (idx < noteLines.length) {
    const availLines = Math.max(1, Math.floor((footerLimitY - y - 6) / lineH))
    const slice = noteLines.slice(idx, idx + availLines)
    const boxH = slice.length * lineH + 5.5
    ensureSpace(boxH + 2)
    doc.setFillColor('#FFFFFF')
    doc.setDrawColor(BORDER)
    doc.setLineWidth(0.25)
    doc.roundedRect(marginX, y, contentW, boxH, 1.2, 1.2, 'FD')
    doc.setFont('helvetica', notesClean ? 'normal' : 'italic')
    doc.setFontSize(9.5)
    doc.setTextColor(notesClean ? DARK_TEXT : MID)
    doc.text(slice, marginX + 3.5, y + 5)
    y += boxH + 4
    idx += slice.length
  }

  // Acknowledgement & Signature block (keep together on one page)
  const sigBlockH = 66
  ensureSpace(sigBlockH + 4)
  drawSectionHeading('Client Acknowledgement & Signature')

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.setTextColor(DARK_TEXT)
  const ackLines = doc.splitTextToSize(
    'I confirm I have read and understood the terms and site notes recorded above, and I sign this waiver voluntarily on site.',
    contentW,
  )
  doc.text(ackLines, marginX, y)
  y += ackLines.length * 4.5 + 3

  // Framed signature panel
  const panelH = 44
  doc.setFillColor('#FFFFFF')
  doc.setDrawColor(BORDER)
  doc.setLineWidth(0.3)
  doc.roundedRect(marginX, y, contentW, panelH, 1.5, 1.5, 'FD')

  // Left half: embedded PNG signature
  const sigBoxX = marginX + 4
  const sigBoxY = y + 6
  const sigBoxW = 88
  const sigBoxH = 30
  doc.setDrawColor('#DCE4EA')
  doc.setLineWidth(0.2)
  doc.rect(sigBoxX, sigBoxY, sigBoxW, sigBoxH, 'S')
  doc.addImage(input.signaturePngDataUrl, 'PNG', sigBoxX + 1.5, sigBoxY + 1.5, sigBoxW - 3, sigBoxH - 3)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(MID)
  doc.text('Client Signature (captured on site)', sigBoxX, y + 40.5)

  // Right half: signer details
  const detailX = marginX + 98
  const detailW = contentW - 102
  let dy = y + 9

  const sigMeta: Array<[string, string]> = [
    ['Signed By', signerName],
    ['Role', signerRoleLabel],
    ['Date & Time', signedAtLabel],
    ['Integrity Hash', shortHash],
  ]
  for (const [label, value] of sigMeta) {
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(8)
    doc.setTextColor(MID)
    doc.text(label.toUpperCase(), detailX, dy)
    dy += 3.8
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9.2)
    doc.setTextColor(DARK_TEXT)
    const wrappedVal = doc.splitTextToSize(value, detailW)
    doc.text(wrappedVal, detailX, dy)
    dy += Math.max(5, wrappedVal.length * 4.2 + 1.4)
  }

  // Page footers
  const totalPages = doc.getNumberOfPages()
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p)
    doc.setDrawColor(BORDER)
    doc.setLineWidth(0.2)
    doc.line(marginX, 282, pageW - marginX, 282)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(7.5)
    doc.setTextColor(MID)
    doc.text(
      `SecureWorks Group | Job ${jobNumber} | SHA-256: ${shortHash}`,
      marginX,
      287,
    )
    doc.text(`Page ${p} of ${totalPages}`, pageW - marginX, 287, { align: 'right' })
  }

  return {
    bytes: new Uint8Array(doc.output('arraybuffer')),
    fileName: buildWaiverPdfFileName(input.jobNumber, input.waiverType, input.waiverId),
  }
}

// Which part of the business a trade invoice line is charged to (owner,
// 11 Dec 2026): "in the trade app the boys should be sorting each line item
// they charge against the division of the company they are charging against".
//
// The crew pick one of a short, closed list per job on their weekly invoice.
// The pick is the Xero Business Unit tracking option on that bill line. Each
// line starts on its job's own division, so most lines need no tap, and a line
// the trade sends without a pick is tracked exactly as before (by its job).
//
// One rule, read by:
//   - my_hours / trade_invoice_job_modes: the list and each job's starting pick
//   - generate_trade_invoice: checks the pick and tags the bill line
//   - push_trade_invoice_to_xero: re-reads the stored pick on a retry
// Contract: docs/trade-line-business-unit-v1.md

import { divisionTrackingOption } from '../_shared/xero_draft_standard.ts'
import { canonicalSesFamilyFromCard } from './ses_family_matrix.ts'

export type BusinessUnitKey =
  | 'fencing'
  | 'temp_fencing'
  | 'patios'
  | 'sheds'
  | 'insurance'
  | 'restoration'

export type BusinessUnit = {
  key: BusinessUnitKey
  label: string
  /** The Xero options this choice may land on. Insurance has two: see optionForPick. */
  options: readonly string[]
}

export const MAKESAFE_OPTION = 'SW - MAKESAFE'
export const INSURANCE_WORK_OPTION = 'SW - INSURANCE WORK'
// Temp fencing is its own unit (owner, 11 Dec 2026). Xero has no option for it
// until one is added there, so it is offered only once the stored option list
// holds this name (see availableBusinessUnits).
export const TEMP_FENCING_OPTION = 'SW - TEMP FENCING'

// The owner's six units, in the order the crew see them (11 Dec 2026):
// fencing, temp fencing, patios, sheds, insurance carpentry (make-safes and
// roof reports included) and restoration.
export const TRADE_LINE_BUSINESS_UNITS: readonly BusinessUnit[] = Object.freeze([
  { key: 'fencing', label: 'Fencing', options: ['SW - FENCING'] },
  { key: 'temp_fencing', label: 'Temp fencing', options: [TEMP_FENCING_OPTION] },
  { key: 'patios', label: 'Patios', options: ['SW - PATIOS'] },
  { key: 'sheds', label: 'Sheds', options: ['SW- Sheds'] },
  { key: 'insurance', label: 'Insurance', options: [MAKESAFE_OPTION, INSURANCE_WORK_OPTION] },
  { key: 'restoration', label: 'Restoration', options: ['SW - RESTORATION'] },
])

const BY_KEY = new Map(TRADE_LINE_BUSINESS_UNITS.map((u) => [u.key as string, u]))
const BY_OPTION = new Map(TRADE_LINE_BUSINESS_UNITS.flatMap((u) => u.options.map((o) => [o, u] as const)))

export function businessUnitByKey(key: unknown): BusinessUnit | null {
  if (typeof key !== 'string') return null
  return BY_KEY.get(key.trim().toLowerCase()) || null
}

/** The stored pick on a line is the option name; only a name on the list counts. */
export function businessUnitOptionFromStored(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return BY_OPTION.has(value) ? value : null
}

/**
 * The Xero option for a pick on a job. Insurance lands where the job's own
 * income already goes, so a job's costs and income sit on one unit: a
 * make-safe, repair or roof report job's own unit is SW - MAKESAFE, any other
 * job (and a line with no job) is SW - INSURANCE WORK.
 */
export function optionForPick(key: BusinessUnitKey, job: { job_number?: string | null; type?: string | null } | null | undefined): string {
  const unit = BY_KEY.get(key)!
  if (key !== 'insurance') return unit.options[0]
  const own = job ? divisionTrackingOption(String(job.job_number || ''), job.type || null) : ''
  return own === MAKESAFE_OPTION ? MAKESAFE_OPTION : INSURANCE_WORK_OPTION
}

export type BusinessUnitJob = {
  job_number?: string | null
  type?: string | null
  makesafe_job_family?: unknown
  insurance_job_type?: unknown
}

/**
 * The pick a job's lines start on: its own division, from the job's type,
 * family and number. Null when the job's division is not on the crew's list
 * (decking, labour hire, a job with no number): the line is then sent with no
 * pick and tracked by its job as before.
 */
export function defaultBusinessUnitKey(
  job: BusinessUnitJob | null | undefined,
  available: ReadonlySet<BusinessUnitKey>,
): BusinessUnitKey | null {
  if (!job) return null
  const family = canonicalSesFamilyFromCard({
    makesafe_job_family: job.makesafe_job_family,
    insurance_job_type: job.insurance_job_type,
  })
  const pick = (key: BusinessUnitKey): BusinessUnitKey | null => (available.has(key) ? key : null)
  if (family === 'restoration') return pick('restoration')
  // Until Xero has a temp fencing unit, a temp fence make-safe starts where its income goes.
  if (family === 'temporary_fencing') return pick('temp_fencing') || pick('insurance')
  const option = divisionTrackingOption(String(job.job_number || ''), job.type || null)
  const unit = BY_OPTION.get(option)
  return unit ? pick(unit.key) : null
}

export type AvailableBusinessUnits = {
  units: BusinessUnit[]
  keys: Set<BusinessUnitKey>
  /** True when the stored Xero option list could not be read: nothing is offered. */
  unavailable: boolean
}

/**
 * The divisions the crew may pick: those on the list whose option is ACTIVE in
 * the stored Xero option list (xero_tracking_options, synced from Xero). A
 * failed read offers none, so the app shows no picker and every line is
 * tracked by its job as before.
 */
export async function availableBusinessUnits(client: any, orgId: string | null | undefined): Promise<AvailableBusinessUnits> {
  const none: AvailableBusinessUnits = { units: [], keys: new Set(), unavailable: true }
  if (!orgId) return none
  try {
    const { data, error } = await client.from('xero_tracking_options')
      .select('option_name, status, category_name')
      .eq('org_id', orgId)
      .eq('category_name', 'Business Unit')
    if (error || !Array.isArray(data)) return none
    const active = new Set(
      data.filter((row: any) => String(row?.status || '').toUpperCase() === 'ACTIVE')
        .map((row: any) => String(row.option_name || '')),
    )
    const units = TRADE_LINE_BUSINESS_UNITS.filter((u) => u.options.every((o) => active.has(o)))
    return { units, keys: new Set(units.map((u) => u.key)), unavailable: false }
  } catch {
    return none
  }
}

/** The list as the crew app reads it: key and label only. */
export function publishBusinessUnits(available: AvailableBusinessUnits) {
  return available.units.map((u) => ({ key: u.key, label: u.label }))
}

/** Reads the three job fields the starting pick needs, never the whole metadata blob. */
export async function readBusinessUnitJobs(client: any, jobIds: string[]): Promise<Map<string, BusinessUnitJob>> {
  const out = new Map<string, BusinessUnitJob>()
  const ids = [...new Set(jobIds.filter(Boolean).map(String))]
  if (!ids.length) return out
  for (let i = 0; i < ids.length; i += 50) {
    const { data, error } = await client.from('jobs')
      .select('id, job_number, type, makesafe_job_family:metadata->>makesafe_job_family, insurance_job_type:metadata->>insurance_job_type')
      .in('id', ids.slice(i, i + 50))
    if (error) throw new Error('jobs unreadable: ' + error.message)
    for (const row of data || []) out.set(String(row.id), row)
  }
  return out
}

/**
 * Adds the list and each card's starting pick to a my_hours answer. A read
 * that fails leaves the answer as it was (no list: the app shows no picker).
 */
export async function withBusinessUnitsOnHours(client: any, orgId: string | null | undefined, hours: any): Promise<any> {
  if (!hours || typeof hours !== 'object' || !Array.isArray(hours.assignments)) return hours
  const available = await availableBusinessUnits(client, orgId)
  if (available.unavailable || !available.units.length) return hours
  let jobs: Map<string, BusinessUnitJob>
  try {
    jobs = await readBusinessUnitJobs(client, hours.assignments.map((a: any) => a?.jobs?.id || a?.job_id))
  } catch (error) {
    console.error('[ops-api] my_hours: business unit jobs unreadable:', error instanceof Error ? error.message : String(error))
    return hours
  }
  return {
    ...hours,
    business_units: publishBusinessUnits(available),
    assignments: hours.assignments.map((a: any) => {
      const id = String(a?.jobs?.id || a?.job_id || '')
      return { ...a, business_unit_default: defaultBusinessUnitKey(jobs.get(id) || a?.jobs || null, available.keys) }
    }),
  }
}

/** Adds each job's starting pick (and the list) to a trade_invoice_job_modes answer. */
export async function withBusinessUnitsOnJobModes(
  client: any,
  orgId: string | null | undefined,
  jobs: any[],
): Promise<{ jobs: any[]; business_units?: Array<{ key: string; label: string }> }> {
  const available = await availableBusinessUnits(client, orgId)
  if (available.unavailable || !available.units.length) return { jobs }
  let read: Map<string, BusinessUnitJob>
  try {
    read = await readBusinessUnitJobs(client, jobs.map((j: any) => j?.job_id))
  } catch (error) {
    console.error('[ops-api] trade_invoice_job_modes: business unit jobs unreadable:', error instanceof Error ? error.message : String(error))
    return { jobs }
  }
  return {
    business_units: publishBusinessUnits(available),
    jobs: jobs.map((j: any) => ({ ...j, business_unit_default: defaultBusinessUnitKey(read.get(String(j?.job_id || '')) || null, available.keys) })),
  }
}

export class BusinessUnitPickError extends Error {
  status = 422
  code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

export type BusinessUnitPicks = {
  /** job id -> the picked unit, for every job line. optionForPick gives its Xero option. */
  byJob: Map<string, BusinessUnitKey>
  /** Whether the send carried any pick at all. */
  any: boolean
}

/**
 * The picks on a generate_trade_invoice body: `business_unit` (a key) on any
 * manual_assignments row or extra_items row. One pick per job: two different
 * picks on one job's lines are refused in words. A key that is not on the
 * list, or not offered now, is refused. Lines with no job keep their own pick,
 * read by `pickForExtraItem`.
 */
export function readBusinessUnitPicks(
  body: any,
  available: AvailableBusinessUnits,
  jobNumberOf: (jobId: string) => string = () => '',
): BusinessUnitPicks {
  const byJob = new Map<string, BusinessUnitKey>()
  let any = false
  const rows = [
    ...(Array.isArray(body?.manual_assignments) ? body.manual_assignments : []),
    ...(Array.isArray(body?.extra_items) ? body.extra_items : []),
  ]
  for (const row of rows) {
    if (!row || row.business_unit == null || row.business_unit === '') continue
    any = true
    const unit = checkedUnit(row.business_unit, available)
    const jobId = row.job_id ? String(row.job_id) : ''
    if (!jobId) continue
    const had = byJob.get(jobId)
    if (had && had !== unit.key) {
      const named = jobNumberOf(jobId) || row.job_number || 'one job'
      throw new BusinessUnitPickError(
        `${named} has lines marked for two different parts of the business. Pick one for the job and send again.`,
        'business_unit_conflict',
      )
    }
    byJob.set(jobId, unit.key)
  }
  return { byJob, any }
}

/** One extra item's own pick (used for a line with no job). */
export function pickForExtraItem(item: any, available: AvailableBusinessUnits): BusinessUnitKey | null {
  if (!item || item.business_unit == null || item.business_unit === '') return null
  return checkedUnit(item.business_unit, available).key
}

function checkedUnit(key: unknown, available: AvailableBusinessUnits): BusinessUnit {
  const unit = businessUnitByKey(key)
  if (!unit || !available.keys.has(unit.key)) {
    throw new BusinessUnitPickError(
      'One line is marked for a part of the business that cannot be picked right now. Pick another, or ask the office.',
      'business_unit_unknown',
    )
  }
  return unit
}

/**
 * A manual_assignments row carries no job id, only its assignment: give each
 * row its job id (from the assignments the server read) before the picks are
 * read, so a pick on a job card counts for its job.
 */
export function withAssignmentJobIds(body: any, jobIdByAssignment: Map<string, string>): any {
  if (!Array.isArray(body?.manual_assignments)) return body
  return {
    ...body,
    manual_assignments: body.manual_assignments.map((m: any) =>
      m && !m.job_id && m.assignment_id && jobIdByAssignment.has(String(m.assignment_id))
        ? { ...m, job_id: jobIdByAssignment.get(String(m.assignment_id)) }
        : m
    ),
  }
}

/** The Business Unit tracking for a bill line, or null to fall back to the job's own rule. */
export function businessUnitTracking(option: string | null | undefined): Array<{ Name: string; Option: string }> | null {
  return option ? [{ Name: 'Business Unit', Option: option }] : null
}

import { releasesScopeDraftOnStatus } from '../_shared/scope_freeze/release_scope_job_drafts.ts'

/** Office win: when the office moves a patio job into an open status past
 * acceptance (the same rule that releases its scope work order), store its job
 * budget so the salesperson's commission is recorded. Patio only: fencing
 * commission is not switched on by this. */
export function patioOfficeWinRecordsBudget(
  type: unknown,
  status: unknown,
  openStatuses: ReadonlySet<string>,
): boolean {
  return type === 'patio' && releasesScopeDraftOnStatus(status, openStatuses)
}

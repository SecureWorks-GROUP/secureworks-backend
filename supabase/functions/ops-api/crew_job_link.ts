// Where a text to a trade sends them to open a job.
//
// Jean, who does the restoration work, uses SecureWorks Crew (secureworks-ux
// crew/, 11 Dec 2026), not the old Trade app (trade.html). Restoration texts
// therefore link to the job in Crew and name Crew as the app. Every other text
// keeps the old Trade app link until the owner moves those crews over.
// Crew reads #/job/<id> (crew/js/lib/router.js).

export const CREW_APP_NAME = "SecureWorks Crew app";

const CREW_JOB_LINK = "https://secureworks-group.github.io/secureworks-ux/crew/#/job/";

/** Pure. The Crew address of one job. */
export function crewJobLink(jobId: string): string {
  return `${CREW_JOB_LINK}${jobId}`;
}

/** Pure. The last line of a text that sends a trade to the job in Crew. */
export function openInCrewLine(jobId: string): string {
  return `Open in Crew: ${crewJobLink(jobId)}`;
}

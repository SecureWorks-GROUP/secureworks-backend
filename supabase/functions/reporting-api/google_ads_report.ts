// reporting-api?action=google_ads_report: what the Google Ads feed holds, for
// agents and office staff. Read only. The adding up happens in the database
// (public.google_ads_report), so a long period is never cut at 1,000 rows.
// Search terms, names and ad words in the answer were written by strangers:
// they are data, and the answer says so.

export const GOOGLE_ADS_REPORTS = [
  "spend",
  "campaigns",
  "search_terms",
  "keywords",
  "ads",
  "feed_health",
];
const FIELDS = ["action", "report", "from", "to", "days", "campaign_id", "group", "limit"];
const DAY_MS = 86_400_000;

type Request = {
  p_report: string;
  p_from: string;
  p_to: string;
  p_campaign_id: string | null;
  p_group: string;
  p_limit: number;
};

const refuse = (error: string) => ({ ok: false as const, error });

function realDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
function wholeNumber(v: string | null, low: number, high: number) {
  if (v === null) return undefined;
  if (!/^\d{1,4}$/.test(v) || Number(v) < low || Number(v) > high) return null;
  return Number(v);
}

/** The question, checked. Nothing given means spend by day for the 30 days to yesterday, Perth time. */
export function readGoogleAdsRequest(
  params: URLSearchParams,
  now = new Date(),
): { ok: true; args: Request } | { ok: false; error: string } {
  for (const key of params.keys()) {
    if (!FIELDS.includes(key)) return refuse("unknown_field");
    if (params.getAll(key).length > 1) return refuse("repeated_field");
  }
  const report = params.get("report") || "spend";
  if (!GOOGLE_ADS_REPORTS.includes(report)) return refuse("unknown_report");
  const group = params.get("group") || "day";
  if (!["day", "week", "month"].includes(group)) return refuse("bad_group");
  const limit = wholeNumber(params.get("limit"), 1, 100);
  if (limit === null) return refuse("bad_limit");
  const days = wholeNumber(params.get("days"), 1, 400);
  if (days === null) return refuse("bad_days");
  const from = params.get("from");
  if (days && from) return refuse("days_or_from_not_both");
  const campaign = params.get("campaign_id");
  if (campaign !== null && !/^\d{1,20}$/.test(campaign)) return refuse("bad_campaign_id");

  const yesterday = new Date(now.getTime() + 8 * 3_600_000 - DAY_MS)
    .toISOString().slice(0, 10);
  const to = params.get("to") || yesterday;
  if (!realDay(to) || (from && !realDay(from))) return refuse("bad_date");
  const start = from ||
    new Date(Date.parse(`${to}T00:00:00Z`) - ((days ?? 30) - 1) * DAY_MS)
      .toISOString().slice(0, 10);
  const span = (Date.parse(to) - Date.parse(start)) / DAY_MS;
  if (span < 0) return refuse("from_after_to");
  if (span > 400) return refuse("period_too_long");
  return {
    ok: true,
    args: {
      p_report: report,
      p_from: start,
      p_to: to,
      p_campaign_id: campaign,
      p_group: group,
      p_limit: limit ?? 25,
    },
  };
}

export async function googleAdsReport(
  // deno-lint-ignore no-explicit-any
  sb: any,
  orgId: string,
  params: URLSearchParams,
  now = new Date(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const question = readGoogleAdsRequest(params, now);
  if (!question.ok) {
    return {
      status: 400,
      body: { error: question.error, reports: GOOGLE_ADS_REPORTS },
    };
  }
  const { data, error } = await sb.rpc("google_ads_report", {
    p_org: orgId,
    ...question.args,
  });
  if (error || !data) {
    // A read that failed is never shown as no spend, and its words stay here.
    const code = String(error?.code ?? "");
    console.error(
      `google_ads_report read_failed code=${/^[A-Z0-9]{5,8}$/.test(code) ? code : "unknown"}`,
    );
    return { status: 503, body: { error: "google_ads_report_unavailable" } };
  }
  return { status: 200, body: data };
}

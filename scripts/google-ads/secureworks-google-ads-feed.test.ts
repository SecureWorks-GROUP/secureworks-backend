// Runs the Google Ads script against made-up reports, then hands what it sent to the real receiver.
import { assert, assertEquals, assertMatch, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { readRows, SPECS } from "../../supabase/functions/google-ads-ingest/ingest.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const source = Deno.readTextFileSync(new URL("./secureworks-google-ads-feed.js", import.meta.url));
const NOW = Date.parse("2026-12-30T03:00:00Z");
const m = (cost: number, clicks = 1) => ({ impressions: "10", clicks: String(clicks), costMicros: String(cost), conversions: 1, conversionsValue: 0 });

function run(set: Any = {}) {
  const sent: Any[] = [], log: string[] = [], queries: string[] = [];
  const reports: Any = {
    campaign: [
      { segments: { date: "2026-12-28" }, campaign: { id: "1", name: "Search", advertisingChannelType: "SEARCH" }, campaignBudget: { amountMicros: "5000000" }, metrics: { ...m(3_000_000), searchImpressionShare: 0.45 } },
      { segments: { date: "2026-12-29" }, campaign: { id: "2", name: "P-Max", advertisingChannelType: "PERFORMANCE_MAX" }, metrics: m(7_000_000) },
    ],
    ad_group: [
      { segments: { date: "2026-12-28" }, campaign: { id: "1" }, adGroup: { id: "a" }, metrics: m(1_000_000) },
      { segments: { date: "2026-12-28" }, campaign: { id: "1" }, adGroup: { id: "b" }, metrics: m(2_000_000) },
    ],
    search_term_view: ["EXACT", "BROAD"].map((t) => ({ segments: { date: "2026-12-28", searchTermMatchType: t }, campaign: { id: "1" }, adGroup: { id: "a" }, searchTermView: { searchTerm: "made up", status: "NONE" }, metrics: m(500_000) })),
    campaign_search_term_view: [{ segments: { date: "2026-12-29" }, campaign: { id: "2" }, campaignSearchTermView: { searchTerm: "another" }, metrics: m(1) }],
    ad_group_ad: [{ segments: { date: "2026-12-28" }, campaign: { id: "1" }, adGroup: { id: "a" }, adGroupAd: { ad: { id: "9", type: "RESPONSIVE_SEARCH_AD", finalUrls: ["https://example.test"], responsiveSearchAd: { headlines: [{ text: "Hi" }] } } }, metrics: m(1) }],
    keyword_view: [{ segments: { date: "2026-12-28" }, campaign: { id: "1" }, adGroup: { id: "a" }, adGroupCriterion: { keyword: { text: "fence", matchType: "EXACT" }, qualityInfo: { qualityScore: 6 } }, metrics: m(1) }],
    landing_page_view: [{ segments: { date: "2026-12-28" }, campaign: { id: "1" }, landingPageView: { unexpandedFinalUrl: "https://example.test" }, metrics: m(1) }],
    customer: [{ segments: { conversionAction: "customers/1/conversionActions/77" }, metrics: { conversions: 4 } }],
    conversion_action: [{ conversionAction: { id: "77", name: "Form", primaryForGoal: true } }],
    campaign_criterion: [{ campaign: { id: "1", name: "Search" }, campaignCriterion: { keyword: { text: "free", matchType: "BROAD" } } }],
    ...set.reports,
  };
  const AdsApp = {
    getExecutionInfo: () => ({ isPreview: () => !!set.preview, getRemainingTime: () => set.left ?? 1700 }),
    currentAccount: () => ({ getCustomerId: () => "111-222-3333", getCurrencyCode: () => set.currency ?? "AUD", getTimeZone: () => "Australia/Perth" }),
    search: (q: string) => {
      queries.push(q);
      const from = q.match(/ FROM (\w+)/)![1];
      if (set.broken === from) throw new Error("bad field");
      const span = q.match(/BETWEEN '(.+?)' AND '(.+?)'/);
      const list = (reports[from] ?? []).filter((r: Any) => !span || (r.segments.date >= span[1] && r.segments.date <= span[2]));
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
  };
  const UrlFetchApp = { fetch: (_: string, o: Any) => {
    const body = JSON.parse(o.payload);
    sent.push({ body, key: o.headers["X-API-Key"] });
    return { getResponseCode: () => set.code?.(body) ?? 200, getContentText: () => "{}" };
  } };
  const Utilities = { sleep: () => {}, formatDate: (d: Date) => new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 10) };
  class Clock extends Date { constructor(...a: Any[]) { super(...(a.length ? a : [NOW]) as [Any]); } }
  const text = source.replace("'PASTE_KEY_HERE';", `'${set.key ?? "k"}';`).replace("'PASTE_ACCOUNT_NUMBER_HERE'", `'${set.account ?? "1112223333"}'`)
    .replace("LOAD_HISTORY = true", `LOAD_HISTORY = ${!!set.history}`).replace("'2026-01-01'", "'2026-10-15'");
  const go = new Function("AdsApp", "UrlFetchApp", "Utilities", "Logger", "Date", text + "\nmain();");
  return { go: () => go(AdsApp, UrlFetchApp, Utilities, { log: (l: string) => log.push(l) }, Clock), sent, log, queries };
}
const figures = (sent: Any[]) => sent.filter((s) => !s.body.ping);

Deno.test("it only reads: no call that could change the account", () => {
  assertEquals([...source.matchAll(/AdsApp\.(\w+)/g)].map((x) => x[1]).filter((n) => !["search", "getExecutionInfo", "currentAccount"].includes(n)), []);
  assert(!/mutate|\.pause\(|\.enable\(|\.remove\(|setAmount|\.set[A-Z]|newCampaign|MailApp|SpreadsheetApp|DriveApp/.test(source));
  assertEquals([...source.matchAll(/https?:\/\/[^'"\s]+/g)].length, 1, "one address");
});

Deno.test("a preview sends no figures and shows monthly spend", () => {
  const r = run({ preview: true });
  r.go();
  assertEquals(r.sent.map((s) => s.body), [{ ping: true }]);
  assertMatch(r.log.join("\n"), /2026-12   \$10\.00[\s\S]*CHECK PASSED/);
});

Deno.test("everything it sends is accepted by the real receiver, and spend counts once", () => {
  const r = run();
  r.go();
  const names = new Set<string>();
  for (const { body } of figures(r.sent)) {
    for (const [name, list] of Object.entries(body)) {
      if (name === "meta") continue;
      const spec = SPECS[name === "rows" ? "ad_groups" : name];
      const got = readRows(spec, list as Any[], "1112223333", "1112223333", "2026-12-30");
      assertEquals([got.rejected, got.repeated], [0, 0], name);
      if (got.rows.length) names.add(name);
    }
  }
  assertEquals([...names].sort(), ["ads", "campaigns", "conversions", "keywords", "landing_pages", "negatives", "rows", "search_terms"]);
  const first = figures(r.sent).filter((s) => s.body.rows).slice(0, -1).flatMap((s) => s.body.rows);
  assertEquals(first.reduce((s: number, x: Any) => s + Number(x.cost_micros), 0), 10_000_000);
  assertEquals(first.filter((x: Any) => x.campaign_id === "1" && x.date === "2026-12-28").map((x: Any) => x.ad_group_id), ["a", "b"]);
  assertEquals(first.filter((x: Any) => x.campaign_id === "2" && x.date === "2026-12-29").map((x: Any) => x.ad_group_id), [""]);
  const terms = figures(r.sent).flatMap((s) => s.body.search_terms ?? []);
  assertEquals(terms.map((t: Any) => [t.search_term, t.cost_micros, t.match_type]).slice(0, 2), [["made up", 1_000_000, null], ["another", "1", "PERFORMANCE_MAX"]]);
  assertEquals(figures(r.sent).filter((s) => s.body.meta.record_run !== false).length, 1, "one line in the delivery log");
});

Deno.test("history goes month by month, newest first, and says where to pick up", () => {
  const r = run({ history: true });
  r.go();
  const starts = figures(r.sent).filter((s) => s.body.rows).map((s) => s.body.meta.date_from);
  assertEquals(starts[0], "2026-12-01");
  assert(r.queries.some((q) => q.includes("'2026-10-15' AND '2026-10-31'")));
  assertThrows(() => run({ history: true, left: 10 }).go(), Error, "HISTORY_TO = '2026-12-29'");
});

Deno.test("one report Google refuses is named, and the rest still go", () => {
  const r = run({ broken: "campaign_search_term_view" });
  assertThrows(() => r.go(), Error, "Performance Max search terms could not be read");
  assert(figures(r.sent).some((s) => s.body.ads));
  const n = run({ broken: "shared_criterion" });
  assertThrows(() => n.go(), Error, "negative keywords");
  assert(figures(n.sent).filter((s) => s.body.negatives).every((s) => !s.body.meta.full_snapshot), "part of a list never replaces the whole");
  const c = run({ broken: "campaign" });
  assertThrows(() => c.go(), Error, "campaigns could not be read");
  assertEquals(figures(c.sent).flatMap((s) => s.body.campaigns ?? []), [], "no made-up $0");
});

Deno.test("wrong account, currency or key: nothing is sent", () => {
  for (const [set, words] of [[{ account: "999" }, "Wrong account"], [{ currency: "USD" }, "not AUD"], [{ key: "PASTE_KEY_HERE" }, "Paste the key"], [{ code: () => 401 }, "not accepted"]] as [Any, string][]) {
    const r = run(set);
    assertThrows(() => r.go(), Error, words);
    assertEquals(figures(r.sent), []);
  }
});

Deno.test("a delivery that was not saved in full is a failure, not a success", () => {
  assertThrows(() => run({ code: (b: Any) => b.ads ? 207 : 200 }).go(), Error, "FINISHED WITH PROBLEMS");
});

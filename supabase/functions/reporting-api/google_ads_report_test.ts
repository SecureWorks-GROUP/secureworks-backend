import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { googleAdsReport, readGoogleAdsRequest } from "./google_ads_report.ts";
import { readAllRows } from "./all_rows.ts";

const NOW = new Date("2026-12-27T17:00:00Z"); // 28 Dec, 1 am in Perth
const ask = (q: string) => readGoogleAdsRequest(new URLSearchParams(q), NOW);

Deno.test("no dates means the 30 days to yesterday, Perth time", () => {
  const r = ask("action=google_ads_report");
  assert(r.ok);
  assertEquals(r.args, { p_report: "spend", p_from: "2026-11-28", p_to: "2026-12-27", p_campaign_id: null, p_group: "day", p_limit: 25 });
  const week = ask("report=keywords&days=7&to=2026-12-20&limit=5&campaign_id=12");
  assert(week.ok);
  assertEquals([week.args.p_from, week.args.p_to, week.args.p_limit, week.args.p_campaign_id], ["2026-12-14", "2026-12-20", 5, "12"]);
});

Deno.test("a question it does not understand is refused, not guessed", () => {
  const cases: Array<[string, string]> = [
    ["report=budget", "unknown_report"], ["sql=1", "unknown_field"], ["report=ads&report=spend", "repeated_field"],
    ["limit=101", "bad_limit"], ["limit=0", "bad_limit"], ["days=x", "bad_days"], ["group=hour", "bad_group"],
    ["from=2026-02-30", "bad_date"], ["from=2026-12-20&to=2026-12-19", "from_after_to"], ["from=2024-01-01", "period_too_long"],
    ["from=2026-12-01&days=3", "days_or_from_not_both"], ["campaign_id=1;drop", "bad_campaign_id"],
  ];
  for (const [q, error] of cases) assertEquals(ask(q), { ok: false, error }, q);
});

Deno.test("it asks the database once, for our company, and passes the answer on", async () => {
  const calls: unknown[] = [];
  const sb = { rpc: (name: string, args: unknown) => (calls.push([name, args]), Promise.resolve({ data: { report: "spend", summary: "fixture" }, error: null })) };
  const r = await googleAdsReport(sb, "org-1", new URLSearchParams("report=spend&from=2026-12-01&to=2026-12-02"), NOW);
  assertEquals(r, { status: 200, body: { report: "spend", summary: "fixture" } });
  assertEquals(calls, [["google_ads_report", { p_org: "org-1", p_report: "spend", p_from: "2026-12-01", p_to: "2026-12-02", p_campaign_id: null, p_group: "day", p_limit: 25 }]]);
});

Deno.test("a failed read is said, and the database's words stay inside", async () => {
  const said: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => said.push(a.join(" "));
  try {
    const sb = { rpc: () => Promise.resolve({ data: null, error: { code: "57014", message: "private words" } }) };
    const r = await googleAdsReport(sb, "org-1", new URLSearchParams(), NOW);
    assertEquals(r, { status: 503, body: { error: "google_ads_report_unavailable" } });
    assert(!said.join().includes("private words"));
  } finally {
    console.error = was;
  }
});

Deno.test("every page is read, and part of a list is never passed off as all of it", async () => {
  const all = Array.from({ length: 2300 }, (_, id) => ({ id, cost_micros: 1 }));
  const orders: string[] = [];
  const build = (failAt = -1) => () => {
    const q = {
      order: (c: string) => (orders.push(c), q),
      range: (a: number, b: number) => Promise.resolve(a === failAt ? { data: null, error: { code: "57014" } } : { data: all.slice(a, b + 1), error: null }),
    };
    return q;
  };
  assertEquals((await readAllRows("fixture", build())).length, 2300);
  assertEquals(orders, ["id", "id", "id"]);
  const was = console.error;
  console.error = () => {};
  try {
    assertEquals(await readAllRows("fixture", build(1000)), []);
  } finally {
    console.error = was;
  }
});

// Everything here is made up: the account, the keys, the campaigns, the money.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { figure, handleIngest, realDay, sha256Hex, share, SPECS } from "./ingest.ts";

const KEY = "fixture-env-key";
const TOKEN = "fixture-database-token";
const ACCOUNT = "1112223333";
const NOW = new Date("2026-12-27T00:00:00.000Z");
const LEAK = "duplicate key (secret-looking words)";

// deno-lint-ignore no-explicit-any
type Any = any;

/** A small stand-in for the database that keeps rows by their real key. */
async function fixture(fail: Record<string, Any> = {}) {
  const hash = await sha256Hex(TOKEN);
  const tables: Record<string, Any[]> = {
    google_ads_ingest_tokens: [{ id: "t1", token_hash: hash, active: true }, {
      id: "t2",
      token_hash: await sha256Hex("switched-off"),
      active: false,
    }],
  };
  const calls: Any[] = [];
  const logs: string[] = [];
  const db = {
    rpc(name: string, args: Any) {
      calls.push({ rpc: name, args });
      return Promise.resolve({ data: 0, error: fail[name] ?? null });
    },
    from(table: string) {
      const rows = tables[table] ??= [];
      const tests: Array<(r: Any) => boolean> = [];
      let act = () => ({ data: null as Any, error: null as Any });
      const q: Any = {
        select: () => q,
        eq: (c: string, v: unknown) => (tests.push((r) => r[c] === v), q),
        lt: (c: string, v: string) => (tests.push((r) => r[c] < v), q),
        maybeSingle: () =>
          Promise.resolve(
            fail[table]
              ? { data: null, error: fail[table] }
              : { data: rows.find((r) => tests.every((t) => t(r))) ?? null, error: null },
          ),
        insert: (row: Any) => {
          act = () => {
            if (fail[table]) return { data: null, error: fail[table] };
            rows.push(row);
            return { data: null, error: null };
          };
          return q;
        },
        update: (patch: Any) => {
          act = () => {
            for (const r of rows) if (tests.every((t) => t(r))) Object.assign(r, patch);
            return { data: null, error: null };
          };
          return q;
        },
        upsert: (list: Any[], { onConflict }: Any) => {
          act = () => {
            calls.push({ upsert: table, rows: list.length, onConflict });
            if (fail[table]) return { data: null, error: fail[table] };
            const id = (r: Any) => onConflict.split(",").map((k: string) => r[k]).join("|");
            assertEquals(new Set(list.map(id)).size, list.length, "one row per key in a batch");
            for (const row of list) {
              const at = rows.findIndex((r) => id(r) === id(row));
              if (at < 0) rows.push(row);
              else rows[at] = row;
            }
            return { data: null, error: null };
          };
          return q;
        },
        delete: () => {
          act = () => {
            tables[table] = rows.filter((r) => !tests.every((t) => t(r)));
            return { data: null, error: null };
          };
          return q;
        },
        then: (ok: Any, no: Any) => Promise.resolve().then(() => act()).then(ok, no),
      };
      return q;
    },
  };
  return { db, tables, calls, logs };
}

async function send(f: Any, body: unknown, o: Any = {}) {
  const res = await handleIngest(
    new Request("https://example.test/google-ads-ingest", {
      method: o.method ?? "POST",
      headers: o.headers ?? { "X-API-Key": KEY },
      body: o.method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    {
      db: f.db,
      envKey: "envKey" in o ? o.envKey : KEY,
      expectedCustomerId: o.expected ?? "111-222-3333",
      webhookLog: true,
      now: () => o.now ?? NOW,
      log: (l: string) => f.logs.push(l),
    },
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const meta = { customer_id: "111-222-3333", currency_code: "AUD", time_zone: "Australia/Perth" };
const row = (o: Any = {}) => ({
  date: "2026-12-26", campaign_id: "1", campaign_name: "Fences", ad_group_id: "a",
  impressions: "1,200", clicks: 10, cost: "1,050.25", conversions: 1, ...o,
});

Deno.test("only the right key gets in, and a refusal says nothing about why", async () => {
  const f = await fixture();
  for (const headers of [{}, { "X-API-Key": "wrong" }, { "X-API-Key": "switched-off" }]) {
    const r = await send(f, { rows: [row()] }, { headers });
    assertEquals([r.status, r.body], [401, { error: "unauthorized" }]);
  }
  assertEquals((await send(f, { rows: [row()] }, { headers: { "X-API-Key": "" }, envKey: "" })).status, 401);
  assertEquals(f.tables.google_ads_daily, undefined);
  assertEquals((await send(f, { ping: true })).body, { ok: true, service: "google-ads-ingest" });
  assertEquals((await send(f, { ping: true }, { headers: { Authorization: `Bearer ${TOKEN}` }, envKey: "" })).status, 200);
  assertEquals(f.tables.google_ads_ingest_tokens[0].last_used_at, NOW.toISOString());
  assertEquals((await send(f, "", { method: "GET" })).status, 405);
});

Deno.test("a key check that cannot be read is not called a wrong key", async () => {
  const f = await fixture({ google_ads_ingest_tokens: { code: "57014", message: LEAK } });
  const r = await send(f, { ping: true }, { headers: { "X-API-Key": TOKEN } });
  assertEquals([r.status, r.body.error], [503, "key_check_unavailable"]);
  assert(!f.logs.join().includes(LEAK));
});

Deno.test("a web page cannot call it", async () => {
  const r = await send(await fixture(), { ping: true });
  assertEquals(r.headers.get("access-control-allow-origin"), null);
});

Deno.test("another account is refused and nothing of it is kept", async () => {
  const f = await fixture();
  const r = await send(f, { meta: { ...meta, customer_id: "999-888-7777", account_name: "Other" }, rows: [row()] });
  assertEquals([r.status, r.body], [409, { error: "wrong_account" }]);
  assertEquals(f.tables.google_ads_daily, undefined);
  const run = f.tables.google_ads_sync_runs[0];
  assertEquals([run.status, run.account_check, run.customer_id, run.account_name], ["refused", "mismatch", null, null]);
  assertEquals((await send(f, { meta: { script_version: "1" }, rows: [row()] })).body.error, "account_missing");
  // A row from another account inside a good delivery is refused by itself.
  const mixed = await send(f, { meta, campaigns: [row(), row({ campaign_id: "2", customer_id: "9998887777" })] });
  assertEquals([mixed.status, mixed.body.saved, mixed.body.rejected], [207, 1, 1]);
});

Deno.test("the script running today still works, and what is not known is said", async () => {
  const f = await fixture();
  const r = await send(f, { rows: [{ date: "2026-12-26", campaign_id: 1, campaign_name: "Fences", impressions: 5, clicks: 1, cost: 2.5, conversions: 0 }] });
  assertEquals([r.status, r.body.success, r.body.account_check], [200, true, "not_stated"]);
  assertEquals([f.tables.google_ads_daily[0].ad_group_id, f.tables.google_ads_daily[0].cost_micros], ["", 2500000]);
  const run = f.tables.google_ads_sync_runs[0];
  assertEquals([run.date_from, run.date_to, run.currency_code, run.status], ["2026-12-26", "2026-12-26", null, "ok"]);
  assertEquals(f.tables.webhook_log[0].status, "processed");
  assertEquals((await send(f, [row()], { expected: "" })).body.account_check, "not_checked");
});

Deno.test("two campaigns sharing a landing page are both counted", async () => {
  const f = await fixture();
  const page = "https://example.test/fences";
  const lp = (campaign_id: string, clicks: number) => ({ date: "2026-12-26", campaign_id, landing_page_url: page, clicks, cost: clicks });
  await send(f, { meta, landing_pages: [lp("1", 3), lp("2", 4), lp("2", 5)] });
  assertEquals(f.tables.google_ads_landing_pages.map((r: Any) => r.clicks), [3, 9]);
  assertEquals(f.calls.find((c: Any) => c.upsert === "google_ads_landing_pages").onConflict, "org_id,report_date,campaign_id,landing_page_url");
  // Sent again: replaced, never added on.
  await send(f, { meta, landing_pages: [lp("1", 3), lp("2", 4), lp("2", 5)] });
  assertEquals(f.tables.google_ads_landing_pages.map((r: Any) => r.clicks), [3, 9]);
});

Deno.test("a search listed once per match type is added up", async () => {
  const f = await fixture();
  const t = (match_type: string, cost: number) => row({ search_term: "made up search", match_type, cost });
  const r = await send(f, { meta, search_terms: [t("EXACT", 1), t("PHRASE", 2)] });
  const saved = f.tables.google_ads_search_terms;
  assertEquals([saved.length, saved[0].cost_micros, saved[0].match_type, r.body.results.search_terms.repeated], [1, 3000000, null, 1]);
});

Deno.test("a bad figure refuses its row and is never saved as nought", async () => {
  const f = await fixture();
  const r = await send(f, { meta, rows: [row(), row({ ad_group_id: "b", cost: "lots" }), row({ ad_group_id: "c", cost: undefined }),
    row({ ad_group_id: "d", clicks: -1 }), row({ ad_group_id: "e", date: "2026-02-30" }), row({ ad_group_id: "g", campaign_id: "" }), null] });
  assertEquals([r.status, r.body.success, r.body.status, r.body.saved, r.body.rejected], [207, false, "partial", 1, 6]);
  assertEquals([f.tables.google_ads_daily[0].cost_micros, f.tables.google_ads_daily[0].impressions], [1050250000, 1200]);
  assertEquals((await send(f, { meta, rows: [row({ cost: "x" })] })).status, 422);
  assertEquals((await send(f, { meta, keywords: "oops" })).body.problems, ["keywords_not_a_list"]);
  await send(f, { meta, rows: [row({ ad_group_id: "h", conversions: "-0.5" })] });
  assertEquals(f.tables.google_ads_daily.at(-1).conversions, -0.5);
});

Deno.test("a database fault gives a code, never its words, and is not a success", async () => {
  const f = await fixture({ google_ads_keywords: { code: "23505", message: LEAK, details: LEAK } });
  const r = await send(f, { meta, rows: [row()], keywords: [row({ keyword_text: "fence perth" })] });
  assertEquals([r.status, r.body.success, r.body.status, r.body.failed], [207, false, "partial", 1]);
  assertEquals(r.body.results.keywords.code, "23505");
  const all = JSON.stringify([r.body, f.tables, f.logs]);
  assert(!all.includes(LEAK) && !JSON.stringify([r.body, f.logs]).includes(KEY));
  const none = await fixture({ google_ads_daily: { message: LEAK } });
  assertEquals([(await send(none, { meta, rows: [row()] })).status, none.tables.google_ads_sync_runs[0].status], [500, "failed"]);
});

Deno.test("an unrecorded delivery is not a success", async () => {
  const f = await fixture({ google_ads_sync_runs: { code: "42501", message: LEAK } });
  const r = await send(f, { meta, rows: [row()] });
  assertEquals([r.status, r.body.success, r.body.run_recorded], [207, false, false]);
});

Deno.test("days sent are checked for spend held twice", async () => {
  const f = await fixture();
  await send(f, { meta, rows: [row(), row({ date: "2026-12-24" })] });
  assertEquals(f.calls.find((c: Any) => c.rpc)?.args, { p_org: "00000000-0000-0000-0000-000000000001", p_from: "2026-12-24", p_to: "2026-12-26", p_part: [] });
  const part = await fixture();
  await send(part, { meta, rows: [row(), row({ ad_group_id: "b", cost: "lots" })] });
  assertEquals(part.calls.find((c: Any) => c.rpc)?.args.p_part, ["2026-12-26|1"], "part of a day never replaces the whole");
  const total = await fixture();
  await send(total, { meta, rows: [row(), row({ ad_group_id: "", cost: "lots" })] });
  assertEquals(total.calls.find((c: Any) => c.rpc)?.args.p_part, [], "a refused whole-campaign row leaves complete ad groups alone");
  const lost = await fixture();
  const r = await send(lost, { meta, rows: [row(), row({ campaign_id: "" })] });
  assertEquals([lost.calls.some((c: Any) => c.rpc), r.body.problems], [false, ["double_totals_not_checked"]], "nothing is removed on a guess");
  const bad = await fixture({ google_ads_drop_double_totals: { code: "57014", message: LEAK } });
  assertEquals((await send(bad, { meta, rows: [row()] })).body.problems, ["double_totals_not_checked"]);
});

Deno.test("a removed negative goes only when the whole list arrived", async () => {
  const f = await fixture();
  const n = (keyword_text: string) => ({ keyword_text, scope_id: "1", match_type: "EXACT" });
  const kept = () => f.tables.google_ads_negatives.map((r: Any) => r.keyword_text);
  await send(f, { meta, negatives: [n("free"), n("jobs")] });
  const later = { now: new Date("2026-12-28T00:00:00Z") };
  await send(f, { meta, negatives: [n("free")] }, later);
  assertEquals(kept(), ["free", "jobs"]);
  await send(f, { meta: { ...meta, full_snapshot: true }, negatives: [n("free"), {}] }, later);
  assertEquals(kept(), ["free", "jobs"]);
  assertEquals((await send(f, { meta: { ...meta, full_snapshot: true }, negatives: [] }, later)).body.notices, ["negatives_empty_list_ignored"]);
  assertEquals((await send(f, { meta: { ...meta, full_snapshot: true }, rows: [row()], negatives: [] }, later)).status, 200, "no negatives is not a fault");
  assertEquals(kept(), ["free", "jobs"]);
  await send(f, { meta: { ...meta, full_snapshot: true }, negatives: [n("free")] }, later);
  assertEquals(kept(), ["free"]);
});

Deno.test("daily rows under two names are both kept, and a day that has not come is refused", async () => {
  const f = await fixture();
  const r = await send(f, { meta, rows: [row({ campaign_id: "9", ad_group_id: "" })], ad_groups: [row()] });
  assertEquals([r.body.saved, f.tables.google_ads_daily.length], [2, 2]);
  assertEquals((await send(f, { meta, rows: [], ad_groups: [row({ ad_group_id: "z" })] })).body.saved, 1);
  assertEquals((await send(f, { meta, rows: [row({ date: "2099-01-01" })] })).body.rejected, 1);
  assertEquals((await send(f, { meta, rows: [row({ date: "2026-12-27" })] })).body.saved, 1, "today in Perth");
});

Deno.test("a long list is saved in batches", async () => {
  const f = await fixture();
  const r = await send(f, { meta, rows: Array.from({ length: 450 }, (_, i) => row({ ad_group_id: `g${i}` })) });
  assertEquals([r.body.saved, f.calls.filter((c: Any) => c.upsert).map((c: Any) => c.rows)], [450, [200, 200, 50]]);
});

Deno.test("a quiet day is accepted and recorded as empty; a body with nothing it knows is not", async () => {
  const f = await fixture();
  const quiet = await send(f, { rows: [] });
  assertEquals([quiet.status, quiet.body.success, quiet.body.status, f.tables.google_ads_sync_runs[0].status], [200, true, "empty", "empty"]);
  const odd = await send(f, { meta, adgroups: [row()] });
  assertEquals([odd.status, odd.body.success, odd.body.problems], [422, false, ["nothing_recognised"]]);
  assertEquals((await send(f, "{oops")).body, { error: "invalid_json" });
});

Deno.test("reading what Google writes", () => {
  assertEquals([figure("1,234.5"), figure("--"), figure(""), figure("abc"), figure(true), figure(" "), figure(",")], [1234.5, null, null, NaN, NaN, NaN, NaN]);
  assertEquals([share("45.2%"), share(45.2), share(0.452), share("< 10%"), share("--"), share(null), share(0)], [0.452, 0.452, 0.452, 0.1, null, null, 0]);
  assertEquals([realDay("2026-12-26"), realDay("2026-02-30"), realDay("26/12/2026")], ["2026-12-26", null, null]);
});

Deno.test("the deploy keeps the setting the script depends on, and the keys match the database", async () => {
  const head = (await Deno.readTextFile(new URL("./index.ts", import.meta.url))).split("\n").slice(0, 30).join("\n");
  assert(head.includes("--no-verify-jwt"));
  assertEquals(SPECS.landing_pages.key, ["report_date", "campaign_id", "landing_page_url"]);
});

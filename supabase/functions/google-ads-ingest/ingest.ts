// The Google Ads receiver's rules: who may deliver, what a good row is, and
// what is said back. No secret, account number or database error text ever goes
// into an answer, a log line or a stored count: only codes and numbers do.
//
// SecureSuite (secureworks-backend) and SecureWorks OS (securesuite-v2) hold the
// same copy of this file. Change both together.

export const ORG_ID = "00000000-0000-0000-0000-000000000001";
const CHUNK = 200;

type Row = Record<string, unknown>;
// deno-lint-ignore no-explicit-any
type Db = any;
export type TableResult = {
  upserted: number;
  errors: number;
  rejected: number;
  repeated: number;
  code?: string;
};
export type IngestOptions = {
  db: Db;
  // The shared key, when the environment holds one. Tokens in the database work too.
  envKey: string;
  // The one account this feed is for. Blank means not checked, and says so.
  expectedCustomerId: string;
  // SecureSuite also keeps one line per delivery in webhook_log.
  webhookLog?: boolean;
  now?: () => Date;
  log?: (line: string) => void;
};

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const text = (v: unknown, max = 500) =>
  v === undefined || v === null || v === "" ? null : String(v).slice(0, max);

/** A figure as Google writes it ("1,234.50"). null when absent, NaN when it is not a figure. */
export function figure(v: unknown): number | null {
  if (v === undefined || v === null || v === "" || v === "--") return null;
  if (typeof v !== "number" && typeof v !== "string") return NaN;
  const s = String(v).replace(/,/g, "").trim();
  const n = s === "" ? NaN : Number(s);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

/** An impression share, kept as a part of 1: "45.2%" and 0.452 are the same. Blank when it cannot be read. */
export function share(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(String(v).replace(/[%<>\s]/g, "") || NaN);
  if (!Number.isFinite(n)) return null;
  return String(v).includes("%") || n > 1 ? Math.round(n * 100) / 10_000 : n;
}

export function realDay(v: unknown): string | null {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
    ? s
    : null;
}

class BadRow extends Error {}

function count(v: unknown): number {
  const n = figure(v);
  if (Number.isNaN(n)) throw new BadRow();
  return n ?? 0;
}
const whole = (v: unknown) => Math.round(count(v));
/** Conversions and their value: Google can take some back, so these may go below nothing. */
function credit(v: unknown): number {
  const s = String(v ?? "").trim();
  return s.startsWith("-") && s !== "--" ? -count(s.slice(1)) : count(v);
}
function need(v: unknown): string {
  const s = text(v, 2000);
  if (s === null) throw new BadRow();
  return s;
}
function day(r: Row): string {
  const d = realDay(r.date);
  if (!d) throw new BadRow();
  return d;
}
function micros(r: Row, microsField = "cost_micros", moneyField = "cost") {
  const m = figure(r[microsField]);
  if (m !== null) {
    if (Number.isNaN(m)) throw new BadRow();
    return Math.round(m);
  }
  const money = figure(r[moneyField]);
  if (Number.isNaN(money)) throw new BadRow();
  return money === null ? null : Math.round(money * 1_000_000);
}
/** Spend that was not sent is unknown, so the row is refused, never saved as no spend. */
function spend(r: Row): number {
  const m = micros(r);
  if (m === null) throw new BadRow();
  return m;
}
const flag = (v: unknown) => typeof v === "boolean" ? v : null;
const words = (v: unknown) =>
  Array.isArray(v)
    ? v.filter((x) => typeof x === "string").slice(0, 50).map((x) =>
      x.slice(0, 2000)
    )
    : [];

const results = (r: Row) => ({
  impressions: whole(r.impressions),
  clicks: whole(r.clicks),
  cost_micros: spend(r),
  conversions: credit(r.conversions),
});
const group = (r: Row) => ({
  campaign_id: text(r.campaign_id) ?? "",
  campaign_name: text(r.campaign_name),
  ad_group_id: text(r.ad_group_id) ?? "",
  ad_group_name: text(r.ad_group_name),
});

type Spec = {
  table: string;
  // The columns that make a row the same row, besides the company.
  key: string[];
  map: (r: Row, account: string) => Row;
  // Google can list one of these several times in a day (once per match type or
  // ad group). Those are added up. Elsewhere the last copy stands.
  add?: boolean;
  // A list of what exists now, not a day's figures.
  list?: boolean;
};

export const SPECS: Record<string, Spec> = {
  ad_groups: {
    table: "google_ads_daily",
    key: ["report_date", "campaign_id", "ad_group_id"],
    map: (r) => ({
      report_date: day(r),
      ...group(r),
      campaign_id: need(r.campaign_id),
      ...results(r),
      conversion_value: credit(r.conversion_value),
      interactions: whole(r.interactions ?? r.clicks),
    }),
  },
  campaigns: {
    table: "google_ads_campaigns",
    key: ["report_date", "campaign_id"],
    map: (r, account) => ({
      report_date: day(r),
      customer_id: digits(r.customer_id) || account,
      campaign_id: need(r.campaign_id),
      campaign_name: text(r.campaign_name),
      status: text(r.status),
      channel_type: text(r.channel_type),
      bidding_strategy_type: text(r.bidding_strategy_type),
      daily_budget_micros: micros(r, "daily_budget_micros", "daily_budget"),
      ...results(r),
      conversion_value: credit(r.conversion_value),
      all_conversions: credit(r.all_conversions),
      search_impression_share: share(r.search_impression_share),
      search_budget_lost_impression_share: share(
        r.search_budget_lost_impression_share,
      ),
      search_rank_lost_impression_share: share(
        r.search_rank_lost_impression_share,
      ),
      search_top_impression_percentage: share(
        r.search_top_impression_percentage,
      ),
      search_abs_top_impression_percentage: share(
        r.search_abs_top_impression_percentage,
      ),
    }),
  },
  keywords: {
    table: "google_ads_keywords",
    key: [
      "report_date",
      "campaign_id",
      "ad_group_id",
      "keyword_text",
      "match_type",
    ],
    map: (r) => ({
      report_date: day(r),
      ...group(r),
      keyword_text: need(r.keyword_text),
      match_type: text(r.match_type) ?? "",
      status: text(r.status),
      quality_score: figure(r.quality_score) || null,
      expected_ctr: text(r.expected_ctr),
      ad_relevance: text(r.ad_relevance),
      landing_page_experience: text(r.landing_page_experience),
      ...results(r),
      conversion_value: credit(r.conversion_value),
    }),
  },
  search_terms: {
    table: "google_ads_search_terms",
    key: ["report_date", "campaign_id", "ad_group_id", "search_term"],
    add: true,
    map: (r) => ({
      report_date: day(r),
      ...group(r),
      search_term: need(r.search_term),
      match_type: text(r.match_type),
      status: text(r.status),
      ...results(r),
      conversion_value: credit(r.conversion_value),
    }),
  },
  ads: {
    table: "google_ads_ads",
    key: ["report_date", "campaign_id", "ad_group_id", "ad_id"],
    map: (r) => ({
      report_date: day(r),
      ...group(r),
      ad_id: need(r.ad_id),
      ad_type: text(r.ad_type),
      status: text(r.status),
      approval_status: text(r.approval_status),
      ad_strength: text(r.ad_strength),
      headlines: words(r.headlines),
      descriptions: words(r.descriptions),
      final_urls: words(r.final_urls),
      ...results(r),
      conversion_value: credit(r.conversion_value),
    }),
  },
  landing_pages: {
    table: "google_ads_landing_pages",
    // The campaign is part of the key: two campaigns can share a page.
    key: ["report_date", "campaign_id", "landing_page_url"],
    add: true,
    map: (r) => ({
      report_date: day(r),
      campaign_id: text(r.campaign_id) ?? "",
      landing_page_url: need(r.landing_page_url),
      ...results(r),
    }),
  },
  conversions: {
    table: "google_ads_conversions",
    key: ["customer_id", "conversion_action_id"],
    list: true,
    map: (r, account) => ({
      customer_id: digits(r.customer_id) || account,
      conversion_action_id: need(r.conversion_action_id),
      name: need(r.name),
      category: text(r.category),
      type: text(r.type),
      status: text(r.status),
      primary_for_goal: flag(r.primary_for_goal),
      include_in_conversions_metric: flag(r.include_in_conversions_metric),
      counting_type: text(r.counting_type),
      conversions_30d: credit(r.conversions_30d),
      all_conversions_30d: credit(r.all_conversions_30d),
      value_30d: credit(r.value_30d),
    }),
  },
  negatives: {
    table: "google_ads_negatives",
    key: ["scope", "scope_id", "keyword_text", "match_type"],
    list: true,
    map: (r) => ({
      scope: text(r.scope) ?? "CAMPAIGN",
      scope_id: text(r.scope_id) ?? "",
      scope_name: text(r.scope_name),
      keyword_text: need(r.keyword_text),
      match_type: text(r.match_type) ?? "",
    }),
  },
};

const ADDED = [
  "impressions",
  "clicks",
  "cost_micros",
  "conversions",
  "conversion_value",
];

/** Good rows, one per key, plus how many were refused and how many repeated. */
export function readRows(
  spec: Spec,
  raw: unknown[],
  account: string,
  expected: string,
  // The day it is now in Perth. A later one is a mistake.
  today: string,
) {
  const byKey = new Map<string, Row>();
  let rejected = 0;
  let repeated = 0;
  // The day and campaign of each refused row. null: it could not be told.
  const refused: (string | null)[] = [];
  for (const item of raw) {
    try {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new BadRow();
      }
      const own = digits((item as Row).customer_id);
      if (expected && own && own !== expected) throw new BadRow();
      const row = spec.map(item as Row, account);
      if (String(row.report_date ?? "") > today) throw new BadRow();
      const key = JSON.stringify(spec.key.map((k) => row[k]));
      const before = byKey.get(key);
      if (before) {
        repeated++;
        if (spec.add) {
          for (const f of ADDED) {
            if (f in row) row[f] = Number(before[f]) + Number(row[f]);
          }
          if ("match_type" in row && row.match_type !== before.match_type) {
            row.match_type = null;
          }
        }
      }
      byKey.set(key, row);
    } catch (e) {
      if (!(e instanceof BadRow)) throw e;
      rejected++;
      const r = (item && typeof item === "object" ? item : {}) as Row;
      // A whole-campaign row refused leaves no ad group missing.
      if ("campaign_id" in r && text(r.ad_group_id) === null) continue;
      const d = realDay(r.date ?? r.report_date);
      refused.push(d && d <= today && r.campaign_id ? `${d}|${String(r.campaign_id).trim()}` : null);
    }
  }
  return { rows: [...byKey.values()], rejected, repeated, refused };
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
}
export async function sha256Hex(value: string): Promise<string> {
  return Array.from(await sha256(value), (b) => b.toString(16).padStart(2, "0"))
    .join("");
}
/** Compares two keys without the time taken saying how much matched. */
export async function sameKey(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// A database error is known by its code alone. Its words can hold row contents.
function errorCode(e: unknown): string {
  const code = String((e as Row | null)?.code ?? "");
  return /^[A-Z0-9]{5,8}$/.test(code) ? code : "unknown";
}

function answer(body: Row, status = 200): Response {
  // No CORS header: a script delivers here, never a web page.
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function handleIngest(
  req: Request,
  opts: IngestOptions,
): Promise<Response> {
  const { db } = opts;
  const log = opts.log ?? ((line: string) => console.error(line));
  if (req.method !== "POST") return answer({ error: "method_not_allowed" }, 405);

  const given =
    (req.headers.get("x-api-key") ||
      (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""))
      .trim();
  if (!given) return answer({ error: "unauthorized" }, 401);
  try {
    if (!(await sameKey(given, opts.envKey))) {
      const { data, error } = await db.from("google_ads_ingest_tokens")
        .select("id").eq("token_hash", await sha256Hex(given))
        .eq("active", true).maybeSingle();
      if (error) {
        log(`google_ads_ingest token_check_failed code=${errorCode(error)}`);
        return answer({ error: "key_check_unavailable" }, 503);
      }
      if (!data?.id) return answer({ error: "unauthorized" }, 401);
      const used = await db.from("google_ads_ingest_tokens")
        .update({ last_used_at: (opts.now?.() ?? new Date()).toISOString() })
        .eq("id", data.id);
      if (used.error) {
        log(`google_ads_ingest last_used_failed code=${errorCode(used.error)}`);
      }
    }
  } catch {
    log("google_ads_ingest token_check_failed code=unreachable");
    return answer({ error: "key_check_unavailable" }, 503);
  }

  let body: Row;
  try {
    const parsed = await req.json();
    // The first script sent a bare list of rows.
    body = Array.isArray(parsed) ? { rows: parsed } : parsed;
    if (!body || typeof body !== "object") throw new Error();
  } catch {
    return answer({ error: "invalid_json" }, 400);
  }
  try {
    return await receive(body, opts, log);
  } catch {
    log("google_ads_ingest failed code=unexpected");
    return answer({ error: "ingest_failed" }, 500);
  }
}

async function receive(
  body: Row,
  opts: IngestOptions,
  log: (line: string) => void,
): Promise<Response> {
  const { db } = opts;
  if (body.ping === true) return answer({ ok: true, service: "google-ads-ingest" });

  const now = opts.now?.() ?? new Date();
  const at = now.toISOString();
  const today = new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
  const meta =
    (body.meta && typeof body.meta === "object" ? body.meta : {}) as Row;
  const expected = digits(opts.expectedCustomerId);
  const account = digits(meta.customer_id ?? body.customer_id);
  // Only the older script, which sends no meta at all, may leave the account out.
  if (expected && !account && Object.keys(meta).length > 0) {
    return answer({ error: "account_missing" }, 400);
  }
  const accountCheck = !expected
    ? "not_checked"
    : !account
    ? "not_stated"
    : account === expected
    ? "matched"
    : "mismatch";

  const run: Row = {
    org_id: ORG_ID,
    customer_id: account || null,
    account_check: accountCheck,
    account_name: text(meta.account_name, 200),
    currency_code: /^[A-Z]{3}$/.test(String(meta.currency_code ?? ""))
      ? meta.currency_code
      : null,
    time_zone: text(meta.time_zone, 100),
    script_version: text(meta.script_version, 100),
    date_from: realDay(meta.date_from),
    date_to: realDay(meta.date_to),
    synced_at: at,
  };
  const record = async (status: string, counts: Row): Promise<boolean> => {
    let saved = true;
    if (meta.record_run !== false || status !== "ok") {
      const { error } = await db.from("google_ads_sync_runs")
        .insert({ ...run, status, counts });
      if (error) {
        saved = false;
        log(`google_ads_ingest run_not_recorded code=${errorCode(error)}`);
      }
    }
    if (opts.webhookLog) {
      const { error } = await db.from("webhook_log").insert({
        org_id: ORG_ID,
        source: "google_ads",
        event_type: "daily_ingest",
        payload: counts,
        status: status === "failed" || status === "refused"
          ? "failed"
          : "processed",
      });
      if (error) log(`google_ads_ingest webhook_log_failed code=${errorCode(error)}`);
    }
    return saved;
  };

  if (accountCheck === "mismatch") {
    // The other account's number is not kept.
    run.customer_id = null;
    run.account_name = null;
    await record("refused", {});
    return answer({ error: "wrong_account" }, 409);
  }

  const counts: Record<string, TableResult> = {};
  const problems: string[] = [];
  const days: string[] = [];
  let dailyDays: string[] = [];
  // Days and campaigns with some ad groups missing.
  let part: (string | null)[] = [];
  const notices: string[] = [];
  let lists = 0;
  for (const [name, spec] of Object.entries(SPECS)) {
    // Daily rows may come under any of three names, or more than one.
    const given =
      (name === "ad_groups" ? [body.rows, body.ad_groups, body.data] : [
        body[name],
      ]).filter((v) => v !== undefined && v !== null);
    if (!given.length) continue;
    lists++;
    if (!given.every(Array.isArray)) {
      problems.push(`${name}_not_a_list`);
      continue;
    }
    const raw = given.flat() as unknown[];
    if (raw.length === 0) {
      // It could be a script fault, so an empty list never clears what is held.
      if (spec.list && meta.full_snapshot === true) {
        notices.push(`${name}_empty_list_ignored`);
      }
      continue;
    }
    const { rows, rejected, repeated, refused } = readRows(
      spec,
      raw,
      account,
      expected,
      today,
    );
    const out: TableResult = { upserted: 0, errors: 0, rejected, repeated };
    counts[name] = out;
    if (name === "ad_groups") part = refused;
    const onConflict = ["org_id", ...spec.key].join(",");
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK).map((r) => ({
        org_id: ORG_ID,
        ...r,
        synced_at: at,
      }));
      const { error } = await db.from(spec.table).upsert(chunk, { onConflict });
      if (error) {
        out.errors += chunk.length;
        if (name === "ad_groups") {
          part.push(...rows.slice(i, i + CHUNK).filter((r) => r.ad_group_id).map((r) => `${r.report_date}|${r.campaign_id}`));
        }
        out.code = errorCode(error);
        log(`google_ads_ingest save_failed table=${spec.table} code=${out.code}`);
      } else {
        out.upserted += chunk.length;
      }
    }
    const rowDays = rows.map((r) => r.report_date).filter(Boolean) as string[];
    for (const d of rowDays) days.push(d);
    if (name === "ad_groups") dailyDays = rowDays;

    // A whole list arrived safely, so what is no longer on it goes.
    if (
      spec.list && meta.full_snapshot === true && out.upserted > 0 &&
      !out.errors && !rejected
    ) {
      let old = db.from(spec.table).delete().eq("org_id", ORG_ID)
        .lt("synced_at", at);
      if (name === "conversions") old = old.eq("customer_id", account);
      const { error } = await old;
      if (error) {
        problems.push(`${name}_not_tidied`);
        log(`google_ads_ingest tidy_failed table=${spec.table} code=${errorCode(error)}`);
      }
    }
  }

  const range = (list: string[]) =>
    list.reduce(([a, b], d) => [d < a ? d : a, d > b ? d : b], [
      list[0],
      list[0],
    ]);
  if (!lists) problems.push("nothing_recognised");
  // A refused row that names no day or campaign could belong to any of them, so
  // nothing is taken out. The report still counts each day once.
  if (dailyDays.length && part.includes(null)) {
    problems.push("double_totals_not_checked");
  } else if (dailyDays.length) {
    const [p_from, p_to] = range(dailyDays);
    const { error } = await db.rpc("google_ads_drop_double_totals", {
      p_org: ORG_ID,
      p_from,
      p_to,
      p_part: [...new Set(part)],
    });
    if (error) {
      problems.push("double_totals_not_checked");
      log(`google_ads_ingest double_totals_failed code=${errorCode(error)}`);
    }
  }
  if (days.length && !(run.date_from && run.date_to)) {
    [run.date_from, run.date_to] = range(days);
  }

  const sum = (f: "upserted" | "errors" | "rejected") =>
    Object.values(counts).reduce((s, r) => s + r[f], 0);
  const saved = sum("upserted");
  const failed = sum("errors");
  const rejected = sum("rejected");
  const clean = !failed && !rejected && !problems.length;
  const status = saved ? (clean ? "ok" : "partial") : clean ? "empty" : "failed";
  const recorded = await record(status, counts);
  const good = (status === "ok" || status === "empty") && recorded;
  return answer({
    success: good,
    status,
    account_check: accountCheck,
    saved,
    failed,
    rejected,
    problems,
    notices,
    run_recorded: recorded,
    results: counts,
    // 207: something was kept and something was not. Sending again is safe.
  }, failed && !saved ? 500 : good ? 200 : status === "failed" ? 422 : 207);
}

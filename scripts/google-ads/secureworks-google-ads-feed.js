/**
 * SecureWorks Google Ads feed.  READ ONLY.
 *
 * Reads figures from this Google Ads account and sends them to SecureWorks' own database. It never changes a campaign,
 * budget, bid, ad or keyword: it only runs reports (AdsApp.search) and sends the answers to the one address below.
 *
 * Preview sends no figures. It checks the key and each report, and shows monthly spend to compare with Google Ads.
 */

// 1. The key. Copy it from the "Dashboard sync" script, inside Google Ads. Do not email, text or screenshot it.
var KEY = 'PASTE_KEY_HERE';

// 2. The one account this may run in. Digits only.
var ACCOUNT = 'PASTE_ACCOUNT_NUMBER_HERE';

// 3. true: load everything from HISTORY_FROM. Run it once, then set it to false and schedule it daily.
var LOAD_HISTORY = true;
var HISTORY_FROM = '2026-01-01';
var HISTORY_TO = ''; // Only if the log asks for it.

// Each daily run sends the last 30 days again, because Google adds conversions late.
var DAILY_DAYS = 30;

var URL = 'https://kevgrhcjxspbxgovpmfl.supabase.co/functions/v1/google-ads-ingest';
var VERSION = 'secureworks-feed-1';
var BATCH = 1000;
var STOP_WITH_SECONDS_LEFT = 240;
var DAY_MS = 86400000;
var problems = [];
var account;

function main() {
  problems = [];
  var preview = AdsApp.getExecutionInfo().isPreview();
  var a = AdsApp.currentAccount();
  account = { customer_id: digits(a.getCustomerId()), currency_code: a.getCurrencyCode(), time_zone: a.getTimeZone() };
  if (KEY === 'PASTE_KEY_HERE' || !KEY) throw new Error('Paste the key on the KEY line first.');
  if (digits(ACCOUNT) !== account.customer_id) throw new Error('Wrong account, or the ACCOUNT line is not filled in. Nothing was sent.');
  if (account.currency_code !== 'AUD') throw new Error('This account is in ' + account.currency_code + ', not AUD. Nothing was sent. Tell SecureWorks.');
  if (account.time_zone !== 'Australia/Perth') throw new Error('This account is on ' + account.time_zone + ' time, not Perth. Nothing was sent. Tell SecureWorks.');
  Logger.log('Account matched. Currency AUD, Perth time.');
  var answer = post({ ping: true });
  if (answer.code !== 200) throw new Error('The key was not accepted (' + answer.code + '). Copy it again from Dashboard sync.');
  Logger.log('Key accepted.');

  var yesterday = Utilities.formatDate(new Date(new Date().getTime() - DAY_MS), account.time_zone, 'yyyy-MM-dd');
  var to = LOAD_HISTORY && HISTORY_TO ? HISTORY_TO : yesterday;
  var from = LOAD_HISTORY ? HISTORY_FROM : addDays(yesterday, 1 - DAILY_DAYS);
  if (preview) return check(from, to);

  var periods = months(from, to);
  for (var i = 0; i < periods.length; i++) {
    if (AdsApp.getExecutionInfo().getRemainingTime() < STOP_WITH_SECONDS_LEFT) {
      throw new Error('Out of time, not finished. Everything after ' + periods[i].to + " was sent. Set HISTORY_TO = '" + periods[i].to + "' and run again.");
    }
    sendPeriod(periods[i]);
  }
  sendLists();
  // The last delivery is the one the database keeps as "last received".
  finish(from, to);
}

/** Preview: every report is tried on the last 7 days. No figure leaves Google. */
function check(from, to) {
  var spend = {};
  each(campaignQuery(from, to), 'monthly spend', function (r) {
    var m = String(get(r, 'segments.date')).slice(0, 7);
    spend[m] = (spend[m] || 0) + num(r, 'metrics.cost_micros');
  });
  Logger.log('Spend by month. Compare these with the Google Ads screen:');
  Object.keys(spend).sort().forEach(function (m) { Logger.log('  ' + m + '   $' + (spend[m] / 1e6).toFixed(2)); });
  var d = dayData(addDays(to, -6), to);
  Object.keys(d).forEach(function (k) { Logger.log('  ' + k + ', last 7 days: ' + d[k].length + ' rows'); });
  Logger.log('  conversion types: ' + conversionList().length);
  Logger.log('  negative keywords: ' + negativeList().rows.length);
  Logger.log(problems.length ? 'CHECK FINISHED WITH PROBLEMS. Send this log to SecureWorks:\n  ' + problems.join('\n  ')
    : 'CHECK PASSED. Nothing has been sent. If the months match, press Run.');
}

function sendPeriod(p) {
  var d = dayData(p.from, p.to);
  // Whole days stay together, so a campaign's ad groups never arrive in halves.
  byDay(d.rows.length > d.campaigns.length ? d.rows : d.campaigns, p).forEach(function (days) {
    var within = function (r) { return r.date >= days.from && r.date <= days.to; };
    send({ rows: d.rows.filter(within), campaigns: d.campaigns.filter(within) }, days, 'spend');
  });
  ['search_terms', 'ads', 'keywords', 'landing_pages'].forEach(function (name) {
    for (var i = 0; i < d[name].length; i += BATCH) {
      var body = {};
      body[name] = d[name].slice(i, i + BATCH);
      send(body, p, name);
    }
  });
  Logger.log('Sent ' + p.from + ' to ' + p.to + ': ' + Object.keys(d).map(function (k) { return k + ' ' + d[k].length; }).join(', '));
}

function sendLists() {
  var c = conversionList();
  if (c.length) send({ conversions: c }, null, 'conversion types', true);
  var n = negativeList();
  // Only a list that is known to be whole, and goes in one piece, may replace what is held.
  if (n.whole && n.rows.length && n.rows.length <= 5000) send({ negatives: n.rows }, null, 'negative keywords', true);
  else for (var i = 0; i < n.rows.length; i += BATCH) send({ negatives: n.rows.slice(i, i + BATCH) }, null, 'negative keywords');
}

function finish(from, to) {
  var last = dayData(to, to);
  send({ rows: last.rows, campaigns: last.campaigns }, { from: from, to: to }, 'last day', false, true);
  if (problems.length) throw new Error('FINISHED WITH PROBLEMS. Send this log to SecureWorks:\n  ' + problems.join('\n  '));
  Logger.log('ALL DONE. ' + from + ' to ' + to + ' is in.' + (LOAD_HISTORY ? ' Now set LOAD_HISTORY to false, save, and schedule it daily, 9 to 10 AM.' : ''));
}

// ── Reading ─────────────────────────────────────────────────────────────────
var FIGURES = 'metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value';
var PLACE = 'segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name, ';

function during(from, to) { return " WHERE segments.date BETWEEN '" + from + "' AND '" + to + "'"; }
function campaignQuery(from, to) {
  return 'SELECT segments.date, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, ' +
    'campaign.bidding_strategy_type, campaign_budget.amount_micros, metrics.all_conversions, metrics.search_impression_share, ' +
    'metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share, ' + FIGURES + ' FROM campaign' + during(from, to);
}

function dayData(from, to) {
  var out = { rows: [], campaigns: [], search_terms: [], ads: [], keywords: [], landing_pages: [] };
  var pmax = {};
  var ok = each(campaignQuery(from, to), 'campaigns', function (r) {
    var c = row(r);
    delete c.ad_group_id;
    delete c.ad_group_name;
    c.status = get(r, 'campaign.status');
    c.channel_type = get(r, 'campaign.advertising_channel_type');
    c.bidding_strategy_type = get(r, 'campaign.bidding_strategy_type');
    c.daily_budget_micros = get(r, 'campaign_budget.amount_micros');
    c.all_conversions = num(r, 'metrics.all_conversions');
    c.search_impression_share = get(r, 'metrics.search_impression_share');
    c.search_budget_lost_impression_share = get(r, 'metrics.search_budget_lost_impression_share');
    c.search_rank_lost_impression_share = get(r, 'metrics.search_rank_lost_impression_share');
    if (c.channel_type === 'PERFORMANCE_MAX') pmax[c.campaign_id] = c.campaign_name;
    out.campaigns.push(c);
  });
  if (ok) fillQuietDays(out.campaigns, from, to);

  // Spend by ad group where the ad groups add up to the campaign. Otherwise (Performance Max) the campaign as one line.
  var groups = {};
  each('SELECT ' + PLACE + FIGURES + ' FROM ad_group' + during(from, to), 'ad groups', function (r) {
    var g = row(r), k = g.date + '|' + g.campaign_id;
    (groups[k] = groups[k] || []).push(g);
  });
  out.campaigns.forEach(function (c) {
    var g = groups[c.date + '|' + c.campaign_id] || [];
    var sum = g.reduce(function (s, x) { return s + Number(x.cost_micros); }, 0);
    if (g.length && Math.abs(sum - Number(c.cost_micros)) <= 10000) out.rows = out.rows.concat(g);
    else out.rows.push({ date: c.date, campaign_id: c.campaign_id, campaign_name: c.campaign_name, ad_group_id: '', impressions: c.impressions,
      clicks: c.clicks, cost_micros: c.cost_micros, conversions: c.conversions, conversion_value: c.conversion_value });
  });

  var terms = [];
  each('SELECT ' + PLACE + 'search_term_view.search_term, search_term_view.status, segments.search_term_match_type, ' + FIGURES +
    ' FROM search_term_view' + during(from, to), 'search terms', function (r) {
    var t = row(r);
    t.search_term = get(r, 'search_term_view.search_term');
    t.status = get(r, 'search_term_view.status');
    t.match_type = get(r, 'segments.search_term_match_type');
    terms.push(t);
  });
  Object.keys(pmax).forEach(function (id) {
    each('SELECT segments.date, campaign.id, campaign.name, campaign_search_term_view.search_term, ' + FIGURES +
      ' FROM campaign_search_term_view' + during(from, to) + ' AND campaign.id = ' + id, 'Performance Max search terms', function (r) {
      var t = row(r);
      t.search_term = get(r, 'campaign_search_term_view.search_term');
      t.match_type = 'PERFORMANCE_MAX';
      terms.push(t);
    });
  });
  out.search_terms = addUp(terms.filter(function (t) { return t.search_term; }), ['date', 'campaign_id', 'ad_group_id', 'search_term']);

  each('SELECT ' + PLACE + 'ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.status, ad_group_ad.ad_strength, ' +
    'ad_group_ad.policy_summary.approval_status, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ' +
    'ad_group_ad.ad.responsive_search_ad.descriptions, ad_group_ad.ad.expanded_dynamic_search_ad.description, ' +
    'ad_group_ad.ad.expanded_dynamic_search_ad.description2, ' + FIGURES + ' FROM ad_group_ad' + during(from, to), 'ads', function (r) {
    var ad = row(r);
    ad.ad_id = String(get(r, 'ad_group_ad.ad.id'));
    ad.ad_type = get(r, 'ad_group_ad.ad.type');
    ad.status = get(r, 'ad_group_ad.status');
    ad.ad_strength = get(r, 'ad_group_ad.ad_strength');
    ad.approval_status = get(r, 'ad_group_ad.policy_summary.approval_status');
    ad.final_urls = get(r, 'ad_group_ad.ad.final_urls') || [];
    ad.headlines = texts(get(r, 'ad_group_ad.ad.responsive_search_ad.headlines'));
    ad.descriptions = texts(get(r, 'ad_group_ad.ad.responsive_search_ad.descriptions')).concat(texts([
      get(r, 'ad_group_ad.ad.expanded_dynamic_search_ad.description'), get(r, 'ad_group_ad.ad.expanded_dynamic_search_ad.description2')]));
    out.ads.push(ad);
  });

  each('SELECT ' + PLACE + 'ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ' +
    'ad_group_criterion.quality_info.quality_score, ad_group_criterion.quality_info.search_predicted_ctr, ' +
    'ad_group_criterion.quality_info.creative_quality_score, ad_group_criterion.quality_info.post_click_quality_score, ' + FIGURES +
    ' FROM keyword_view' + during(from, to), 'keywords', function (r) {
    var k = row(r);
    k.keyword_text = get(r, 'ad_group_criterion.keyword.text');
    k.match_type = get(r, 'ad_group_criterion.keyword.match_type');
    k.status = get(r, 'ad_group_criterion.status');
    k.quality_score = get(r, 'ad_group_criterion.quality_info.quality_score');
    k.expected_ctr = get(r, 'ad_group_criterion.quality_info.search_predicted_ctr');
    k.ad_relevance = get(r, 'ad_group_criterion.quality_info.creative_quality_score');
    k.landing_page_experience = get(r, 'ad_group_criterion.quality_info.post_click_quality_score');
    out.keywords.push(k);
  });

  var pages = [];
  each('SELECT segments.date, campaign.id, landing_page_view.unexpanded_final_url, ' + FIGURES + ' FROM landing_page_view' + during(from, to),
    'landing pages', function (r) {
      var p = row(r);
      p.landing_page_url = get(r, 'landing_page_view.unexpanded_final_url');
      if (p.landing_page_url) pages.push(p);
    });
  out.landing_pages = addUp(pages, ['date', 'campaign_id', 'landing_page_url']);
  return out;
}

/** Google leaves out a day when nothing showed. Google answered, so that is $0, not a gap. */
function fillQuietDays(rows, from, to) {
  if (!rows.length) return;
  var seen = {}, last = rows[0];
  rows.forEach(function (r) { seen[r.date] = true; if (r.date > last.date) last = r; });
  for (var d = from; d <= to; d = addDays(d, 1)) {
    if (!seen[d]) rows.push({ date: d, campaign_id: last.campaign_id, campaign_name: last.campaign_name, channel_type: last.channel_type,
      impressions: 0, clicks: 0, cost_micros: 0, conversions: 0, conversion_value: 0 });
  }
}

function conversionList() {
  var used = {}, out = [];
  each('SELECT segments.conversion_action, metrics.conversions, metrics.all_conversions, metrics.conversions_value FROM customer WHERE segments.date DURING LAST_30_DAYS',
    'conversions in 30 days', function (r) {
      var id = String(get(r, 'segments.conversion_action')).split('/').pop();
      var u = used[id] = used[id] || [0, 0, 0];
      u[0] += num(r, 'metrics.conversions'); u[1] += num(r, 'metrics.all_conversions'); u[2] += num(r, 'metrics.conversions_value');
    });
  each('SELECT conversion_action.id, conversion_action.name, conversion_action.category, conversion_action.type, conversion_action.status, ' +
    'conversion_action.primary_for_goal, conversion_action.include_in_conversions_metric, conversion_action.counting_type FROM conversion_action',
  'conversion types', function (r) {
    var id = String(get(r, 'conversion_action.id')), u = used[id] || [0, 0, 0];
    out.push({ conversion_action_id: id, name: get(r, 'conversion_action.name'), category: get(r, 'conversion_action.category'),
      type: get(r, 'conversion_action.type'), status: get(r, 'conversion_action.status'), primary_for_goal: get(r, 'conversion_action.primary_for_goal'),
      include_in_conversions_metric: get(r, 'conversion_action.include_in_conversions_metric'), counting_type: get(r, 'conversion_action.counting_type'),
      conversions_30d: u[0], all_conversions_30d: u[1], value_30d: u[2] });
  });
  return out;
}

function negativeList() {
  var rows = [], whole = true;
  [['CAMPAIGN', 'campaign_criterion', 'campaign.id', 'campaign.name', "campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.status != 'REMOVED'"],
    ['AD_GROUP', 'ad_group_criterion', 'ad_group.id', 'ad_group.name', "ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD' AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED'"],
    ['SHARED_LIST', 'shared_criterion', 'shared_set.id', 'shared_set.name', "shared_criterion.type = 'KEYWORD' AND shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status = 'ENABLED'"],
  ].forEach(function (s) {
    var ok = each('SELECT ' + s[2] + ', ' + s[3] + ', ' + s[1] + '.keyword.text, ' + s[1] + '.keyword.match_type FROM ' + s[1] + ' WHERE ' + s[4],
      'negative keywords (' + s[0] + ')', function (r) {
        rows.push({ scope: s[0], scope_id: String(get(r, s[2])), scope_name: get(r, s[3]), keyword_text: get(r, s[1] + '.keyword.text'), match_type: get(r, s[1] + '.keyword.match_type') });
      });
    whole = whole && ok;
  });
  return { rows: rows, whole: whole };
}

// ── Sending ─────────────────────────────────────────────────────────────────
function send(body, period, what, wholeList, keepRecord) {
  body.meta = { customer_id: account.customer_id, currency_code: account.currency_code, time_zone: account.time_zone, script_version: VERSION };
  if (period) { body.meta.date_from = period.from; body.meta.date_to = period.to; }
  if (wholeList) body.meta.full_snapshot = true;
  if (!keepRecord) body.meta.record_run = false;
  var a = post(body);
  if (a.code === 401 || a.code === 409) throw new Error('Refused (' + a.code + '). Nothing more was sent.');
  if (a.code !== 200) problem(what + (period ? ' ' + period.from + ' to ' + period.to : '') + ': answer ' + a.code + ', refused ' + (a.body.rejected || 0) + ', failed ' + (a.body.failed || 0));
}

function post(body) {
  var a = { code: 0, body: {} };
  for (var i = 0; i < 3; i++) {
    if (i) Utilities.sleep(3000 * i);
    try {
      var r = UrlFetchApp.fetch(URL, { method: 'post', contentType: 'application/json', headers: { 'X-API-Key': KEY.trim() }, payload: JSON.stringify(body), muteHttpExceptions: true });
      a = { code: r.getResponseCode(), body: {} };
      try { a.body = JSON.parse(r.getContentText()) || {}; } catch (e) { /* the code says enough */ }
    } catch (e) { a = { code: 0, body: {} }; }
    if (a.code && a.code < 500) break;
  }
  return a;
}

// ── Small helpers ───────────────────────────────────────────────────────────
/** Runs one report. One that Google refuses is named and the rest carry on. */
function each(query, what, use) {
  try {
    var rows = AdsApp.search(query);
    while (rows.hasNext()) use(rows.next());
    return true;
  } catch (e) {
    problem(what + ' could not be read: ' + String(e && e.message || e).slice(0, 300));
    return false;
  }
}
function problem(words) { if (problems.indexOf(words) < 0) problems.push(words); }
function get(r, path) {
  return path.split('.').reduce(function (o, k) {
    if (o === undefined || o === null) return undefined;
    var camel = k.replace(/_([a-z0-9])/g, function (m, c) { return c.toUpperCase(); });
    return o[camel] !== undefined ? o[camel] : o[k];
  }, r);
}
function num(r, path) { return Number(get(r, path) || 0); }
function row(r) {
  var cost = get(r, 'metrics.cost_micros');
  // A cost that is missing beside clicks is left out, so the database refuses the row instead of saving $0.
  if (cost === undefined && !num(r, 'metrics.clicks')) cost = 0;
  return { date: get(r, 'segments.date'), campaign_id: String(get(r, 'campaign.id')), campaign_name: get(r, 'campaign.name'),
    ad_group_id: String(get(r, 'ad_group.id') || ''), ad_group_name: get(r, 'ad_group.name'), impressions: num(r, 'metrics.impressions'),
    clicks: num(r, 'metrics.clicks'), cost_micros: cost, conversions: num(r, 'metrics.conversions'), conversion_value: num(r, 'metrics.conversions_value') };
}
/** Google can list one thing several times in a day. Added up here so two halves never land in different deliveries. */
function addUp(rows, key) {
  var by = {}, order = [];
  rows.forEach(function (r) {
    var k = JSON.stringify(key.map(function (f) { return r[f]; })), h = by[k];
    if (!h) { by[k] = r; order.push(k); return; }
    ['impressions', 'clicks', 'cost_micros', 'conversions', 'conversion_value'].forEach(function (f) { h[f] = Number(h[f]) + Number(r[f]); });
    if (h.match_type !== r.match_type) h.match_type = null;
  });
  return order.map(function (k) { return by[k]; });
}
function texts(list) {
  return (list || []).map(function (t) { return typeof t === 'string' ? t : t && t.text; }).filter(function (t) { return t; });
}
function byDay(rows, p) {
  var per = {}, out = [], start = p.from, n = 0;
  rows.forEach(function (r) { per[r.date] = (per[r.date] || 0) + 1; });
  for (var d = p.from; d <= p.to; d = addDays(d, 1)) {
    if (n && n + (per[d] || 0) > BATCH) { out.push({ from: start, to: addDays(d, -1) }); start = d; n = 0; }
    n += per[d] || 0;
  }
  if (n) out.push({ from: start, to: p.to });
  return out;
}
/** Newest month first. */
function months(from, to) {
  var out = [];
  while (to >= from) {
    var first = to.slice(0, 8) + '01';
    out.push({ from: first > from ? first : from, to: to });
    to = addDays(first, -1);
  }
  return out;
}
function addDays(d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10); }
function digits(v) { return String(v || '').replace(/\D/g, ''); }

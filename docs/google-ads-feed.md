# Google Ads feed

Figures go one way: Google Ads, to our database, to a read-only report. Nothing here can change a campaign or a budget.

## Delivery

`POST /functions/v1/google-ads-ingest` from a script in the Google Ads account, with a key in `X-API-Key`.

| Setting | Meaning | When it is not set |
|---|---|---|
| `GOOGLE_ADS_INGEST_KEY` | the script's key | only keys listed (as hashes) in `google_ads_ingest_tokens` work |
| `GOOGLE_ADS_EXPECTED_CUSTOMER_ID` | the one account to accept | any account is accepted and each delivery is marked `not_checked` |

The body holds any of `rows` (or `ad_groups`), `campaigns`, `keywords`, `search_terms`, `ads`, `landing_pages`, `conversions` and `negatives`, plus `meta` (`customer_id`, `currency_code`, `time_zone`, `date_from`, `date_to`, `script_version`). Dates are `YYYY-MM-DD`. Money is `cost` in dollars or `cost_micros`. `{"ping": true}` checks the key and saves nothing.

- Sending the same days again replaces them.
- A row with a bad date, no cost, or a figure that cannot be read is refused and counted. It is never saved as nought.
- `conversions` and `negatives` are lists of what exists now. Send the whole list in one delivery with `meta.full_snapshot: true` and anything no longer on it is removed.
- A campaign with no ad groups (Performance Max) must come in `campaigns`, or as a `rows` line with a blank `ad_group_id`.
- 200 all saved. 207 partly saved: send again. 409 wrong account. 422 nothing usable. 500 nothing saved.
- Answers, logs and stored counts hold codes and numbers only.

## Report

`GET reporting-api?action=google_ads_report`, for office staff and server keys.

| Field | Values |
|---|---|
| `report` | `spend` (default), `campaigns`, `search_terms`, `keywords`, `ads`, `feed_health` |
| `from`, `to` or `days` | up to 400 days; default is the 30 days to yesterday, Perth time |
| `campaign_id` | one campaign |
| `group` | `day`, `week` or `month`, for `spend` |
| `limit` | 1 to 100, default 25. Totals still cover every row, and `rows_left_out` counts the rest |

Every answer has a plain `summary` and a `freshness` block: the latest day held, when it arrived, and how many days in the period have no data.

`marketing_summary` is the older dashboard read. It shares ad spend across all won jobs, so use `google_ads_report` for what Google charged.

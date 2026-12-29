# Sheds website enquiries

Saving enquiries and forwarding them to MaxLead have separate switches. Deploying the retry fix leaves both switches and the MaxLead workflows unchanged.

The Sheds site's form posts to the `sheds-enquiry` edge function. The enquiry is
saved in Supabase (`shed_enquiries`) first; only then is the customer told yes.
MaxLead is told afterwards and retried for about 6 hours if it does not answer.
After that the row reads `needs_attention`. Check the original opportunity and note before entering anything by hand.

It is kept apart from fencing and patios. It does not use `ghl-webhook`, which
would file a shed as a patio job and can overwrite an existing customer's job.
It creates no job, and it never edits an existing MaxLead contact.

## The form

Working reference: [`form-example.html`](form-example.html).

| Field | Name | Required |
|---|---|---|
| First name | `first_name` | yes |
| Last name | `last_name` | yes |
| Phone (Australian) | `phone` | yes |
| Email | `email` | no, checked if given |
| Street address | `street_address` | yes |
| Suburb | `suburb` | yes |
| Hidden box, must stay empty | `leave_blank` | - |

Enter up to 90 characters per part and 120 including the separating space.
The endpoint rejects blank names and old full-name-only submissions with a
field-specific 422. The database keeps both names and builds `name` for the
opportunity title and note. A new MaxLead contact gets `firstName` and
`lastName` directly, including multiple words, on initial delivery or retry.
Existing contacts are never renamed. Historical enquiries retain their original
display name without an inferred surname.

Apply `20261229090000_shed_enquiry_names` before deploying the matching
function, then roll out the two-name website. Check a new and repeat enquiry
with both workflows in draft. The migration leaves both delivery switches
unchanged. If a rollback is necessary, coordinate the previous website and
function with the matching down migration. It restores the old save contract
and retains both columns if any split names have already been saved.

Sent with it, not asked: `submission_id` (one UUID per enquiry, reused on a
resend), `design` (what was picked in the 3D builder, label to value, up to 40)
and `attribution` (`gclid`, `gbraid`, `wbraid`, `utm_source`, `utm_medium`,
`utm_campaign`, `utm_term`, `utm_content`, `landing_page`, `referrer`, `page_url`).

| Answer | Meaning | The site does |
|---|---|---|
| 200 `{ok:true, duplicate}` | Saved | Thank you. Count a conversion if `duplicate` is false |
| 422 `{errors:{field:text}}` | A detail needs fixing | Show each text by its field |
| 403 | Wrong site address | - |
| 429, 503 | Not saved | Show `message` (asks them to call) |

## MaxLead

- Pipeline `FxWcoezvuTYHgqzHLcLq` (Sheds), stage New Lead.
- [The field map](../../supabase/functions/sheds-enquiry/maxlead_fields.ts) matches
  all ten website labels to MaxLead opportunity fields. The site supplies a combined
  build address and dimensions in metres without unit suffixes. Extra design notes
  and other unmapped values go in the contact note with the name, phone and email.
- The New Lead workflow assigns the Sheds opportunity to Emeka Henry and
  emails him when the opportunity is created in New Lead.
- A separate submission for an open Sheds opportunity adds a full note. The
  repeat workflow emails Henry only when a note contains both
  `Sheds website enquiry` and `Shed Build Address:`. Keep both workflows in
  draft until the coordinated launch test.
- Uses the `GHL_API_TOKEN` and `GHL_LOCATION_ID` secrets already in Supabase.

### Retrying one submission

The service records `ghl_is_repeat` on the saved enquiry before either MaxLead
write can trigger an alert. A new opportunity gets its ID recorded before the
note is posted. Its first note and any repair note use a separate heading.
A second submission with identical details has a different saved enquiry ID.

Each note has a `[Sheds-<enquiry ID>]` reference. When retrying a note, the
worker checks [MaxLead contact notes](https://marketplace.gohighlevel.com/docs/ghl/contacts/get-all-notes/index.html)
for that exact reference first. Verify the integration can read notes
(`contacts.readonly`) during the supervised test. This contact endpoint is
deprecated by HighLevel. An unavailable or unreadable response leaves the
delivery pending for another attempt. Check the reference in MaxLead before
manually replaying any `needs_attention` row. A partial delivery from before
this change with an ID but no recorded decision uses a non-alerting repair note.

Apply the `20261228143000` migration before deploying this function. To roll
back, pause MaxLead delivery first, restore the previous function, then run
the matching rollback. Check pending rows before resuming.

## Handoff, in order

1. Shaun accepts the GitHub invite and pushes his source to a new private repo,
   `secureworks-sheds`. The mockup link is not the source.
2. Shaun puts the reference form's fields and script into the site, sets
   `window.shedDesign` from the 3D builder, and sends the 10 field ids with the
   exact label the builder uses for each.
3. The ids go into `maxlead_fields.ts`. A Cloudflare Pages project named
   `secureworks-sheds` is made; if the name differs, change `PREVIEW_ORIGIN` in
   `handler.ts`.
4. Open a pull request here and let CI pass. **Merging to `main` applies the
   migration and deploys the function.** Both switches stay off.
5. Turn on saving, then test from the `pages.dev` preview:
   `UPDATE public.feature_flags SET enabled = true, updated_at = now() WHERE flag_name = 'sheds_enquiry_v1';`
6. In MaxLead, check no existing "contact created" automation sends shed
   customers a fencing or patio message. When approved, publish both Sheds workflows, then turn on
   `sheds_enquiry_maxlead_v1` the same way. Enquiries saved since step 5 are sent
   then, so delete test rows first.
7. Run the checks below, then add `sheds.secureworksgroup.app` to the Pages project.

## Launch checks

- [ ] A test enquiry reaches `shed_enquiries`, then the Sheds pipeline, and Henry gets one email with the address and design.
- [ ] Resending the same submission ID makes one row, one opportunity and one alert.
- [ ] A separate submission with the same details keeps the open opportunity and sends one repeat alert.
- [ ] A failed first note can be repaired without a repeat alert. A lost reply to a successful note write does not add another copy.
- [ ] An existing fencing or patio customer enquires: their contact and job are unchanged.
- [ ] A bad phone number shows a message by the field; nothing is saved.
- [ ] Arriving with `?gclid=test&gbraid=test`, then changing page, still records both.
- [ ] Works on an iPhone and an Android phone.
- [ ] Test rows and test opportunities removed.
- [ ] A real quote link on `quote.secureworksgroup.app` and `.app` email still work.

To stop: set `sheds_enquiry_maxlead_v1` to false (enquiries wait safely) or
`sheds_enquiry_v1` to false (the form asks people to call).

Watch: `SELECT id, created_at, delivery_status, delivery_attempts, delivery_error FROM public.shed_enquiries WHERE delivery_status <> 'delivered' ORDER BY created_at;`

## Tests

- `deno test --allow-read supabase/functions/sheds-enquiry/sheds_enquiry_test.ts`
- `supabase/tests/migration-contracts/20261228090000_shed_enquiries/` (contract and rollback)
- `supabase/tests/migration-contracts/20261228143000_shed_enquiry_target/` (retry, permissions and rollback)
- `supabase/tests/migration-contracts/20261229090000_shed_enquiry_names/` (name validation, save, retry and rollback)

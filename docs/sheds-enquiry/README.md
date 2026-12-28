# Sheds website enquiries

Status: **draft. Nothing is deployed, applied or switched on.**

The Sheds site's form posts to the `sheds-enquiry` edge function. The enquiry is
saved in Supabase (`shed_enquiries`) first; only then is the customer told yes.
MaxLead is told afterwards and retried for about 6 hours if it does not answer.
After that the row reads `needs_attention` and someone enters it by hand.

It is kept apart from fencing and patios. It does not use `ghl-webhook`, which
would file a shed as a patio job and can overwrite an existing customer's job.
It creates no job, and it never edits an existing MaxLead contact.

## The form

Working reference: [`form-example.html`](form-example.html).

| Field | Name | Required |
|---|---|---|
| Name | `name` | yes |
| Phone (Australian) | `phone` | yes |
| Email | `email` | no, checked if given |
| Street address | `street_address` | yes |
| Suburb | `suburb` | yes |
| Hidden box, must stay empty | `leave_blank` | - |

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
- Assigning Henry and emailing him stays in Shaun's MaxLead workflow. Its trigger
  should be an opportunity created in the Sheds pipeline.
- If the customer already has an open Sheds opportunity, a second enquiry adds a
  note instead of a second opportunity, so that trigger does not fire again. Check
  whether MaxLead can also alert Henry on that note.
- Uses the `GHL_API_TOKEN` and `GHL_LOCATION_ID` secrets already in Supabase.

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
   customers a fencing or patio message. Publish the Sheds workflow, then turn on
   `sheds_enquiry_maxlead_v1` the same way. Enquiries saved since step 5 are sent
   then, so delete test rows first.
7. Run the checks below, then add `sheds.secureworksgroup.app` to the Pages project.

## Launch checks

- [ ] A test enquiry reaches `shed_enquiries`, then the Sheds pipeline, and Henry gets one email with the address and design.
- [ ] Sending the same enquiry twice makes one row and one opportunity.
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

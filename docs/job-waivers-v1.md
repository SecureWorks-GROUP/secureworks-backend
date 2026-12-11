# Job waivers

A client signs a waiver or authority on a job, and the signed PDF is filed on
the job. Code: `supabase/functions/ops-api/job_waivers.ts` (rules, filing,
links) and `job_waiver_render.ts` (the PDF, on the shared `report_design.ts`
look). Nothing here sends an email or a text.

## Forms

Five templates. The first, **Authority to Proceed, Remove and Dispose**, is
the form ML Builders asked for (Amber Rollo, 4 Dec 2026, from another
restoration contractor's authority page, in our own words): the insured and
the technician both sign it every time we do invasive drying. A template with
`requires_technician_signature` refuses a signing without the technician's
signature (`technician_signature_required`).

## Who may sign

Only the insured owner or their authorised representative (`signer_roles`
offers those two). `tenant` and `site_contact` are refused
(`signer_not_authorised`): a tenant can never give the owner's authority.
`client` and `homeowner` are still accepted from the old Trade app, never
offered.

## Two ways to sign

- **In person**: `submit_job_waiver` (trade, POST) with the client's and, when
  given, the technician's signature.
- **By link**: `create_waiver_link` (trade, POST: `job_id`, `waiver_type`,
  `custom_notes`, `technician_signature_png`, `request_id`) makes a 7-day link
  to `secureworks-ux/sign-waiver.html?t=<token>` and returns `message_text` for
  the phone's share sheet. The client reads it with `waiver_link_public` (GET,
  `t`) and signs with `waiver_link_sign` (POST). Both public actions are on
  `OPS_API_STATIC_KEY_COMPATIBLE_ACTIONS`: the token is the credential. A link
  is signed once (`job_waiver_links.status` claim); a retry with the same
  `request_id` replays. `cancel_waiver_link` stops an unsigned link.
  `job_waivers` (GET) lists the job's links with the url of each one still
  waiting.

Both ways file through `fileJobWaiver`: signatures in `job_media` (phase
`signature`), the PDF as a `job_documents` row (type `approval`, trade
visible), the `job_waivers` record (with `signed_via`, the technician, and for
a link the signer's IP and browser) and a `job_waiver_signed` job event.

Migrations: `20261209150000_job_waivers.sql`, `20261211090000_job_waiver_links.sql`.
Tests: `job_waivers_test.ts`.

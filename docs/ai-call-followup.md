# AI receptionist call follow-up (`ai-call-followup`)

After Kian (the fencing Voice AI receptionist on 0489 267 075) answers a call,
a GHL workflow posts the contact to this edge function. It reads the call
transcript, picks two scope times from Khairo's GHL calendar, asks Grok (xAI)
to read the call and draft Khairo's booking text around those times, and:

- sends a fixed-wording thank-you text from 772 straight away, only when
  `AI_CALL_FOLLOWUP_THANKYOU_AUTO=true`, the mode is `live`, the number is a
  mobile, it is Mon to Sat 8am to 6pm Perth, and nothing has been texted to
  the contact since the call;
- holds the booking text for Khairo's OK: a GHL note on the contact and (when
  `AI_CALL_FOLLOWUP_ALERT_CONTACT_ID` is set) a text to Khairo from 771, both
  with a one-time review link. The link shows the draft in an editable box and
  sends it once from 772 (Mon to Sat 8am to 6pm only), or skips it.

Landlines and hang-ups get no text: Khairo gets a "call back" note and alert.
Patio calls (Connor) are left alone, except a caller asking Connor about
fencing, which is followed up when the AI agrees it is a fencing enquiry.
A second webhook for the same call does nothing (unique call id).

## Switches (Supabase edge function secrets)

| Secret | Meaning |
|---|---|
| `AI_CALL_FOLLOWUP_SECRET` | Shared secret GHL sends in the `X-Webhook-Secret` header. Unset: every POST is refused. |
| `AI_CALL_FOLLOWUP_MODE` | `off` (default, does nothing), `draft` (records, drafts and writes the GHL note, texts nobody), `live`. |
| `AI_CALL_FOLLOWUP_THANKYOU_AUTO` | `true` lets the thank-you go without review in live mode. |
| `AI_CALL_FOLLOWUP_ALERT_CONTACT_ID` | GHL contact id of Khairo's own mobile, for the alert text. |
| `XAI_API_KEY` | xAI key for Grok. Unset: the fixed template is used and the note says the AI read failed. |
| `AI_CALL_FOLLOWUP_MODEL` | xAI model id, default `grok-4-latest`. |
| `AI_CALL_FOLLOWUP_SCOPER_USER_ID` | GHL user whose calendar is read, default Khairo. |

`GHL_API_TOKEN`, `GHL_LOCATION_ID`, `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are the existing project secrets.

## GHL workflow

1. Trigger: **Transcript Generated**. Filters: Call Type is Voice AI,
   Direction is Inbound.
2. Action: **Webhook**, method POST, URL
   `https://kevgrhcjxspbxgovpmfl.supabase.co/functions/v1/ai-call-followup`,
   header `X-Webhook-Secret` = the secret. The standard contact data is
   enough (`contact_id`).
3. Turn off the old Voice AI auto text ("Hi , thanks for calling...") so the
   client does not get two texts.

## Times offered

Mon 12 to 5, Tue 7 to 5, Thu 7 to 5, Fri 12 to 4 (Wednesday never offered
first), half-hour starts, 30 minute visit with 30 minutes clear either side of
any GHL event or blocked slot, at least 16 hours ahead, the earliest free time
on each of the first two days. Travel between suburbs is not checked: Khairo
checks it on the review page.

Data: `ai_call_followups` (service role only). Code: `rules.ts` (times, quiet
hours, phone kind, text guards), `ai.ts` (Grok call), `handler.ts` (flow and
review page), `deps.ts` (GHL and database).

// Puts one saved enquiry into MaxLead (HighLevel): contact, then an opportunity
// in the Sheds pipeline. MaxLead notifies Henry on opportunity creation or
// on a genuine repeat's note. Keep that choice stable across delivery retries.
//
// Safe to run again: it reuses the contact and any open Sheds opportunity it
// finds, and stops on any failed lookup rather than risk making a duplicate.
// It never edits an existing contact, so a repeat customer's record stays as is.

export const SHEDS_PIPELINE_ID = "FxWcoezvuTYHgqzHLcLq";
export const SHEDS_NEW_LEAD_STAGE_ID = "714a1948-38c5-4410-ac0c-c1d78e0ce1d9";
const BASE = "https://services.leadconnectorhq.com";

export type SavedEnquiry = {
  id: string;
  /** Only enquiries saved before the two-name form have no separate parts. */
  first_name: string | null;
  last_name: string | null;
  name: string;
  phone: string;
  email: string | null;
  street_address: string;
  suburb: string;
  design: Record<string, string>;
  delivery_attempts: number;
  ghl_contact_id: string | null;
  ghl_opportunity_id: string | null;
  /** Null until the first successful opportunity lookup is recorded. */
  ghl_is_repeat: boolean | null;
};

export type Delivery = {
  contactId: string | null;
  opportunityId: string | null;
  /** null when delivered; otherwise a short code. Never customer details. */
  error: string | null;
};

class MaxLeadError extends Error {
  code: string;
  body: Record<string, unknown>;
  constructor(code: string, body: Record<string, unknown> = {}) {
    super(code);
    this.code = code;
    this.body = body;
  }
}

export async function deliverToMaxLead(
  enquiry: SavedEnquiry,
  config: {
    token: string;
    locationId: string;
    fields: ReadonlyMap<string, string>;
    rememberTarget: (contactId: string, opportunityId: string | null) => Promise<boolean>;
  },
  fetchFn: typeof fetch,
): Promise<Delivery> {
  const { token, locationId, fields } = config;
  let contactId = enquiry.ghl_contact_id;
  let opportunityId = enquiry.ghl_opportunity_id;
  let isRepeat = enquiry.ghl_is_repeat;

  // deno-lint-ignore no-explicit-any
  async function call(method: string, path: string, body?: unknown): Promise<any> {
    let res: Response;
    let text: string;
    try {
      res = await fetchFn(BASE + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          // Lookups use v3 and writes 2021-07-28, as elsewhere in this repo.
          Version: method === "GET" ? "v3" : "2021-07-28",
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      text = await res.text();
    } catch {
      throw new MaxLeadError("maxlead_no_answer");
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      if (res.ok) throw new MaxLeadError("maxlead_unreadable");
    }
    if (!res.ok) throw new MaxLeadError(`maxlead_http_${res.status}`, json);
    return json;
  }

  try {
    if (!token || !locationId) throw new MaxLeadError("maxlead_not_configured");

    for (const [key, value] of [["number", enquiry.phone], ["email", enquiry.email]]) {
      if (contactId || !value) continue;
      const query = new URLSearchParams({ locationId, [key as string]: value });
      const found = await call("GET", `/contacts/search/duplicate?${query}`);
      contactId = found.contact?.id ?? null;
    }
    if (!contactId) {
      try {
        const made = await call("POST", "/contacts/", {
          locationId,
          firstName: enquiry.first_name ?? enquiry.name,
          lastName: enquiry.last_name ?? undefined,
          phone: enquiry.phone,
          email: enquiry.email ?? undefined,
          address1: enquiry.street_address,
          city: enquiry.suburb,
          source: "Sheds website",
        });
        contactId = made.contact?.id ?? null;
      } catch (e) {
        // "Already exists": MaxLead names the contact it matched.
        const meta = e instanceof MaxLeadError
          ? e.body.meta as { contactId?: string } | undefined
          : undefined;
        if (!meta?.contactId) throw e;
        contactId = meta.contactId;
      }
      if (!contactId) throw new MaxLeadError("maxlead_no_contact_id");
    }

    const values: [string, string][] = [
      ["Address", enquiry.street_address],
      ["Suburb", enquiry.suburb],
      ...Object.entries(enquiry.design),
    ];
    const mapped = values.filter(([label]) => fields.has(label.toLowerCase()));
    // Fields are filled only when this run creates the opportunity. In every
    // other case (a retry, or a second enquiry) the note carries everything.
    let inNote = values;

    if (!opportunityId) {
      if (isRepeat) throw new MaxLeadError("maxlead_no_opportunity_id");
      const query = new URLSearchParams({
        locationId,
        pipelineId: SHEDS_PIPELINE_ID,
        contactId,
        status: "open",
        limit: "1",
      });
      const open = await call("GET", `/opportunities/search?${query}`);
      if (!Array.isArray(open.opportunities)) {
        throw new MaxLeadError("maxlead_unreadable");
      }
      const existing = open.opportunities[0]?.id ?? null;
      if (open.opportunities.length && (typeof existing !== "string" || !existing)) {
        throw new MaxLeadError("maxlead_unreadable");
      }
      // Record the decision before either write can notify Henry. If creation
      // succeeded but its response was lost, this lookup can now find our own
      // opportunity. That must not turn this submission into a repeat.
      if (isRepeat == null) {
        if (!await config.rememberTarget(contactId, existing)) {
          throw new MaxLeadError("maxlead_target_not_saved");
        }
        isRepeat = existing !== null;
      }
      opportunityId = existing;
      if (!opportunityId) {
        const made = await call("POST", "/opportunities/", {
          locationId,
          pipelineId: SHEDS_PIPELINE_ID,
          pipelineStageId: SHEDS_NEW_LEAD_STAGE_ID,
          contactId,
          name: `${enquiry.name} - Shed`,
          status: "open",
          source: "Sheds website",
          customFields: mapped.map(([label, value]) => ({
            id: fields.get(label.toLowerCase()),
            field_value: value,
          })),
        });
        opportunityId = made.opportunity?.id ?? null;
        if (!opportunityId) throw new MaxLeadError("maxlead_no_opportunity_id");
        inNote = values.filter(([label]) => !fields.has(label.toLowerCase()));
      }
      // Keep the ID even if we lose the final acknowledgement and the deal
      // closes before the next attempt. No repeat search or creation then.
      if (!isRepeat && !await config.rememberTarget(contactId, opportunityId)) {
        throw new MaxLeadError("maxlead_target_not_saved");
      }
    }

    if (inNote.length) {
      // The form normally supplies the combined address, but the design
      // object is optional. A genuine repeat still needs the workflow label.
      if (isRepeat && !enquiry.design["Shed Build Address"]) {
        inNote.push(["Shed Build Address", `${enquiry.street_address}, ${enquiry.suburb}`]);
      }
      const path = `/contacts/${encodeURIComponent(contactId)}/notes`;
      const reference = `[Sheds-${enquiry.id}]`;
      // A previous POST may have succeeded despite a timeout. Check this
      // particular saved enquiry, never the phone number or design alone.
      if (enquiry.ghl_opportunity_id && enquiry.ghl_is_repeat != null) {
        const { notes } = await call("GET", path);
        if (!Array.isArray(notes)) throw new MaxLeadError("maxlead_unreadable");
        for (const note of notes) {
          const text = note?.bodyText || note?.body;
          if (typeof text !== "string") throw new MaxLeadError("maxlead_unreadable");
          if (text.includes(reference)) return { contactId, opportunityId, error: null };
        }
      }
      // Only genuine repeats may match both substrings used by the
      // Note Added workflow, even with a full retry note or pasted form text.
      const body = [
        isRepeat ? "Sheds website enquiry" : "New shed lead from the website",
        `Name: ${enquiry.name}`,
        `Phone: ${enquiry.phone}`,
        ...(enquiry.email ? [`Email: ${enquiry.email}`] : []),
        ...inNote.map(([label, value]) => `${label}: ${value}`),
        reference,
      ].join("\n");
      await call("POST", path, {
        body: isRepeat ? body : body.replace(/Shed Build Address:/gi, "Build address:"),
      });
    }
    return { contactId, opportunityId, error: null };
  } catch (e) {
    const error = e instanceof MaxLeadError ? e.code : "maxlead_unexpected";
    return { contactId, opportunityId, error };
  }
}

// What the Sheds form sends, checked and tidied. No network, no database.
// Contact details are strict (the customer can fix them). The 3D design and ad
// details are lenient: a value we cannot keep is dropped, never a lost enquiry.

export type Enquiry = {
  submission_id: string;
  first_name: string;
  last_name: string;
  name: string;
  phone: string;
  email: string | null;
  street_address: string;
  suburb: string;
  design: Record<string, string>;
  attribution: Record<string, string>;
};

export type EnquiryResult =
  | { ok: true; enquiry: Enquiry }
  | { ok: false; errors: Record<string, string> };

export const ATTRIBUTION_KEYS = [
  "gclid",
  "gbraid",
  "wbraid",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "landing_page",
  "referrer",
  "page_url",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** One line of plain text, or "". */
function line(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  // deno-lint-ignore no-control-regex
  return String(value).replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
}

/** +61 number for an Australian mobile or landline, or null. */
export function australianPhone(value: unknown): string | null {
  const digits = line(value).replace(/\D/g, "")
    .replace(/^(0011|00)?61/, "").replace(/^0/, "");
  return /^[2-478]\d{8}$/.test(digits) ? `+61${digits}` : null;
}

/** Up to 40 label/value pairs, e.g. {"Roof style": "Gable", "Width": "6 m"}. */
function pairs(
  value: unknown,
  allowed?: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (Object.keys(out).length >= 40) break;
    const key = line(rawKey).slice(0, 60);
    if (!key || (allowed && !allowed.includes(key))) continue;
    const text = Array.isArray(rawValue)
      ? rawValue.map(line).filter(Boolean).join(", ")
      : typeof rawValue === "boolean"
      ? (rawValue ? "Yes" : "No")
      : line(rawValue);
    if (text) out[key] = text.slice(0, 300);
  }
  return out;
}

export function readEnquiry(body: unknown): EnquiryResult {
  const b = (body && typeof body === "object" ? body : {}) as Record<
    string,
    unknown
  >;
  const errors: Record<string, string> = {};
  const required = (key: string, max: number, message: string): string => {
    const text = line(b[key]);
    if (!text || text.length > max) errors[key] = message;
    return text;
  };

  const submission_id = line(b.submission_id);
  if (!UUID.test(submission_id)) {
    errors.submission_id = "Please reload the page and try again.";
  }
  // Keep the boundary the customer supplied, including spaces in either part.
  const first_name = typeof b.first_name === "string" ? line(b.first_name) : "";
  const last_name = typeof b.last_name === "string" ? line(b.last_name) : "";
  if (!/[^\s\p{Cf}]/u.test(first_name) || first_name.length > 90) {
    errors.first_name = "Please enter your first name (up to 90 characters).";
  }
  if (!/[^\s\p{Cf}]/u.test(last_name) || last_name.length > 90) {
    errors.last_name = "Please enter your last name (up to 90 characters).";
  }
  const name = `${first_name} ${last_name}`;
  if (!errors.first_name && !errors.last_name && name.length > 120) {
    errors.last_name = "Please keep your full name to 120 characters or fewer.";
  }
  const street_address = required(
    "street_address",
    200,
    "Please enter the street address.",
  );
  const suburb = required("suburb", 80, "Please enter the suburb.");
  const phone = australianPhone(b.phone);
  if (!phone) errors.phone = "Please enter an Australian phone number.";
  const email = line(b.email);
  if (email && (email.length > 254 || !EMAIL.test(email))) {
    errors.email = "Please check the email address.";
  }

  if (Object.keys(errors).length || !phone) return { ok: false, errors };
  return {
    ok: true,
    enquiry: {
      submission_id: submission_id.toLowerCase(),
      first_name,
      last_name,
      name,
      phone,
      email: email ? email.toLowerCase() : null,
      street_address,
      suburb,
      design: pairs(b.design),
      attribution: pairs(b.attribution, ATTRIBUTION_KEYS),
    },
  };
}

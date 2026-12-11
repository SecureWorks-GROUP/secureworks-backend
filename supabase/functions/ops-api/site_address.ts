// The one rule for joining a job's street address and suburb into words.
// Job rows often carry the suburb inside site_address already
// ("1 Test Street, Testville" + "Testville"), so a blind join repeats it.
// Pure, no imports, so small modules (texts, reminders) can use it.

/** Pure. Street address and suburb, with the suburb once. */
export function composeSiteAddress(siteAddress: unknown, siteSuburb: unknown): string {
  const address = String(siteAddress || "").trim();
  const suburb = String(siteSuburb || "").trim();
  if (!address) return suburb;
  if (!suburb) return address;
  const escaped = suburb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  if (new RegExp(`(^|,)\\s*${escaped}\\s*(,|$)`, "i").test(address)) {
    return address;
  }
  return `${address}, ${suburb}`;
}

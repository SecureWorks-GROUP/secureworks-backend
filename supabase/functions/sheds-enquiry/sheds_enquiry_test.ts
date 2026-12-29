// Sheds enquiry endpoint, end to end with a fake database and a fake MaxLead.
//   deno test --allow-read supabase/functions/sheds-enquiry/sheds_enquiry_test.ts
import assert from "node:assert/strict";
import { type Deps, handleShedsEnquiry, LAUNCH_ORIGIN } from "./handler.ts";
import { australianPhone, readEnquiry } from "./enquiry.ts";
import { SHEDS_NEW_LEAD_STAGE_ID, SHEDS_PIPELINE_ID } from "./maxlead.ts";
import { MAXLEAD_FIELDS } from "./maxlead_fields.ts";

const FORM = {
  submission_id: "3f0c1a52-7f0e-4c57-9f3e-0d1d5d3b8a11",
  first_name: "Test",
  last_name: "Person",
  phone: "0400 000 001",
  email: "Test@Example.com",
  street_address: "1 Test Street",
  suburb: "Joondalup",
  design: { "Roof style": "Gable", Width: 6, Doors: ["Roller", "Side"], Lined: true },
  attribution: { gclid: "g1", gbraid: "g2", utm_source: "google", made_up: "x" },
};

type Call = { method: string; path: string; body: Record<string, unknown> | null };
type Reply = { status?: number; body?: unknown } | "down";

/** Answers in the order of the happy path unless a test overrides one step. */
function setup(over: Record<string, Reply> = {}, opts: {
  submit?: unknown;
  submitError?: boolean;
  targetSaved?: boolean;
  row?: Record<string, unknown>;
  fields?: [string, string][];
  service?: boolean;
} = {}) {
  const calls: Call[] = [];
  const rpcs: { name: string; args: Record<string, unknown> }[] = [];
  const work: Promise<unknown>[] = [];
  let submitted: Record<string, unknown> | null = null;
  let claimed = false;
  const replies: Record<string, Reply> = {
    "GET /contacts/search/duplicate": { body: { contact: null } },
    "POST /contacts/": { body: { contact: { id: "contact1" } } },
    "GET /opportunities/search": { body: { opportunities: [] } },
    "POST /opportunities/": { body: { opportunity: { id: "opp1" } } },
    "GET /contacts/contact1/notes": { body: { notes: [] } },
    "POST /contacts/contact1/notes": { body: { note: { id: "n1" } } },
    "POST /contacts/existing/notes": { body: { note: { id: "n1" } } },
    ...over,
  };
  const deps: Deps = {
    env: (n) => ({ GHL_API_TOKEN: "token", GHL_LOCATION_ID: "loc", SUPABASE_SERVICE_ROLE_KEY: "k" })[n],
    rpc: (name, args) => {
      rpcs.push({ name, args });
      if (name === "submit_shed_enquiry") {
        if (opts.submitError) return Promise.resolve({ data: null, error: { message: "x" } });
        submitted = args.p_enquiry as Record<string, unknown>;
        return Promise.resolve({ data: opts.submit ?? { status: "saved", id: "row1" }, error: null });
      }
      if (name === "claim_shed_enquiry_delivery") {
        if (claimed) return Promise.resolve({ data: [], error: null });
        claimed = true;
        return Promise.resolve({
          data: [{ ...(submitted ?? readForm()), id: "row1", delivery_attempts: 1,
            ghl_contact_id: null, ghl_opportunity_id: null, ...opts.row }],
          error: null,
        });
      }
      if (name === "remember_shed_enquiry_target") {
        return Promise.resolve({ data: opts.targetSaved ?? true, error: null });
      }
      return Promise.resolve({ data: true, error: null });
    },
    fetch: ((url: string, init: RequestInit) => {
      const u = new URL(url);
      calls.push({ method: init.method!, path: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : null });
      const reply = replies[`${init.method} ${u.pathname}`];
      if (!reply) throw new Error(`unexpected call ${init.method} ${u.pathname}`);
      if (reply === "down") return Promise.reject(new Error("offline"));
      return Promise.resolve(new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 }));
    }) as typeof fetch,
    fields: new Map(opts.fields ?? []),
    isServiceCaller: () => Promise.resolve(opts.service ?? false),
    later: (p) => void work.push(p),
  };
  return {
    deps, calls, rpcs,
    settle: () => Promise.all(work),
    finish: () => rpcs.find((r) => r.name === "finish_shed_enquiry_delivery")?.args,
    made: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}
function readForm() {
  const r = readEnquiry(FORM);
  assert(r.ok);
  return r.enquiry;
}
const post = (body: unknown, origin = LAUNCH_ORIGIN, query = "") =>
  new Request(`https://x.test/sheds-enquiry${query}`, {
    method: "POST",
    headers: { origin, "x-forwarded-for": "203.0.113.9" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

Deno.test("a good enquiry is saved, answered, then put in the Sheds pipeline", async () => {
  const s = setup({}, { fields: [["address", "f_addr"], ["roof style", "f_roof"]] });
  const res = await handleShedsEnquiry(post(FORM), s.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, duplicate: false });
  assert.equal(res.headers.get("access-control-allow-origin"), LAUNCH_ORIGIN);
  await s.settle();

  assert.equal(s.rpcs[0].name, "submit_shed_enquiry");
  const saved = s.rpcs[0].args.p_enquiry as Record<string, unknown>;
  assert.equal(saved.phone, "+61400000001");
  assert.equal(saved.email, "test@example.com");
  assert.deepEqual(saved.design, { "Roof style": "Gable", Width: "6", Doors: "Roller, Side", Lined: "Yes" });
  assert.deepEqual(saved.attribution, { gclid: "g1", gbraid: "g2", utm_source: "google" });
  assert.match(String(s.rpcs[0].args.p_ip_key), /^[0-9a-f]{32}$/);

  const [opp] = s.made("/opportunities/");
  assert.equal(opp.body!.pipelineId, SHEDS_PIPELINE_ID);
  assert.equal(opp.body!.pipelineStageId, SHEDS_NEW_LEAD_STAGE_ID);
  assert.deepEqual(opp.body!.customFields, [
    { id: "f_addr", field_value: "1 Test Street" },
    { id: "f_roof", field_value: "Gable" },
  ]);
  const note = String(s.made("/contacts/contact1/notes")[0].body!.body);
  assert.match(note, /Suburb: Joondalup/);
  assert.match(note, /Doors: Roller, Side/);
  assert.doesNotMatch(note, /Roof style/);
  assert.deepEqual(s.finish(), {
    p_id: "row1", p_attempt: 1, p_contact_id: "contact1", p_opportunity_id: "opp1", p_error: null,
  });
});

Deno.test("the website's ten Sheds fields go on the opportunity and extra notes stay on the contact", async () => {
  const design = {
    "Shed Design": "Double garage (garage-double)",
    "Shed Concept Reference": "Two-bay garage (double)",
    "Shed Roof Type": "Skillion",
    "Shed Sheeting": "Tray",
    "Shed Width (m)": 6,
    "Shed Depth (m)": 9,
    "Shed Wall Height (m)": 2.7,
    "Shed Colours": "Walls in Monument · Roof in Surfmist",
    "Shed Build Address": "1 Test Street, Joondalup",
    "Shed Design Notes": "Extra door",
  };
  assert.equal(MAXLEAD_FIELDS.size, 10);
  assert.equal(new Set(MAXLEAD_FIELDS.values()).size, 10);
  const s = setup({}, { fields: [...MAXLEAD_FIELDS] });
  await handleShedsEnquiry(post({
    ...FORM, design: { ...design, "Shed Design Notes 2": "More details" },
  }), s.deps);
  await s.settle();
  const [opp] = s.made("/opportunities/");
  assert.deepEqual(opp.body!.customFields, Object.entries(design).map(([label, value]) => ({
    id: MAXLEAD_FIELDS.get(label.toLowerCase()),
    field_value: String(value),
  })));
  const note = String(s.made("/contacts/contact1/notes")[0].body!.body);
  assert.match(note, /Shed Design Notes 2: More details/);
  assert.doesNotMatch(note, /Shed Design Notes:|Shed Roof Type:/);
  assert.equal(s.finish()!.p_error, null);
});

Deno.test("only the enquiry functions are ever called: no job is touched", async () => {
  const s = setup();
  await handleShedsEnquiry(post(FORM), s.deps);
  await s.settle();
  assert.deepEqual(s.rpcs.map((r) => r.name), [
    "submit_shed_enquiry", "claim_shed_enquiry_delivery",
    "remember_shed_enquiry_target", "remember_shed_enquiry_target", "finish_shed_enquiry_delivery",
  ]);
});

Deno.test("missing or wrong details come back per field and nothing is saved", async () => {
  const s = setup();
  const res = await handleShedsEnquiry(
    post({ ...FORM, first_name: " ", last_name: "", phone: "12345", email: "nope", street_address: "", suburb: "" }), s.deps);
  assert.equal(res.status, 422);
  assert.deepEqual(Object.keys((await res.json()).errors).sort(), ["email", "first_name", "last_name", "phone", "street_address", "suburb"]);
  assert.equal(s.rpcs.length, 0);
});

Deno.test("each name is required even if a client supplies a combined name", async () => {
  const stale = setup();
  const old = await handleShedsEnquiry(post({
    ...FORM, first_name: undefined, last_name: undefined, name: "Old Form",
  }), stale.deps);
  assert.equal(old.status, 422);
  const result = await old.json();
  assert.match(result.message, /Refresh the page/);
  assert.deepEqual(Object.keys(result.errors).sort(), ["first_name", "last_name"]);
  assert.equal(stale.rpcs.length, 0);
  for (const key of ["first_name", "last_name"]) {
    for (const value of [undefined, null, 42, [], "", "   ", "\t\n", "\u200b", "x".repeat(91)]) {
      const s = setup();
      const res = await handleShedsEnquiry(post({ ...FORM, name: "Old Name", [key]: value }), s.deps);
      assert.equal(res.status, 422);
      assert.deepEqual(Object.keys((await res.json()).errors), [key]);
      assert.equal(s.rpcs.length, 0);
      assert.equal(s.calls.length, 0);
    }
  }
  const long = { ...FORM, first_name: "a".repeat(60), last_name: "b".repeat(59) };
  assert.ok(readEnquiry(long).ok);
  assert.equal(readEnquiry({ ...long, last_name: long.last_name + "b" }).ok, false);
});

Deno.test("compound names keep their boundary in storage, MaxLead and the full display name", async () => {
  const s = setup();
  const res = await handleShedsEnquiry(post({
    ...FORM, first_name: "  María  José ", last_name: " de la O'Neill-Smith ", name: "Ignore Me",
  }), s.deps);
  assert.equal(res.status, 200);
  await s.settle();
  const row = s.rpcs[0].args.p_enquiry as Record<string, unknown>;
  assert.equal(row.first_name, "María José");
  assert.equal(row.last_name, "de la O'Neill-Smith");
  assert.equal(row.name, "María José de la O'Neill-Smith");
  const contact = s.made("/contacts/")[0].body!;
  assert.equal(contact.firstName, row.first_name);
  assert.equal(contact.lastName, row.last_name);
  assert.equal(s.made("/opportunities/")[0].body!.name, row.name + " - Shed");
  assert.ok(String(s.made("/contacts/contact1/notes")[0].body!.body).includes("Name: " + row.name));
});

Deno.test("retry reads both stored names and never guesses a missing legacy boundary", async () => {
  for (const legacy of [false, true]) {
    const row = {
      first_name: legacy ? null : "Mary Jane", last_name: legacy ? null : "de la Cruz",
      name: "Mary Jane de la Cruz", delivery_attempts: 2,
    };
    const s = setup({}, { service: true, row });
    await handleShedsEnquiry(post({}, "", "?action=retry"), s.deps);
    const contact = s.made("/contacts/")[0].body!;
    assert.equal(contact.firstName, legacy ? row.name : row.first_name);
    assert.equal(contact.lastName, legacy ? undefined : row.last_name);
    assert.equal(s.finish()!.p_error, null);
  }
});

Deno.test("email and the 3D design are optional; a broken design never blocks", () => {
  for (const design of [undefined, null, "text", ["a"], { nested: { a: 1 } }]) {
    const r = readEnquiry({ ...FORM, email: "", design });
    assert(r.ok);
    assert.equal(r.enquiry.email, null);
    assert.deepEqual(r.enquiry.design, {});
  }
});

Deno.test("Australian phone numbers, however they are typed", () => {
  for (const ok of ["0400000001", "+61 400 000 001", "61400000001", "0011 61 400 000 001", "(04) 0000 0001"]) {
    assert.equal(australianPhone(ok), "+61400000001", ok);
  }
  assert.equal(australianPhone("08 9000 0000"), "+61890000000");
  for (const bad of ["", "123", "1300 000 000", "+1 212 555 0100", "04000000011", null]) {
    assert.equal(australianPhone(bad), null, String(bad));
  }
});

Deno.test("only the Sheds site and its own previews may post", async () => {
  for (const good of [LAUNCH_ORIGIN, "https://secureworks-sheds.pages.dev", "https://abc123.secureworks-sheds.pages.dev"]) {
    assert.equal((await handleShedsEnquiry(post(FORM, good), setup().deps)).status, 200, good);
  }
  for (const bad of ["", "https://evil.pages.dev", "https://evil-secureworks-sheds.pages.dev",
    "https://sheds.secureworksgroup.app.evil.com", "http://sheds.secureworksgroup.app"]) {
    const s = setup();
    const res = await handleShedsEnquiry(post(FORM, bad), s.deps);
    assert.equal(res.status, 403, bad);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.equal(s.rpcs.length, 0);
  }
});

Deno.test("hidden box, oversize and unreadable bodies are refused unsaved", async () => {
  for (const [body, status] of [[{ ...FORM, leave_blank: "x" }, 422], ["{", 400], ["x".repeat(32_001), 413]] as const) {
    const s = setup();
    const res = await handleShedsEnquiry(post(body), s.deps);
    assert.equal(res.status, status);
    assert.equal((await res.json()).ok, false);
    assert.equal(s.rpcs.length, 0);
  }
});

Deno.test("the customer is never told yes unless it was saved", async () => {
  for (const [opts, status] of [
    [{ submitError: true }, 503], [{ submit: { status: "closed" } }, 503], [{ submit: { status: "rate_limited" } }, 429],
  ] as const) {
    const s = setup({}, opts);
    const res = await handleShedsEnquiry(post(FORM), s.deps);
    assert.equal(res.status, status);
    assert.match((await res.json()).message, /call us/);
    await s.settle();
    assert.equal(s.calls.length, 0);
  }
});

Deno.test("pressing send twice is one enquiry", async () => {
  const s = setup({}, { submit: { status: "duplicate", id: "row1" } });
  assert.deepEqual(await (await handleShedsEnquiry(post(FORM), s.deps)).json(), { ok: true, duplicate: true });
  await s.settle();
  assert.equal(s.calls.length, 0);
});

Deno.test("MaxLead down: the customer still gets a yes and it is kept for retry", async () => {
  for (const [reply, code] of [["down", "maxlead_no_answer"], [{ status: 503 }, "maxlead_http_503"]] as [Reply, string][]) {
    const s = setup({ "GET /contacts/search/duplicate": reply });
    assert.equal((await handleShedsEnquiry(post(FORM), s.deps)).status, 200);
    await s.settle();
    assert.equal(s.finish()!.p_error, code);
    assert.equal(s.made("/contacts/").length, 0, "no contact is made on an unanswered lookup");
  }
});

Deno.test("an existing contact is reused and never edited", async () => {
  const s = setup({ "GET /contacts/search/duplicate": { body: { contact: { id: "existing" } } } });
  await handleShedsEnquiry(post(FORM), s.deps);
  await s.settle();
  assert.equal(s.made("/contacts/").length, 0);
  assert.equal(s.calls.filter((c) => c.method === "PUT").length, 0);
  assert.equal(s.made("/opportunities/")[0].body!.contactId, "existing");
});

Deno.test("MaxLead says the contact already exists: use the one it names", async () => {
  const s = setup({ "POST /contacts/": { status: 400, body: { meta: { contactId: "existing" } } } });
  await handleShedsEnquiry(post(FORM), s.deps);
  await s.settle();
  assert.equal(s.finish()!.p_contact_id, "existing");
  assert.equal(s.finish()!.p_error, null);
});

Deno.test("an open Sheds opportunity is not duplicated; the note carries everything", async () => {
  const s = setup({ "GET /opportunities/search": { body: { opportunities: [{ id: "open1" }] } } },
    { fields: [["roof style", "f_roof"]] });
  await handleShedsEnquiry(post(FORM), s.deps);
  await s.settle();
  assert.equal(s.made("/opportunities/").length, 0);
  assert.match(String(s.made("/contacts/contact1/notes")[0].body!.body), /Roof style: Gable/);
  assert.equal(s.finish()!.p_opportunity_id, "open1");
  assert.ok(matchesRepeat(String(s.made("/contacts/contact1/notes")[0].body!.body)));
});

Deno.test("a legacy retry with no saved decision keeps all details without a repeat alert", async () => {
  const s = setup({}, {
    service: true, fields: [["roof style", "f_roof"]],
    row: { ghl_contact_id: "contact1", ghl_opportunity_id: "opp1", delivery_attempts: 2 },
  });
  const res = await handleShedsEnquiry(post({}, "", "?action=retry"), s.deps);
  assert.deepEqual(await res.json(), { ok: true, handled: 1 });
  assert.deepEqual(s.calls.map((c) => c.path), ["/contacts/contact1/notes"]);
  assert.match(String(s.calls[0].body!.body), /Roof style: Gable/);
  assert.equal(matchesRepeat(String(s.calls[0].body!.body)), false);
  assert.equal(s.finish()!.p_attempt, 2);
});

const websiteDesign = {
  "Shed Build Address": "1 Test Street, Joondalup",
  "Shed Roof Type": "Gable",
  "Shed Design Notes 2": "Keep this extra detail",
};
const notesPath = "/contacts/contact1/notes";

// These are the two conditions on the Note Added branch in MaxLead.
function matchesRepeat(body: string) {
  return /Sheds website enquiry/i.test(body) && /Shed Build Address:/i.test(body);
}

async function retry(row: Record<string, unknown>, over: Record<string, Reply> = {}) {
  const s = setup(over, {
    service: true, fields: [...MAXLEAD_FIELDS],
    row: { design: websiteDesign, delivery_attempts: 2, ghl_contact_id: "contact1", ...row },
  });
  const res = await handleShedsEnquiry(post({}, "", "?action=retry"), s.deps);
  assert.deepEqual(await res.json(), { ok: true, handled: 1 });
  return s;
}

Deno.test("a failed first note retries without a second alert, but a failed repeat still alerts", async () => {
  for (const existing of [null, "open1"]) {
    const s = setup({
      "GET /opportunities/search": { body: { opportunities: existing ? [{ id: existing }] : [] } },
      "POST /contacts/contact1/notes": { status: 503 },
    }, { fields: [...MAXLEAD_FIELDS] });
    await handleShedsEnquiry(post({ ...FORM, design: websiteDesign }), s.deps);
    await s.settle();
    const finish = s.finish()!;
    assert.equal(finish.p_error, "maxlead_http_503");
    assert.equal(finish.p_opportunity_id, existing ?? "opp1");
    const second = await retry({ ghl_opportunity_id: finish.p_opportunity_id, ghl_is_repeat: !!existing });
    const body = String(second.made(notesPath)[0].body!.body);
    assert.equal(matchesRepeat(body), !!existing);
    assert.equal(s.made("/opportunities/").length + Number(matchesRepeat(body)), 1);
    assert.match(body, /Keep this extra detail/);
    assert.deepEqual(second.calls.map((c) => c.method + " " + c.path), [
      "GET " + notesPath, "POST " + notesPath,
    ]);
    assert.equal(second.finish()!.p_error, null);
    const targets = s.rpcs.filter((r) => r.name === "remember_shed_enquiry_target");
    assert.deepEqual(targets.map((r) => r.args.p_opportunity_id), existing ? [existing] : [null, "opp1"]);
    assert.equal(targets[0].args.p_attempt, 1);
    assert.equal(targets[0].args.p_contact_id, "contact1");
  }
});

Deno.test("an open opportunity found after a lost creation response is still a new lead", async () => {
  const open = { "GET /opportunities/search": { body: { opportunities: [{ id: "opp1" }] } } };
  const recovered = await retry({ ghl_is_repeat: false }, open);
  assert.equal(recovered.made("/opportunities/").length, 0);
  assert.equal(matchesRepeat(String(recovered.made(notesPath)[0].body!.body)), false);
  assert.equal(recovered.finish()!.p_opportunity_id, "opp1");
  // A retry of a failed lookup has made no decision yet. This open opportunity predates it.
  const firstLookup = await retry({ ghl_is_repeat: null }, open);
  assert.equal(matchesRepeat(String(firstLookup.made(notesPath)[0].body!.body)), true);
});

Deno.test("a lost note response cannot replay an alert or suppress another enquiry with the same details", async () => {
  const row = { ghl_is_repeat: true, ghl_opportunity_id: "open1" };
  const attempt = await retry(row);
  const body = String(attempt.made(notesPath)[0].body!.body);
  const accepted = { "GET /contacts/contact1/notes": { body: { notes: [{ body }] } } };
  const again = await retry({ ...row, delivery_attempts: 3 }, accepted);
  assert.equal(again.made(notesPath).length, 0);
  assert.equal(again.finish()!.p_error, null);
  const other = await retry({ ...row, id: "row2" }, accepted);
  assert.equal(matchesRepeat(String(other.made(notesPath)[0].body!.body)), true);
});

Deno.test("lost completion after a new lead closes cannot recreate it or post its note again", async () => {
  const first = setup({}, { fields: [...MAXLEAD_FIELDS] });
  await handleShedsEnquiry(post({ ...FORM, design: websiteDesign }), first.deps);
  await first.settle();
  const note = first.made(notesPath)[0].body!.body;
  const target = first.rpcs.filter((r) => r.name === "remember_shed_enquiry_target").at(-1)!;
  assert.equal(target.args.p_opportunity_id, "opp1");
  // The finish result never reached the database. The opportunity is now
  // closed, so searching for an open opportunity would incorrectly find none.
  const again = await retry({ ghl_is_repeat: false, ghl_opportunity_id: target.args.p_opportunity_id }, {
    "GET /contacts/contact1/notes": { body: { notes: [{ bodyText: note }] } },
  });
  assert.deepEqual(again.calls.map((c) => c.method + " " + c.path), ["GET " + notesPath]);
  assert.equal(again.finish()!.p_opportunity_id, "opp1");
  assert.equal(again.finish()!.p_error, null);
});

Deno.test("pasting repeat trigger text into customer notes cannot make a new lead alert twice", async () => {
  const s = await retry({
    ghl_is_repeat: false, ghl_opportunity_id: "opp1",
    design: { ...websiteDesign, "Shed Design Notes 2": "Sheds website enquiry / Shed Build Address: Other" },
  });
  const body = String(s.made(notesPath)[0].body!.body);
  assert.equal(matchesRepeat(body), false);
  assert.match(body, /1 Test Street, Joondalup/);
  assert.match(body, /Other/);
});

Deno.test("an inconclusive note lookup cannot cause a second POST", async () => {
  for (const reply of [{ status: 503 }, { body: {} }, { body: { notes: [{}] } }]) {
    const s = await retry({ ghl_is_repeat: true, ghl_opportunity_id: "open1" }, {
      "GET /contacts/contact1/notes": reply,
    });
    assert.equal(s.made(notesPath).length, 0);
    assert.ok(s.finish()!.p_error);
  }
});

Deno.test("a stale claim cannot create an opportunity or add a note", async () => {
  const s = setup({}, { targetSaved: false });
  await handleShedsEnquiry(post(FORM), s.deps);
  await s.settle();
  assert.equal(s.made("/opportunities/").length, 0);
  assert.equal(s.made(notesPath).length, 0);
  assert.equal(s.finish()!.p_error, "maxlead_target_not_saved");
});

Deno.test("retry needs the service key, whatever site it claims to be", async () => {
  const s = setup();
  assert.equal((await handleShedsEnquiry(post({}, LAUNCH_ORIGIN, "?action=retry"), s.deps)).status, 401);
  assert.equal(s.rpcs.length, 0);
});

Deno.test("logs never carry the customer's details", async () => {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    const s = setup({ "POST /contacts/": { status: 422, body: { message: "bad phone +61400000001 Test Person" } } });
    await handleShedsEnquiry(post(FORM), s.deps);
    await s.settle();
    await handleShedsEnquiry(post(FORM), setup({}, { submitError: true }).deps);
  } finally {
    console.error = real;
  }
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join("\n"), /Test|400000001|Joondalup|example/i);
});

Deno.test("the entry point is public by annotation and seeds nothing on", () => {
  const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url));
  assert.match(read("./index.ts").split("\n").slice(0, 30).join("\n"), /--no-verify-jwt/);
  assert.doesNotMatch(read("../../migrations/20261228090000_shed_enquiries.sql"), /enabled\s*=\s*true|SELECT v\.flag_name, true/);
});

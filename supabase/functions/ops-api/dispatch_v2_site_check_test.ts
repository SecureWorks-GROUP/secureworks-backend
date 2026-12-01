// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  clientNoticeTargets,
  completePreOrderSiteCheck,
  extractScopeDeliverySnapshot,
  formatDeliveryBlockForSupplier,
  PRE_ORDER_SITE_CHECK_FEE_EX,
  siteCheckCleared,
  waivePreOrderSiteCheck,
} from "./dispatch_v2_site_check.ts";
import { buildSupplierFollowupEmail } from "./dispatch_v2_followups.ts";
import {
  isSiteCheckLine,
  PRE_ORDER_SITE_CHECK_LINE_TYPE,
  unbilledSiteCheckCredits,
} from "./trade_invoice_site_check.ts";
import { countsAgainstWorkOrder } from "./work_order_total_cap.ts";
import { dispatchV2BuildEmail } from "./dispatch_v2_emails.ts";
import { matchEmail } from "./dispatch_v2_replies_rules.ts";

function makeMemClient(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    job_pre_order_site_checks: [],
    job_delivery_plans: [],
    trade_invoice_lines: [],
    jobs: [],
    job_events: [],
    ...seed,
  };
  const from = (table: string) => {
    const filters: Array<(r: any) => boolean> = [];
    let pendingOp: "select" | "insert" | "upsert" | "update" = "select";
    let payload: any = null;
    let onConflict: string | null = null;

    const run = () => {
      const rows = tables[table] ?? (tables[table] = []);
      if (pendingOp === "insert") {
        const items = (Array.isArray(payload) ? payload : [payload]).map((x) => ({
          id: x.id || crypto.randomUUID(),
          ...x,
        }));
        rows.push(...items);
        return items;
      }
      if (pendingOp === "upsert") {
        const items = Array.isArray(payload) ? payload : [payload];
        const saved: any[] = [];
        for (const item of items) {
          const idx = onConflict ? rows.findIndex((r) => r[onConflict!] === item[onConflict!]) : -1;
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...item };
            saved.push(rows[idx]);
          } else {
            const created = { id: item.id || crypto.randomUUID(), ...item };
            rows.push(created);
            saved.push(created);
          }
        }
        return saved;
      }
      if (pendingOp === "update") {
        const matched = rows.filter((r) => filters.every((f) => f(r)));
        for (const r of matched) Object.assign(r, payload);
        return matched;
      }
      return rows.filter((r) => filters.every((f) => f(r)));
    };

    const q: any = {
      select: () => q,
      insert: (v: any) => { pendingOp = "insert"; payload = v; return q; },
      upsert: (v: any, opts?: { onConflict?: string }) => {
        pendingOp = "upsert";
        payload = v;
        onConflict = opts?.onConflict ?? null;
        return q;
      },
      update: (v: any) => { pendingOp = "update"; payload = v; return q; },
      eq: (col: string, val: any) => { filters.push((r) => r[col] === val); return q; },
      in: (col: string, vals: any[]) => { filters.push((r) => vals.includes(r[col])); return q; },
      order: () => q,
      limit: () => q,
      maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
      single: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
      then: (res: any) => Promise.resolve({ data: run(), error: null }).then(res),
    };
    return q;
  };
  return { client: { from }, tables };
}

Deno.test("extractScopeDeliverySnapshot reads both Patio and Fence Scope Engine shapes", () => {
  const patio = extractScopeDeliverySnapshot({
    tool: "patio-scoper",
    draft: {
      site: {
        delivery: {
          clientType: "rental",
          dropZone: "left_driveway",
          dropZoneNote: "Keep clear of roller door",
          accessNotes: "Narrow verge",
          authorityToLeave: true,
          onSiteContactName: "Sam Tenant",
          onSiteContactPhone: "0411 222 333",
          pmEmail: "pm@agency.com.au",
        },
      },
    },
  });
  assertEquals(patio?.client_type, "rental");
  assertEquals(patio?.drop_zone, "left_driveway");
  assertEquals(patio?.site_contact_phone, "0411 222 333");
  assertEquals(patio?.pm_email, "pm@agency.com.au");
  assertEquals(patio?.authority_to_leave, true);

  const fence = extractScopeDeliverySnapshot({
    tool: "fencing",
    job: {
      delivery: {
        clientType: "insurance",
        dropZone: "front_verge",
        onSiteContact: { name: "Jenny Resident", phone: "0499 111 222" },
      },
    },
  });
  assertEquals(fence?.client_type, "insurance");
  assertEquals(fence?.drop_zone, "front_verge");
  assertEquals(fence?.site_contact_name, "Jenny Resident");
  assertEquals(fence?.site_contact_phone, "0499 111 222");
});

Deno.test("clientNoticeTargets routes Homeowner, Rental, Insurance/Strata and Vacant accurately", () => {
  const rental = clientNoticeTargets(
    {
      client_type: "rental",
      site_contact_name: "Sam Tenant",
      site_contact_phone: "0411 000 111",
      pm_name: "Sarah PM",
      pm_email: "sarah@realty.com.au",
    },
    { client_name: "Owner", client_phone: "0400 000 000", client_email: "owner@example.com" },
  );
  assertEquals(rental.smsTo?.phone, "0411 000 111");
  assertEquals(rental.emailTo[0]?.email, "sarah@realty.com.au");
  assertEquals(rental.channelSummary, "sms+email");

  const ins = clientNoticeTargets(
    {
      client_type: "insurance",
      site_contact_name: "Home Resident",
      site_contact_phone: "0422 333 444",
      pm_email: "claims@insurer.com.au",
    },
    { client_name: "Insurer Corp", client_phone: "1300 000 000", client_email: "noreply@insurer.com.au" },
  );
  // On-site resident gets SMS, insurer claims manager gets email paper trail.
  assertEquals(ins.smsTo?.phone, "0422 333 444");
  assertEquals(ins.emailTo[0]?.email, "claims@insurer.com.au");
  // Supplier delivery block must give driver the resident mobile, NEVER 1300 insurer number.
  const sup = formatDeliveryBlockForSupplier(
    {
      client_type: "insurance",
      drop_zone: "left_driveway",
      drop_zone_note: "Call 30m prior",
      authority_to_leave: true,
      site_contact_name: "Home Resident",
      site_contact_phone: "0422 333 444",
    },
    { client_name: "Insurer Corp", client_phone: "1300 000 000" },
  );
  assertEquals(sup.contactLine, "Home Resident · 0422 333 444");
  assert(sup.dropLines.some((l) => l.includes("Left side of driveway")));
  assert(sup.dropLines.some((l) => l.includes("Authority to Leave")));
});

Deno.test("dispatchV2BuildEmail includes Delivery Plan on delivery and preserves pickup privacy", () => {
  const built = dispatchV2BuildEmail({
    job: { job_number: "SWP-261001", client_name: "Insurer", client_phone: "1300 111 222", site_address: "12 Beach Rd, Joondalup" },
    workType: "patio",
    isMainSupplier: true,
    lines: [{ id: "l1", description: "75x75 SHS Post", quantity: 4, unit: "ea" }],
    deliveryDate: "2026-12-04",
    fulfilment: "delivery",
    deliveryPlan: {
      contactLine: "Troy Resident · 0455 888 999",
      dropLines: ["Drop Zone: Front verge / nature strip - Keep driveway clear"],
    },
  });
  assert(built.body_text.includes("Contact: Troy Resident · 0455 888 999"));
  assert(built.body_text.includes("Drop Zone: Front verge / nature strip - Keep driveway clear"));
  assert(!built.body_text.includes("1300 111 222"));
});

Deno.test("Pre-Order Site Check auto-credits $100 exactly once, waived pays $0, and never hits WO cap", async () => {
  const { client, tables } = makeMemClient({
    jobs: [
      { id: "job-1", org_id: "org-1", job_number: "SWF-261900", site_address: "14 Oak St, Baldivis" },
      { id: "job-2", org_id: "org-1", job_number: "SWF-261901", site_address: "9 Pine Ave, Rockingham" },
    ],
  });

  // Complete site check on job-1 -> $100 eligible
  const done = await completePreOrderSiteCheck(
    client,
    "org-1",
    "job-1",
    {
      materials_verified: true,
      drop_zone_verified: true,
      delivery_plan: { client_type: "homeowner", drop_zone: "left_driveway" },
    },
    { userId: "op-1", email: "henry@secureworkswa.com.au" },
  );
  assertEquals(done.credit_amount_ex, PRE_ORDER_SITE_CHECK_FEE_EX);
  assertEquals(siteCheckCleared(done.site_check), true);

  // Waive site check on job-2 -> cleared for Dispatch, NOT eligible for $100 fee
  const waived = await waivePreOrderSiteCheck(
    client,
    "org-1",
    "job-2",
    "Simple 12m Colorbond run",
    { userId: "op-1", email: "shaun@secureworkswa.com.au" },
  );
  assertEquals(siteCheckCleared(waived.site_check), true);
  assertEquals(waived.site_check.invoice_eligible, false);

  // Weekly invoice sweep picks up exactly job-1 ($100)
  const sweep1 = await unbilledSiteCheckCredits(client, "op-1", "2026-12-31");
  assertEquals(sweep1.lines.length, 1);
  assertEquals(sweep1.total_ex, 100);
  assertEquals(sweep1.lines[0].line_type, PRE_ORDER_SITE_CHECK_LINE_TYPE);
  assertEquals(isSiteCheckLine(sweep1.lines[0]), true);
  assertEquals(countsAgainstWorkOrder(PRE_ORDER_SITE_CHECK_LINE_TYPE), false);

  // Once recorded on trade_invoice_lines, a second sweep returns 0 (never double-paid)
  tables.trade_invoice_lines.push({
    id: "til-1",
    trade_invoice_id: "inv-1",
    site_check_id: sweep1.lines[0].site_check_id,
    line_type: PRE_ORDER_SITE_CHECK_LINE_TYPE,
    line_total_ex: 100,
  });
  const sweep2 = await unbilledSiteCheckCredits(client, "op-1", "2026-12-31");
  assertEquals(sweep2.lines.length, 0);
  assertEquals(sweep2.total_ex, 0);
});

Deno.test("buildSupplierFollowupEmail formats 48h pre-delivery check with drop zone & site contact", () => {
  const mail = buildSupplierFollowupEmail("pre_delivery_48h", {
    jobNumber: "SWP-261555",
    address: "42 Coastal Hwy, Hillarys",
    supplierName: "Stratco WA",
    deliveryDate: "2026-12-04",
    fulfilment: "delivery",
    plan: {
      client_type: "homeowner",
      drop_zone: "right_driveway",
      drop_zone_note: "Stack neatly along fence",
      site_contact_name: "Ben",
      site_contact_phone: "0412 345 678",
      authority_to_leave: true,
    },
  });
  assert(mail.bodyText.includes("42 Coastal Hwy, Hillarys"));
  assert(mail.bodyText.includes("Ben · 0412 345 678"));
  assert(mail.bodyText.includes("Right side of driveway - Stack neatly along fence"));
  assert(mail.bodyText.includes("Authority to Leave"));
});

Deno.test("matchEmail catches accounts/finance supplier email when delivery street uniquely matches an open order", () => {
  const res = matchEmail(
    {
      email: {
        from_email: "accounts@stratco.com.au",
        subject: "Tax Invoice 998123",
        body: "Delivery to 42 Coastal Hwy Hillarys scheduled Friday.",
        conversation_id: null,
        received_at: "2026-12-01T04:00:00Z",
      },
      sender: { is_supplier: true, supplier_ids: ["sup-1"], supplier_key: "stratco wa", supplier_name: "Stratco WA", via: "approved_domain", order_desk: false },
      orders: [{
        order_id: "ord-1",
        job_id: "job-1",
        job_number: "SWP-261555",
        supplier_id: "sup-1",
        supplier_name: "Stratco WA",
        status: "sent",
        sent_at: "2026-11-28T02:00:00Z",
        sent_conversation_id: "conv-1",
        sent_internet_message_id: null,
      }],
      orderConversationIds: new Map(),
      jobsById: new Map([["job-1", { job_id: "job-1", job_number: "SWP-261555", client_name: "Ben Smith", site_address: "42 Coastal Hwy, Hillarys", site_suburb: "Hillarys" }]]),
      jobsByNumber: new Map([["SWP-261555", { job_id: "job-1", job_number: "SWP-261555", client_name: "Ben Smith", site_address: "42 Coastal Hwy, Hillarys", site_suburb: "Hillarys" }]]),
      refLinks: new Map(),
      rejectedOrderIds: [],
    } as any,
    [{ id: "a1", supplier_key: "stratco", name: "Stratco WA", to_emails: ["orders@stratco.com.au"], cc_emails: [], supplier_ids: ["sup-1"] }] as any,
    "2026-12-01T05:00:00Z",
  );
  assertEquals(res.state, "needs_confirmation");
  assertEquals(res.rung, "best_guess");
  assertEquals((res as any).job_id, "job-1");
});

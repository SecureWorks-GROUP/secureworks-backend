import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  type ApprovedSupplierSender,
  identifySender,
  isNonOrderReferralOrPromo,
  type JobHint,
  matchEmail,
  normaliseStreetText,
  type V2Order,
  xeroRelayedSupplierName,
} from "./dispatch_v2_replies_rules.ts";
import { buildClientCloseoutUrl, closeoutGateSummary } from "./job_closeout_gates.ts";

const APPROVED: ApprovedSupplierSender[] = [
  {
    supplier_key: "rrfencing",
    supplier_name: "RnR Fencing",
    supplier_ids: ["sup-rnr"],
    emails: ["orders@randrfencing.com.au"],
  },
  {
    supplier_key: "combinedmetalindustries",
    supplier_name: "Combined Metal Industries",
    supplier_ids: ["sup-cmi"],
    emails: ["sales@cmiwa.com.au"],
  },
];

Deno.test("Pack A: Xero-relayed supplier invoice identifies R&R Fencing from subject", () => {
  const subject = "Invoice INV-91477 from R&R FENCING for SECUREWORKS WA PTY LTD (TC)";
  assertEquals(xeroRelayedSupplierName("messaging-service@post.xero.com", subject), "R&R FENCING");
  const sender = identifySender("messaging-service@post.xero.com", APPROVED, [], null, subject);
  assertEquals(sender.is_supplier, true);
  assertEquals(sender.supplier_key, "rrfencing");
  assertEquals(sender.supplier_name, "RnR Fencing");
  assertEquals(sender.via, "xero_relay_approved");
  assertEquals(sender.order_desk, false);
});

Deno.test("Pack A: street suffix normalizer + Moorby Place / Elm Court + Your Ref RINA match cleanly", () => {
  assertEquals(normaliseStreetText("9 Moorby Place").includes(" 9 moorby pl "), true);
  assertEquals(normaliseStreetText("3 Elm Court, Dianella").includes(" 3 elm ct dianella "), true);

  const jobRina: JobHint = {
    job_id: "job-rina",
    job_number: "SWP-261336",
    client_name: "Rina",
    site_address: "6 Moorby Pl, Balcatta WA 6021",
    site_suburb: "Balcatta",
    status: "in_progress",
    type: "patio",
  };
  const jobOther: JobHint = {
    job_id: "job-other",
    job_number: "SWP-261400",
    client_name: "John Smith",
    site_address: "12 Ocean Dr, Mullaloo WA 6027",
    site_suburb: "Mullaloo",
    status: "order_confirmed",
    type: "patio",
  };
  const orders: V2Order[] = [
    {
      order_id: "ord-rina",
      job_id: "job-rina",
      job_number: "SWP-261336",
      supplier_id: "sup-cmi",
      supplier_name: "Combined Metal Industries",
      status: "sent",
      sent_at: "2026-11-20T01:00:00Z",
      sent_internet_message_id: null,
      sent_conversation_id: null,
      confirmed_delivery_date: null,
    },
    {
      order_id: "ord-other",
      job_id: "job-other",
      job_number: "SWP-261400",
      supplier_id: "sup-cmi",
      supplier_name: "Combined Metal Industries",
      status: "sent",
      sent_at: "2026-11-21T01:00:00Z",
      sent_internet_message_id: null,
      sent_conversation_id: null,
      confirmed_delivery_date: null,
    },
  ];
  const jobsById = new Map([["job-rina", jobRina], ["job-other", jobOther]]);
  const sender = identifySender("sales@cmiwa.com.au", APPROVED, [], "supplier", "Your Ref: RINA");

  const rinaRefRes = matchEmail(
    {
      email: {
        business_event_id: "ev-1",
        sequence_number: 1,
        provider_message_id: null,
        received_at: "2026-12-01T02:00:00Z",
        from_email: "sales@cmiwa.com.au",
        subject: "Combined Metal Industries - Sales Order 246549 - Your Ref: RINA",
        body: "Please see attached sales order.",
        conversation_id: null,
        sender_kind: "supplier",
        has_attachments: true,
        attachment_names: ["SO246549.pdf"],
      },
      sender,
      orders,
      orderConversationIds: new Map(),
      jobsByNumber: new Map(),
      jobsById,
      refLinks: new Map(),
      rejectedOrderIds: [],
    },
    APPROVED,
    "2026-12-01T03:00:00Z",
  );
  assertEquals(rinaRefRes.state, "needs_confirmation");
  if (rinaRefRes.state === "needs_confirmation") {
    assertEquals(rinaRefRes.job_number, "SWP-261336");
  }

  const moorbyInvRes = matchEmail(
    {
      email: {
        business_event_id: "ev-2",
        sequence_number: 2,
        provider_message_id: null,
        received_at: "2026-12-01T02:05:00Z",
        from_email: "invoicing@cmiwa.com.au",
        subject: "Combined Metal Industries - Sales Invoice PSI-232589 - Your Ref: 9 MOORBY PLACE",
        body: "Tax invoice attached.",
        conversation_id: null,
        sender_kind: "supplier",
        has_attachments: true,
        attachment_names: ["PSI-232589.pdf"],
      },
      sender: identifySender("invoicing@cmiwa.com.au", APPROVED, [], "supplier"),
      orders,
      orderConversationIds: new Map(),
      jobsByNumber: new Map(),
      jobsById,
      refLinks: new Map(),
      rejectedOrderIds: [],
    },
    APPROVED,
    "2026-12-01T03:00:00Z",
  );
  assertEquals(moorbyInvRes.state, "needs_confirmation");
  if (moorbyInvRes.state === "needs_confirmation") {
    assertEquals(moorbyInvRes.job_number, "SWP-261336");
  }
});

Deno.test("Pack A: referral leads and Bunnings marketing blasts are flagged cleanly", () => {
  assertEquals(
    isNonOrderReferralOrPromo("leads@stratcowa.com.au", "URGENT CONTACT PLEASE FW: Stratco Lead #235830"),
    true,
  );
  assertEquals(
    isNonOrderReferralOrPromo("bunningstrade@powerpass.bunnings.com.au", "Huge trade deals this weekend"),
    true,
  );
  assertEquals(
    isNonOrderReferralOrPromo("sales@cmiwa.com.au", "Sales Order 246549 - Your Ref: RINA"),
    false,
  );
});

Deno.test("Pack B: 3-Gate Closeout state machine progresses cleanly and holds on rectification", () => {
  assertEquals(closeoutGateSummary(null).next_action, "awaiting_crew_completion");
  assertEquals(
    closeoutGateSummary({ crew_completed_at: "2026-12-01T06:00:00Z" }).next_action,
    "send_client_happy_check",
  );
  assertEquals(
    closeoutGateSummary({
      crew_completed_at: "2026-12-01T06:00:00Z",
      client_notice_sent_at: "2026-12-01T06:01:00Z",
    }).next_action,
    "awaiting_client_happy",
  );
  assertEquals(
    closeoutGateSummary({
      crew_completed_at: "2026-12-01T06:00:00Z",
      client_notice_sent_at: "2026-12-01T06:01:00Z",
      client_response_kind: "happy",
      operator_qa_status: "pending",
    }).next_action,
    "awaiting_operator_qa",
  );
  const done = closeoutGateSummary({
    crew_completed_at: "2026-12-01T06:00:00Z",
    client_notice_sent_at: "2026-12-01T06:01:00Z",
    client_response_kind: "happy",
    operator_qa_status: "approved",
  });
  assertEquals(done.ready_for_money, true);
  assertEquals(done.next_action, "complete_money_ready");

  const fix = closeoutGateSummary({
    crew_completed_at: "2026-12-01T06:00:00Z",
    client_notice_sent_at: "2026-12-01T06:01:00Z",
    client_response_kind: "needs_fix",
    operator_qa_status: "rectification_needed",
  });
  assertEquals(fix.ready_for_money, false);
  assertEquals(fix.next_action, "rectification_required");
  assertEquals(
    buildClientCloseoutUrl("abc123").includes("job-closeout.html?token=abc123"),
    true,
  );
});

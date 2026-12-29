// deno-lint-ignore-file no-explicit-any no-import-prefix
// Real Ops handler. Synthetic invoices, stubbed JWT validation and database.
// The group release stays held so a successful press cannot send a bill.
import "./trade_app_visibility_rules_test_env.ts";
import { assert, assertEquals } from "jsr:@std/assert@1";
import { _opsApiRequestHandlerForTest } from "./index.ts";
import {
  canApproveOwnShare,
  HENRY_SHARE_APPROVER_ID as PAYEE,
} from "./crew_invoice_job_work_order.ts";

const ORG = "00000000-0000-0000-0000-000000000001";
const OTHER = "10000000-0000-4000-8000-000000000002";
const actor = {
  staff: true,
  userId: PAYEE,
  orgId: ORG,
  jwtRole: "ops_manager",
};
const invoice = {
  id: "invoice",
  org_id: ORG,
  user_id: PAYEE,
  invoice_kind: "standard",
  status: "pending_acknowledgment",
  submitted_at: "2026-01-01T12:00:00Z",
  week_start: null,
  has_manual_overrides: false,
  xero_bill_id: null,
  xero_pushed_at: null,
  pay_run_id: null,
};
const line = {
  id: "line",
  job_id: "job",
  trade_invoice_id: invoice.id,
  group_share_id: "share",
  line_type: "group share",
  office_review_status: "awaiting",
  hold_reason: null,
  override_amount: null,
  flag_type: null,
  line_total_ex: 100,
};
const approval = {
  line_id: line.id,
  decision: "approve",
  approve_own_share: true,
};

Deno.test("own share: server requires direct identity and an unmodified, submitted, pending group share", () => {
  assert(canApproveOwnShare(actor, line, invoice));
  for (
    const change of [
      { viaAgent: true },
      { staff: false },
      { userId: null },
      { orgId: OTHER },
      { jwtRole: "owner" },
      { jwtRole: null },
    ]
  ) {
    assertEquals(
      canApproveOwnShare({ ...actor, ...change }, line, invoice),
      false,
    );
  }
  for (
    const change of [
      { job_id: null },
      { group_share_id: null },
      { trade_invoice_id: OTHER },
      { line_type: "commission" },
      { office_review_status: "queried" },
      { office_review_status: "rejected" },
      { office_review_status: "approved" },
      { office_review_status: null },
      { hold_reason: "rate" },
      { flag_type: "over" },
      { override_amount: 1 },
      { line_total_ex: 0 },
    ]
  ) {
    assertEquals(
      canApproveOwnShare(actor, { ...line, ...change }, invoice),
      false,
    );
  }
  for (
    const change of [
      { user_id: OTHER },
      { org_id: OTHER },
      { status: "pending_ops_review" },
      { status: "draft" },
      { status: "approved" },
      { invoice_kind: "held" },
      { week_start: "2026-01-01" },
      { submitted_at: null },
      { has_manual_overrides: true },
      { xero_bill_id: "bill" },
      { xero_pushed_at: "date" },
      { pay_run_id: "run" },
      { pay_run_id: undefined },
    ]
  ) {
    assertEquals(
      canApproveOwnShare(actor, line, { ...invoice, ...change }),
      false,
    );
  }
});

async function request(body: Record<string, unknown> | null, opts: {
  user?: string;
  role?: string;
  payee?: string;
  stale?: boolean;
  state?: string;
  mixed?: boolean;
} = {}) {
  const user = opts.user ?? PAYEE;
  const inv = { ...invoice, user_id: opts.payee ?? PAYEE };
  const row = { ...line, office_review_status: opts.state ?? "awaiting" };
  const writes: any[] = [];
  const outside: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1") {
      outside.push(url.hostname);
      return Promise.resolve(Response.json({}, { status: 500 }));
    }
    const table = url.pathname.replace(/^\/rest\/v1\//, "");
    const reply = (rows: any[]) => {
      const single = new Headers(init?.headers).get("accept")?.includes(
        "vnd.pgrst.object",
      );
      return Promise.resolve(Response.json(single ? rows[0] ?? null : rows));
    };
    if (url.pathname === "/auth/v1/user") {
      return Promise.resolve(Response.json({ id: user, aud: "authenticated" }));
    }
    if (init?.method && init.method !== "GET") {
      const patch = JSON.parse(String(init.body));
      writes.push({ table, patch, query: url.searchParams });
      if (table === "trade_invoice_lines") {
        if (opts.stale) return reply([]);
        Object.assign(row, patch);
        return reply([row]);
      }
      if (table === "trade_invoices") return reply([Object.assign(inv, patch)]);
      if (table === "rpc/claim_group_work_order_release") {
        return Promise.resolve(Response.json({ claimed: false, state: {} }));
      }
      return reply([]);
    }
    if (table === "users") {
      return reply([{
        id: user,
        role: opts.role ?? "ops_manager",
        org_id: ORG,
      }]);
    }
    if (table === "work_order_settings") {
      return reply([{
        id: 1,
        approver_user_ids: [],
        backup_approver_user_ids: [],
      }]);
    }
    if (table === "trade_invoice_lines") {
      if (opts.mixed && url.searchParams.has("trade_invoice_id")) {
        return reply([row, { office_review_status: null }]);
      }
      return reply([{ ...row, trade_invoices: inv }]);
    }
    if (table === "trade_invoices") return reply([inv]);
    if (table === "group_work_order_shares") {
      return reply([{ id: "share", group_id: "group" }]);
    }
    if (table === "group_work_orders") {
      return reply([{ id: "group", pay_basis: "inclusive_12_112_v1" }]);
    }
    return reply([]);
  }) as typeof fetch;
  try {
    const action = body
      ? "review_crew_invoice_line"
      : "list_trade_invoice_lines&job_id=job";
    const res = await _opsApiRequestHandlerForTest(
      new Request("https://example.invalid/ops-api?action=" + action, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer fixture-jwt",
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return { status: res.status, data: await res.json(), writes };
  } finally {
    globalThis.fetch = original;
    assertEquals(outside, []);
  }
}

Deno.test("own share: the advertised action records the JWT payee and waits for the crew before Xero", async () => {
  const list = await request(null);
  assertEquals(list.status, 200);
  assertEquals(list.writes, []);
  assertEquals(list.data.lines[0].can_approve_own_share, true);
  assertEquals(Object.keys(list.data.lines[0].trade_invoices).sort(), [
    "status",
    "user_id",
    "week_start",
  ]);
  const other = await request(null, { user: OTHER, payee: OTHER });
  assertEquals(other.data.lines[0].can_approve_own_share, undefined);
  const result = await request({
    ...approval,
    actor_user_id: OTHER,
    note: "ignore",
    amount: 999,
  });
  assertEquals(result.status, 200, JSON.stringify(result.data));
  assertEquals(result.data.xero_push, "held", JSON.stringify(result.data));
  assertEquals(result.writes.map((w) => w.table), [
    "trade_invoice_lines",
    "trade_invoices",
    "rpc/claim_group_work_order_release",
  ]);
  const { patch, query } = result.writes[0];
  assertEquals(query.get("office_review_status"), "eq.awaiting");
  assertEquals(query.get("group_share_id"), "eq.share");
  assertEquals(query.get("trade_invoice_id"), "eq.invoice");
  assertEquals(patch.office_reviewed_by, PAYEE);
  assert(patch.office_reviewed_at);
  assertEquals(
    patch.office_review_note,
    "Approved by the payee. Final review in Xero.",
  );
  assertEquals(patch.office_review_status, "approved");
  assertEquals(Object.keys(patch).length, 4);
  assertEquals(result.writes[1].patch, { status: "approved" });
  assertEquals(result.writes[1].query.get("user_id"), "eq." + PAYEE);
  assertEquals(result.writes[1].query.get("pay_run_id"), "is.null");
});

Deno.test("own share: denied for other accounts, non-staff, stale eligibility, ordinary reviews and non-approval actions", async () => {
  for (
    const result of [
      await request(approval, { user: OTHER, payee: OTHER }),
      await request(approval, { role: "installer" }),
      await request(approval, { state: "queried" }),
      await request(approval, { payee: OTHER }),
      await request({
        ...approval,
        approve_own_share: false,
        can_approve_own_share: true,
      }),
      await request({ ...approval, decision: "query" }),
      await request({ ...approval, decision: "reject" }),
    ]
  ) {
    assertEquals(result.status, 403);
    assertEquals(result.writes, []);
  }
  const stale = await request(approval, { stale: true });
  assertEquals(stale.status, 409);
  assertEquals(stale.writes.length, 1);
  const mixed = await request(approval, { mixed: true });
  assertEquals(mixed.status, 409);
  assertEquals(mixed.writes, []);
  const normal = await request({ line_id: line.id, decision: "approve" }, {
    payee: OTHER,
  });
  assertEquals(normal.status, 200);
  assertEquals(normal.writes[0].patch.office_reviewed_by, PAYEE);
  assertEquals(normal.writes[0].patch.office_review_note, null);
});

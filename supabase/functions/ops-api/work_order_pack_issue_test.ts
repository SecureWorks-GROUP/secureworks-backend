import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { drainWorkOrderPackIssues, issueWorkOrderPack, workOrderPackTrades } from "./work_order_pack_issue.ts";

const JEAN = "44c1f557-f7b2-4f99-9b6b-d7a0f904a0f5";
const RUAN = "6b4a7ad8-698b-4838-9507-d39a6c6cb129";
const MARNIN = "aaaaaaaa-0000-4000-8000-000000000001";
const users = [
  { id: JEAN, role: "crew" },
  { id: RUAN, role: "lead_installer" },
  { id: MARNIN, role: "admin" },
];

Deno.test("pack on issue: a named additional work order is that trade's alone", () => {
  assertEquals(
    workOrderPackTrades({ kind: "additional", assigned_user_id: RUAN }, [{ user_id: JEAN, status: "scheduled" }], users),
    [RUAN],
  );
});

Deno.test("pack on issue: a main work order named for a trade (a restoration inspection) is theirs alone", () => {
  assertEquals(
    workOrderPackTrades({ kind: "job", assigned_user_id: JEAN }, [{ user_id: RUAN, status: "scheduled" }], users),
    [JEAN],
  );
});

Deno.test("pack on issue: a main work order goes to every trade on the job, never the office", () => {
  const assignments = [
    { user_id: JEAN, status: "scheduled" },
    { user_id: JEAN, status: "complete" },
    { user_id: RUAN, status: "confirmed" },
    { user_id: MARNIN, status: "scheduled" },
    { user_id: "dddddddd-0000-4000-8000-000000000009", status: "cancelled" },
  ];
  assertEquals(workOrderPackTrades({ kind: "job", assigned_user_id: null }, assignments, users), [RUAN, JEAN].sort());
  assertEquals(
    workOrderPackTrades({ kind: "job" }, [{ user_id: JEAN, status: "cancelled" }, { user_id: RUAN, is_ghost: true }], users),
    [],
  );
});

Deno.test("pack on issue: switched off, the drain reads nothing", async () => {
  let reads = 0;
  const client = { from: () => { reads++; return {}; } };
  const out = await drainWorkOrderPackIssues(client, {
    persistPdf: () => Promise.reject(new Error("never")),
    readSwitch: () => Promise.resolve(false),
  });
  assertEquals(out, { success: true, switched_off: true, processed: 0 });
  assertEquals(reads, 0);
});

Deno.test("pack on issue: a work order no longer approved is skipped and recorded", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const queue = [{ id: "q1", org_id: null, job_id: "j1", work_order_id: "w1", status: "queued", attempts: 0 }];
  // deno-lint-ignore no-explicit-any
  const chain = (table: string, mode: { update?: Record<string, unknown> } = {}): any => {
    const c: any = {};
    for (const k of ["select", "eq", "or", "order", "limit", "in", "is"]) c[k] = () => c;
    c.then = (ok: (v: unknown) => unknown) =>
      Promise.resolve(table === "work_order_pack_issues" && !mode.update ? { data: queue, error: null } : { data: null, error: null }).then(ok);
    c.maybeSingle = () =>
      Promise.resolve(
        table === "work_orders"
          ? { data: { id: "w1", job_id: "j1", kind: "job", status: "draft" }, error: null }
          : { data: mode.update ? { id: "q1" } : null, error: null },
      );
    return c;
  };
  const client = {
    from: (table: string) => ({
      ...chain(table),
      update: (patch: Record<string, unknown>) => {
        updates.push(patch);
        return chain(table, { update: patch });
      },
    }),
  };
  const out: any = await drainWorkOrderPackIssues(client, {
    persistPdf: () => Promise.reject(new Error("never")),
    readSwitch: () => Promise.resolve(true),
    now: () => new Date("2026-12-07T13:00:00Z"),
  });
  assertEquals(out.processed, 1);
  assertEquals(out.results[0].status, "skipped");
  assertEquals(out.results[0].code, "not_approved");
  assertEquals(updates[0].status, "claimed");
  assertEquals(updates[1].status, "skipped");
});

Deno.test("pack on issue: one draw per job and trade, never another trade's result", async () => {
  // deno-lint-ignore no-explicit-any
  const clientFor = (assigned: string): any => {
    const chain = (table: string): any => {
      const c: any = {};
      for (const k of ["select", "eq", "or", "order", "limit", "in", "is"]) c[k] = () => c;
      c.then = (ok: (v: unknown) => unknown) =>
        Promise.resolve(
          table === "job_assignments"
            ? { data: [{ user_id: JEAN, status: "scheduled" }, { user_id: RUAN, status: "scheduled" }], error: null }
            : table === "users"
            ? { data: users, error: null }
            : { data: null, error: { message: "pack read not stubbed" } },
        ).then(ok);
      c.maybeSingle = () =>
        Promise.resolve(
          table === "work_orders"
            ? { data: { id: "w", job_id: "j1", kind: "additional", status: "approved", assigned_user_id: assigned }, error: null }
            : { data: null, error: { message: "pack read not stubbed" } },
        );
      return c;
    };
    return { from: chain };
  };
  const deps = { persistPdf: () => Promise.reject(new Error("never")), readSwitch: () => Promise.resolve(true) };
  const ruanFiled = { trade_id: RUAN, state: "filed" as const, document_id: "d-ruan", content_hash: "sha256:r" };
  const drawn = new Map([[`j1:${RUAN}`, ruanFiled]]);

  const ruan = await issueWorkOrderPack(clientFor(RUAN), { id: "q1", job_id: "j1", work_order_id: "w" }, deps, drawn);
  assertEquals(ruan.status, "filed");
  assertEquals(ruan.trades, [ruanFiled]);

  // Jean's own order on the same job is drawn for Jean, not copied from Ruan's.
  const jean = await issueWorkOrderPack(clientFor(JEAN), { id: "q2", job_id: "j1", work_order_id: "w" }, deps, drawn);
  assertEquals(jean.trades.length, 1);
  assertEquals(jean.trades[0].trade_id, JEAN);
  assertEquals(jean.trades[0].state === "filed", false);
});

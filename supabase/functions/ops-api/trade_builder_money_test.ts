// deno-lint-ignore-file no-import-prefix no-explicit-any
// What we charge a builder never reaches a trade. Fixtures are synthetic.
import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  builderOrderIsOfficeOnly,
  tradeJobMetadata,
} from "./trade_builder_money.ts";
import { ensureIntakeWorkOrderEvidence } from "./makesafe_intake_settlement.ts";
import {
  _attachMakesafeDocumentForTest,
  sanitizeTradeAllocatedJobNotes,
} from "./index.ts";

const RESTORATION = {
  id: "job-1",
  type: "makesafe",
  metadata: { makesafe_job_family: "restoration" },
};
const MAKE_SAFE = {
  id: "job-1",
  type: "makesafe",
  metadata: { makesafe_job_family: "general_makesafe" },
};
const BUILDER_ORDER =
  "work_order_MLR-49999PO-59999_Secureworks_Group_Pty_Ltd.pdf";

function fakeClient(job: any, jobError: any = null) {
  const documents: any[] = [];
  const from = (table: string) => {
    let inserted: any = null;
    const answer = () =>
      table === "jobs"
        ? { data: jobError ? null : job, error: jobError }
        : { data: table === "job_documents" ? documents : null, error: null };
    const q: any = {
      select: () => q,
      eq: () => q,
      in: () => q,
      is: () => q,
      order: () => q,
      limit: () => Promise.resolve(answer()),
      maybeSingle: () =>
        Promise.resolve(
          table === "jobs" ? answer() : { data: null, error: null },
        ),
      single: () => Promise.resolve({ data: inserted, error: null }),
      insert: (row: any) => {
        inserted = { id: "doc-1", ...row };
        if (table === "job_documents") documents.push(inserted);
        return q;
      },
      update: () => q,
      then: (resolve: any) => resolve({ data: [], error: null }),
    };
    return q;
  };
  return { client: { from }, documents };
}

Deno.test("a builder's order is office only on a restoration job, and only there", async () => {
  const ask = (job: any, fileName: string, type = "work_order", error?: any) =>
    builderOrderIsOfficeOnly(fakeClient(job, error).client, {
      jobId: "job-1",
      type,
      fileName,
    });
  assertEquals(await ask(RESTORATION, BUILDER_ORDER), true);
  assertEquals(await ask(MAKE_SAFE, BUILDER_ORDER), false);
  // Our own work orders and other papers on the same job are not builder orders.
  assertEquals(await ask(RESTORATION, "WO-SWRESTO-269999-3_Set-up.pdf"), false);
  assertEquals(await ask(RESTORATION, "report.pdf", "makesafe_report"), false);
  // A job that cannot be read is not shown.
  assertEquals(
    await ask(null, BUILDER_ORDER, "work_order", { message: "down" }),
    true,
  );
});

Deno.test("intake files a restoration builder order office only, a make-safe one as before", async () => {
  for (const [job, visible] of [[RESTORATION, false], [MAKE_SAFE, true]]) {
    const db = fakeClient(job);
    await ensureIntakeWorkOrderEvidence(
      db.client,
      ["job-1"],
      [{ file_name: BUILDER_ORDER, storage_url: "storage/order.pdf" }],
      {},
      { refreshIdentity: (() => Promise.resolve(null)) as any },
    );
    assertEquals(db.documents.length, 1);
    assertEquals(db.documents[0].visible_to_trades, visible);
  }
});

Deno.test("attaching a restoration builder order is office only even when asked for trades", async () => {
  const db = fakeClient(RESTORATION);
  await _attachMakesafeDocumentForTest(db.client, {
    job_id: "job-1",
    type: "work_order",
    url: "https://stub.invalid/order.pdf",
    file_name: BUILDER_ORDER,
    visible_to_trades: true,
  });
  assertEquals(db.documents[0].visible_to_trades, false);
});

Deno.test("job metadata as a trade reads it names no figure and keeps the job details", () => {
  const metadata = {
    makesafe_job_family: "restoration",
    builder_claim_ref: "MLR-49999",
    builder_po_number: "PO-59999",
    requesting_company: { name: "ML Builders", slug: "mlb" },
    external_links: [{ type: "photos", url: "https://portal.invalid/a" }],
    storeys: "single",
    approved_quote_ex_gst: 1950,
    builder_work_order_value_ex_gst: 1080,
    special_instructions:
      "Ring the tenant first. Order issued at $1,950.00 ex GST.",
    restoration: {
      quotes: [{
        decision: { evidence_ref: "PO-59999, $2,430 ex GST ($2,673 inc)" },
      }],
      authority_limit_ex_gst: 1000,
    },
    restoration_stage: { note: "Claim 1 ($1,001 inc) sent" },
  };
  const before = JSON.stringify(metadata);
  const seen: any = tradeJobMetadata(metadata, sanitizeTradeAllocatedJobNotes);
  const text = JSON.stringify(seen);
  for (
    const figure of [
      "2,430",
      "2,673",
      "1,950",
      "1950",
      "1080",
      "1,001",
      "1000",
      "$",
    ]
  ) {
    assert(!text.includes(figure), `${figure} reached the trade: ${text}`);
  }
  assertEquals(seen.makesafe_job_family, "restoration");
  assertEquals(seen.builder_claim_ref, "MLR-49999");
  assertEquals(seen.builder_po_number, "PO-59999");
  assertEquals(seen.requesting_company, metadata.requesting_company);
  assertEquals(seen.external_links, metadata.external_links);
  assertEquals(seen.storeys, "single");
  assertEquals(JSON.stringify(metadata), before);
  assertEquals(tradeJobMetadata(null, sanitizeTradeAllocatedJobNotes), null);
});

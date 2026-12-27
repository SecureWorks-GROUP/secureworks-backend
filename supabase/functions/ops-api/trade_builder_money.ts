// What we charge a builder never reaches a trade (owner, 27 Dec 2026).
//
// Two doors carried it on restoration jobs, neither of them on a screen:
//   - the builder's own work order PDF was filed with visible_to_trades true.
//     The job page already withholds every work_order file from an allocated
//     trade (TRADE_PRICED_WORK_ORDER_DOCUMENT_TYPES), so the flag was the only
//     thing saying otherwise. It now says office only.
//   - `my_jobs` returns jobs.metadata, and the restoration record there names
//     the approved figure in words ("PO-65506, $2,430 ex GST").
// The trade still gets the builder's instructions as words with the money taken
// out (trade_work_order_brief.ts), which does not read the flag.
// deno-lint-ignore-file no-explicit-any

import { isRestorationCard } from "./restoration_workflow_store.ts";
import { withoutBuilderOrderValue } from "./repair_intake_auto.ts";

/** A work order we wrote ourselves carries our own job number in its name. */
const OWN_JOB_NUMBER = /SW(?:RESTO|MS|R|F|P|D|I|M|L)-?\d/i;

/**
 * Is this file a builder's order on a restoration job, so office only? A job
 * that cannot be read answers yes: hiding the PDF costs a trade nothing.
 */
export async function builderOrderIsOfficeOnly(
  client: any,
  input: { jobId: string; type: string; fileName: string },
): Promise<boolean> {
  if (input.type !== "work_order" || OWN_JOB_NUMBER.test(input.fileName)) {
    return false;
  }
  try {
    const { data, error } = await client.from("jobs")
      .select("id, type, metadata").eq("id", input.jobId).maybeSingle();
    if (error) throw error;
    return isRestorationCard(data);
  } catch (e) {
    console.error(
      "[ops-api] builder order visibility read failed, filed office only:",
      (e as Error)?.message,
    );
    return true;
  }
}

const RESTORATION_RECORD_KEY = /^restoration(_|$)/;
const MONEY_NUMBER_KEY =
  /(^|_)(value|price|amount|total|subtotal|cost|margin|rate)(_|$)|_(ex|inc)_gst$/i;
const DOLLAR_FIGURE = /\$\s?\d/;

/**
 * jobs.metadata as an allocated trade may read it: no restoration record (the
 * office's quotes, claims and stage notes; no trade screen reads it), no money
 * numbers, and any words holding a dollar figure cleaned by `cleanWords`.
 * The stored metadata is not changed.
 */
export function tradeJobMetadata(
  metadata: unknown,
  cleanWords: (value: string) => unknown,
): unknown {
  const walk = (node: any, key: string): any => {
    if (typeof node === "string") {
      return DOLLAR_FIGURE.test(node) ? cleanWords(node) : node;
    }
    if (typeof node === "number") {
      return MONEY_NUMBER_KEY.test(key) ? undefined : node;
    }
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((v) => walk(v, key)).filter((v) => v !== undefined);
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(node)) {
      const kept = walk(v, k);
      if (kept !== undefined) out[k] = kept;
    }
    return out;
  };
  const source = withoutBuilderOrderValue(metadata) as any;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return walk(source, "");
  }
  return walk(
    Object.fromEntries(
      Object.entries(source).filter(([k]) => !RESTORATION_RECORD_KEY.test(k)),
    ),
    "",
  );
}

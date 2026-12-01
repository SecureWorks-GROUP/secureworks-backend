// Bridge between Dispatch v2 supplier order emails (`dispatch_supplier_order_emails`
// + `job_material_suppliers`) and the Trade/Crew App's `purchase_orders` view.
//
// Dispatch v2 sends supplier orders by email without creating `purchase_orders`
// rows. Without this bridge, jobs ordered through Dispatch show 0 materials and
// no delivery/pickup dates on the installer's phone.
//
// Security invariant: NEVER leaks dollar amounts, unit costs, or supplier pricing
// to allocated crew. Only trade-safe operational fields (supplier name, items,
// quantities, colour/profile/detail, delivery vs pickup, and dates) pass through.

import { dispatchV2FulfilmentOf } from "./dispatch_v2_emails.ts";

const MONEY_TOKEN_RE = /\$\s*\d[\d,]*(?:\.\d+)?/g;

function sanitizeTradeText(raw: unknown, allowPrices: boolean): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (allowPrices) return s;
  return s.replace(MONEY_TOKEN_RE, "").replace(/\s{2,}/g, " ").trim();
}

function tradeStatusFromStage(stage: unknown, hasConfirmedDate: boolean): string {
  const k = String(stage || "").trim().toLowerCase();
  if (k === "delivered" || k === "picked_up") return "delivered";
  if (k === "ready" || k === "manufacturing" || k === "order_confirmed") return "confirmed";
  if (hasConfirmedDate) return "confirmed";
  return "sent";
}

function formatLineDescription(line: Record<string, unknown>, allowPrices: boolean): string {
  const base = sanitizeTradeText(line.description ?? line.Description, allowPrices);
  const extras = [
    line.profile ? sanitizeTradeText(line.profile, allowPrices) : "",
    line.colour ? sanitizeTradeText(line.colour, allowPrices) : "",
    line.detail ? sanitizeTradeText(line.detail, allowPrices) : "",
  ].filter(Boolean);
  if (!extras.length) return base;
  return base ? `${base} (${extras.join(" · ")})` : extras.join(" · ");
}

export interface TradeDispatchOrder {
  id: string;
  box_id: string | null;
  po_number: string;
  supplier_name: string;
  status: string;
  fulfilment: "delivery" | "pickup";
  delivery_date: string | null;
  confirmed_delivery_date: string | null;
  material_stage: string | null;
  on_site_confirmed_at: string | null;
  on_site_source: string | null;
  on_site_issue_flag: boolean;
  on_site_issue_note: string | null;
  source: "dispatch_v2";
  line_items: Array<{
    description: string;
    quantity: number | null;
    unit: string | null;
  }>;
}

export function projectDispatchOrdersForTrade(
  emails: readonly Record<string, unknown>[] | null | undefined,
  boxes: readonly Record<string, unknown>[] | null | undefined,
  quoteVisible = false,
): TradeDispatchOrder[] {
  if (!Array.isArray(emails) || emails.length === 0) return [];
  const boxBySupplier = new Map<string, Record<string, unknown>>();
  for (const b of boxes || []) {
    if (b && b.supplier_id) boxBySupplier.set(String(b.supplier_id), b);
  }

  const out: TradeDispatchOrder[] = [];
  for (const email of emails) {
    if (!email || String(email.status || "").toLowerCase() !== "sent") continue;
    const supplierId = email.supplier_id ? String(email.supplier_id) : "";
    const box = supplierId ? boxBySupplier.get(supplierId) : null;
    const fulfilment = dispatchV2FulfilmentOf(email.body_text) === "pickup" ? "pickup" : "delivery";
    const boxDate = box && typeof box.delivery_date === "string" && box.delivery_date.trim()
      ? box.delivery_date.trim().slice(0, 10)
      : null;
    const emailDate = typeof email.delivery_date === "string" && email.delivery_date.trim()
      ? email.delivery_date.trim().slice(0, 10)
      : null;
    const deliveryDate = boxDate || emailDate || null;
    const confirmedDate = box && box.delivery_date_confirmed_at && boxDate ? boxDate : null;
    const stage = box && typeof box.material_stage === "string" ? box.material_stage : null;

    const rawLines = Array.isArray(email.order_lines) ? email.order_lines : [];
    const lineItems = rawLines
      .filter((l: unknown) => l && typeof l === "object")
      .map((l: any) => ({
        description: formatLineDescription(l, quoteVisible),
        quantity: typeof l.quantity === "number" && Number.isFinite(l.quantity)
          ? l.quantity
          : (l.quantity != null && Number.isFinite(Number(l.quantity)) ? Number(l.quantity) : null),
        unit: typeof l.unit === "string" && l.unit.trim() ? l.unit.trim() : null,
      }))
      .filter((l: { description: string }) => l.description.length > 0);

    out.push({
      id: `dispatch:${String(email.id)}`,
      box_id: box && box.id ? String(box.id) : null,
      po_number: "Dispatch order",
      supplier_name: sanitizeTradeText(email.supplier_name || box?.supplier_name || "Supplier", true) || "Supplier",
      status: box && box.on_site_confirmed_at ? "delivered" : tradeStatusFromStage(stage, Boolean(confirmedDate)),
      fulfilment,
      delivery_date: deliveryDate,
      confirmed_delivery_date: confirmedDate,
      material_stage: stage,
      on_site_confirmed_at: box && typeof box.on_site_confirmed_at === "string" ? box.on_site_confirmed_at : null,
      on_site_source: box && typeof box.on_site_source === "string" ? box.on_site_source : null,
      on_site_issue_flag: box?.on_site_issue_flag === true,
      on_site_issue_note: box && typeof box.on_site_issue_note === "string" ? box.on_site_issue_note : null,
      source: "dispatch_v2",
      line_items: lineItems,
    });
  }
  return out;
}

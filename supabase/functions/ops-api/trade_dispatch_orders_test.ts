import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { projectDispatchOrdersForTrade } from "./trade_dispatch_orders.ts";

Deno.test("projects sent Dispatch v2 order emails into trade-safe material orders with delivery/pickup and dates", () => {
  const emails = [
    {
      id: "em-draft",
      supplier_id: "sup-1",
      supplier_name: "Lysaght WA",
      status: "draft",
      body_text: "Hi Team, could we please order the following for delivery:",
      order_lines: [{ description: "Draft sheet", quantity: 4 }],
    },
    {
      id: "em-1",
      supplier_id: "sup-1",
      supplier_name: "Lysaght WA",
      status: "sent",
      delivery_date: "2026-12-03",
      body_text: "Hi Team, could we please order the following for delivery:\n\nMaterials Needed:\n1. Solarspan 75mm",
      order_lines: [
        { description: "Solarspan 75mm Roof Panels ($7,420)", quantity: 8, unit: "sheets", colour: "Surfmist", detail: "4200mm" },
        { description: "90x90 SHS Posts", quantity: 4, unit: "ea", colour: "Monument" },
      ],
    },
    {
      id: "em-2",
      supplier_id: "sup-2",
      supplier_name: "Metroll Perth",
      status: "sent",
      delivery_date: "2026-12-02",
      body_text: "Hi Team, could we please order the following for pickup:\n\nMaterials Needed:\n1. Flashing",
      order_lines: [{ description: "Apron Flashing", quantity: 4, unit: "lengths", colour: "Monument" }],
    },
  ];
  const boxes = [
    { supplier_id: "sup-1", supplier_name: "Lysaght WA", delivery_date: "2026-12-04", delivery_date_confirmed_at: "2026-11-29T01:00:00Z", material_stage: "order_confirmed" },
    { supplier_id: "sup-2", supplier_name: "Metroll Perth", delivery_date: "2026-12-02", delivery_date_confirmed_at: null, material_stage: "ready" },
  ];

  const out = projectDispatchOrdersForTrade(emails, boxes, false);
  assertEquals(out.length, 2);

  // Delivery order: box confirmed date overrides email date, price stripped from text
  assertEquals(out[0].id, "dispatch:em-1");
  assertEquals(out[0].supplier_name, "Lysaght WA");
  assertEquals(out[0].fulfilment, "delivery");
  assertEquals(out[0].delivery_date, "2026-12-04");
  assertEquals(out[0].confirmed_delivery_date, "2026-12-04");
  assertEquals(out[0].status, "confirmed");
  assertEquals(out[0].line_items[0].description, "Solarspan 75mm Roof Panels () (Surfmist · 4200mm)");
  assertEquals(out[0].line_items[0].quantity, 8);
  assertEquals(out[0].line_items[0].unit, "sheets");

  // Pickup order: recognised cleanly from body_text opening line
  assertEquals(out[1].supplier_name, "Metroll Perth");
  assertEquals(out[1].fulfilment, "pickup");
  assertEquals(out[1].delivery_date, "2026-12-02");
  assertEquals(out[1].confirmed_delivery_date, null);
  assertEquals(out[1].status, "confirmed");
});

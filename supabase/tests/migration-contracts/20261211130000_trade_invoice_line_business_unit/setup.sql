-- trade_invoice_lines as earlier cases leave it; only the columns this case reads.
CREATE TABLE IF NOT EXISTS public.trade_invoice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trade_invoice_id uuid,
  line_position integer
);

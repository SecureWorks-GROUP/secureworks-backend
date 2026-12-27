// Sheds website enquiries: entry point. Rules are in handler.ts.
// Guide: docs/sheds-enquiry/README.md
// Deploy: supabase functions deploy sheds-enquiry --no-verify-jwt
// (public form: the handler checks the site address; retry checks the service key)
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.99.3";
import { verifyServiceCredential } from "../_shared/service_credential.ts";
import { handleShedsEnquiry } from "./handler.ts";
import { MAXLEAD_FIELDS } from "./maxlead_fields.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
);

serve((req) =>
  handleShedsEnquiry(req, {
    env: (name) => Deno.env.get(name),
    rpc: (name, args) => db.rpc(name, args),
    fetch,
    fields: MAXLEAD_FIELDS,
    isServiceCaller: async (r) =>
      !!(await verifyServiceCredential(r.headers, { legacy: "service_role_claim" })),
    // deno-lint-ignore no-explicit-any
    later: (work) => (globalThis as any).EdgeRuntime?.waitUntil(work),
  })
);

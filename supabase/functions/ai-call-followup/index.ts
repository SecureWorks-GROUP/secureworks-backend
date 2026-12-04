// ai-call-followup: GHL workflow webhook after the fencing AI receptionist
// (Kian) answers a call. Deployed with --no-verify-jwt: GHL cannot send a
// Supabase JWT, so the POST is authenticated by the shared secret header
// (X-Webhook-Secret = env AI_CALL_FOLLOWUP_SECRET), and the review page by its
// one-time link token. Off unless AI_CALL_FOLLOWUP_MODE is draft or live.
// Rules: handler.ts. Times and text guards: rules.ts. Model call: ai.ts.
import { handleRequest } from "./handler.ts";
import { liveDeps } from "./deps.ts";

const deps = liveDeps();

Deno.serve(async (req) => {
  try {
    return await handleRequest(req, deps);
  } catch (e) {
    console.error("[ai-call-followup] failed", (e as Error)?.message);
    return new Response(JSON.stringify({ error: "internal" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

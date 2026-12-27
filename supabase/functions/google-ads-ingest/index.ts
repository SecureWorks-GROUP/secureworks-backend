// ════════════════════════════════════════════════════════════
// SecureWorks: Google Ads receiver
//
// A script inside our Google Ads account posts its daily figures here. This
// only stores them. It cannot read from or change Google Ads.
//
// Deploy: supabase functions deploy google-ads-ingest --no-verify-jwt
// NOTE: --no-verify-jwt is required. The script has a key, not a login, and the
// deploy workflow reads this line. Without it every delivery is turned away.
// The key is checked in ingest.ts.
//
// Settings: GOOGLE_ADS_INGEST_KEY (optional; google_ads_ingest_tokens also
// works), GOOGLE_ADS_EXPECTED_CUSTOMER_ID (the one account to accept).
// ════════════════════════════════════════════════════════════

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { handleIngest } from './ingest.ts'

Deno.serve((req: Request) =>
  handleIngest(req, {
    db: createClient(
      Deno.env.get('SUPABASE_URL') || '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '',
    ),
    envKey: Deno.env.get('GOOGLE_ADS_INGEST_KEY') || '',
    expectedCustomerId: Deno.env.get('GOOGLE_ADS_EXPECTED_CUSTOMER_ID') || '',
    webhookLog: true,
  })
)

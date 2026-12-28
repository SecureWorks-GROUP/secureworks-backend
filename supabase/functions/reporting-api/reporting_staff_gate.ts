// Staff gate for reporting-api job_context / job_intelligence / google_ads_report.
//
// Role names match OPS_API_STAFF_OPERATOR_ROLES in ops-api/index.ts
// (admin / owner / ops_manager). Do not import that file here — it boots
// serve(). Trade, sales, crew, installer, lead_installer and other non-staff
// JWTs are 403. Service-role and OPS_AGENT_SERVER_KEY stay allowed. The
// public SW_API_KEY is not a server secret (same rule as ops-api).
//
// Callers: ops.html Jarvis panel (staff JWT); ops-ai and ops-api fire-and-forget
// via service role. trade.html / sale.html / ceo.html / index.html do not call
// these two actions. Merge to main auto-deploys reporting-api via
// .github/workflows/deploy-edge-functions.yml (paths include supabase/functions/**).
// Post-deploy: trade login 403 on both actions; staff login still 200.
//
// Tell Jarvis note box (ops.html submitJarvisContext / add_job_context) is a
// confirmed dead write. Owner: docs/project-knowledge/ops-dashboard.md. Do not
// implement add_job_context here.

export const REPORTING_API_STAFF_OPERATOR_ROLES = new Set([
  "admin",
  "owner",
  "ops_manager",
]);

export const REPORTING_API_STAFF_ACTIONS = new Set([
  "job_context",
  "job_intelligence",
  "google_ads_report",
]);

export const REPORTING_STAFF_JWT_REQUIRED = {
  status: 401 as const,
  code: "user_jwt_required",
  error: "A signed-in Supabase user session is required.",
};

export const REPORTING_STAFF_OPERATOR_REQUIRED = {
  status: 403 as const,
  code: "operator_access_required",
  error: "An authorised operator session is required.",
};

export function reportingApiStaffOperatorRole(role: unknown): boolean {
  return REPORTING_API_STAFF_OPERATOR_ROLES.has(
    String(role || "").toLowerCase(),
  );
}

export function reportingApiActionNeedsStaffRole(action: string): boolean {
  return REPORTING_API_STAFF_ACTIONS.has(action);
}

// `serviceKey` is the service credential this request presented and that
// verifyServiceCredential (../_shared/service_credential.ts) accepted, never the
// raw env value. A new secret key arrives in the `apikey` header.
export function reportingApiServerSecretPresented(input: {
  xApiKey: string | null;
  bearerToken: string | null;
  apiKeyHeader?: string | null;
  sharedKey?: string | null;
  serviceKey?: string | null;
  agentServerKey?: string | null;
}): boolean {
  const {
    xApiKey,
    bearerToken,
    apiKeyHeader,
    sharedKey,
    serviceKey,
    agentServerKey,
  } = input;
  const matches = (secret?: string | null) =>
    !!secret &&
    secret !== sharedKey &&
    (xApiKey === secret || bearerToken === secret);
  if (matches(serviceKey)) return true;
  if (!!serviceKey && serviceKey !== sharedKey && apiKeyHeader === serviceKey) {
    return true;
  }
  if (matches(agentServerKey) && agentServerKey !== serviceKey) return true;
  return false;
}

export type ReportingStaffGateAllow = { ok: true };
export type ReportingStaffGateReject = {
  ok: false;
  status: 401 | 403;
  code: string;
  error: string;
};
export type ReportingStaffGateDecision =
  | ReportingStaffGateAllow
  | ReportingStaffGateReject;

export function authorizeReportingApiStaffAction(input: {
  action: string;
  serverSecretPresented: boolean;
  jwtUser: { role?: unknown } | null;
}): ReportingStaffGateDecision {
  if (!reportingApiActionNeedsStaffRole(input.action)) return { ok: true };
  if (input.serverSecretPresented) return { ok: true };
  if (!input.jwtUser) {
    return { ok: false, ...REPORTING_STAFF_JWT_REQUIRED };
  }
  if (!reportingApiStaffOperatorRole(input.jwtUser.role)) {
    return { ok: false, ...REPORTING_STAFF_OPERATOR_REQUIRED };
  }
  return { ok: true };
}

export async function decideReportingStaffAuth(input: {
  action: string;
  xApiKey: string | null;
  bearerToken: string | null;
  apiKeyHeader?: string | null;
  sharedKey?: string | null;
  serviceKey?: string | null;
  agentServerKey?: string | null;
  // deno-lint-ignore no-explicit-any
  sb: any;
}): Promise<ReportingStaffGateDecision> {
  if (!reportingApiActionNeedsStaffRole(input.action)) return { ok: true };

  const serverSecretPresented = reportingApiServerSecretPresented({
    xApiKey: input.xApiKey,
    bearerToken: input.bearerToken,
    apiKeyHeader: input.apiKeyHeader,
    sharedKey: input.sharedKey,
    serviceKey: input.serviceKey,
    agentServerKey: input.agentServerKey,
  });
  if (serverSecretPresented) return { ok: true };

  const bearer = input.bearerToken;
  if (
    !bearer ||
    bearer === input.sharedKey ||
    bearer === input.serviceKey ||
    (input.agentServerKey && bearer === input.agentServerKey)
  ) {
    return { ok: false, ...REPORTING_STAFF_JWT_REQUIRED };
  }

  try {
    const { data: { user }, error } = await input.sb.auth.getUser(bearer);
    if (error || !user) {
      return { ok: false, ...REPORTING_STAFF_JWT_REQUIRED };
    }
    const { data: profile } = await input.sb
      .from("users")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();
    return authorizeReportingApiStaffAction({
      action: input.action,
      serverSecretPresented: false,
      jwtUser: { role: profile?.role || "unknown" },
    });
  } catch (_e) {
    return { ok: false, ...REPORTING_STAFF_JWT_REQUIRED };
  }
}

// Detail level for an UNGATED action that also answers non-staff callers
// (job_profitability, CFO-01): true only for a server secret (service role,
// OPS_AGENT_SERVER_KEY) or a signed-in staff operator. The public SW_API_KEY,
// a trade or other non-staff JWT, an unreadable profile and every error answer
// false, so the caller gets the basic shape. It never refuses a request.
export async function reportingApiCallerSeesStaffDetail(input: {
  xApiKey: string | null;
  bearerToken: string | null;
  apiKeyHeader?: string | null;
  sharedKey?: string | null;
  serviceKey?: string | null;
  agentServerKey?: string | null;
  // deno-lint-ignore no-explicit-any
  sb: any;
}): Promise<boolean> {
  if (reportingApiServerSecretPresented(input)) return true;
  const bearer = input.bearerToken;
  if (
    !bearer ||
    bearer === input.sharedKey ||
    bearer === input.serviceKey ||
    (input.agentServerKey && bearer === input.agentServerKey)
  ) {
    return false;
  }
  try {
    const { data: { user }, error } = await input.sb.auth.getUser(bearer);
    if (error || !user) return false;
    const { data: profile, error: profileError } = await input.sb
      .from("users")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();
    if (profileError) return false;
    return reportingApiStaffOperatorRole(profile?.role);
  } catch (_e) {
    return false;
  }
}

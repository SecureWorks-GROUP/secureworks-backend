/**
 * A client's link page (sign-waiver.html, group-sign.html) calls ops-api with
 * the anon key as its Bearer. That is not a user session, so the front door
 * must not send it to Supabase Auth: before this fix every texted waiver link
 * answered 401 "Session expired". Through the real request handler:
 *  - each public link action, called with the anon key (or no key at all),
 *    is never refused 401 and never asks Supabase Auth about the caller;
 *  - a staff action with the same anon key is still refused 401.
 */
// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ANON_KEY = "test-anon-key-not-a-user-session";
const ENV_NAMES = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SW_API_KEY",
  "AGENT_BEARER_TOKEN",
  "MAKESAFE_ROUTINE_KEY",
  "OPS_AGENT_SERVER_KEY",
];
const BASE_ENV: Record<string, string | undefined> = {
  // A closed local port: a real database call would fail loudly.
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  SW_API_KEY: "test-shared-browser-key",
};

async function withEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map(ENV_NAMES.map((n) => [n, Deno.env.get(n)]));
  for (const name of ENV_NAMES) {
    const value = BASE_ENV[name];
    if (value === undefined) Deno.env.delete(name);
    else Deno.env.set(name, value);
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

// index.ts reads its environment once, at load, so it is loaded inside withEnv.
// deno-lint-ignore no-explicit-any
let modulePromise: Promise<any> | null = null;
function opsApi() {
  modulePromise ??= withEnv(() => import("./index.ts"));
  return modulePromise;
}
async function handler(): Promise<(req: Request) => Promise<Response>> {
  return (await opsApi())._opsApiRequestHandlerForTest;
}

const PUBLIC_ACTIONS: { action: string; method: string; body?: unknown }[] = [
  { action: "waiver_link_public", method: "GET" },
  { action: "waiver_link_sign", method: "POST", body: { t: "x".repeat(32) } },
  { action: "group_work_order_public", method: "GET" },
  { action: "group_work_order_client_sign", method: "POST", body: { token: "x".repeat(32) } },
  { action: "group_work_order_submit_feedback", method: "POST", body: { token: "x".repeat(32) } },
];

async function call(
  action: string,
  method: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; text: string; authCalls: number }> {
  const handle = await handler();
  const originalFetch = globalThis.fetch;
  let authCalls = 0;
  globalThis.fetch = ((input: Request | URL | string) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/auth/v1/user")) {
      authCalls++;
      return Promise.resolve(
        Response.json({ msg: "invalid JWT" }, { status: 401 }),
      );
    }
    // No such link: an empty answer from every table.
    return Promise.resolve(Response.json([], { status: 200 }));
  }) as typeof fetch;
  try {
    const url = new URL("https://example.invalid/ops-api");
    url.searchParams.set("action", action);
    url.searchParams.set("t", "x".repeat(32));
    url.searchParams.set("token", "x".repeat(32));
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers = { ...headers, "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await withEnv(() => handle(new Request(url, init)));
    return { status: res.status, text: await res.text(), authCalls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

Deno.test("public link actions are the token-only set and nothing else", async () => {
  const { OPS_API_PUBLIC_TOKEN_ACTIONS, _opsApiPublicTokenAction } = await opsApi();
  assertEquals([...OPS_API_PUBLIC_TOKEN_ACTIONS].sort(), PUBLIC_ACTIONS.map((a) => a.action).sort());
  for (const { action } of PUBLIC_ACTIONS) {
    assert(_opsApiPublicTokenAction(new URL(`https://x.invalid/?action=${action}`)), action);
  }
  for (const action of ["pipeline", "job_detail", "create_waiver_link", "submit_job_waiver", ""]) {
    assert(!_opsApiPublicTokenAction(new URL(`https://x.invalid/?action=${action}`)), action);
  }
});

for (const { action, method, body } of PUBLIC_ACTIONS) {
  Deno.test(`${action}: the anon key from a client's link page is not refused 401`, async () => {
    const anon = await call(action, method, {
      apikey: ANON_KEY,
      authorization: `Bearer ${ANON_KEY}`,
    }, body);
    assert(anon.status !== 401, `${action} answered 401: ${anon.text}`);
    assert(!anon.text.includes("Session expired"), anon.text);
    assertEquals(anon.authCalls, 0, "the anon key is never sent to Supabase Auth");

    const bare = await call(action, method, { apikey: ANON_KEY }, body);
    assert(bare.status !== 401, `${action} with apikey only answered 401: ${bare.text}`);
  });
}

Deno.test("a staff action with the anon key is still refused 401", async () => {
  const res = await call("pipeline", "GET", {
    apikey: ANON_KEY,
    authorization: `Bearer ${ANON_KEY}`,
  });
  assertEquals(res.status, 401);
});

// deno-lint-ignore-file no-import-prefix
import "./trade_app_visibility_rules_test_env.ts";
import { assertEquals } from "jsr:@std/assert@1";
import { _opsApiRequestHandlerForTest } from "./index.ts";

Deno.test("did not work: V2 trade POST uses the JWT, refuses a target and reads only on GET", async () => {
  const original = globalThis.fetch;
  const calls: unknown[] = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assertEquals(url.hostname, "127.0.0.1");
    if (url.pathname === "/auth/v1/user") {
      return Promise.resolve(
        Response.json({ id: "trade", aud: "authenticated" }),
      );
    }
    const table = url.pathname.split("/").pop();
    if (table === "group_did_not_work") {
      calls.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json({ ok: true, group_id: "group" }));
    }
    const row = table === "users"
      ? { id: "trade", role: "crew", org_id: "org" }
      : table === "feature_flags"
      ? { enabled: true }
      : table === "group_work_orders"
      ? { id: "group", org_id: "org", status: "open" }
      : null;
    const single = new Headers(init?.headers).get("accept")?.includes(
      "vnd.pgrst.object",
    );
    return Promise.resolve(Response.json(single ? row : row ? [row] : []));
  };
  const request = (body?: object) =>
    _opsApiRequestHandlerForTest(
      new Request("https://example.invalid/ops-api?action=group_did_not_work", {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer fixture-jwt",
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  try {
    const body = { group_id: "group", confirmed: true };
    assertEquals((await request()).status, 405);
    assertEquals((await request({ ...body, user_id: "other" })).status, 400);
    assertEquals(calls, []);
    assertEquals((await request(body)).status, 200);
    assertEquals(calls, [{ p_group_id: "group", p_actor: "trade" }]);
  } finally {
    globalThis.fetch = original;
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";
import { DEFAULT_SELECTION_PROMPT } from "../src/selection-prompt.js";

test("health endpoint returns JSON from the Worker", async () => {
  const response = await worker.fetch(new Request("https://nitm.example/api/health"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("session endpoint returns an anonymous user without a session", async () => {
  const response = await worker.fetch(new Request("https://nitm.example/api/me"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: null });
});

test("private API routes still require an app session", async () => {
  const response = await worker.fetch(new Request("https://nitm.example/api/settings"));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "authentication_required" });
});

test("Google OAuth start creates state and redirects to Google's consent screen", async () => {
  let insertedState = "";
  const env = {
    GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "client-secret",
    DB: {
      prepare() {
        return { bind(state) { insertedState = state; return { async run() {} }; } };
      },
    },
  };
  const response = await worker.fetch(new Request("https://nitm.example/auth/google"), env);
  const location = new URL(response.headers.get("location"));

  assert.equal(response.status, 302);
  assert.equal(location.origin, "https://accounts.google.com");
  assert.equal(location.searchParams.get("client_id"), env.GOOGLE_CLIENT_ID);
  assert.equal(location.searchParams.get("redirect_uri"), "https://nitm.example/auth/callback");
  assert.equal(location.searchParams.get("state"), insertedState);
  assert.match(response.headers.get("set-cookie"), /nitm_oauth_state=/);
});

test("Google OAuth callback rejects missing or mismatched state", async () => {
  const env = {
    DB: {
      prepare() {
        return { bind() { return { async first() { return null; } }; } };
      },
    },
  };
  const response = await worker.fetch(new Request("https://nitm.example/auth/callback?code=unused&state=attacker"), env);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/?auth=failed");
  assert.match(response.headers.get("set-cookie"), /nitm_oauth_state=/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
});

test("logout clears the app session cookie", async () => {
  const env = { DB: { prepare() { return { bind() { return { async run() {} }; } }; } } };
  const response = await worker.fetch(new Request("https://nitm.example/auth/logout", { method: "POST", headers: { Origin: "https://nitm.example" } }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.match(response.headers.get("set-cookie"), /nitm_session=/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
});

test("administrators can persist and reset the article selection prompt", async () => {
  const values = new Map();
  let admin = true;
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              sql, args,
              async first() { return { id: "user", email: "admin@example.com", subscribed: 1, is_admin: admin ? 1 : 0 }; },
              async run() {},
            };
          },
          async all() { return { results: [...values].map(([key, value]) => ({ key, value })) }; },
        };
      },
      async batch(statements) { for (const statement of statements) values.set(statement.args[0], statement.args[1]); },
    },
  };
  const call = (method, body) => worker.fetch(new Request("https://nitm.example/api/admin/settings", {
    method,
    headers: { Cookie: "nitm_session=token", Origin: "https://nitm.example", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  assert.equal((await (await call("GET")).json()).llm_selection_prompt, DEFAULT_SELECTION_PROMPT);
  assert.equal((await call("PUT", { timezone: "UTC", send_time: "06:00", llm_selection_prompt: "  Only science  " })).status, 200);
  assert.equal(values.get("llm_selection_prompt"), "Only science");
  assert.equal((await (await call("GET")).json()).llm_selection_prompt, "Only science");
  assert.equal((await call("PUT", { llm_selection_prompt: "x".repeat(8001) })).status, 400);
  assert.equal(values.get("llm_selection_prompt"), "Only science");
  assert.equal((await call("PUT", { llm_selection_prompt: "  " })).status, 200);
  assert.equal((await (await call("GET")).json()).llm_selection_prompt, DEFAULT_SELECTION_PROMPT);
  admin = false;
  assert.equal((await call("PUT", { llm_selection_prompt: "unauthorized" })).status, 403);
});
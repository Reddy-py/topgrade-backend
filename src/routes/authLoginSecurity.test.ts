import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "synthetic-anon-key-only";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key-secret";

import authLoginRouter, { setTestAuthClientFactory } from "./authLogin.js";
import { supabaseAdmin } from "../supabase.js";
import { loginAttemptTracker } from "../middleware/rateLimit.js";

describe("Phase 2 Task 2: Login Security (Single Exact Attempt, Anon Key Only)", () => {
  const ANON_KEY = "synthetic-anon-key-only";
  const SERVICE_ROLE_KEY = "synthetic-service-role-key-secret";
  let server: Server;
  let baseUrl = "";
  let origFrom: any;
  let origAnon: string | undefined;
  let origService: string | undefined;

  const clientFactoryCalls: Array<{ url: string; key: string }> = [];
  const signInCalls: Array<{ email: string; password: string }> = [];
  let usersByEmail = new Map<string, { id: string; password: string; role: string; full_name: string; status: string; must_change_password: boolean }>();

  before(async () => {
    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origAnon = process.env.SUPABASE_ANON_KEY;
    origService = process.env.SUPABASE_SERVICE_ROLE_KEY;

    (supabaseAdmin as any).from = (table: string) => {
      const filters: Array<(r: any) => boolean> = [];
      const execute = () => {
        if (table === "profiles") {
          const all = Array.from(usersByEmail.values());
          const matched = all.filter(r => filters.every(fn => fn(r)));
          return { data: matched[0] || null, error: null };
        }
        return { data: null, error: null };
      };
      const builder: any = {
        select() { return builder; },
        eq(col: string, val: any) { filters.push(r => r[col] === val); return builder; },
        or() { return builder; },
        maybeSingle() { return Promise.resolve(execute()); },
        then(resolve: any, reject: any) { return Promise.resolve(execute()).then(resolve, reject); }
      };
      return builder;
    };

    const app = express();
    app.use(express.json());
    app.use("/api/auth", authLoginRouter);

    await new Promise<void>(resolve => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  beforeEach(() => {
    clientFactoryCalls.length = 0;
    signInCalls.length = 0;
    process.env.SUPABASE_ANON_KEY = ANON_KEY;
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;

    usersByEmail = new Map([
      ["admin@test.local", { id: "u-admin", password: "ExactAdminPassword!9", role: "ADMIN", full_name: "Admin User", status: "Active", must_change_password: false }],
      ["teacher@test.local", { id: "u-tch", password: "TopGrade2026!", role: "TEACHER", full_name: "Teacher User", status: "Active", must_change_password: true }],
      ["parent@test.local", { id: "u-par", password: "ExactParentPassword!7", role: "PARENT", full_name: "Parent User", status: "Active", must_change_password: false }],
      ["student@test.local", { id: "u-stu", password: "ExactStudentPassword!5", role: "STUDENT", full_name: "Student User", status: "Active", must_change_password: false }]
    ]);

    for (const email of usersByEmail.keys()) {
      loginAttemptTracker.resetSuccess("127.0.0.1", email);
      loginAttemptTracker.resetSuccess("::ffff:127.0.0.1", email);
    }

    setTestAuthClientFactory((url: string, key: string) => {
      clientFactoryCalls.push({ url, key });
      return {
        auth: {
          signInWithPassword: async ({ email, password }: { email: string; password: string }) => {
            signInCalls.push({ email, password });
            const found = usersByEmail.get(email);
            if (!found || found.password !== password) {
              return { data: { user: null, session: null }, error: { message: "Invalid login credentials", status: 400 } };
            }
            return {
              data: {
                user: { id: found.id, user_metadata: { role: found.role, full_name: found.full_name } },
                session: {
                  access_token: `tok-${found.id}`,
                  refresh_token: `ref-${found.id}`,
                  expires_at: Math.floor(Date.now() / 1000) + 3600,
                  expires_in: 3600,
                  token_type: "bearer"
                }
              },
              error: null
            };
          }
        }
      };
    });
  });

  after(async () => {
    setTestAuthClientFactory(null);
    (supabaseAdmin as any).from = origFrom;
    if (origAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = origAnon;
    if (origService === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origService;
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it("allows valid login for ADMIN, TEACHER, PARENT, STUDENT preserving session, profile, and must_change_password", async () => {
    for (const [email, u] of usersByEmail.entries()) {
      signInCalls.length = 0;
      clientFactoryCalls.length = 0;

      const resp = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: email, password: u.password })
      });
      const json: any = await resp.json();

      assert.equal(resp.status, 200, `Expected 200 for ${u.role}`);
      assert.equal(json.success, true);
      assert.equal(json.profile.role, u.role);
      assert.equal(json.profile.must_change_password, u.must_change_password);
      assert.equal(json.session.access_token, `tok-${u.id}`);
      assert.equal(signInCalls.length, 1);
      assert.equal(clientFactoryCalls.length, 1);
      assert.equal(clientFactoryCalls[0]!.key, ANON_KEY);
      assert.notEqual(clientFactoryCalls[0]!.key, SERVICE_ROLE_KEY);
    }
  });

  it("submits password containing 'topgrade' verbatim unchanged and makes ONLY ONE signInWithPassword attempt", async () => {
    const mutatedCandidate = "topgrade2026"; // would previously have retried TopGrade2026!, TopGrade@2026!, etc.
    const resp = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "teacher@test.local", password: mutatedCandidate })
    });
    const json: any = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(json.success, false);
    assert.equal(json.message, "Invalid identifier or password.");
    assert.equal(signInCalls.length, 1, "Must NEVER retry mutated or hardcoded passwords");
    assert.equal(signInCalls[0]!.password, mutatedCandidate, "Password must be passed unchanged");
    assert.equal(clientFactoryCalls[0]!.key, ANON_KEY);
  });

  it("rejects incorrect password with generic 401 and single attempt", async () => {
    const resp = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "admin@test.local", password: "wrong-password" })
    });
    const json: any = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(json.message, "Invalid identifier or password.");
    assert.equal(signInCalls.length, 1);
  });

  it("fails safely with 503 when SUPABASE_ANON_KEY is missing and NEVER falls back to SUPABASE_SERVICE_ROLE_KEY", async () => {
    delete process.env.SUPABASE_ANON_KEY;
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;

    const resp = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "admin@test.local", password: "ExactAdminPassword!9" })
    });
    const json: any = await resp.json();

    assert.equal(resp.status, 503);
    assert.equal(json.code, "AUTH_SERVICE_UNAVAILABLE");
    assert.equal(clientFactoryCalls.length, 0, "Must never instantiate auth client with service role key");
    assert.equal(signInCalls.length, 0);
  });
});

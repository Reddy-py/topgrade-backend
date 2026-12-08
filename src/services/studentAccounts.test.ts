import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.NODE_ENV = "test";
process.env.SIMULATE_EMAILS = "true";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

import { generateTemporaryPassword, normEmail, isValidEmail } from "./studentAccounts.js";
import { supabaseAdmin } from "../supabase.js";
import { createStudentService, inMemoryStudentStore } from "./studentService.js";

describe("TASK 17 - PART C: Student Accounts, Logins, and Duplicate Guarantees", () => {
  let origFrom: any;
  let origAuthAdmin: any;

  const tables: Record<string, any[]> = {
    students: [],
    student_dossiers: [],
    student_parents: [],
    parents: [],
    profiles: [],
    email_log: [],
    domain_events: [],
  };

  before(() => {
    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origAuthAdmin = supabaseAdmin.auth.admin;

    (supabaseAdmin as any).from = (table: string) => {
      if (!tables[table]) tables[table] = [];
      const list = tables[table];
      const state: any = { filters: [] as Array<(r: any) => boolean>, op: "select", payload: null, singleMode: false, maybeMode: false };
      const run = () => {
        if (state.op === "select") {
          const rows = list.filter(r => state.filters.every((fn: any) => fn(r)));
          return state.singleMode || state.maybeMode ? { data: rows[0] || null, error: null } : { data: rows, error: null };
        }
        if (state.op === "insert") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const inserted = items.map((item: any) => {
            const row = { id: item.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...item };
            list.push(row);
            return row;
          });
          return state.singleMode || state.maybeMode ? { data: inserted[0], error: null } : { data: inserted, error: null };
        }
        if (state.op === "upsert") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const out = items.map((item: any) => {
            const row = { id: item.id || crypto.randomUUID(), ...item };
            list.push(row);
            return row;
          });
          return { data: out[0], error: null };
        }
        if (state.op === "update") {
          const matched = list.filter(r => state.filters.every((fn: any) => fn(r)));
          matched.forEach(r => Object.assign(r, state.payload));
          return { data: matched[0] || null, error: null };
        }
        if (state.op === "delete") {
          tables[table] = list.filter(r => !state.filters.every((fn: any) => fn(r)));
          return { data: [], error: null };
        }
        return { data: null, error: null };
      };
      const b: any = {
        select() { if (state.op !== "insert" && state.op !== "update" && state.op !== "upsert") state.op = "select"; return b; },
        insert(p: any) { state.op = "insert"; state.payload = p; return b; },
        upsert(p: any) { state.op = "upsert"; state.payload = p; return b; },
        update(p: any) { state.op = "update"; state.payload = p; return b; },
        delete() { state.op = "delete"; return b; },
        eq(c: string, v: any) { state.filters.push((r: any) => String(r[c] ?? "") === String(v ?? "")); return b; },
        ilike(c: string, v: any) { const cl = String(v || "").toLowerCase(); state.filters.push((r: any) => String(r[c] || "").toLowerCase() === cl); return b; },
        in(c: string, vs: any[]) { const set = new Set((vs || []).map(String)); state.filters.push((r: any) => set.has(String(r[c]))); return b; },
        or() { return b; },
        order() { return b; },
        limit() { return b; },
        single() { state.singleMode = true; return Promise.resolve(run()); },
        maybeSingle() { state.maybeMode = true; return Promise.resolve(run()); },
        then(res: any, rej: any) { return Promise.resolve(run()).then(res, rej); }
      };
      return b;
    };

    const mockUsers: any[] = [];
    (supabaseAdmin.auth as any).admin = {
      listUsers: async () => ({ data: { users: mockUsers }, error: null }),
      createUser: async (u: any) => {
        const user = { id: crypto.randomUUID(), email: u.email, user_metadata: u.user_metadata || {} };
        mockUsers.push(user);
        return { data: { user }, error: null };
      },
      updateUserById: async (id: string, patch: any) => ({ data: { user: { id, ...patch } }, error: null }),
      deleteUser: async () => ({ data: {}, error: null }),
      generateLink: async ({ email }: any) => ({ data: { properties: { action_link: `https://synthetic.test/set-password?email=${email}` } }, error: null }),
    };
  });

  after(() => {
    (supabaseAdmin as any).from = origFrom;
    (supabaseAdmin.auth as any).admin = origAuthAdmin;
  });

  test("generateTemporaryPassword generates 14+ characters of high-entropy temporary passwords", () => {
    const pw1 = generateTemporaryPassword(16);
    const pw2 = generateTemporaryPassword(16);

    assert.ok(pw1.length >= 14, "Password must be at least 14 characters");
    assert.ok(pw2.length >= 14, "Password must be at least 14 characters");
    assert.notEqual(pw1, pw2, "Passwords must be unique and never shared");

    assert.ok(/[A-Z]/.test(pw1), "Must contain uppercase letter");
    assert.ok(/[a-z]/.test(pw1), "Must contain lowercase letter");
    assert.ok(/[0-9]/.test(pw1), "Must contain number");
    assert.ok(/[!@#$%*?]/.test(pw1), "Must contain symbol");
  });

  test("email normalization and validation properly rejects bad formats", () => {
    assert.equal(normEmail("  Parent.ONE@Example.COM  "), "parent.one@example.com");
    assert.equal(isValidEmail("parent.one@example.com"), true);
    assert.equal(isValidEmail("not-an-email"), false);
    assert.equal(isValidEmail("@missinguser.com"), false);
  });

  test("sibling duplicate detection warns and requires confirmation when same first name, parent and grade or DOB match", async () => {
    inMemoryStudentStore.length = 0;
    inMemoryStudentStore.push({
      id: "std-orig-1",
      studentCode: "TG-STU-001",
      firstName: "Leo",
      lastName: "Messi",
      fullName: "Leo Messi",
      dob: "2012-06-24",
      grade: "Grade 6",
      school: "Rosario Academy",
      email: "leo.original@test.com",
      parentEmails: ["jorge.messi@test.com"],
      studentEmails: ["leo.original@test.com"],
      status: "ACTIVE"
    });

    const warnRes = await createStudentService({
      firstName: "leo",
      lastName: "Messi Jr",
      dob: "2012-06-24",
      grade: "Grade 6",
      email: "leo.second@test.com",
      parentEmails: ["jorge.messi@test.com"]
    });

    assert.equal((warnRes as any).requiresConfirmation, true, "Must flag duplicate requiring confirmation");
    assert.ok((warnRes as any).duplicateWarning.includes("Leo Messi"), "Must cite conflicting sibling name");
    assert.ok((warnRes as any).duplicateWarning.includes("date of birth"), "Must cite collision factor");
  });

  test("validation treats student email as optional while enforcing mandatory unique parent email", async () => {
    inMemoryStudentStore.length = 0;

    // Missing student email MUST succeed when parent email is valid
    const created = await createStudentService({
      firstName: "Samantha",
      parentEmails: ["parent@test.com"]
    });
    assert.ok(created?.id, "Student without personal email should be created cleanly");
    assert.equal(created?.email, "");
    assert.deepEqual(created?.parentEmails, ["parent@test.com"]);

    // Missing parent email MUST reject
    await assert.rejects(
      async () => {
        await createStudentService({
          firstName: "Samantha",
          email: "samantha@test.com",
          parentEmails: []
        });
      },
      /Parent email is mandatory/
    );

    // Student email equals parent email MUST reject
    await assert.rejects(
      async () => {
        await createStudentService({
          firstName: "Samantha",
          email: "shared@test.com",
          parentEmails: ["shared@test.com"]
        });
      },
      /parent email must be different from the student's own email/
    );
  });
});

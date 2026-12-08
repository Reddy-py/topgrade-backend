import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.NODE_ENV = "test";
process.env.SIMULATE_EMAILS = "true";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

import { 
  getFeeStructureHandler, 
  getFeeStructureAuditHandler, 
  updateCourseFeeStructureHandler,
  createCourseHandler,
  inMemoryFeeStructureAudit
} from "./courses.js";
import { quoteEnrollment } from "../services/pricing.js";
import { createOrder, fulfillOrder, getBalances, applyTokens } from "../services/tokenService.js";
import { supabaseAdmin } from "../supabase.js";

function createMockReqRes(body: any, params: any = {}, user: any = { role: "ADMIN", id: "admin-1" }, query: any = {}) {
  const req: any = {
    body,
    params,
    query,
    user,
    headers: {}
  };
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = data;
      return this;
    }
  };
  return { req, res };
}

describe("TASK 17 - PART E: Fee Structure Management & Auditing", () => {
  let testCourse: any;
  const testStudentId = crypto.randomUUID();
  let origFrom: any;
  let origRpc: any;

  const tables: Record<string, any[]> = {
    courses: [],
    course_packages: [],
    fee_structure_audit: [],
    students: [
      {
        id: testStudentId,
        name: "PartE Test Student",
        email: "part_e_student@example.org",
        parent_emails: ["part_e_parent@example.org"],
        student_id_code: "TGST-E-9001",
        status: "ACTIVE"
      }
    ],
    token_wallets: [],
    token_ledger: [],
    token_orders: [],
    email_log: [],
    domain_events: [],
    institute_settings: [{ id: "default", institute_name: "TopGrade Test" }]
  };

  function makeBuilder(table: string) {
    const state: any = { filters: [] as Array<(r: any) => boolean>, op: "select", payload: null, singleMode: false, maybeMode: false };
    const run = () => {
      const list = tables[table] || [];
      if (state.op === "select") {
        const rows = list.filter(r => state.filters.every((fn: any) => fn(r)));
        if (state.singleMode || state.maybeMode) return { data: rows[0] || null, error: null };
        return { data: rows, error: null, count: rows.length };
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
        const upserted = items.map((item: any) => {
          const idx = list.findIndex(r =>
            table === "token_wallets" ? r.student_id === item.student_id && r.course_id === item.course_id : r.id === item.id
          );
          if (idx >= 0) { list[idx] = { ...list[idx], ...item }; return list[idx]; }
          const row = { id: item.id || crypto.randomUUID(), ...item };
          list.push(row);
          return row;
        });
        return { data: upserted[0], error: null };
      }
      if (state.op === "update") {
        const matched = list.filter(r => state.filters.every((fn: any) => fn(r)));
        for (const r of matched) Object.assign(r, state.payload);
        return state.singleMode || state.maybeMode ? { data: matched[0] || null, error: null } : { data: matched, error: null };
      }
      if (state.op === "delete") {
        tables[table] = list.filter(r => !state.filters.every((fn: any) => fn(r)));
        return { data: [], error: null };
      }
      return { data: null, error: null };
    };
    const builder: any = {
      select() { if (state.op !== "insert" && state.op !== "update" && state.op !== "upsert") state.op = "select"; return builder; },
      insert(p: any) { state.op = "insert"; state.payload = p; return builder; },
      upsert(p: any) { state.op = "upsert"; state.payload = p; return builder; },
      update(p: any) { state.op = "update"; state.payload = p; return builder; },
      delete() { state.op = "delete"; return builder; },
      eq(c: string, v: any) { state.filters.push((r: any) => String(r[c] ?? "") === String(v ?? "")); return builder; },
      neq(c: string, v: any) { state.filters.push((r: any) => String(r[c] ?? "") !== String(v ?? "")); return builder; },
      ilike(c: string, v: any) { const cl = String(v || "").replace(/%/g, "").toLowerCase(); state.filters.push((r: any) => String(r[c] || "").toLowerCase().includes(cl)); return builder; },
      in(c: string, vs: any[]) { const set = new Set((vs || []).map(String)); state.filters.push((r: any) => set.has(String(r[c]))); return builder; },
      or() { return builder; },
      order() { return builder; },
      limit() { return builder; },
      single() { state.singleMode = true; return Promise.resolve(run()); },
      maybeSingle() { state.maybeMode = true; return Promise.resolve(run()); },
      then(res: any, rej: any) { return Promise.resolve(run()).then(res, rej); }
    };
    return builder;
  }

  before(async () => {
    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origRpc = supabaseAdmin.rpc.bind(supabaseAdmin);

    (supabaseAdmin as any).from = (table: string) => {
      if (table === "student_course_balance") {
        const agg = new Map<string, any>();
        for (const l of tables.token_ledger || []) {
          const k = `${l.student_id}:${l.course_id}`;
          if (!agg.has(k)) agg.set(k, { student_id: l.student_id, course_id: l.course_id, available_tokens: 0 });
          agg.get(k).available_tokens += Number(l.hours ?? l.delta ?? 0);
        }
        const rows = Array.from(agg.values());
        return {
          select() { return this; },
          eq(c: string, v: any) { return Promise.resolve({ data: rows.filter((r: any) => r[c] === v), error: null }); },
          in(c: string, vs: any[]) { return Promise.resolve({ data: rows.filter((r: any) => vs.includes(r[c])), error: null }); }
        };
      }
      if (!tables[table]) tables[table] = [];
      return makeBuilder(table);
    };
    (supabaseAdmin as any).rpc = async (fn: string) => {
      if (fn === "token_apply") return { data: null, error: { message: "use TS fallback" } };
      return { data: null, error: null };
    };

    const { req, res } = createMockReqRes({
      name: `PartE Fees Course ${Date.now()}`,
      category: "Robotics",
      description: "Test course for Part E fee structure",
      classLength: 1,
      hourly_rate: 55,
      package_hours: 20,
      package_price: 950,
      duration_months: 3
    });

    await createCourseHandler(req, res);
    assert.equal(res.statusCode, 201, `Failed to create course for testing: ${JSON.stringify(res.body)}`);
    testCourse = res.body.data;
  });

  after(() => {
    (supabaseAdmin as any).from = origFrom;
    (supabaseAdmin as any).rpc = origRpc;
  });

  test("Test 1: Admin can fetch fee structure for courses via getFeeStructureHandler", async () => {
    const adminUser = { role: "ADMIN", id: crypto.randomUUID(), name: "Head Admin" };
    const { req, res } = createMockReqRes({}, {}, adminUser);

    await getFeeStructureHandler(req, res);

    assert.equal(res.statusCode, 200, "Admin must receive HTTP 200 for fee structure");
    assert.equal(res.body.success, true, "Response must indicate success");
    assert.ok(Array.isArray(res.body.data), "Fee structure data must be an array");

    const found = res.body.data.find((c: any) => c.id === testCourse.id);
    assert.ok(found, "Test course must be present in fee structure listing");
    assert.equal(found.hourly_rate, 55, "Hourly rate must match initial configuration");
    assert.equal(found.package_hours, 20, "Package hours must match initial configuration");
    assert.equal(found.package_price, 950, "Package price must match initial configuration");
    assert.equal(found.duration_months, 3, "Duration months must match initial configuration");
  });

  test("Test 2: Non-admin users (TEACHER, PARENT, STUDENT) are blocked with HTTP 403 Forbidden", async () => {
    // Teacher attempting GET fee-structure
    const teacherReq = createMockReqRes({}, {}, { role: "TEACHER", id: "t-1" });
    await getFeeStructureHandler(teacherReq.req, teacherReq.res);
    assert.equal(teacherReq.res.statusCode, 403, "Teacher must be blocked with HTTP 403 from viewing fee structure");

    // Parent attempting PUT fee-structure
    const parentReq = createMockReqRes(
      { hourly_rate: 40, package_hours: 10, package_price: 350, duration_months: 2 },
      { id: testCourse.id },
      { role: "PARENT", id: "p-1" }
    );
    await updateCourseFeeStructureHandler(parentReq.req, parentReq.res);
    assert.equal(parentReq.res.statusCode, 403, "Parent must be blocked with HTTP 403 from updating fee structure");

    // Student attempting PUT fee-structure
    const studentReq = createMockReqRes(
      { hourly_rate: 10, package_hours: 100, package_price: 50, duration_months: 1 },
      { id: testCourse.id },
      { role: "STUDENT", id: "s-1" }
    );
    await updateCourseFeeStructureHandler(studentReq.req, studentReq.res);
    assert.equal(studentReq.res.statusCode, 403, "Student must be blocked with HTTP 403 from updating fee structure");

    // Parent attempting GET audit log
    const auditReq = createMockReqRes({}, {}, { role: "PARENT", id: "p-1" });
    await getFeeStructureAuditHandler(auditReq.req, auditReq.res);
    assert.equal(auditReq.res.statusCode, 403, "Parent must be blocked with HTTP 403 from viewing audit logs");
  });

  test("Test 3: Admin updates fee structure; audit log is recorded with old vs new values", async () => {
    const adminUser = { role: "ADMIN", id: crypto.randomUUID(), name: "Finance Director", email: "finance@topgrade.edu" };
    
    // Update fee structure
    const { req: updateReq, res: updateRes } = createMockReqRes(
      {
        hourly_rate: 70,
        package_hours: 24,
        package_price: 1400,
        duration_months: 6,
        duration: "6 Months"
      },
      { id: testCourse.id },
      adminUser
    );

    await updateCourseFeeStructureHandler(updateReq, updateRes);

    assert.equal(updateRes.statusCode, 200, "Update must succeed with HTTP 200");
    assert.equal(updateRes.body.success, true);
    assert.equal(updateRes.body.data.hourly_rate, 70);
    assert.equal(updateRes.body.data.package_hours, 24);
    assert.equal(updateRes.body.data.package_price, 1400);
    assert.equal(updateRes.body.data.duration_months, 6);

    // Verify Audit Trail
    const { req: auditReq, res: auditRes } = createMockReqRes({}, {}, adminUser);
    await getFeeStructureAuditHandler(auditReq, auditRes);

    assert.equal(auditRes.statusCode, 200);
    const audits = auditRes.body.data as any[];
    const courseAudit = audits.find((a: any) => a.course_id === testCourse.id);
    
    assert.ok(courseAudit, "Audit record must be logged for the modified course");
    assert.equal(courseAudit.old_values.hourly_rate, 55, "Old hourly rate must be 55");
    assert.equal(courseAudit.old_values.package_hours, 20, "Old package hours must be 20");
    assert.equal(courseAudit.old_values.package_price, 950, "Old package price must be 950");
    assert.equal(courseAudit.old_values.duration_months, 3, "Old duration months must be 3");

    assert.equal(courseAudit.new_values.hourly_rate, 70, "New hourly rate must be 70");
    assert.equal(courseAudit.new_values.package_hours, 24, "New package hours must be 24");
    assert.equal(courseAudit.new_values.package_price, 1400, "New package price must be 1400");
    assert.equal(courseAudit.new_values.duration_months, 6, "New duration months must be 6");

    assert.ok(courseAudit.changed_by_name, "Changed by user name must be recorded");
  });

  test("Test 4: Negative or invalid prices and hours are rejected with HTTP 400", async () => {
    const adminUser = { role: "ADMIN", id: "admin-1" };

    // Negative hourly rate
    const res1 = createMockReqRes({ hourly_rate: -20, package_hours: 10, package_price: 300, duration_months: 2 }, { id: testCourse.id }, adminUser);
    await updateCourseFeeStructureHandler(res1.req, res1.res);
    assert.equal(res1.res.statusCode, 400, "Negative hourly rate must be rejected with HTTP 400");

    // Zero package hours
    const res2 = createMockReqRes({ hourly_rate: 50, package_hours: 0, package_price: 300, duration_months: 2 }, { id: testCourse.id }, adminUser);
    await updateCourseFeeStructureHandler(res2.req, res2.res);
    assert.equal(res2.res.statusCode, 400, "Zero package hours must be rejected with HTTP 400");

    // Non-integer package hours
    const res3 = createMockReqRes({ hourly_rate: 50, package_hours: 12.5, package_price: 300, duration_months: 2 }, { id: testCourse.id }, adminUser);
    await updateCourseFeeStructureHandler(res3.req, res3.res);
    assert.equal(res3.res.statusCode, 400, "Decimal package hours must be rejected with HTTP 400");

    // Negative package price
    const res4 = createMockReqRes({ hourly_rate: 50, package_hours: 10, package_price: -500, duration_months: 2 }, { id: testCourse.id }, adminUser);
    await updateCourseFeeStructureHandler(res4.req, res4.res);
    assert.equal(res4.res.statusCode, 400, "Negative package price must be rejected with HTTP 400");

    // Non-existent course
    const res5 = createMockReqRes({ hourly_rate: 50, package_hours: 10, package_price: 500, duration_months: 2 }, { id: crypto.randomUUID() }, adminUser);
    await updateCourseFeeStructureHandler(res5.req, res5.res);
    assert.equal(res5.res.statusCode, 404, "Non-existent course must return HTTP 404");
  });

  test("Test 5: Server-side pricing enforcement (quoteEnrollment strictly ignores client tampering)", async () => {
    // Course now has hourly_rate: 70, package_price: 1400, package_hours: 24, duration_months: 6
    const updatedCourseRow = {
      id: testCourse.id,
      name: testCourse.name,
      hourly_rate: 70,
      package_price: 1400,
      package_hours: 24,
      duration_months: 6
    };

    // 1. Hourly calculation: 5 hours * $70 = $350
    const quoteHours = quoteEnrollment(updatedCourseRow, "HOURS", 5);
    assert.equal(quoteHours.quoted_amount, 350, "5 hours at $70 must equal $350 strictly calculated on server");
    assert.equal(quoteHours.hours_total, 5);

    // 2. Package calculation: fixed $1400, 24 hours
    const quotePackage = quoteEnrollment(updatedCourseRow, "PACKAGE");
    assert.equal(quotePackage.quoted_amount, 1400, "Package price must equal $1400 strictly calculated on server");
    assert.equal(quotePackage.hours_total, 24, "Package hours must equal 24");
    assert.ok(quotePackage.expires_on, "Package must compute an expiration date");
  });

  test("Test 6: Student purchasing for self: hours are credited strictly to course-specific wallet", async () => {
    // 1. Create order for student purchasing 10 hours of testCourse
    const { order, student, course } = await createOrder({
      studentIdOrCode: testStudentId,
      courseIdOrName: testCourse.id,
      plan: "HOURS",
      quantity: 10,
      provider: "ZELLE",
      status: "PENDING_PAYMENT",
      payerEmail: "student@test.edu",
      by: testStudentId
    });

    assert.equal(order.amount_total, 700, "10 hours at $70/hr must equal $700");
    assert.equal(order.student_id, testStudentId);
    assert.equal(order.course_id, testCourse.id);

    // 2. Fulfill order (simulating bank confirmation or card payment success)
    const fulfillment = await fulfillOrder(order, "admin-system");
    assert.equal(fulfillment.credited, true, "Order must be credited to wallet");
    assert.equal(fulfillment.balance, 10, "10 hours must be in wallet after fulfillment");

    // 3. Verify course-specific wallet balance
    const wallets = await getBalances(testStudentId);
    const courseWallet = wallets.find(w => w.courseId === testCourse.id);

    assert.ok(courseWallet, "Course wallet must exist for this student and course");
    assert.equal(courseWallet.balance, 10, "Course-specific wallet balance must be 10 hours");
  });
});

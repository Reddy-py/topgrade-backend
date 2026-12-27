import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { supabaseAdmin } from "../supabase.js";
import { ScheduleSlotService } from "../services/scheduleSlotService.js";
import { applyTokens } from "../services/tokenService.js";

describe("Automatic Course, Schedule (Private & Group), and Low-Credit (<=2) Email Rules", () => {
  const originalFrom = supabaseAdmin.from.bind(supabaseAdmin);
  const originalRpc = supabaseAdmin.rpc.bind(supabaseAdmin);
  const tables: Record<string, any[]> = {};

  function mockFrom(table: string) {
    if (!tables[table]) tables[table] = [];
    const rows = tables[table]!;

    const makeChain = (filtered: any[]) => {
      const api: any = {
        select: () => makeChain(filtered),
        eq: (col: string, val: any) => makeChain(filtered.filter((r) => r[col] === val)),
        neq: (col: string, val: any) => makeChain(filtered.filter((r) => r[col] !== val)),
        in: (col: string, vals: any[]) => makeChain(filtered.filter((r) => vals.includes(r[col]))),
        or: (expr: string) => {
          const parts = expr.split(",");
          return makeChain(
            filtered.filter((r) =>
              parts.some((p) => {
                const [col, op, raw] = p.split(".");
                if (!col || !op) return false;
                if (op === "eq") return String(r[col] ?? "") === raw;
                if (op === "ilike") return String(r[col] ?? "").toLowerCase() === String(raw ?? "").toLowerCase();
                return false;
              })
            )
          );
        },
        ilike: (col: string, val: string) =>
          makeChain(filtered.filter((r) => String(r[col] ?? "").toLowerCase() === val.toLowerCase())),
        order: () => makeChain(filtered),
        limit: (n: number) => makeChain(filtered.slice(0, n)),
        maybeSingle: async () => ({ data: filtered[0] || null, error: null }),
        single: async () =>
          filtered[0]
            ? { data: filtered[0], error: null }
            : { data: null, error: { message: `Not found in ${table}` } },
        then: (resolve: any) => resolve({ data: filtered, error: null, count: filtered.length }),
        insert: (payload: any) => {
          const items = Array.isArray(payload) ? payload : [payload];
          const inserted = items.map((item) => ({ ...item }));
          rows.push(...inserted);
          const first = inserted[0];
          return {
            select: () => ({
              single: async () => ({ data: first, error: null }),
              maybeSingle: async () => ({ data: first, error: null }),
              then: (resolve: any) => resolve({ data: inserted, error: null })
            }),
            then: (resolve: any) => resolve({ data: inserted, error: null })
          };
        },
        upsert: (payload: any) => {
          const existingIdx = rows.findIndex(
            (r) => r.student_id === payload.student_id && r.course_id === payload.course_id
          );
          if (existingIdx >= 0) Object.assign(rows[existingIdx], payload);
          else rows.push({ ...payload });
          return Promise.resolve({ data: payload, error: null });
        },
        update: (patch: any) => ({
          eq: (col: string, val: any) => {
            const matched = rows.filter((r) => r[col] === val);
            for (const m of matched) Object.assign(m, patch);
            return {
              select: () => ({
                single: async () => ({ data: matched[0] || null, error: null }),
                maybeSingle: async () => ({ data: matched[0] || null, error: null })
              }),
              then: (resolve: any) => resolve({ data: matched, error: null })
            };
          }
        })
      };
      return api;
    };

    return makeChain([...rows]);
  }

  beforeEach(() => {
    process.env.SIMULATE_EMAILS = "true";
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
    process.env.ADMIN_EMAIL = "tglbiz101@gmail.com";

    tables.courses = [
      { id: "crs-math", course_code: "TGC001", name: "Math Tutoring", status: "ACTIVE", hourly_rate: 50 }
    ];
    tables.teachers = [
      { id: "tch-1", teacher_id_code: "TGT001", name: "Ms. Clara", email: "clara@example.org", status: "ACTIVE" }
    ];
    tables.students = [
      { id: "stu-a", student_id_code: "TGST001", name: "Aarav", email: "aarav@example.org", status: "ACTIVE", parent_emails: [] },
      { id: "stu-b", student_id_code: "TGST002", name: "Maya", email: "maya@example.org", status: "ACTIVE", parent_emails: [] },
      { id: "stu-zero", student_id_code: "TGST003", name: "NoCredits", email: "zero@example.org", status: "ACTIVE", parent_emails: [] }
    ];
    tables.token_wallets = [
      { student_id: "stu-a", course_id: "crs-math", balance: 5, total_purchased: 5, total_used: 0 },
      { student_id: "stu-b", course_id: "crs-math", balance: 3, total_purchased: 3, total_used: 0 },
      { student_id: "stu-zero", course_id: "crs-math", balance: 0, total_purchased: 0, total_used: 0 }
    ];
    tables.token_ledger = [];
    tables.schedules = [];
    tables.student_enrollments = [];
    tables.domain_events = [];
    tables.email_log = [];

    (supabaseAdmin as any).from = mockFrom;
    (supabaseAdmin as any).rpc = async () => ({ data: null, error: { message: "use fallback" } });
  });

  afterEach(() => {
    (supabaseAdmin as any).from = originalFrom;
    (supabaseAdmin as any).rpc = originalRpc;
  });

  it("1. Private 1-on-1 schedule created emails teacher + assigned student + admin ONLY", async () => {
    await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-04",
      start_time_cst: "4:00 PM",
      duration_hours: 1,
      session_type: "PRIVATE",
      assigned_student_id: "stu-a",
      assigned_student_name: "Aarav"
    });

    const log = tables.email_log!.find((l) => l.kind === "SCHEDULE_CREATED");
    assert.ok(log, "SCHEDULE_CREATED email log must exist");
    assert.ok(log.recipients.includes("tglbiz101@gmail.com"));
    assert.ok(log.recipients.includes("clara@example.org"));
    assert.ok(log.recipients.includes("aarav@example.org"));
    assert.equal(log.recipients.includes("maya@example.org"), false);
    assert.equal(log.recipients.includes("zero@example.org"), false);
  });

  it("2. Group schedule created emails teacher + admin + ONLY students with credits (> 0) for that course", async () => {
    await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-05",
      start_time_cst: "5:00 PM",
      duration_hours: 1,
      session_type: "GROUP",
      max_capacity: 15
    });

    const log = tables.email_log!.find((l) => l.kind === "SCHEDULE_CREATED");
    assert.ok(log, "SCHEDULE_CREATED email log must exist");
    assert.ok(log.recipients.includes("tglbiz101@gmail.com"));
    assert.ok(log.recipients.includes("clara@example.org"));
    assert.ok(log.recipients.includes("aarav@example.org"));
    assert.ok(log.recipients.includes("maya@example.org"));
    assert.equal(log.recipients.includes("zero@example.org"), false, "Student with 0 credits must NOT be emailed");
  });

  it("3. Student balance dropping to <= 2 credits sends automatic reminder to BOTH student and admin", async () => {
    const res = await applyTokens({
      studentId: "stu-b",
      courseId: "crs-math",
      delta: -1, // 3 -> 2 credits
      reason: "ADJUSTMENT",
      ref: "test-low-credit-1",
      note: "Class consumed"
    });
    assert.equal(res.applied, true);
    assert.equal(res.balance, 2);

    const lowLog = tables.email_log!.find((l) => l.kind === "LOW_HOURS_ALERT" && l.subject_key === "stu-b:crs-math");
    assert.ok(lowLog, "LOW_HOURS_ALERT must be logged when balance hits <= 2");
    assert.ok(lowLog.recipients.includes("maya@example.org"));
    assert.ok(lowLog.recipients.includes("tglbiz101@gmail.com"));
  });
});

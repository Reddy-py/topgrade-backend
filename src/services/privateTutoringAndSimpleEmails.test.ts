import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { supabaseAdmin } from "../supabase.js";
import { ScheduleSlotService } from "./scheduleSlotService.js";
import { sendStudentUpdatedEmail } from "./studentNotices.js";

describe("Private 1-on-1 Tutoring & Simplified Diff-Only Update Emails", () => {
  const originalFrom = supabaseAdmin.from.bind(supabaseAdmin);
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
        }),
        delete: () => ({
          eq: async (col: string, val: any) => {
            tables[table] = rows.filter((r) => r[col] !== val);
            return { error: null };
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
    tables.schedules = [];
    tables.student_enrollments = [];
    tables.domain_events = [];
    tables.email_log = [];
    tables.token_wallets = [];
    tables.token_ledger = [];

    (supabaseAdmin as any).from = mockFrom;
  });

  afterEach(() => {
    (supabaseAdmin as any).from = originalFrom;
  });

  it("1. allows same teacher to teach multiple private 1-on-1 students on Monday at different hours (4pm & 7pm)", async () => {
    const slot1 = await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-04", // Monday
      start_time_cst: "4:00 PM",
      duration_hours: 1,
      session_type: "PRIVATE",
      max_capacity: 15, // must be forced to 1
      assigned_student_id: "stu-a",
      assigned_student_name: "Aarav",
      room: "Room 101"
    });

    const slot2 = await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-04", // Same Monday
      start_time_cst: "7:00 PM",
      duration_hours: 1,
      session_type: "PRIVATE",
      max_capacity: 10, // must be forced to 1
      assigned_student_id: "stu-b",
      assigned_student_name: "Maya",
      room: "Room 101" // same room is fine since non-overlapping!
    });

    assert.equal(slot1.session_type, "PRIVATE");
    assert.equal(slot1.max_capacity, 1);
    assert.equal(slot1.assigned_student_id, "stu-a");

    assert.equal(slot2.session_type, "PRIVATE");
    assert.equal(slot2.max_capacity, 1);
    assert.equal(slot2.assigned_student_id, "stu-b");
  });

  it("2. blocks overlapping teacher slot and overlapping private student slot", async () => {
    await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-04",
      start_time_cst: "4:00 PM",
      duration_hours: 1,
      session_type: "PRIVATE",
      assigned_student_id: "stu-a",
      assigned_student_name: "Aarav",
      room: "Room 101"
    });

    await assert.rejects(
      () =>
        ScheduleSlotService.createSlot({
          course_id: "crs-math",
          course_name: "Math Tutoring",
          teacher_id: "tch-1",
          date_cst: "2027-01-04",
          start_time_cst: "4:30 PM",
          duration_hours: 1,
          session_type: "PRIVATE",
          assigned_student_id: "stu-b",
          room: "Room 102"
        }),
      /Teacher Collision/i
    );

    // Different teacher, different room, SAME student at overlapping time -> Student Collision
    tables.teachers!.push({
      id: "tch-2",
      teacher_id_code: "TGT002",
      name: "Mr. Ravi",
      email: "ravi@example.org",
      status: "ACTIVE"
    });
    await assert.rejects(
      () =>
        ScheduleSlotService.createSlot({
          course_id: "crs-math",
          course_name: "Math Tutoring",
          teacher_id: "tch-2",
          date_cst: "2027-01-04",
          start_time_cst: "4:00 PM",
          duration_hours: 1,
          session_type: "PRIVATE",
          assigned_student_id: "stu-a",
          assigned_student_name: "Aarav",
          room: "Room 102"
        }),
      /Student Collision/i
    );
  });

  it("3. blocks another student from booking a private 1-on-1 slot reserved for someone else", async () => {
    const slot = await ScheduleSlotService.createSlot({
      course_id: "crs-math",
      course_name: "Math Tutoring",
      teacher_id: "tch-1",
      date_cst: "2027-01-04",
      start_time_cst: "4:00 PM",
      duration_hours: 1,
      session_type: "PRIVATE",
      assigned_student_id: "stu-a",
      assigned_student_name: "Aarav",
      room: "Room 101"
    });

    await assert.rejects(
      () => ScheduleSlotService.bookSlot("stu-b", slot.id, { skipApprovalCheck: true }),
      /reserved for Aarav/i
    );
  });

  it("4. sends short diff-only Student Updated email containing only changed field (Name)", async () => {
    const before: any = {
      id: "stu-1",
      studentCode: "TGST001",
      fullName: "Old Name",
      email: "student@example.org",
      parentEmails: ["parent@example.org"],
      grade: "Grade 5"
    };
    const after: any = {
      ...before,
      fullName: "New Name"
    };

    await sendStudentUpdatedEmail(before, after);
    const log = tables.email_log!.find((l) => l.kind === "STUDENT_UPDATED");
    assert.ok(log, "STUDENT_UPDATED log should be written");
    assert.match(log.subject, /Student Updated: New Name/i);
    assert.match(log.subject, /Name/i);
    assert.ok(log.recipients.includes("student@example.org"));
    assert.ok(log.recipients.includes("parent@example.org"));
    assert.ok(log.recipients.includes("tglbiz101@gmail.com"));
  });
});

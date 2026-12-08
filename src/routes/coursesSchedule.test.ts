import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.NODE_ENV = "test";
process.env.SIMULATE_EMAILS = "true";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

function createMockReqRes(body: any, params: any = {}, user: any = { role: "ADMIN", id: "admin-1" }) {
  const req: any = {
    body,
    params,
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

describe("TASK 17 - PART D: Courses Create the Schedule & Collisions (Offline Mock)", () => {
  let supabaseAdmin: any;
  let createCourseHandler: any;
  let editCourseHandler: any;
  let createScheduleSlotHandler: any;
  let ScheduleDataService: any;
  let markAttendance: any;
  let applyTokens: any;
  let getBalances: any;
  let inMemoryCourses: any[];

  let origFrom: any;
  let origRpc: any;

  const testStudentId = crypto.randomUUID();
  const testTeacherId = crypto.randomUUID();

  const tables: Record<string, any[]> = {
    courses: [],
    course_packages: [],
    teachers: [
      {
        id: testTeacherId,
        teacher_id_code: "TGT001",
        name: "Test Faculty",
        email: "faculty.test@example.org",
        status: "Active"
      }
    ],
    teacher_availability: [],
    students: [
      {
        id: testStudentId,
        name: "Test PartD Student",
        email: "partd_student@example.org",
        parent_emails: ["partd_parent@example.org"],
        student_id_code: "TGST901",
        status: "ACTIVE"
      }
    ],
    schedules: [],
    student_enrollments: [],
    token_wallets: [],
    token_ledger: [],
    attendance: [],
    email_log: [],
    domain_events: [],
    institute_settings: [{ id: "default", institute_name: "TopGrade Test" }]
  };

  function makeBuilder(table: string) {
    const state: any = {
      filters: [] as Array<(r: any) => boolean>,
      op: "select",
      payload: null,
      singleMode: false,
      maybeMode: false
    };

    const run = () => {
      const list = tables[table] || [];
      if (state.op === "select") {
        let rows = list.filter(r => state.filters.every((fn: any) => fn(r)));
        if (table === "student_enrollments") {
          rows = rows.map(enr => ({
            ...enr,
            students: (tables.students || []).find(s => s.id === enr.student_id) || null,
            schedules: (tables.schedules || []).find(sc => sc.id === enr.slot_id) || null
          }));
        }
        if (state.singleMode || state.maybeMode) {
          return { data: rows[0] || null, error: null };
        }
        return { data: rows, error: null, count: rows.length };
      }

      if (state.op === "insert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted: any[] = [];
        for (const item of items) {
          // Simulate Postgres btree_gist room/time exclusion constraint for concurrent slot tests
          if (table === "schedules" && item.is_active !== false && item.status !== "cancelled") {
            const roomKey = String(item.room || "").trim().toLowerCase();
            const dayKey = String(item.day_of_week || "").trim().toLowerCase();
            const newStart = new Date(item.start_at).getTime();
            const newEnd = new Date(item.end_at).getTime();
            const dup = list.find(existing =>
              existing.is_active !== false &&
              existing.status !== "cancelled" &&
              String(existing.room || "").trim().toLowerCase() === roomKey &&
              String(existing.day_of_week || "").trim().toLowerCase() === dayKey &&
              Math.max(new Date(existing.start_at).getTime(), newStart) <
                Math.min(new Date(existing.end_at).getTime(), newEnd)
            );
            if (dup) {
              return {
                data: null,
                error: {
                  code: "23P01",
                  message: `Room Collision: ${item.room} is already booked on ${item.day_of_week}`
                }
              };
            }
          }

          const row = {
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            ...item
          };
          list.push(row);
          inserted.push(row);
        }
        return state.singleMode || state.maybeMode
          ? { data: inserted[0], error: null }
          : { data: inserted, error: null };
      }

      if (state.op === "upsert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const upserted: any[] = [];
        for (const item of items) {
          const idx = list.findIndex(r =>
            table === "token_wallets"
              ? r.student_id === item.student_id && r.course_id === item.course_id
              : r.id === item.id
          );
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...item };
            upserted.push(list[idx]);
          } else {
            const row = { id: item.id || crypto.randomUUID(), ...item };
            list.push(row);
            upserted.push(row);
          }
        }
        return { data: upserted[0], error: null };
      }

      if (state.op === "update") {
        const matched = list.filter(r => state.filters.every((fn: any) => fn(r)));
        for (const r of matched) Object.assign(r, state.payload);
        return state.singleMode || state.maybeMode
          ? { data: matched[0] || null, error: null }
          : { data: matched, error: null };
      }

      if (state.op === "delete") {
        tables[table] = list.filter(r => !state.filters.every((fn: any) => fn(r)));
        return { data: [], error: null };
      }
      return { data: null, error: null };
    };

    const builder: any = {
      select(_cols?: string, opts?: any) {
        if (state.op === "insert" || state.op === "update" || state.op === "upsert") return builder;
        state.op = "select";
        if (opts?.head) return builder;
        return builder;
      },
      insert(p: any) { state.op = "insert"; state.payload = p; return builder; },
      upsert(p: any) { state.op = "upsert"; state.payload = p; return builder; },
      update(p: any) { state.op = "update"; state.payload = p; return builder; },
      delete() { state.op = "delete"; return builder; },
      eq(col: string, val: any) { state.filters.push((r: any) => String(r[col] ?? "") === String(val ?? "")); return builder; },
      neq(col: string, val: any) { state.filters.push((r: any) => String(r[col] ?? "") !== String(val ?? "")); return builder; },
      ilike(col: string, val: any) {
        const clean = String(val || "").replace(/%/g, "").toLowerCase();
        state.filters.push((r: any) => String(r[col] || "").toLowerCase().includes(clean));
        return builder;
      },
      in(col: string, vals: any[]) {
        const set = new Set((vals || []).map(v => String(v)));
        state.filters.push((r: any) => set.has(String(r[col])));
        return builder;
      },
      is(col: string, val: any) { state.filters.push((r: any) => r[col] === val); return builder; },
      not(col: string, _op: string, val: any) { state.filters.push((r: any) => r[col] !== val); return builder; },
      like(col: string, pattern: string) {
        const pref = pattern.replace(/%/g, "");
        state.filters.push((r: any) => String(r[col] || "").startsWith(pref));
        return builder;
      },
      or(expr: string) {
        const parts = String(expr || "").split(",");
        state.filters.push((r: any) =>
          parts.some(p => {
            const [col, op, ...rest] = p.split(".");
            const val = rest.join(".");
            if (!col || !op) return true;
            if (op === "eq") return String(r[col] ?? "") === val;
            if (op === "ilike") return String(r[col] ?? "").toLowerCase() === val.toLowerCase();
            return false;
          })
        );
        return builder;
      },
      order() { return builder; },
      limit() { return builder; },
      single() { state.singleMode = true; return Promise.resolve(run()); },
      maybeSingle() { state.maybeMode = true; return Promise.resolve(run()); },
      then(resolve: any, reject: any) { return Promise.resolve(run()).then(resolve, reject); }
    };
    return builder;
  }

  before(async () => {
    ({ supabaseAdmin } = await import("../supabase.js"));
    ({ createCourseHandler, editCourseHandler, inMemoryCourses } = await import("./courses.js"));
    ({ createScheduleSlotHandler } = await import("./schedule.js"));
    ({ ScheduleDataService } = await import("../services/scheduleDataService.js"));
    ({ markAttendance } = await import("../services/attendanceService.js"));
    ({ applyTokens, getBalances } = await import("../services/tokenService.js"));

    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origRpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    inMemoryCourses.length = 0;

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
          eq(c: string, v: any) {
            return Promise.resolve({ data: rows.filter((r: any) => r[c] === v), error: null });
          },
          in(c: string, vs: any[]) {
            return Promise.resolve({ data: rows.filter((r: any) => vs.includes(r[c])), error: null });
          }
        };
      }
      if (!tables[table]) tables[table] = [];
      return makeBuilder(table);
    };

    (supabaseAdmin as any).rpc = async (fn: string) => {
      if (fn === "token_apply") return { data: null, error: { message: "use TS fallback" } };
      return { data: null, error: null };
    };
  });

  after(() => {
    (supabaseAdmin as any).from = origFrom;
    (supabaseAdmin as any).rpc = origRpc;
  });

  test("Test 1: Creating 1-hour course and scheduling Mon, Wed, Fri creates 3 schedule slots with duration_hours: 1", async () => {
    const courseReq = createMockReqRes({
      name: "PartD 1-Hour Test Course",
      category: "Math & Logic",
      class_length: 1,
      max_students: 15,
      hourly_rate: 40,
      package_hours: 20,
      package_price: 700
    });
    await createCourseHandler(courseReq.req, courseReq.res);
    assert.equal(courseReq.res.statusCode, 201);
    const course = courseReq.res.body.data;

    const schedReq = createMockReqRes({
      course_id: course.id,
      course_name: course.name,
      teacher_id: testTeacherId,
      teacher_name: "Test Faculty",
      days_of_week: ["Monday", "Wednesday", "Friday"],
      start_time: "09:00 AM",
      end_time: "10:00 AM",
      room: "Room 101-A",
      location: "Main Campus",
      max_capacity: 15
    });
    await createScheduleSlotHandler(schedReq.req, schedReq.res);
    assert.equal(schedReq.res.statusCode, 201, `Expected 201, got ${schedReq.res.statusCode}: ${JSON.stringify(schedReq.res.body)}`);

    const slots = schedReq.res.body?.allCreated || [];
    assert.equal(slots.length, 3, "Must create exactly 3 slots for Mon, Wed, Fri");

    for (const slot of slots) {
      assert.equal(slot.duration_hours, 1, "Slot duration_hours must be 1");
      assert.ok(slot.time_slot.includes("09:00 AM - 10:00 AM") || slot.end_time === "10:00 AM");
      assert.ok(["Monday", "Wednesday", "Friday"].includes(slot.day_of_week));
    }
  });

  test("Test 2: Creating 2-hour course and scheduling Tue, Thu creates 2 schedule slots with duration_hours: 2", async () => {
    const courseReq = createMockReqRes({
      name: "PartD 2-Hour Test Course",
      category: "STEM & Technology",
      class_length: 2,
      max_students: 20,
      hourly_rate: 60,
      package_hours: 40,
      package_price: 2000
    });
    await createCourseHandler(courseReq.req, courseReq.res);
    assert.equal(courseReq.res.statusCode, 201);
    const course = courseReq.res.body.data;

    const schedReq = createMockReqRes({
      course_id: course.id,
      course_name: course.name,
      teacher_id: testTeacherId,
      teacher_name: "Test Faculty",
      days_of_week: ["Tuesday", "Thursday"],
      start_time: "02:00 PM",
      end_time: "04:00 PM",
      room: "Lab 201-B",
      location: "STEM Center",
      max_capacity: 20
    });
    await createScheduleSlotHandler(schedReq.req, schedReq.res);
    assert.equal(schedReq.res.statusCode, 201, `Expected 201, got ${schedReq.res.statusCode}: ${JSON.stringify(schedReq.res.body)}`);

    const slots = schedReq.res.body?.allCreated || [];
    assert.equal(slots.length, 2, "Must create exactly 2 slots for Tue, Thu");

    for (const slot of slots) {
      assert.equal(slot.duration_hours, 2, "Slot duration_hours must be 2");
      assert.ok(slot.time_slot.includes("2:00 PM - 4:00 PM") || slot.end_time === "4:00 PM");
      assert.ok(["Tuesday", "Thursday"].includes(slot.day_of_week));
    }
  });

  test("Test 3: Scheduling a slot that collides with an existing room aborts atomically with HTTP 409", async () => {
    const baseCourseReq = createMockReqRes({ name: "Baseline Room Course", category: "Science" });
    await createCourseHandler(baseCourseReq.req, baseCourseReq.res);
    assert.equal(baseCourseReq.res.statusCode, 201);

    const baseSchedReq = createMockReqRes({
      course_id: baseCourseReq.res.body.data.id,
      course_name: baseCourseReq.res.body.data.name,
      open_for_teachers: true,
      days_of_week: ["Monday"],
      start_time: "11:00 AM",
      end_time: "12:00 PM",
      room: "Room Collision-999",
      location: "Main Campus"
    });
    await createScheduleSlotHandler(baseSchedReq.req, baseSchedReq.res);
    assert.equal(baseSchedReq.res.statusCode, 201);

    const beforeCount = (tables.schedules || []).length;

    const collideCourseReq = createMockReqRes({ name: "Colliding Schedule Course", category: "Science" });
    await createCourseHandler(collideCourseReq.req, collideCourseReq.res);
    assert.equal(collideCourseReq.res.statusCode, 201);

    const collideSchedReq = createMockReqRes({
      course_id: collideCourseReq.res.body.data.id,
      course_name: collideCourseReq.res.body.data.name,
      open_for_teachers: true,
      days_of_week: ["Monday", "Wednesday"],
      start_time: "11:30 AM",
      end_time: "12:30 PM",
      room: "Room Collision-999",
      location: "Main Campus"
    });
    await createScheduleSlotHandler(collideSchedReq.req, collideSchedReq.res);

    assert.equal(collideSchedReq.res.statusCode, 409, `Must reject collision with 409, got ${collideSchedReq.res.statusCode}`);
    assert.equal(collideSchedReq.res.body?.success, false);
    assert.ok(collideSchedReq.res.body?.message?.includes("Collision"));
    assert.equal((tables.schedules || []).length, beforeCount, "Batch creation must abort atomically with 0 extra slots");
  });

  test("Test 4: Marking attendance (Present or Absent) deducts 0 hours; tokens remain unchanged", async () => {
    const cMock = createMockReqRes({
      name: "Attendance 2-Hour Test Course",
      category: "STEM & Technology",
      class_length: 2,
      grade_levels: ["All Grades"]
    });
    await createCourseHandler(cMock.req, cMock.res);
    assert.equal(cMock.res.statusCode, 201);
    const course = cMock.res.body.data;

    const initialCredit = await applyTokens({
      studentId: testStudentId,
      courseId: course.id,
      delta: 10,
      reason: "PURCHASE",
      ref: `seed-hours-${Date.now()}`
    });
    assert.equal(initialCredit.balance, 10, "Initial wallet balance should be 10");

    const markRes1 = await markAttendance({
      studentIdOrCode: testStudentId,
      status: "PRESENT",
      scanMethod: "MANUAL_MARKING",
      courseId: course.id,
      courseName: course.name,
      date: "2026-10-26",
      hours: 2,
      remarks: "Present for 2-hour session"
    });

    assert.equal(markRes1.token.remaining, 10, "Balance must remain 10 (no token deduction on attendance)");

    await markAttendance({
      studentIdOrCode: testStudentId,
      status: "ABSENT",
      scanMethod: "MANUAL_MARKING",
      courseId: course.id,
      courseName: course.name,
      date: "2026-10-27",
      hours: 2,
      remarks: "Absent from class"
    });

    const balances = await getBalances(testStudentId);
    const courseBal = balances.find((b: any) => b.courseId === course.id);
    assert.equal(courseBal?.balance, 10, "Balance must remain 10 (0 hours deducted on attendance)");
  });

  test("Test 5: Changing class_length on a course with enrolled students is rejected with HTTP 400", async () => {
    const cMock = createMockReqRes({
      name: "Locked Class Length Course",
      category: "Language",
      class_length: 1
    });
    await createCourseHandler(cMock.req, cMock.res);
    assert.equal(cMock.res.statusCode, 201);
    const courseId = cMock.res.body.data.id;

    const sMock = createMockReqRes({
      course_id: courseId,
      course_name: cMock.res.body.data.name,
      open_for_teachers: true,
      days_of_week: ["Friday"],
      start_time: "03:00 PM",
      end_time: "04:00 PM",
      room: "Room Lock-101",
      location: "Language Center"
    });
    await createScheduleSlotHandler(sMock.req, sMock.res);
    assert.equal(sMock.res.statusCode, 201);
    const slotId = sMock.res.body.data.id;

    // Seed tokens before booking student into slot
    await applyTokens({
      studentId: testStudentId,
      courseId,
      delta: 5,
      reason: "PURCHASE",
      ref: `lock-seed-${Date.now()}`
    });

    // Enroll student into the slot
    await ScheduleDataService.enrollStudentInSchedule({
      schedule_id: slotId,
      student_id: testStudentId,
      student_name: "Test PartD Student"
    });

    const uMock = createMockReqRes({ class_length: 2, name: "Locked Class Length Course" }, { id: courseId });
    await editCourseHandler(uMock.req, uMock.res);

    assert.equal(uMock.res.statusCode, 400, `Expected HTTP 400 for locked class length, got ${uMock.res.statusCode}`);
    assert.equal(uMock.res.body?.success, false);
    assert.ok(uMock.res.body?.message?.includes("cannot be changed once students are enrolled"));
  });

  test("Test 6: Race-safe concurrent slot creation rejects overlapping room booking with HTTP 409", async () => {
    const sharedRoom = `Room Race-${Date.now()}`;
    const cMock = createMockReqRes({ name: "Race Course", category: "Math" });
    await createCourseHandler(cMock.req, cMock.res);
    assert.equal(cMock.res.statusCode, 201);
    const course = cMock.res.body.data;

    const reqA = createMockReqRes({
      course_id: course.id,
      course_name: course.name,
      open_for_teachers: true,
      days_of_week: ["Saturday"],
      start_time: "10:00 AM",
      end_time: "11:00 AM",
      room: sharedRoom,
      location: "Main Building"
    });
    const reqB = createMockReqRes({
      course_id: course.id,
      course_name: course.name,
      open_for_teachers: true,
      days_of_week: ["Saturday"],
      start_time: "10:00 AM",
      end_time: "11:00 AM",
      room: sharedRoom,
      location: "Main Building"
    });

    await Promise.all([
      createScheduleSlotHandler(reqA.req, reqA.res),
      createScheduleSlotHandler(reqB.req, reqB.res)
    ]);

    const statuses = [reqA.res.statusCode, reqB.res.statusCode];
    assert.ok(statuses.includes(201), `At least one request must succeed (201), got: ${statuses.join(", ")}`);
    assert.ok(statuses.includes(409), `The conflicting request must be rejected with 409 collision, got: ${statuses.join(", ")}`);
  });
});

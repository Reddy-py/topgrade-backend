import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { supabaseAdmin } from "../supabase.js";
import { getPrimaryAdminEmail, getSmtpSenderEmail, isNonDeliverableAdminAlias } from "../config/adminConfig.js";
import { courseMatchesStudentGrade } from "../utils/courseEligibility.js";
import { statsFor } from "./attendanceRepo.js";
import { markAttendance } from "./attendanceService.js";
import {
  computeStudentProfileCompleteness,
  getStudentsService,
  inMemoryStudentStore,
  resolveStudent,
  toggleStudentStatusService,
  updateStudentService
} from "./studentService.js";
import { updateTeacherHandler, deleteTeacherHandler, createTeacherHandler } from "../routes/teachers.js";
import {
  createFreeCourseRegistrationRequest,
  decideCourseRegistrationRequest,
  verifyCourseActionToken,
  inMemoryCourseRegistrations
} from "./courseRegistrationService.js";
import { dispatchMultiChannelNotification, sendCompletedClassAttendanceReportEmail, sendDailyAttendanceRollCallEmail } from "./notificationService.js";
import { sendScheduleRegistrationConfirmationEmail, broadcastAnnouncement } from "./eventEmailService.js";
import { sendStudentUpdatedEmail } from "./studentNotices.js";
import { ScheduleSlotService } from "./scheduleSlotService.js";
import { TimedEmailScheduler } from "./timedEmailScheduler.js";
import { getCoursesHandler } from "../routes/courses.js";
import { allocateScheduleHandler, enrollStudentsHandler } from "../routes/schedule.js";
import { markAttendanceHandler, markBatchAttendanceHandler, createAttendanceSessionHandler } from "../routes/attendance.js";
import { payFeeHandler } from "../routes/fees.js";

function makeReqRes(query: Record<string, any> = {}, body: Record<string, any> = {}, user?: any) {
  let statusCode = 200;
  let jsonBody: any = null;
  const req: any = { query, body, params: {}, user, headers: {}, protocol: "https", get: () => "api.topgrade.test" };
  const res: any = {
    status(c: number) { statusCode = c; return this; },
    json(b: any) { jsonBody = b; return this; },
    send(b: any) { jsonBody = b; return this; },
  };
  return { req, res, getStatus: () => statusCode, getBody: () => jsonBody };
}

describe("CRM Core Interlinked Business Rules E2E", () => {
  const origFrom = (supabaseAdmin as any).from;
  const origRpc = (supabaseAdmin as any).rpc;
  const origSim = process.env.SIMULATE_EMAILS;
  const origSafeTest = process.env.EMAIL_SAFE_TEST_RECIPIENT;

  const tables: Record<string, any[]> = {
    courses: [],
    students: [],
    teachers: [],
    schedules: [],
    student_enrollments: [],
    course_enrollment_requests: [],
    token_wallets: [],
    token_ledger: [],
    attendance: [],
    email_log: [],
    email_templates: [],
    email_unsubscribes: [],
    announcements: [],
    announcement_recipients: [],
    profiles: [],
  };

  const makeBuilder = (table: string) => {
    const state: {
      filters: Array<{ op: string; col: string; val: any }>;
      orderCol?: string;
      orderAsc?: boolean;
      limitN?: number;
      mode: "select" | "insert" | "update" | "upsert" | "delete";
      payload?: any;
      singleMode?: "single" | "maybeSingle" | null;
    } = { filters: [], mode: "select", singleMode: null };

    const applyFilters = (rows: any[]) =>
      rows.filter((r) =>
        state.filters.every((f) => {
          const val = r[f.col];
          if (f.op === "eq") return val === f.val;
          if (f.op === "neq") return val !== f.val;
          if (f.op === "in") return Array.isArray(f.val) && f.val.includes(val);
          if (f.op === "gte") return String(val || "") >= String(f.val || "");
          if (f.op === "lte") return String(val || "") <= String(f.val || "");
          if (f.op === "ilike") return String(val || "").toLowerCase().includes(String(f.val || "").replace(/%/g, "").toLowerCase());
          return true;
        })
      );

    const exec = async () => {
      const list = (tables[table] = tables[table] || []);
      if (state.mode === "insert") {
        const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).map((row) => ({
          id: row.id || `${table}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          created_at: row.created_at || new Date().toISOString(),
          ...row,
        }));
        list.push(...items);
        if (state.singleMode) return { data: items[0] || null, error: null };
        return { data: items, error: null };
      }
      if (state.mode === "upsert") {
        const rows = Array.isArray(state.payload) ? state.payload : [state.payload];
        const upserted: any[] = [];
        for (const r of rows) {
          const idx = list.findIndex(
            (ex) => (r.id && ex.id === r.id) || (table === "token_wallets" && ex.student_id === r.student_id && ex.course_id === r.course_id)
          );
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...r };
            upserted.push(list[idx]);
          } else {
            const created = { id: r.id || `${table}-${Date.now()}`, ...r };
            list.push(created);
            upserted.push(created);
          }
        }
        if (state.singleMode) return { data: upserted[0] || null, error: null };
        return { data: upserted, error: null };
      }
      if (state.mode === "update") {
        const matched = applyFilters(list);
        for (const m of matched) Object.assign(m, state.payload);
        if (state.singleMode) return { data: matched[0] || null, error: null };
        return { data: matched, error: null };
      }
      if (state.mode === "delete") {
        const matched = new Set(applyFilters(list));
        tables[table] = list.filter((r) => !matched.has(r));
        return { data: Array.from(matched), error: null };
      }

      let res = [...applyFilters(list)];
      if (state.orderCol) {
        const col = state.orderCol;
        const asc = state.orderAsc !== false;
        res.sort((a, b) => (a[col] > b[col] ? (asc ? 1 : -1) : a[col] < b[col] ? (asc ? -1 : 1) : 0));
      }
      if (typeof state.limitN === "number") res = res.slice(0, state.limitN);
      if (state.singleMode === "single") {
        if (!res[0]) return { data: null, error: { message: "Not found" } };
        return { data: res[0], error: null };
      }
      if (state.singleMode === "maybeSingle") {
        return { data: res[0] || null, error: null };
      }
      return { data: res, error: null, count: res.length };
    };

    const builder: any = {
      select() { return builder; },
      insert(p: any) { state.mode = "insert"; state.payload = p; return builder; },
      upsert(p: any) { state.mode = "upsert"; state.payload = p; return builder; },
      update(p: any) { state.mode = "update"; state.payload = p; return builder; },
      delete() { state.mode = "delete"; return builder; },
      eq(col: string, val: any) { state.filters.push({ op: "eq", col, val }); return builder; },
      neq(col: string, val: any) { state.filters.push({ op: "neq", col, val }); return builder; },
      in(col: string, val: any[]) { state.filters.push({ op: "in", col, val }); return builder; },
      gte(col: string, val: any) { state.filters.push({ op: "gte", col, val }); return builder; },
      lte(col: string, val: any) { state.filters.push({ op: "lte", col, val }); return builder; },
      ilike(col: string, val: any) { state.filters.push({ op: "ilike", col, val }); return builder; },
      or() { return builder; },
      order(col: string, opts?: { ascending?: boolean }) { state.orderCol = col; state.orderAsc = opts?.ascending !== false; return builder; },
      limit(n: number) { state.limitN = n; return builder; },
      single() { state.singleMode = "single"; return exec(); },
      maybeSingle() { state.singleMode = "maybeSingle"; return exec(); },
      then(resolve: any, reject: any) { return exec().then(resolve, reject); },
    };
    return builder;
  };

  before(() => {
    process.env.SIMULATE_EMAILS = "true";
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
    process.env.ADMIN_EMAIL = "tglbiz101@gmail.com";

    (supabaseAdmin as any).from = (table: string) => makeBuilder(table);
    (supabaseAdmin as any).rpc = async () => ({ data: null, error: { message: "use TS fallback" } });

    const student6Id = "11111111-1111-4111-8111-111111111116";
    const studentNoEmailId = "22222222-2222-4222-8222-222222222226";

    tables.students = [
      {
        id: student6Id,
        student_id_code: "TGST001",
        name: "Rohan Sharma",
        email: "rohan.stu@example.org",
        parent_emails: ["parent.sharma@example.org"],
        grade: "Grade 6",
        school: "Oakridge School",
        dob: "2014-05-10",
        phone: "+1 555-201-9988",
        address: "100 Main St, Plano TX",
        status: "Active",
      },
      {
        id: studentNoEmailId,
        student_id_code: "TGST002",
        name: "Maya",
        email: "",
        parent_emails: [],
        grade: "Grade 6",
        status: "Active",
      }
    ];

    inMemoryStudentStore.length = 0;
    inMemoryStudentStore.push(
      {
        id: student6Id,
        studentCode: "TGST001",
        firstName: "Rohan",
        lastName: "Sharma",
        fullName: "Rohan Sharma",
        email: "rohan.stu@example.org",
        parentEmails: ["parent.sharma@example.org"],
        grade: "Grade 6",
        school: "Oakridge School",
        dob: "2014-05-10",
        primaryMobile: "+1 555-201-9988",
        residentialAddress: "100 Main St, Plano TX",
        status: "ACTIVE",
      },
      {
        id: studentNoEmailId,
        studentCode: "TGST002",
        firstName: "Maya",
        lastName: "",
        fullName: "Maya",
        email: "",
        parentEmails: [],
        grade: "Grade 6",
        school: "",
        dob: "",
        primaryMobile: "",
        status: "ACTIVE",
      }
    );

    tables.teachers = [
      { id: "tch-1", teacher_id_code: "TGTCH001", name: "Anita Rao", email: "anita.teacher@example.org", status: "Active" },
      { id: "tch-noemail", teacher_id_code: "TGTCH002", name: "Bob NoEmail", email: "", status: "Active" },
    ];

    tables.courses = [
      { id: "crs-g6", course_code: "TGC001", name: "Middle School Robotics", grade_levels: ["Grade 6"], status: "Active", required_teacher_skills: "Robotics" },
      { id: "crs-g9", course_code: "TGC002", name: "AP Physics", grade_levels: ["Grade 9", "Grade 10"], status: "Active", required_teacher_skills: "Science" },
      { id: "crs-all", course_code: "TGC003", name: "Study Skills Workshop", grade_levels: ["All Grades"], status: "Active", required_teacher_skills: "Other" },
      { id: "crs-unassigned", course_code: "TGC004", name: "Legacy Unassigned Course", status: "Active", required_teacher_skills: "Other" },
    ];

    tables.schedules = [
      {
        id: "slot-g6-open",
        course_id: "crs-g6",
        course_name: "Middle School Robotics",
        teacher_id: "tch-1",
        teacher_name: "Anita Rao",
        teacher_email: "anita.teacher@example.org",
        day_of_week: "Tuesday",
        start_time: "04:00 PM",
        end_time: "06:00 PM",
        time_slot: "04:00 PM - 06:00 PM",
        duration_hours: 2,
        max_students: 2,
        is_active: true,
        status: "open",
        notes: "Room 201",
      },
      {
        id: "slot-g6-full",
        course_id: "crs-g6",
        course_name: "Middle School Robotics",
        teacher_id: "tch-1",
        teacher_name: "Anita Rao",
        day_of_week: "Thursday",
        start_time: "04:00 PM",
        end_time: "05:00 PM",
        time_slot: "04:00 PM - 05:00 PM",
        duration_hours: 1,
        max_students: 1,
        is_active: true,
        status: "open",
        notes: "Room 202",
      },
    ];

    // Pre-fill slot-g6-full with student2 so it has 0 free seats
    tables.student_enrollments = [
      { id: "enr-existing-full", slot_id: "slot-g6-full", student_id: studentNoEmailId, course_id: "crs-g6", hours_total: 1, status: "ACTIVE" }
    ];
  });

  after(() => {
    (supabaseAdmin as any).from = origFrom;
    (supabaseAdmin as any).rpc = origRpc;
    process.env.SIMULATE_EMAILS = origSim;
    if (origSafeTest === undefined) delete process.env.EMAIL_SAFE_TEST_RECIPIENT;
    else process.env.EMAIL_SAFE_TEST_RECIPIENT = origSafeTest;
    inMemoryCourseRegistrations.length = 0;
  });

  it("1. Standardizes single admin/SMTP email on tglbiz101@gmail.com and blocks admin@topgrade.edu", async () => {
    assert.equal(getPrimaryAdminEmail(), "tglbiz101@gmail.com");
    assert.equal(getSmtpSenderEmail(), "tglbiz101@gmail.com");
    assert.equal(isNonDeliverableAdminAlias("admin@topgrade.edu"), true);

    const dispatchRes = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_INQUIRY",
      recipients: [
        { role: "ADMIN", email: "admin@topgrade.edu", name: "Login Only" },
        { role: "STUDENT", email: "", name: "No Email Student" },
        { role: "ADMIN", email: "tglbiz101@gmail.com", name: "Primary Admin" }
      ],
      subject: "Admin Sanity Check",
      message: "Hello"
    });

    assert.equal(dispatchRes.simulated, 1);
    assert.equal(dispatchRes.skippedRecipients?.length, 2);
  });

  it("2. Filters courses by student grade server-side and detects unassigned courses", async () => {
    assert.equal(courseMatchesStudentGrade({ grade_levels: ["Grade 6"] }, "6"), true);
    assert.equal(courseMatchesStudentGrade({ grade_levels: ["Middle School"] }, "Grade 6"), true);
    assert.equal(courseMatchesStudentGrade({ grade_levels: ["Grade 9", "Grade 10"] }, "Grade 6"), false);
    assert.equal(courseMatchesStudentGrade({}, "Grade 6"), false);

    const { req, res, getStatus, getBody } = makeReqRes(
      {},
      {},
      { id: "11111111-1111-4111-8111-111111111116", role: "STUDENT", email: "rohan.stu@example.org", studentId: "11111111-1111-4111-8111-111111111116" }
    );
    await getCoursesHandler(req, res);
    assert.equal(getStatus(), 200);
    const names = getBody().data.map((c: any) => c.name);
    assert.ok(names.includes("Middle School Robotics"));
    assert.ok(names.includes("Study Skills Workshop"));
    assert.equal(names.includes("AP Physics"), false);
    assert.equal(names.includes("Legacy Unassigned Course"), false);
  });

  it("3. Handles Free Course Registration -> Duplicate Pending Rejection -> Admin Reject -> Re-request -> Admin Accept + Email #4 & #5", async () => {
    const stuId = "11111111-1111-4111-8111-111111111116";

    // Free request (no tokens required)
    const req1 = await createFreeCourseRegistrationRequest({
      studentId: stuId,
      courseId: "crs-g6",
      callerRole: "STUDENT",
      actionBaseUrl: "https://api.topgrade.test"
    });
    assert.equal(req1.ok, true);
    assert.equal(req1.statusCode, 201);
    assert.equal(req1.request?.requested_hours, 0);

    // Email #4 went ONLY to tglbiz101@gmail.com
    const reqEmailLog = tables.email_log!.find((l) => l.kind === "COURSE_REGISTRATION_REQUESTED");
    assert.ok(reqEmailLog);
    assert.deepEqual(reqEmailLog.recipients, ["tglbiz101@gmail.com"]);

    // Verify signed HMAC token from URL format
    const acceptUrl = String(reqEmailLog.body_preview || "");
    assert.ok(acceptUrl.length > 0);
    const expMatch = req1.request?.id;
    assert.ok(expMatch);
    assert.equal(verifyCourseActionToken("wrong-id", "ACCEPT", Date.now() + 10000, "bad"), false);

    // Duplicate PENDING blocked
    const dupReq = await createFreeCourseRegistrationRequest({
      studentId: stuId,
      courseId: "crs-g6",
      callerRole: "STUDENT"
    });
    assert.equal(dupReq.ok, false);
    assert.equal(dupReq.statusCode, 409);

    // Admin rejects
    const rejRes = await decideCourseRegistrationRequest({
      requestId: req1.request!.id,
      decision: "REJECTED",
      reviewedBy: "tglbiz101@gmail.com",
      reason: "Try next term"
    });
    assert.equal(rejRes.ok, true);

    // Student cannot immediately re-request within 24h after rejection -> HTTP 429 cooldown
    const tooSoonReq = await createFreeCourseRegistrationRequest({
      studentId: stuId,
      courseId: "crs-g6",
      callerRole: "STUDENT"
    });
    assert.equal(tooSoonReq.ok, false);
    assert.equal(tooSoonReq.statusCode, 429);
    assert.ok((tooSoonReq.retryAfterSeconds || 0) > 0);

    // Once 24 hours have passed, student CAN re-request cleanly
    const after24h = new Date(Date.now() + 24 * 60 * 60 * 1000 + 60_000);
    const req2 = await createFreeCourseRegistrationRequest({
      studentId: stuId,
      courseId: "crs-g6",
      callerRole: "STUDENT",
      nowOverride: after24h
    });
    assert.equal(req2.ok, true);
    assert.equal(req2.statusCode, 201);

    // Admin accepts
    const accRes = await decideCourseRegistrationRequest({
      requestId: req2.request!.id,
      decision: "ACCEPTED",
      reviewedBy: "tglbiz101@gmail.com"
    });
    assert.equal(accRes.ok, true);

    // Email #5 sent to Student + Parent ONLY (not admin)
    const decisionLogs = tables.email_log!.filter((l) => l.kind === "COURSE_REGISTRATION_DECIDED");
    assert.equal(decisionLogs.length, 2);
    assert.deepEqual(decisionLogs[1].recipients, ["rohan.stu@example.org", "parent.sharma@example.org"]);
  });

  it("4. Deducts exact duration tokens at Schedule Booking, fires Email #6, refunds ALWAYS on unregister/cancel, and marks Attendance with 0 token deduction", async () => {
    const stuId = "11111111-1111-4111-8111-111111111116";
    // Credit 3 tokens
    tables.token_wallets!.push({ student_id: stuId, course_id: "crs-g6", balance: 3 });

    // Book 2-hour slot -> deducts 2 tokens (3 -> 1)
    const booking = await ScheduleSlotService.bookSlot(stuId, "slot-g6-open");
    assert.equal(booking.tokensDeducted, 2);
    assert.equal(booking.balance, 1);

    // Fire Email #6 -> Teacher + Parent + Student + Admin
    await sendScheduleRegistrationConfirmationEmail({
      enrollmentId: booking.bookingId,
      courseName: "Middle School Robotics",
      dayOfWeek: "Tuesday",
      timeSlot: "04:00 PM - 06:00 PM",
      room: "Room 201",
      teacherName: "Anita Rao",
      teacherEmail: "anita.teacher@example.org",
      studentName: "Rohan Sharma",
      studentEmail: "rohan.stu@example.org",
      parentEmails: ["parent.sharma@example.org"],
      durationHours: 2,
      remainingBalance: booking.balance
    });
    const schedLog = tables.email_log!.find((l) => l.kind === "SCHEDULE_REGISTRATION");
    assert.ok(schedLog);
    assert.equal(schedLog.recipients.includes("anita.teacher@example.org"), true);
    assert.equal(schedLog.recipients.includes("parent.sharma@example.org"), true);
    assert.equal(schedLog.recipients.includes("rohan.stu@example.org"), true);
    assert.equal(schedLog.recipients.includes("tglbiz101@gmail.com"), true);

    // Marking attendance (Present + Absent) deducts 0 tokens!
    const attPresent = await markAttendance({
      studentIdOrCode: stuId,
      status: "PRESENT",
      courseId: "crs-g6",
      courseName: "Middle School Robotics",
      scheduleId: "slot-g6-open",
      date: "2026-12-08",
      hours: 2,
      scanMethod: "TEACHER_ROLLCALL",
      markedByName: "Anita Rao"
    });
    assert.equal(attPresent.token.remaining, 1);

    // Student unregisters (even immediately / < 24h) -> ALWAYS refunds 2 reserved tokens (1 -> 3)!
    const cancelRes = await ScheduleSlotService.cancelBooking(booking.bookingId, stuId, "Changed schedule", false);
    assert.equal(cancelRes.tokensReleased, 2);
    const walletAfterUnreg = tables.token_wallets!.find((w) => w.student_id === stuId && w.course_id === "crs-g6");
    assert.equal(walletAfterUnreg.balance, 3);

    // Re-book and Admin cancels whole slot -> full refund to all active students!
    const rebook = await ScheduleSlotService.bookSlot(stuId, "slot-g6-open");
    assert.equal(rebook.balance, 1);
    const adminCancel = await ScheduleSlotService.cancelSlot("slot-g6-open", "admin", "Teacher unavailable");
    assert.equal(adminCancel.tokensReleased, 2);
    assert.equal(walletAfterUnreg.balance, 3);
  });

  it("5. Computes strict per-course attendance % (Email #8), skips live admin report (Teacher only), and summarizes Present+Absent in Daily Admin Digest", async () => {
    const stuId = "11111111-1111-4111-8111-111111111116";
    // Already has 1 PRESENT in crs-g6; add 1 PRESENT & 1 ABSENT in crs-all (50% in crs-all, 100% in crs-g6!)
    await markAttendance({
      studentIdOrCode: stuId,
      status: "PRESENT",
      courseId: "crs-all",
      courseName: "Study Skills Workshop",
      date: "2026-12-07",
      scanMethod: "MANUAL_MARKING"
    });
    await markAttendance({
      studentIdOrCode: stuId,
      status: "ABSENT",
      courseId: "crs-all",
      courseName: "Study Skills Workshop",
      date: "2026-12-08",
      scanMethod: "MANUAL_MARKING"
    });

    const g6Stats = await statsFor(stuId, { courseId: "crs-g6", courseName: "Middle School Robotics" });
    const allSkillsStats = await statsFor(stuId, { courseId: "crs-all", courseName: "Study Skills Workshop" });
    assert.equal(g6Stats.attendancePercentage, 100);
    assert.equal(allSkillsStats.attendancePercentage, 50);

    // Completed class attendance report emails Teacher ONLY (no live Admin)
    await sendCompletedClassAttendanceReportEmail({
      courseName: "Study Skills Workshop",
      date: "2026-12-08",
      timeSlot: "03:00 PM - 04:00 PM",
      teacherName: "Anita Rao",
      teacherEmail: "anita.teacher@example.org",
      scheduleId: "slot-skills",
      entries: [
        { studentName: "Rohan Sharma", status: "ABSENT" }
      ]
    });
    const classReports = tables.email_log!.filter((l) => l.kind === "ATTENDANCE_CLASS_REPORT");
    assert.equal(classReports.length, 1);
    assert.deepEqual(classReports[0].recipients, ["anita.teacher@example.org"]);

    // Daily Admin Digest rolls up ALL Present + Absent marks to tglbiz101@gmail.com
    const digestOk = await TimedEmailScheduler.processAdminDailyDigest("2026-12-08", 8, true);
    assert.equal(digestOk, true);
    const digestLog = tables.email_log!.find((l) => l.kind === "ADMIN_DAILY_DIGEST");
    assert.ok(digestLog);
    assert.deepEqual(digestLog.recipients, ["tglbiz101@gmail.com"]);
  });

  it("6. Handles Student Edit (skipping missing emails safely), Custom List Announcements & Incomplete Student Profile Flagging", async () => {
    // Maya (studentNoEmailId) has no email, no parent email -> sendStudentUpdatedEmail skips student/parent cleanly & still notifies Admin!
    const mayaBefore = {
      id: "22222222-2222-4222-8222-222222222226",
      fullName: "Maya",
      studentCode: "TGST002",
      dob: "",
      school: "",
      grade: "Grade 5",
      status: "ACTIVE",
      email: "",
      parentEmails: []
    };
    const mayaAfter = { ...mayaBefore, grade: "Grade 6" };
    await sendStudentUpdatedEmail(mayaBefore, mayaAfter);
    const stuUpdLog = tables.email_log!.find((l) => l.kind === "STUDENT_UPDATED");
    assert.ok(stuUpdLog);
    assert.deepEqual(stuUpdLog.recipients, ["tglbiz101@gmail.com"]);
    assert.ok(Array.isArray(stuUpdLog.metadata?.skippedRecipients));
    assert.ok(stuUpdLog.metadata.skippedRecipients.length >= 2);

    // Attendance rollcall on student missing all emails skips silently & logs skipped status without throwing
    const rollSkipped = await sendDailyAttendanceRollCallEmail({
      studentName: "Maya",
      courseName: "Middle School Robotics",
      date: "2026-12-08",
      status: "ABSENT",
      studentEmail: "",
      parentEmails: [],
      attendancePercentage: 0
    });
    assert.equal(rollSkipped, false);
    const attSkippedLog = tables.email_log!.find((l) => l.kind === "ATTENDANCE_DAILY" && l.status === "skipped");
    assert.ok(attSkippedLog);

    // Custom List Announcement (e.g. Holiday tomorrow)
    const annRes = await broadcastAnnouncement({
      title: "Holiday Tomorrow",
      body: "No classes tomorrow.",
      audience: "CUSTOM_LIST",
      senderAdminEmail: "tglbiz101@gmail.com",
      recipients: [
        { email: "rohan.stu@example.org", name: "Rohan" },
        { email: "anita.teacher@example.org", name: "Anita" }
      ]
    });
    assert.equal(annRes.sentCount, 2);

    // Incomplete Profile Detection
    const rohanRecord = inMemoryStudentStore.find((s) => s.studentCode === "TGST001")!;
    const completeProfile = computeStudentProfileCompleteness(rohanRecord);
    assert.deepEqual(completeProfile.missingFields, []);
    assert.equal(completeProfile.profileIncomplete, false);

    const mayaIncompleteRecord = inMemoryStudentStore.find((s) => s.studentCode === "TGST002")!;
    const incompleteProfile = computeStudentProfileCompleteness(mayaIncompleteRecord);
    assert.equal(incompleteProfile.profileIncomplete, true);
    assert.ok(incompleteProfile.missingFields.includes("Last Name"));
    assert.ok(incompleteProfile.missingFields.includes("Student Email"));
    assert.ok(incompleteProfile.missingFields.includes("Parent Email"));
    assert.ok(incompleteProfile.missingFields.includes("Date of Birth"));
  });

  it("7. Per-session recurring billing: bills S1 at booking, S2 & S3 ~24h before each session, never bills attendance, refunds ONLY unconsumed sessions on cancel, and pauses on insufficient balance", async () => {
    const stuId = "11111111-1111-4111-8111-111111111116";
    // Reset student's wallet for crs-all cleanly to 5 tokens
    tables.token_wallets = (tables.token_wallets || []).filter(
      (w) => !(w.student_id === stuId && w.course_id === "crs-all")
    );
    tables.token_wallets.push({ student_id: stuId, course_id: "crs-all", balance: 5 });

    // Seed accepted course registration for crs-all
    tables.course_enrollment_requests!.push({
      id: "reg-weekly-crs-all",
      student_id: stuId,
      course_id: "crs-all",
      course_name: "Study Skills Workshop",
      status: "ACCEPTED",
      created_at: new Date("2026-12-01T12:00:00Z").toISOString(),
    });

    // Weekly Monday 10:00 AM CST (1 hr = 1 token per weekly session), starting 2026-12-14
    const mondaySlotId = "slot-weekly-mon";
    tables.schedules!.push({
      id: mondaySlotId,
      course_id: "crs-all",
      course_name: "Study Skills Workshop",
      teacher_id: "tch-1",
      teacher_name: "Anita Rao",
      day_of_week: "Monday",
      start_time: "10:00 AM",
      end_time: "11:00 AM",
      time_slot: "10:00 AM - 11:00 AM",
      duration_hours: 1,
      max_students: 5,
      max_capacity: 5,
      is_active: true,
      status: "active",
      start_at: "2026-12-14T16:00:00.000Z", // Mon Dec 14, 10:00 AM CST
      end_at: "2026-12-14T17:00:00.000Z",
    });

    // 1. Register on Dec 10 -> bills ONLY S1 (2026-12-14): balance 5 -> 4
    const bookTime = new Date("2026-12-10T15:00:00Z");
    const bookRes = await ScheduleSlotService.bookSlot(stuId, mondaySlotId, { nowOverride: bookTime });
    assert.equal(bookRes.sessionDate, "2026-12-14");
    assert.equal(bookRes.tokensDeducted, 1);
    assert.equal(bookRes.balance, 4);

    // Same-window bill call before S1 must NOT double-bill S1
    const preS1Tick = await ScheduleSlotService.billUpcomingSessions({
      nowUtc: new Date("2026-12-13T18:00:00Z"),
      bookingId: bookRes.bookingId,
    });
    assert.equal(preS1Tick.billedCount, 0);
    assert.equal(preS1Tick.skippedAlreadyBilled, 1);

    // 2. S1 occurs (Dec 14) and attendance is marked PRESENT -> 0 tokens moved!
    const attS1 = await markAttendance({
      studentIdOrCode: stuId,
      status: "PRESENT",
      courseId: "crs-all",
      courseName: "Study Skills Workshop",
      scheduleId: mondaySlotId,
      date: "2026-12-14",
      hours: 1,
      scanMethod: "TEACHER_ROLLCALL",
    });
    assert.equal(attS1.token.remaining, 4);

    // 3. ~24h before S2 (Dec 21 10:00 AM CST = Dec 21 16:00 UTC) -> bills S2: balance 4 -> 3
    const billS2 = await ScheduleSlotService.billUpcomingSessions({
      nowUtc: new Date("2026-12-20T18:00:00Z"),
      bookingId: bookRes.bookingId,
    });
    assert.equal(billS2.billedCount, 1);
    assert.equal(billS2.billed[0]?.sessionDate, "2026-12-21");
    assert.equal(billS2.billed[0]?.balance, 3);

    // S2 occurs (Dec 21) and attendance is marked ABSENT (missed) -> 0 tokens moved, still consumed
    const attS2 = await markAttendance({
      studentIdOrCode: stuId,
      status: "ABSENT",
      courseId: "crs-all",
      courseName: "Study Skills Workshop",
      scheduleId: mondaySlotId,
      date: "2026-12-21",
      hours: 1,
      scanMethod: "TEACHER_ROLLCALL",
    });
    assert.equal(attS2.token.remaining, 3);

    // 4. ~24h before S3 (Dec 28 10:00 AM CST = Dec 28 16:00 UTC) -> bills S3: balance 3 -> 2
    // Total 3 weekly sessions billed across S1, S2, S3 = 3 tokens.
    const billS3 = await ScheduleSlotService.billUpcomingSessions({
      nowUtc: new Date("2026-12-27T18:00:00Z"),
      bookingId: bookRes.bookingId,
    });
    assert.equal(billS3.billedCount, 1);
    assert.equal(billS3.billed[0]?.sessionDate, "2026-12-28");
    assert.equal(billS3.billed[0]?.balance, 2);

    // 5. Student cancels AFTER S2 occurred and BEFORE S3 occurs (Dec 27 20:00 UTC):
    // S1 (consumed) = 0 refund, S2 (consumed) = 0 refund, S3 (upcoming/unconsumed) = 1 token refunded!
    const cancelRes = await ScheduleSlotService.cancelBooking(
      bookRes.bookingId,
      stuId,
      "Winter travel",
      false,
      new Date("2026-12-27T20:00:00Z")
    );
    assert.equal(cancelRes.tokensReleased, 1, "Must refund ONLY the 1 unconsumed upcoming session (S3), not 3 and not 0");
    assert.equal(cancelRes.consumedSessions, 2);
    assert.equal(cancelRes.unconsumedSessions, 1);

    const getCrsAllWallet = () => tables.token_wallets!.find((w) => w.student_id === stuId && w.course_id === "crs-all");
    assert.equal(getCrsAllWallet()?.balance, 3, "5 initial - 2 consumed sessions = 3 final balance");

    // 6. Test PAUSED_NO_HOURS guard when running balance hits 0 before next session
    getCrsAllWallet()!.balance = 1;
    const bookRes2 = await ScheduleSlotService.bookSlot(stuId, mondaySlotId, {
      nowOverride: new Date("2027-01-01T15:00:00Z"),
    });
    assert.equal(bookRes2.balance, 0);

    // Next weekly occurrence (~Jan 10 for Jan 11) sees balance 0 < 1 -> refuses negative & pauses booking
    const lowTick = await ScheduleSlotService.billUpcomingSessions({
      nowUtc: new Date("2027-01-10T18:00:00Z"),
      bookingId: bookRes2.bookingId,
    });
    assert.equal(lowTick.billedCount, 0);
    assert.equal(lowTick.pausedCount, 1);
    assert.equal(getCrsAllWallet()?.balance, 0, "Balance must never go negative");
    const pausedEnr = tables.student_enrollments!.find((e) => e.id === bookRes2.bookingId);
    assert.equal(pausedEnr.status, "PAUSED_NO_HOURS");
  });

  it("8. Reproduces E2E Student Edit, Status Toggle, Missing-Parent-Email Skip, and Teacher Edit Emails + Domain Events", async () => {
    tables.email_log = [];
    tables.domain_events = [];

    // Ensure clean synthetic student with real student email AND real parent email
    const stuEditId = "33333333-3333-4333-8333-333333333336";
    tables.students!.push({
      id: stuEditId,
      student_id_code: "TGST099",
      name: "Aiden Brooks",
      email: "aiden.edit@example.org",
      parent_emails: ["parent.edit@example.org"],
      grade: "Grade 7",
      school: "Lincoln Middle",
      dob: "2013-09-12",
      phone: "+1 555-311-0001",
      address: "200 Oak Ave | School: Lincoln Middle",
      nationality: "Grade: Grade 7",
      status: "ACTIVE",
      updated_at: new Date().toISOString()
    });
    inMemoryStudentStore.push({
      id: stuEditId,
      studentCode: "TGST099",
      firstName: "Aiden",
      lastName: "Brooks",
      fullName: "Aiden Brooks",
      email: "aiden.edit@example.org",
      studentEmails: ["aiden.edit@example.org"],
      parentEmails: ["parent.edit@example.org"],
      grade: "Grade 7",
      school: "Lincoln Middle",
      dob: "2013-09-12",
      primaryMobile: "+1 555-311-0001",
      status: "ACTIVE"
    });

    // (a) Edit 1 field + grade via updateStudentService -> persists students.grade + triggers STUDENT_UPDATED to student + parent + admin & emits student.updated
    await updateStudentService(stuEditId, { school: "Edison Preparatory", grade: "Grade 9" });

    const persistedEditRow = tables.students!.find((s) => s.id === stuEditId);
    assert.equal(persistedEditRow?.grade, "Grade 9", "updateStudentService must persist updated grade to students.grade");
    assert.equal(persistedEditRow?.nationality, "Grade 9", "updateStudentService must keep students.nationality synced");
    const resolvedAfterEdit = await resolveStudent(stuEditId);
    assert.equal(resolvedAfterEdit?.grade, "Grade 9", "resolveStudent must return the updated grade immediately");
    const listAfterEdit = await getStudentsService({ currentUser: { role: "ADMIN", email: "tglbiz101@gmail.com" } });
    const listedStudent = listAfterEdit.data.find((s: any) => s.id === stuEditId);
    assert.equal(listedStudent?.grade, "Grade 9", "getStudentsService must return the updated grade without reverting");

    const stuEditLog = tables.email_log!.find((l) => l.kind === "STUDENT_UPDATED" && l.subject_key === stuEditId);
    assert.ok(stuEditLog, "STUDENT_UPDATED email_log entry must be created");
    assert.ok(stuEditLog.recipients.includes("aiden.edit@example.org"), "Student email must receive edit notification");
    assert.ok(stuEditLog.recipients.includes("parent.edit@example.org"), "Parent email must receive edit notification");
    assert.ok(stuEditLog.recipients.includes("tglbiz101@gmail.com"), "Admin email must receive edit notification");
    const stuEditEvent = tables.domain_events!.find((ev) => ev.type === "student.updated" && ev.entity_id === stuEditId);
    assert.ok(stuEditEvent, "student.updated domain_event must be recorded");

    // (b) Status toggle path (toggleStudentStatusService) -> must ALSO fire STUDENT_UPDATED + domain event
    tables.email_log = [];
    await toggleStudentStatusService(stuEditId, "INACTIVE");
    const statusLog = tables.email_log!.find((l) => l.kind === "STUDENT_UPDATED" && l.subject_key === stuEditId);
    assert.ok(statusLog, "Status toggle must dispatch STUDENT_UPDATED email");
    assert.ok(statusLog.recipients.includes("aiden.edit@example.org"));
    assert.ok(statusLog.recipients.includes("parent.edit@example.org"));
    assert.ok(statusLog.recipients.includes("tglbiz101@gmail.com"));

    // (c) Student with NO parent email edits cleanly & logs skipped parent in skippedRecipients
    tables.email_log = [];
    const stuNoParentId = "44444444-4444-4444-8444-444444444446";
    tables.students!.push({
      id: stuNoParentId,
      student_id_code: "TGST100",
      name: "Noah Solo",
      email: "noah.solo@example.org",
      parent_emails: [],
      grade: "Grade 8",
      school: "East Academy",
      dob: "2012-03-04",
      status: "ACTIVE"
    });
    inMemoryStudentStore.push({
      id: stuNoParentId,
      studentCode: "TGST100",
      firstName: "Noah",
      lastName: "Solo",
      fullName: "Noah Solo",
      email: "noah.solo@example.org",
      studentEmails: ["noah.solo@example.org"],
      parentEmails: [],
      grade: "Grade 8",
      school: "East Academy",
      dob: "2012-03-04",
      status: "ACTIVE"
    });

    await updateStudentService(stuNoParentId, { school: "West Academy" });
    const noParentLog = tables.email_log!.find((l) => l.kind === "STUDENT_UPDATED" && l.subject_key === stuNoParentId);
    assert.ok(noParentLog, "Update must succeed and log email even with 0 parent emails");
    assert.deepEqual(noParentLog.recipients, ["noah.solo@example.org", "tglbiz101@gmail.com"]);
    assert.ok(
      Array.isArray(noParentLog.metadata?.skippedRecipients) &&
      noParentLog.metadata.skippedRecipients.some((s: any) => s.role === "PARENT" && /no real parent email/i.test(s.reason)),
      "Missing parent email must be explicitly logged in skippedRecipients"
    );

    // (d) Teacher Edit via updateTeacherHandler -> fires TEACHER_UPDATED to Teacher + Admin & records teacher.updated
    tables.email_log = [];
    const { req: tReq, res: tRes, getStatus: tStatus } = makeReqRes(
      {},
      { specialization: "Quantum Computing & Python" },
      { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" }
    );
    tReq.params = { id: "tch-1" };
    await updateTeacherHandler(tReq, tRes);
    assert.equal(tStatus(), 200);

    const tchLog = tables.email_log!.find((l) => l.kind === "TEACHER_UPDATED" && l.subject_key === "tch-1");
    assert.ok(tchLog, "TEACHER_UPDATED email_log entry must be created");
    assert.ok(tchLog.recipients.includes("anita.teacher@example.org"), "Teacher email must receive profile update");
    assert.ok(tchLog.recipients.includes("tglbiz101@gmail.com"), "Admin email must receive teacher update");
    assert.ok(tables.domain_events!.some((ev) => ev.type === "teacher.updated" && ev.entity_id === "tch-1"));
  });

  it("9. Enforces collision guard + slot.created on /allocate, fires Email #6 on /enroll-students, and feeds ATTENDANCE_DAILY + digest on /mark & /mark-batch", async () => {
    const rohanId = "11111111-1111-4111-8111-111111111116";
    tables.email_log = [];
    tables.domain_events = [];
    tables.attendance = [];

    // Ensure rohanId (Rohan Sharma) has accepted registration & wallet tokens for crs-g6 (Middle School Robotics)
    const existingReg = tables.course_enrollment_requests!.find(
      (r) => r.student_id === rohanId && r.course_id === "crs-g6"
    );
    if (!existingReg) {
      tables.course_enrollment_requests!.push({
        id: "creq-allocate-1",
        student_id: rohanId,
        course_id: "crs-g6",
        status: "ACCEPTED",
        requested_at: new Date().toISOString()
      });
    } else {
      existingReg.status = "ACCEPTED";
    }
    const g6Wallet = tables.token_wallets!.find((w) => w.student_id === rohanId && w.course_id === "crs-g6");
    if (g6Wallet) g6Wallet.balance = 10;
    else tables.token_wallets!.push({ student_id: rohanId, course_id: "crs-g6", balance: 10 });

    // 1a. POST /api/schedules/allocate valid slot -> HTTP 201 + slot.created domain_event
    const allocOk = makeReqRes(
      {},
      {
        course_id: "crs-g6",
        course_name: "Middle School Robotics",
        teacher_id: "tch-1",
        teacher_name: "Anita Rao",
        day_of_week: "Friday",
        start_time: "01:00 PM",
        end_time: "02:00 PM",
        room: "Allocate-Room-301",
        branch: "Main Campus",
        max_capacity: 6
      },
      { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" }
    );
    await allocateScheduleHandler(allocOk.req, allocOk.res);
    assert.equal(allocOk.getStatus(), 201, `Valid /allocate must return 201, got ${allocOk.getStatus()}: ${JSON.stringify(allocOk.getBody())}`);
    const allocatedSlotId = allocOk.getBody().data.id;
    assert.ok(allocatedSlotId);
    assert.ok(
      tables.domain_events!.some((ev) => ev.type === "slot.created" && ev.entity_id === allocatedSlotId),
      "/allocate must emit slot.created domain event"
    );

    // 1b. Overlapping /allocate on same teacher/room (01:30 PM - 02:30 PM vs 01:00 PM - 02:00 PM) -> rejected 409
    const allocOverlap = makeReqRes(
      {},
      {
        course_id: "crs-g6",
        course_name: "Middle School Robotics",
        teacher_id: "tch-1",
        teacher_name: "Anita Rao",
        day_of_week: "Friday",
        start_time: "01:30 PM",
        end_time: "02:30 PM",
        room: "Allocate-Room-301",
        branch: "Main Campus"
      },
      { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" }
    );
    await allocateScheduleHandler(allocOverlap.req, allocOverlap.res);
    assert.equal(allocOverlap.getStatus(), 409, "Overlapping /allocate must be rejected with HTTP 409 collision");
    assert.equal(allocOverlap.getBody()?.conflict, true);

    // 2. POST /api/schedules/:id/enroll-students fires Email #6 (SCHEDULE_REGISTRATION) identically to /book
    const enrollReq = makeReqRes(
      {},
      { student_ids: [rohanId] },
      { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" }
    );
    enrollReq.req.params = { id: allocatedSlotId };
    await enrollStudentsHandler(enrollReq.req, enrollReq.res);
    assert.equal(enrollReq.getStatus(), 200, `enroll-students failed: ${JSON.stringify(enrollReq.getBody())}`);

    // Allow non-blocking dispatch promise microtasks to flush
    await new Promise((r) => setTimeout(r, 25));
    const enrollEmail = tables.email_log!.find((l) => l.kind === "SCHEDULE_REGISTRATION");
    assert.ok(enrollEmail, "POST /:id/enroll-students must dispatch Email #6 (SCHEDULE_REGISTRATION)");
    assert.ok(enrollEmail.recipients.includes("anita.teacher@example.org"));
    assert.ok(enrollEmail.recipients.includes("rohan.stu@example.org"));
    assert.ok(enrollEmail.recipients.includes("parent.sharma@example.org"));
    assert.ok(enrollEmail.recipients.includes("tglbiz101@gmail.com"));

    // 3a. POST /api/attendance/mark on a pre-existing scheduled row feeds ATTENDANCE_DAILY + Admin Daily Digest
    const oldCreatedIso = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    tables.attendance!.push({
      id: "att-slot-precreated-1",
      student_id: rohanId,
      student_name: "Rohan Sharma",
      course_id: "crs-g6",
      course_name: "Middle School Robotics",
      schedule_id: allocatedSlotId,
      class_key: allocatedSlotId.toLowerCase(),
      status: "scheduled",
      date: "2026-12-21",
      created_at: oldCreatedIso
    });

    const markReq = makeReqRes(
      {},
      { attendanceId: "att-slot-precreated-1", status: "present", remarks: "Marked via /mark" },
      { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com", metadata: { full_name: "System Admin" } }
    );
    await markAttendanceHandler(markReq.req, markReq.res);
    assert.equal(markReq.getStatus(), 200);

    // 3b. POST /api/attendance/mark-batch logs ATTENDANCE_DAILY + Teacher report (no live admin email)
    const batchReq = makeReqRes(
      {},
      {
        courseId: "crs-g6",
        date: "2026-12-22",
        entries: [{ studentId: rohanId, status: "ABSENT", notes: "Marked via /mark-batch" }]
      },
      { id: "tch-user-1", role: "TEACHER", email: "anita.teacher@example.org", metadata: { full_name: "Anita Rao" } }
    );
    await markBatchAttendanceHandler(batchReq.req, batchReq.res);
    assert.equal(batchReq.getStatus(), 200, `mark-batch failed: ${JSON.stringify(batchReq.getBody())}`);

    const attDailyLogs = tables.email_log!.filter((l) => l.kind === "ATTENDANCE_DAILY");
    assert.equal(attDailyLogs.length, 2, "Both /mark and /mark-batch must log ATTENDANCE_DAILY notices");
    for (const log of attDailyLogs) {
      assert.ok(!log.recipients.includes("tglbiz101@gmail.com"), "ATTENDANCE_DAILY must NOT email Admin live");
      assert.ok(log.recipients.includes("rohan.stu@example.org"));
      assert.ok(log.recipients.includes("parent.sharma@example.org"));
    }

    const batchClassReport = tables.email_log!.find((l) => l.kind === "ATTENDANCE_CLASS_REPORT");
    assert.ok(batchClassReport, "POST /mark-batch must send teacher class report (not live admin email)");
    assert.deepEqual(batchClassReport.recipients, ["anita.teacher@example.org"]);

    // Verify both /mark (updated marked_at on pre-existing row) and /mark-batch rows exist cleanly
    assert.equal(tables.attendance!.length, 2);
    const markedRow = tables.attendance!.find((a) => a.id === "att-slot-precreated-1");
    assert.equal(markedRow?.status, "present");
    assert.ok(markedRow?.marked_at, "POST /mark must stamp marked_at for digest rollup");

    // 3c. Admin daily digest rolls up both /mark and /mark-batch records to tglbiz101@gmail.com
    const origLog = console.log;
    let simulatedDigestOut = "";
    console.log = (...args: any[]) => {
      simulatedDigestOut += args.map(String).join(" ") + "\n";
    };
    let digestSent = false;
    try {
      digestSent = await TimedEmailScheduler.processAdminDailyDigest("2026-12-22", 8, true);
    } finally {
      console.log = origLog;
    }
    assert.equal(digestSent, true);
    const digestRow = tables.email_log!.find((l) => l.kind === "ADMIN_DAILY_DIGEST");
    assert.ok(digestRow, "ADMIN_DAILY_DIGEST must be created");
    assert.deepEqual(digestRow.recipients, ["tglbiz101@gmail.com"]);
    assert.ok(simulatedDigestOut.includes("2026-12-22"));
  });

  it("10. deleteTeacherHandler reopens assigned schedules server-side, archives teacher, and aborts cleanly on failure", async () => {
    const delTeacherUuid = "99999999-9999-4999-8999-999999999901";
    tables.teachers!.push({
      id: delTeacherUuid,
      teacher_id_code: "TGT901",
      name: "Delete Test Teacher",
      email: "del.teacher@example.org",
      status: "Active"
    });
    tables.schedules!.push({
      id: "slot-del-1",
      course_id: "crs-g6",
      course_name: "Middle School Robotics",
      teacher_id: delTeacherUuid,
      teacher_name: "Delete Test Teacher",
      open_for_teachers: false,
      status: "active",
      is_active: true
    });

    // Missing teacher returns 404 cleanly
    const notFound = makeReqRes({}, {}, { id: "admin-1", role: "ADMIN" });
    notFound.req.params = { id: "nonexistent-tch" };
    await deleteTeacherHandler(notFound.req, notFound.res);
    assert.equal(notFound.getStatus(), 404);

    // Valid delete reopens slot & archives teacher server-side
    const delOk = makeReqRes({}, {}, { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" });
    delOk.req.params = { id: delTeacherUuid };
    await deleteTeacherHandler(delOk.req, delOk.res);
    assert.equal(delOk.getStatus(), 200);
    assert.equal(delOk.getBody()?.archived, true);

    const reopenedSlot = tables.schedules!.find((s) => s.id === "slot-del-1");
    assert.equal(reopenedSlot?.teacher_id, null);
    assert.equal(reopenedSlot?.open_for_teachers, true);
    const archivedTeacher = tables.teachers!.find((t) => t.id === delTeacherUuid);
    assert.equal(archivedTeacher?.status, "Archived");
    assert.equal(archivedTeacher?.is_active, false);
  });

  it("11. createTeacherHandler persists teacher with backend TGT code solely server-side and emits teacher.created", async () => {
    const origAuthAdmin = (supabaseAdmin as any).auth;
    (supabaseAdmin as any).auth = {
      admin: {
        listUsers: async () => ({ data: { users: [] }, error: null }),
        createUser: async ({ email }: any) => ({ data: { user: { id: "auth-tch-new-1", email } }, error: null }),
        updateUserById: async () => ({ data: {}, error: null })
      }
    };
    try {
      const cReq = makeReqRes(
        {},
        { name: "Dr. Alan Turing", email: "alan.turing@example.org", specialization: "Algorithms" },
        { id: "admin-1", role: "ADMIN", email: "tglbiz101@gmail.com" }
      );
      await createTeacherHandler(cReq.req, cReq.res);
      assert.equal(cReq.getStatus(), 201, `Expected 201, got ${cReq.getStatus()}: ${JSON.stringify(cReq.getBody())}`);
      assert.ok(String(cReq.getBody()?.data?.teacher_id_code || "").startsWith("TGT"));
      assert.ok(tables.teachers!.some((t) => t.email === "alan.turing@example.org"));
      assert.ok(tables.domain_events!.some((ev) => ev.type === "teacher.created"));
    } finally {
      (supabaseAdmin as any).auth = origAuthAdmin;
    }
  });

  it("12. createAttendanceSessionHandler persists course_material.schedule server-side and returns 500 without orphan session when DB fails", async () => {
    const sessReq = makeReqRes(
      {},
      {
        courseId: "crs-g6",
        courseName: "Middle School Robotics",
        dayOfWeek: "Wednesday",
        slotName: "05:00 PM - 06:00 PM",
        room: "Lab 3",
        teacherId: "tch-1",
        teacherName: "Anita Rao"
      },
      { id: "admin-1", role: "ADMIN" }
    );
    await createAttendanceSessionHandler(sessReq.req, sessReq.res);
    assert.equal(sessReq.getStatus(), 201);
    assert.equal(sessReq.getBody()?.data?.courseMaterialUpdated, true);

    const updatedCourse = tables.courses!.find((c) => c.id === "crs-g6");
    const parsedMeta = JSON.parse(String(updatedCourse?.course_material || "{}"));
    assert.ok(Array.isArray(parsedMeta.schedule) && parsedMeta.schedule.some((s: any) => s.room === "Lab 3"));

    // Simulated DB update error returns 500 loudly instead of succeeding silently
    const prevFrom = (supabaseAdmin as any).from;
    (supabaseAdmin as any).from = (table: string) => {
      const b = makeBuilder(table);
      if (table === "courses") {
        b.update = () => ({
          eq: async () => ({ data: null, error: { message: "Simulated course update failure" } })
        });
      }
      return b;
    };
    try {
      const failReq = makeReqRes(
        {},
        {
          courseId: "crs-g6",
          courseName: "Middle School Robotics",
          dayOfWeek: "Thursday",
          slotName: "06:00 PM - 07:00 PM"
        },
        { id: "admin-1", role: "ADMIN" }
      );
      await createAttendanceSessionHandler(failReq.req, failReq.res);
      assert.equal(failReq.getStatus(), 500);
      assert.match(String(failReq.getBody()?.message || ""), /Simulated course update failure/);
    } finally {
      (supabaseAdmin as any).from = prevFrom;
    }
  });

  it("13. payFeeHandler persists fee row solely on backend and aborts with 500 without email when DB fails", async () => {
    tables.fees = [];
    tables.email_log = [];
    const okReq = makeReqRes(
      {},
      { studentId: "11111111-1111-4111-8111-111111111116", studentName: "Rohan Sharma", feeType: "Tuition Fee", amountPaid: 100, discountAmount: 10, parentEmail: "parent.sharma@example.org" },
      { id: "admin-1", role: "ADMIN" }
    );
    await payFeeHandler(okReq.req, okReq.res);
    assert.equal(okReq.getStatus(), 201);
    assert.equal(tables.fees!.length, 1);
    assert.equal(tables.fees![0].amount_paid, 90);

    const prevFrom = (supabaseAdmin as any).from;
    (supabaseAdmin as any).from = (table: string) => {
      const b = makeBuilder(table);
      if (table === "fees") {
        b.insert = () => ({
          select: () => ({
            single: async () => ({ data: null, error: { message: "Simulated fees constraint failure" } })
          })
        });
      }
      return b;
    };
    try {
      const failReq = makeReqRes(
        {},
        { studentId: "11111111-1111-4111-8111-111111111116", studentName: "Rohan Sharma", amountPaid: 50, parentEmail: "parent.sharma@example.org" },
        { id: "admin-1", role: "ADMIN" }
      );
      await payFeeHandler(failReq.req, failReq.res);
      assert.equal(failReq.getStatus(), 500);
      assert.equal(tables.fees!.length, 1, "Failed backend pay must not create orphan fee rows");
    } finally {
      (supabaseAdmin as any).from = prevFrom;
    }
  });
});

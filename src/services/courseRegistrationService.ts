import crypto from "crypto";
import { supabaseAdmin } from "../supabase.js";
import { isRealEmail } from "../constants/domains.js";
import {
  sendCourseRegistrationRequestedEmail,
  sendCourseRegistrationDecisionEmail
} from "./eventEmailService.js";
import { courseMatchesStudentGrade } from "../utils/courseEligibility.js";
import { inMemoryStudentStore } from "./studentService.js";

export type CourseRegistrationStatus = "PENDING" | "ACCEPTED" | "APPROVED" | "REJECTED";

export interface CourseRegistrationRecord {
  id: string;
  student_id: string;
  student_name?: string;
  student_code?: string;
  student_grade?: string;
  course_id: string;
  course_name?: string;
  slot_id?: string | null;
  requested_plan?: string;
  requested_hours?: number;
  status: CourseRegistrationStatus;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  notes?: string | null;
  created_at: string;
}

export const inMemoryCourseRegistrations: CourseRegistrationRecord[] = [];

/**
 * Safety floor policy (adjustable later): after a course registration request is declined,
 * enforce a per-student-per-course cooldown before re-requesting the same course.
 */
export const COURSE_REJECTION_COOLDOWN_HOURS = Math.max(
  1,
  Number(process.env.COURSE_REJECTION_COOLDOWN_HOURS || 24)
);
export const COURSE_REJECTION_COOLDOWN_MS = COURSE_REJECTION_COOLDOWN_HOURS * 60 * 60 * 1000;

export function isAcceptedCourseStatus(status: string | undefined | null): boolean {
  const s = String(status || "").toUpperCase();
  return s === "ACCEPTED" || s === "APPROVED";
}

function getHmacSecret(): string {
  return (
    process.env.JWT_SECRET ||
    process.env.INTERNAL_TICK_SECRET ||
    process.env.BANK_WEBHOOK_SECRET ||
    "topgrade-course-action-hmac"
  );
}

export function signCourseActionToken(
  requestId: string,
  decision: "ACCEPT" | "REJECT",
  expiresAtMs: number
): string {
  const payload = `${requestId}:${decision}:${expiresAtMs}`;
  return crypto.createHmac("sha256", getHmacSecret()).update(payload).digest("hex");
}

export function verifyCourseActionToken(
  requestId: string,
  decision: "ACCEPT" | "REJECT",
  expiresAtMs: number,
  signature: string
): boolean {
  if (!signature || !Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
    return false;
  }
  const expected = signCourseActionToken(requestId, decision, expiresAtMs);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function resolveStudentInfo(studentIdOrCode: string): Promise<{
  id: string;
  studentCode?: string;
  name: string;
  email?: string;
  parentEmails: string[];
  grade?: string;
} | null> {
  const mem = inMemoryStudentStore.find(
    (s) => s.id === studentIdOrCode || s.studentCode === studentIdOrCode
  );
  if (mem) {
    return {
      id: mem.id || studentIdOrCode,
      ...(mem.studentCode ? { studentCode: mem.studentCode } : {}),
      name: mem.fullName || `${mem.firstName || ""} ${mem.lastName || ""}`.trim() || "Student",
      ...(mem.email ? { email: mem.email } : {}),
      parentEmails: Array.isArray(mem.parentEmails) ? mem.parentEmails : [],
      ...(mem.grade ? { grade: mem.grade } : {})
    };
  }

  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(studentIdOrCode);
    const col = isUuid ? "id" : "student_code";
    const { data, error } = await supabaseAdmin
      .from("students")
      .select("id, student_code, name, email, parent_emails, grade")
      .eq(col, studentIdOrCode)
      .maybeSingle();

    if (!error && data) {
      return {
        id: data.id,
        ...(data.student_code ? { studentCode: data.student_code } : {}),
        name: data.name || "Student",
        ...(data.email ? { email: data.email } : {}),
        parentEmails: Array.isArray(data.parent_emails) ? data.parent_emails : [],
        ...(data.grade ? { grade: data.grade } : {})
      };
    }
  } catch {
    // ignore
  }
  return null;
}

async function resolveCourseInfo(courseIdOrCode: string, fallbackList: any[] = []): Promise<{
  id: string;
  course_code?: string;
  name: string;
  grade_levels?: unknown;
  grade_eligibility?: unknown;
  age_group?: unknown;
  course_material?: unknown;
} | null> {
  const local = fallbackList.find(
    (c) => c.id === courseIdOrCode || c.course_code === courseIdOrCode
  );
  if (local) return local;

  try {
    const byId = await supabaseAdmin
      .from("courses")
      .select("*")
      .eq("id", courseIdOrCode)
      .maybeSingle();
    if (!byId.error && byId.data) return byId.data;

    const byCode = await supabaseAdmin
      .from("courses")
      .select("*")
      .eq("course_code", courseIdOrCode)
      .maybeSingle();
    if (!byCode.error && byCode.data) return byCode.data;
  } catch {
    // ignore
  }
  return null;
}

export async function listCourseRegistrations(filters?: {
  studentId?: string;
  courseId?: string;
  status?: string;
}): Promise<CourseRegistrationRecord[]> {
  let rows: CourseRegistrationRecord[] = [];
  try {
    let q = supabaseAdmin
      .from("course_enrollment_requests")
      .select("*")
      .order("created_at", { ascending: false });

    if (filters?.studentId) q = q.eq("student_id", filters.studentId);
    if (filters?.courseId) q = q.eq("course_id", filters.courseId);
    if (filters?.status) q = q.eq("status", filters.status);

    const { data, error } = await q;
    if (!error && Array.isArray(data)) {
      rows = data as CourseRegistrationRecord[];
    }
  } catch {
    // fallback below
  }

  // Merge any in-memory test rows not already present from Supabase
  const seenIds = new Set(rows.map((r) => r.id));
  for (const mem of inMemoryCourseRegistrations) {
    if (seenIds.has(mem.id)) continue;
    if (filters?.studentId && mem.student_id !== filters.studentId) continue;
    if (filters?.courseId && mem.course_id !== filters.courseId) continue;
    if (filters?.status && String(mem.status).toUpperCase() !== String(filters.status).toUpperCase()) continue;
    rows.push(mem);
  }

  return rows.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

export async function getAcceptedCourseIdsForStudent(studentId: string): Promise<Set<string>> {
  const regs = await listCourseRegistrations({ studentId });
  const accepted = new Set<string>();
  for (const r of regs) {
    if (isAcceptedCourseStatus(r.status) && r.course_id) {
      accepted.add(r.course_id);
    }
  }
  return accepted;
}

export async function isStudentAcceptedForCourse(studentId: string, courseId: string): Promise<boolean> {
  if (!studentId || !courseId) return false;
  const acceptedIds = await getAcceptedCourseIdsForStudent(studentId);
  return acceptedIds.has(courseId);
}

export async function createFreeCourseRegistrationRequest(params: {
  studentId: string;
  courseId: string;
  notes?: string;
  actionBaseUrl?: string;
  callerRole?: string;
  inMemoryCourses?: any[];
  nowOverride?: Date;
}): Promise<{
  ok: boolean;
  statusCode: number;
  message: string;
  retryAfterSeconds?: number;
  request?: CourseRegistrationRecord;
}> {
  const student = await resolveStudentInfo(params.studentId);
  if (!student) {
    return { ok: false, statusCode: 404, message: "Student profile not found." };
  }

  const course = await resolveCourseInfo(params.courseId, params.inMemoryCourses || []);
  if (!course) {
    return { ok: false, statusCode: 404, message: "Course not found." };
  }

  // Enforce target grade level matching when a student requests a course
  if (params.callerRole === "STUDENT" || params.callerRole === "PARENT") {
    if (!courseMatchesStudentGrade(course, student.grade)) {
      return {
        ok: false,
        statusCode: 403,
        message: "This course does not match the student's current grade level."
      };
    }
  }

  const existingForCourse = await listCourseRegistrations({
    studentId: student.id,
    courseId: course.id
  });

  if (existingForCourse.some((r) => isAcceptedCourseStatus(r.status))) {
    return {
      ok: false,
      statusCode: 409,
      message: "You are already accepted into this course. Proceed to the Schedule page to book a time slot."
    };
  }

  // Max 1 PENDING request per student + course
  if (existingForCourse.some((r) => String(r.status).toUpperCase() === "PENDING")) {
    return {
      ok: false,
      statusCode: 409,
      message: "A pending course registration request already exists for this course."
    };
  }

  // Safety floor cooldown (adjustable later): limit re-requests after rejection to once per 24 hours
  const nowMs = (params.nowOverride || new Date()).getTime();
  const rejectedRequests = existingForCourse
    .filter((r) => String(r.status).toUpperCase() === "REJECTED")
    .map((r) => {
      const ts = new Date(r.reviewed_at || r.created_at).getTime();
      return Number.isFinite(ts) ? ts : 0;
    })
    .filter((ts) => ts > 0)
    .sort((a, b) => b - a);

  const latestRejectionMs = rejectedRequests[0];
  if (latestRejectionMs && nowMs - latestRejectionMs < COURSE_REJECTION_COOLDOWN_MS) {
    const remainingMs = COURSE_REJECTION_COOLDOWN_MS - (nowMs - latestRejectionMs);
    const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
    const retryAfterHours = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)));
    const nextAllowedIso = new Date(latestRejectionMs + COURSE_REJECTION_COOLDOWN_MS).toISOString();
    return {
      ok: false,
      statusCode: 429,
      retryAfterSeconds,
      message: `Your previous registration request for '${course.name}' was declined. Please wait ${COURSE_REJECTION_COOLDOWN_HOURS} hours between re-requests for the same course (try again in ~${retryAfterHours}h, after ${nextAllowedIso}).`
    };
  }

  const reqId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const row: CourseRegistrationRecord = {
    id: reqId,
    student_id: student.id,
    student_name: student.name,
    ...(student.studentCode ? { student_code: student.studentCode } : {}),
    ...(student.grade ? { student_grade: student.grade } : {}),
    course_id: course.id,
    course_name: course.name,
    slot_id: null,
    requested_plan: "COURSE_REGISTRATION",
    requested_hours: 0,
    status: "PENDING",
    ...(params.notes ? { notes: params.notes } : {}),
    created_at: nowIso
  };

  let persisted = false;
  try {
    const dbInsert: Record<string, unknown> = {
      id: row.id,
      student_id: row.student_id,
      student_name: row.student_name,
      course_id: row.course_id,
      course_name: row.course_name,
      slot_id: null,
      requested_plan: row.requested_plan,
      requested_hours: 0,
      status: "PENDING",
      ...(row.notes ? { notes: row.notes } : {}),
      created_at: row.created_at
    };
    const { error } = await supabaseAdmin.from("course_enrollment_requests").insert([dbInsert]);
    if (!error) {
      persisted = true;
    } else {
      console.warn("[CourseReg] Supabase insert warning:", error.message);
    }
  } catch (err: any) {
    console.warn("[CourseReg] Supabase insert fallback:", err?.message);
  }

  if (!persisted) {
    inMemoryCourseRegistrations.push(row);
  }

  // Build HMAC-signed 7-day Accept/Reject URLs for Admin one-click decision from email
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const acceptSig = signCourseActionToken(row.id, "ACCEPT", expiresAt);
  const rejectSig = signCourseActionToken(row.id, "REJECT", expiresAt);
  const baseUrl = (
    params.actionBaseUrl ||
    process.env.BACKEND_PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    "https://topgrade-backend.onrender.com"
  ).replace(/\/$/, "");

  const acceptUrl = `${baseUrl}/api/courses/registration-requests/${encodeURIComponent(row.id)}/email-action?decision=ACCEPT&exp=${expiresAt}&sig=${acceptSig}`;
  const rejectUrl = `${baseUrl}/api/courses/registration-requests/${encodeURIComponent(row.id)}/email-action?decision=REJECT&exp=${expiresAt}&sig=${rejectSig}`;

  // Email Rule #4: Admin ONLY
  await sendCourseRegistrationRequestedEmail({
    requestId: row.id,
    studentName: student.name,
    ...(student.studentCode ? { studentCode: student.studentCode } : {}),
    ...(student.grade ? { studentGrade: student.grade } : {}),
    courseName: course.name,
    ...(course.course_code ? { courseCode: course.course_code } : {}),
    ...(params.notes ? { notes: params.notes } : {}),
    acceptUrl,
    rejectUrl
  });

  return {
    ok: true,
    statusCode: 201,
    message: `Free registration request submitted for ${course.name}. Admin review is pending.`,
    request: row
  };
}

export async function decideCourseRegistrationRequest(params: {
  requestId: string;
  decision: "ACCEPTED" | "REJECTED";
  reviewedBy: string;
  reason?: string;
}): Promise<{
  ok: boolean;
  statusCode: number;
  message: string;
  request?: CourseRegistrationRecord;
}> {
  let existing: CourseRegistrationRecord | null = null;
  try {
    const { data, error } = await supabaseAdmin
      .from("course_enrollment_requests")
      .select("*")
      .eq("id", params.requestId)
      .maybeSingle();
    if (!error && data) {
      existing = data as CourseRegistrationRecord;
    }
  } catch {
    // ignore
  }

  if (!existing) {
    existing = inMemoryCourseRegistrations.find((r) => r.id === params.requestId) || null;
  }

  if (!existing) {
    return { ok: false, statusCode: 404, message: "Course registration request not found." };
  }

  if (String(existing.status).toUpperCase() !== "PENDING") {
    return {
      ok: false,
      statusCode: 409,
      message: `Registration request has already been ${String(existing.status).toLowerCase()}.`,
      request: existing
    };
  }

  const nowIso = new Date().toISOString();
  const updatedNotes = params.reason ? `${params.reason}` : existing.notes || null;

  const patch: Record<string, unknown> = {
    status: params.decision,
    reviewed_by: params.reviewedBy,
    reviewed_at: nowIso,
    notes: updatedNotes
  };

  try {
    const { error } = await supabaseAdmin
      .from("course_enrollment_requests")
      .update(patch)
      .eq("id", params.requestId);
    if (error) {
      console.warn("[CourseReg] Supabase update warning:", error.message);
    }
  } catch {
    // ignore
  }

  existing.status = params.decision;
  existing.reviewed_by = params.reviewedBy;
  existing.reviewed_at = nowIso;
  existing.notes = updatedNotes;

  const student = await resolveStudentInfo(existing.student_id);
  const courseName = existing.course_name || "Course";
  const studentEmail = student?.email && isRealEmail(student.email) ? student.email : undefined;
  const parentEmails = (student?.parentEmails || []).filter((e) => isRealEmail(e));

  // Email Rule #5: Student + Parent(s) ONLY, skip missing silently & log
  await sendCourseRegistrationDecisionEmail({
    requestId: existing.id,
    studentName: student?.name || existing.student_name || "Student",
    ...(studentEmail || student?.email ? { studentEmail: studentEmail || student?.email } : {}),
    parentEmails: student?.parentEmails || [],
    courseName,
    decision: params.decision,
    ...(params.reason ? { reason: params.reason } : {})
  });

  // Also ensure any local copy has deliverable count reference cleanly logged
  void parentEmails;

  return {
    ok: true,
    statusCode: 200,
    message:
      params.decision === "ACCEPTED"
        ? `Accepted ${student?.name || existing.student_name} into ${courseName}. Schedule booking is now unlocked.`
        : `Rejected ${student?.name || existing.student_name}'s registration request for ${courseName}.`,
    request: existing
  };
}

import { supabaseAdmin } from "../supabase.js";
import { instituteTimezone } from "./instituteTime.js";
import { recordDomainEvent } from "./domainEventService.js";
import { applyTokens, getBalances } from "./tokenService.js";
import { generateSequentialCode } from "../utils/idGenerator.js";
import { isStudentAcceptedForCourse } from "./courseRegistrationService.js";
import { sendScheduleClassEvent } from "./eventEmailService.js";
import { dispatchMultiChannelNotification } from "./notificationService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { logEmail } from "./emailLog.js";
import { instituteToday } from "./instituteTime.js";

const inMemoryScheduleStore: any[] = [];

interface ScheduleSlotDto {
  id: string;
  course_id: string;
  course_name: string;
  course_code?: string;
  teacher_id: string;
  teacher_name: string;
  teacher_email?: string | undefined;
  teacher_id_code?: string | undefined;
  teacher_user_id?: string | undefined;
  grade: string;
  start_at: string; // UTC ISO
  end_at: string;   // UTC ISO
  duration_hours: number;
  max_students: number;
  max_capacity: number; // backward compatibility
  session_type: "GROUP" | "PRIVATE";
  assigned_student_id?: string | null | undefined;
  assigned_student_name?: string | null | undefined;
  booked_count: number;
  available_seats: number;
  status: "open" | "full" | "completed" | "cancelled" | "active" | "archived";
  notes?: string;
  // CST formatted display fields
  day_of_week: string;
  start_time: string;
  end_time: string;
  time_slot: string;
  cst_date: string;
  students: Array<{
    booking_id: string;
    student_id: string;
    student_name: string;
    student_code?: string;
    email?: string;
    status: string;
    tokens_reserved: number;
  }>;
  created_at: string;
  updated_at: string;
}

interface CreateSlotPayload {
  course_id: string;
  course_name?: string;
  teacher_id?: string;
  teacher_name?: string;
  open_for_teachers?: boolean;
  grade?: string;
  start_at?: string;
  end_at?: string;
  date_cst?: string;       // e.g. "2026-11-16"
  start_time_cst?: string; // e.g. "10:00 AM" or "10:00"
  duration_hours?: number; // whole number of hours from 1 to 4
  max_students?: number;
  max_capacity?: number;
  session_type?: "GROUP" | "PRIVATE";
  assigned_student_id?: string | null | undefined;
  assigned_student_name?: string | null | undefined;
  room?: string;
  location?: string;
  notes?: string;
}

/**
 * Converts a CST date and time string into a UTC Date object.
 * Perfectly handles CST (UTC-6) and CDT (UTC-5) automatic daylight saving transitions.
 */
export function cstDateTimeToUtc(dateStr: string, timeStr: string): Date {
  const clean = (timeStr || "").trim().toUpperCase();
  let hours = 0;
  let minutes = 0;

  const ampm = clean.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (ampm && ampm[1] && ampm[2] && ampm[3]) {
    hours = parseInt(ampm[1], 10);
    minutes = parseInt(ampm[2], 10);
    if (ampm[3] === "PM" && hours < 12) hours += 12;
    if (ampm[3] === "AM" && hours === 12) hours = 0;
  } else {
    const m24 = clean.match(/^(\d{1,2}):(\d{2})$/);
    if (m24 && m24[1] && m24[2]) {
      hours = parseInt(m24[1], 10);
      minutes = parseInt(m24[2], 10);
    }
  }

  const [yStr, mStr, dStr] = dateStr.split("-");
  const y = parseInt(yStr || "2026", 10);
  const m = parseInt(mStr || "1", 10);
  const d = parseInt(dStr || "1", 10);

  const guess = new Date(Date.UTC(y, m - 1, d, hours, minutes, 0));
  const tz = instituteTimezone();
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
    hour12: false
  });

  const parts = dtf.formatToParts(guess);
  const get = (type: string) => parseInt(parts.find(p => p.type === type)?.value || "0", 10);
  let localH = get("hour");
  if (localH === 24) localH = 0;
  const localGuess = new Date(Date.UTC(get("year"), get("month") - 1, get("day"), localH, get("minute"), get("second")));

  const diffMs = guess.getTime() - localGuess.getTime();
  return new Date(guess.getTime() + diffMs);
}

/**
 * Formats a UTC Date into CST time and day parts.
 */
export function utcToCstParts(utcDate: Date) {
  const tz = instituteTimezone();
  const dateFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "long"
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric", minute: "2-digit",
    hour12: true
  });
  const isoDateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit"
  });

  return {
    dayOfWeek: dateFmt.formatToParts(utcDate).find(p => p.type === "weekday")?.value || "Monday",
    timeStr: timeFmt.format(utcDate),
    cstDate: isoDateFmt.format(utcDate)
  };
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const base = new Date(`${isoDate}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

/**
 * Computes the next strictly-future weekly session occurrence for a recurring schedule slot
 * in institute timezone (America/Chicago). Respects slot.start_at when scheduled in the future.
 */
function getNextSessionOccurrenceUtc(
  slot: any,
  fromUtc: Date = new Date()
): { sessionDate: string; startAtUtc: Date } {
  const slotStartAt = slot?.start_at ? new Date(slot.start_at) : null;
  const hasFutureStartAt = slotStartAt && !isNaN(slotStartAt.getTime()) && slotStartAt.getTime() > fromUtc.getTime();
  const anchorUtc = hasFutureStartAt ? new Date(slotStartAt!.getTime() - 1000) : fromUtc;
  const baseCstDate = utcToCstParts(anchorUtc).cstDate;
  const startTimeStr =
    slot?.start_time ||
    (slotStartAt && !isNaN(slotStartAt.getTime()) ? utcToCstParts(slotStartAt).timeStr : "10:00 AM");
  const targetDay = String(slot?.day_of_week || "").trim().toLowerCase();

  if (targetDay) {
    for (let offset = 0; offset <= 7; offset++) {
      const candDate = addDaysToIsoDate(baseCstDate, offset);
      const weekday = new Date(`${candDate}T12:00:00Z`)
        .toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })
        .trim()
        .toLowerCase();
      if (weekday === targetDay) {
        const candStart = cstDateTimeToUtc(candDate, startTimeStr);
        if (candStart.getTime() > fromUtc.getTime() && (!hasFutureStartAt || candStart.getTime() >= slotStartAt!.getTime() - 60000)) {
          return { sessionDate: candDate, startAtUtc: candStart };
        }
      }
    }
  }

  // Fallback if slot has no day_of_week: use start_at (if future) or next calendar week from fromUtc
  if (hasFutureStartAt) {
    return {
      sessionDate: utcToCstParts(slotStartAt!).cstDate,
      startAtUtc: slotStartAt!
    };
  }
  const fallbackDate = addDaysToIsoDate(utcToCstParts(fromUtc).cstDate, 1);
  return {
    sessionDate: fallbackDate,
    startAtUtc: cstDateTimeToUtc(fallbackDate, startTimeStr)
  };
}

function parseSlotTimeMinutes(timeStr: string): number {
  const clean = String(timeStr || "").trim().toUpperCase();
  const ampm = clean.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (ampm && ampm[1] && ampm[2] && ampm[3]) {
    let h = parseInt(ampm[1], 10);
    const m = parseInt(ampm[2], 10);
    if (ampm[3] === "PM" && h < 12) h += 12;
    if (ampm[3] === "AM" && h === 12) h = 0;
    return h * 60 + m;
  }
  const m24 = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (m24 && m24[1] && m24[2]) {
    return parseInt(m24[1], 10) * 60 + parseInt(m24[2], 10);
  }
  return 0;
}

function doSlotWindowsOverlap(startA: string, endA: string, startB: string, endB: string): boolean {
  const sA = parseSlotTimeMinutes(startA);
  let eA = parseSlotTimeMinutes(endA);
  const sB = parseSlotTimeMinutes(startB);
  let eB = parseSlotTimeMinutes(endB);
  if (eA <= sA) eA += 60;
  if (eB <= sB) eB += 60;
  return Math.max(sA, sB) < Math.min(eA, eB);
}

function getSlotStartTimeStr(slot: any): string {
  if (slot?.start_time) return String(slot.start_time);
  if (slot?.start_at) {
    const d = new Date(slot.start_at);
    if (!isNaN(d.getTime())) return utcToCstParts(d).timeStr;
  }
  return "10:00 AM";
}

/**
 * Calculates how many tokens billed to a booking belong to UNCONSUMED future sessions
 * (sessions whose start timestamp is strictly after cancelTime). Sessions already
 * started/occurred (attended or missed) remain consumed and are not refunded.
 */
async function computeUnconsumedBookingTokens(params: {
  bookingId: string;
  studentId: string;
  slot: any;
  fallbackQty: number;
  cancelTime: Date;
}): Promise<{
  unconsumedTokens: number;
  consumedSessions: number;
  unconsumedSessions: number;
}> {
  const { bookingId, studentId, slot, fallbackQty, cancelTime } = params;
  const startTimeStr = getSlotStartTimeStr(slot);
  let ledgerRows: any[] = [];
  try {
    const { data } = await supabaseAdmin
      .from("token_ledger")
      .select("id, reason, ref, delta, hours, created_at")
      .eq("student_id", studentId);
    ledgerRows = Array.isArray(data) ? data : [];
  } catch {
    ledgerRows = [];
  }

  // Idempotency guard: if this booking was already refunded, return 0
  const alreadyRefunded = ledgerRows.some(
    (r) =>
      String(r.reason || "").toUpperCase() === "REFUND" &&
      String(r.ref || "") === `cancel-booking:${bookingId}`
  );
  if (alreadyRefunded) {
    return { unconsumedTokens: 0, consumedSessions: 0, unconsumedSessions: 0 };
  }

  const sessionPrefix = `session-bill:${bookingId}:`;
  const sessionCharges = ledgerRows.filter((r) => {
    const refStr = String(r.ref || "");
    const amt = Number(r.delta ?? r.hours ?? 0);
    return refStr.startsWith(sessionPrefix) && amt < 0;
  });

  if (sessionCharges.length > 0) {
    let unconsumedTokens = 0;
    let consumedSessions = 0;
    let unconsumedSessions = 0;

    for (const row of sessionCharges) {
      const sessionDate = String(row.ref).slice(sessionPrefix.length).slice(0, 10);
      const qty = Math.max(1, Math.round(Math.abs(Number(row.delta ?? row.hours ?? fallbackQty))));
      const sessionStartUtc = /^\d{4}-\d{2}-\d{2}$/.test(sessionDate)
        ? cstDateTimeToUtc(sessionDate, startTimeStr)
        : null;

      if (sessionStartUtc && sessionStartUtc.getTime() > cancelTime.getTime()) {
        unconsumedTokens += qty;
        unconsumedSessions++;
      } else {
        consumedSessions++;
      }
    }

    return { unconsumedTokens, consumedSessions, unconsumedSessions };
  }

  // Legacy single-charge compatibility (`booking:<bookingId>`)
  const legacyCharge = ledgerRows.find((r) => String(r.ref || "") === `booking:${bookingId}`);
  if (legacyCharge) {
    const slotStart = slot?.start_at ? new Date(slot.start_at) : null;
    if (!slotStart || isNaN(slotStart.getTime()) || slotStart.getTime() > cancelTime.getTime()) {
      const qty = Math.max(1, Math.round(Math.abs(Number(legacyCharge.delta ?? legacyCharge.hours ?? fallbackQty))));
      return { unconsumedTokens: qty, consumedSessions: 0, unconsumedSessions: 1 };
    }
    return { unconsumedTokens: 0, consumedSessions: 1, unconsumedSessions: 0 };
  }

  return { unconsumedTokens: 0, consumedSessions: 0, unconsumedSessions: 0 };
}

export class ScheduleSlotService {
  /**
   * List schedule slots from canonical public.schedules enriched with course, teacher, and student_enrollments.
   */
  static async listSlots(filters?: {
    course_id?: string;
    teacher_id?: string;
    status?: string;
    day_of_week?: string;
    date?: string;
  }): Promise<ScheduleSlotDto[]> {
    let query = supabaseAdmin
      .from("schedules")
      .select("*")
      .order("created_at", { ascending: true });

    if (filters?.course_id && filters.course_id !== "ALL") {
      query = query.eq("course_id", filters.course_id);
    }
    if (filters?.teacher_id && filters.teacher_id !== "ALL") {
      query = query.eq("teacher_id", filters.teacher_id);
    }
    if (filters?.status && filters.status !== "ALL") {
      query = query.eq("status", filters.status);
    }

    let { data: rawSlots, error: slotsErr } = await query;
    if (slotsErr) {
      if (slotsErr.message?.includes("schema cache") || slotsErr.code === "42P01" || slotsErr.message?.includes("fetch failed")) {
        console.warn("Notice: schedules table query fallback to local store:", slotsErr.message);
        rawSlots = inMemoryScheduleStore.filter(s => {
          if (filters?.course_id && filters.course_id !== "ALL" && s.course_id !== filters.course_id) return false;
          if (filters?.teacher_id && filters.teacher_id !== "ALL" && s.teacher_id !== filters.teacher_id) return false;
          if (filters?.status && filters.status !== "ALL" && s.status !== filters.status) return false;
          return true;
        });
        slotsErr = null as any;
      } else {
        throw new Error(`Failed to list schedules: ${slotsErr.message}`);
      }
    }

    if (!rawSlots || rawSlots.length === 0) {
      return [];
    }

    // 2. Fetch courses map
    const { data: courses } = await supabaseAdmin
      .from("courses")
      .select("id, name, course_code");
    const courseMap = new Map((courses || []).map(c => [c.id, c]));

    // 3. Fetch teachers map (include teacher_id_code and user_id for rock-solid faculty matching)
    const { data: teachers } = await supabaseAdmin
      .from("teachers")
      .select("id, teacher_id_code, user_id, name, email, phone");
    const teacherMap = new Map((teachers || []).map(t => [t.id, t]));

    // 4. Fetch active and paused enrollments with students from canonical student_enrollments
    const slotIds = rawSlots.map(s => s.id);
    const { data: enrollments } = await supabaseAdmin
      .from("student_enrollments")
      .select(`
        id,
        slot_id,
        student_id,
        status,
        hours_total,
        created_at,
        students ( id, name, student_id_code, email )
      `)
      .in("slot_id", slotIds)
      .in("status", ["ACTIVE", "PAUSED_NO_HOURS"]);

    const enrollmentsBySlot = new Map<string, any[]>();
    for (const enr of enrollments || []) {
      if (enr.slot_id) {
        if (!enrollmentsBySlot.has(enr.slot_id)) {
          enrollmentsBySlot.set(enr.slot_id, []);
        }
        enrollmentsBySlot.get(enr.slot_id)!.push(enr);
      }
    }

    // 5. Enrich and format slots
    const results: ScheduleSlotDto[] = rawSlots.map(slot => {
      const course = courseMap.get(slot.course_id);
      const teacher = teacherMap.get(slot.teacher_id);
      const slotEnrollments = enrollmentsBySlot.get(slot.id) || [];

      let startUtcStr = slot.start_at;
      let endUtcStr = slot.end_at;

      if (!startUtcStr || !endUtcStr) {
        const dateCst = new Date().toISOString().slice(0, 10);
        const sDate = cstDateTimeToUtc(dateCst, slot.start_time || "10:00 AM");
        const dur = Number(slot.duration_hours || 1.0);
        const eDate = new Date(sDate.getTime() + dur * 3600 * 1000);
        startUtcStr = sDate.toISOString();
        endUtcStr = eDate.toISOString();
      }

      const startUtc = new Date(startUtcStr);
      const endUtc = new Date(endUtcStr);
      const startParts = utcToCstParts(startUtc);
      const endParts = utcToCstParts(endUtc);

      const mappedStudents = slotEnrollments.map((e: any) => {
        const sInfo = Array.isArray(e.students) ? e.students[0] : e.students;
        return {
          booking_id: e.id,
          student_id: e.student_id,
          student_name: sInfo?.name || "Student",
          student_code: sInfo?.student_id_code || "",
          email: sInfo?.email || "",
          status: e.status,
          tokens_reserved: Number(e.hours_total || slot.duration_hours || 1.0)
        };
      });

      const bookedCount = mappedStudents.filter(s => s.status === "ACTIVE").length;
      const maxStudents = Number(slot.max_capacity || slot.max_students || 15);
      const sessionType: "GROUP" | "PRIVATE" =
        String(slot.session_type || "").toUpperCase() === "PRIVATE" || maxStudents === 1
          ? "PRIVATE"
          : "GROUP";
      const availableSeats = Math.max(0, maxStudents - bookedCount);

      return {
        id: slot.id,
        course_id: slot.course_id,
        course_name: slot.course_name || course?.name || "General Course",
        course_code: course?.course_code || "",
        teacher_id: slot.teacher_id || "",
        teacher_name: slot.teacher_name || teacher?.name || "Unassigned Faculty",
        teacher_email: teacher?.email || "",
        teacher_id_code: teacher?.teacher_id_code || "",
        teacher_user_id: teacher?.user_id || "",
        grade: slot.grade_range || slot.grade || "All Grades",
        start_at: startUtcStr,
        end_at: endUtcStr,
        duration_hours: Number(slot.duration_hours || 1.0),
        max_students: maxStudents,
        max_capacity: maxStudents,
        session_type: sessionType,
        assigned_student_id: slot.assigned_student_id || (sessionType === "PRIVATE" ? mappedStudents[0]?.student_id || null : null),
        assigned_student_name: slot.assigned_student_name || (sessionType === "PRIVATE" ? mappedStudents[0]?.student_name || null : null),
        booked_count: bookedCount,
        available_seats: availableSeats,
        status: slot.status || (slot.is_active ? "active" : "cancelled"),
        notes: slot.notes || slot.room || "",
        day_of_week: slot.day_of_week || startParts.dayOfWeek,
        start_time: slot.start_time || startParts.timeStr,
        end_time: slot.end_time || endParts.timeStr,
        time_slot: slot.time_slot || `${startParts.timeStr} - ${endParts.timeStr}`,
        cst_date: startParts.cstDate,
        students: mappedStudents,
        created_at: slot.created_at,
        updated_at: slot.updated_at
      };
    });

    if (filters?.day_of_week && filters.day_of_week !== "ALL") {
      const dLower = filters.day_of_week.toLowerCase().trim();
      return results.filter(r => r.day_of_week.toLowerCase() === dLower);
    }

    if (filters?.date) {
      return results.filter(r => r.cst_date === filters.date);
    }

    return results;
  }

  /**
   * Create a schedule slot in canonical public.schedules
   */
  static async createSlot(payload: CreateSlotPayload): Promise<ScheduleSlotDto> {
    if (!payload.course_id && !payload.course_name) throw new Error("Course ID or Course Name is required.");

    const isUUID = (str?: any): boolean =>
      typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

    // Validate course exists
    let course: any = null;
    if (payload.course_id) {
      if (isUUID(payload.course_id)) {
        const { data } = await supabaseAdmin.from("courses").select("id, name, status").eq("id", payload.course_id).maybeSingle();
        course = data;
      } else {
        const { data } = await supabaseAdmin.from("courses").select("id, name, status").or(`course_code.eq.${payload.course_id},name.ilike.${payload.course_id}`).maybeSingle();
        course = data;
      }
    }
    if (!course && payload.course_name) {
      const { data } = await supabaseAdmin.from("courses").select("id, name, status").ilike("name", payload.course_name.trim()).maybeSingle();
      course = data;
    }

    const courseId = course?.id || payload.course_id;
    const courseName = course?.name || payload.course_name || "Course";

    if (course?.status && course.status.toLowerCase() === "archived") {
      throw new Error("Cannot schedule slots for an archived course.");
    }

    // Resolve teacher if assigned
    const isOpen = payload.open_for_teachers === true || !payload.teacher_id;
    let effectiveTeacherId: string | null = null;
    let teacherName = "Unassigned Faculty";

    if (!isOpen && payload.teacher_id && payload.teacher_id.trim() !== "") {
      let teacher: any = null;
      if (isUUID(payload.teacher_id)) {
        const { data } = await supabaseAdmin.from("teachers").select("id, name, status").eq("id", payload.teacher_id).maybeSingle();
        teacher = data;
      } else {
        const { data } = await supabaseAdmin.from("teachers").select("id, name, status").or(`id.eq.${payload.teacher_id},teacher_id_code.eq.${payload.teacher_id},name.ilike.${payload.teacher_id}`).maybeSingle();
        teacher = data;
      }

      if (teacher?.status && teacher.status.toLowerCase() === "archived") {
        throw new Error("Cannot schedule slots for an archived teacher.");
      }
      if (teacher) {
        effectiveTeacherId = teacher.id;
        teacherName = teacher.name;
      } else {
        effectiveTeacherId = payload.teacher_id.trim();
        if (payload.teacher_name) teacherName = payload.teacher_name;
      }
    }

    // Compute start_at and end_at in UTC
    let startUtc: Date;
    let endUtc: Date;
    let durationHours = payload.duration_hours || 1.0;

    // Validate duration: whole number of hours from 1 to 4 (TASK 18)
    if (![1, 2, 3, 4].includes(durationHours)) {
      throw new Error(`Invalid duration: ${durationHours} hours. Class length must be a whole number of hours from 1 to 4.`);
    }

    if (payload.start_at && payload.end_at) {
      startUtc = new Date(payload.start_at);
      endUtc = new Date(payload.end_at);
    } else if (payload.date_cst && payload.start_time_cst) {
      startUtc = cstDateTimeToUtc(payload.date_cst, payload.start_time_cst);
      endUtc = new Date(startUtc.getTime() + durationHours * 3600 * 1000);
    } else {
      throw new Error("Missing start time or date for schedule slot.");
    }

    if (endUtc <= startUtc) {
      throw new Error("End time must be after start time.");
    }

    const startParts = utcToCstParts(startUtc);
    const endParts = utcToCstParts(endUtc);
    const requestedSessionType: "GROUP" | "PRIVATE" =
      String(payload.session_type || "").toUpperCase() === "PRIVATE" ? "PRIVATE" : "GROUP";
    // Private 1-on-1 tutoring strictly allows 1 student per slot (max_capacity forced to 1)
    const maxStudents = requestedSessionType === "PRIVATE"
      ? 1
      : Math.max(1, payload.max_capacity || payload.max_students || 15);
    const effectiveSessionType: "GROUP" | "PRIVATE" = maxStudents === 1 ? "PRIVATE" : requestedSessionType;
    const assignedStudentId = effectiveSessionType === "PRIVATE" && payload.assigned_student_id
      ? String(payload.assigned_student_id).trim() || null
      : null;
    const assignedStudentName = effectiveSessionType === "PRIVATE" && payload.assigned_student_name
      ? String(payload.assigned_student_name).trim() || null
      : null;
    const roomLabel = String(payload.room || payload.notes || "").trim();

    // Application-level collision guard (teacher + room + assigned private student time-window overlap)
    // Allows the SAME teacher to teach multiple private students on the same day at non-overlapping times (e.g. 4pm & 7pm).
    try {
      const { data: activeRows } = await supabaseAdmin
        .from("schedules")
        .select("id, course_name, teacher_id, teacher_name, room, notes, day_of_week, start_time, end_time, start_at, end_at, is_active, status, assigned_student_id, assigned_student_name")
        .eq("is_active", true)
        .neq("status", "cancelled");

      for (const existing of activeRows || []) {
        if (existing.is_active === false || existing.status === "cancelled") continue;
        const exDay = String(existing.day_of_week || (existing.start_at ? utcToCstParts(new Date(existing.start_at)).dayOfWeek : "")).trim().toLowerCase();
        if (exDay !== startParts.dayOfWeek.toLowerCase()) continue;

        const exStart = existing.start_time || (existing.start_at ? utcToCstParts(new Date(existing.start_at)).timeStr : "");
        const exEnd = existing.end_time || (existing.end_at ? utcToCstParts(new Date(existing.end_at)).timeStr : "");
        if (!exStart || !exEnd || !doSlotWindowsOverlap(startParts.timeStr, endParts.timeStr, exStart, exEnd)) continue;

        if (!isOpen && effectiveTeacherId && existing.teacher_id === effectiveTeacherId) {
          throw new Error(`Teacher Collision: ${existing.teacher_name || teacherName} is already scheduled for '${existing.course_name || "another class"}' on ${startParts.dayOfWeek} (${exStart} - ${exEnd}).`);
        }
        if (assignedStudentId && existing.assigned_student_id && String(existing.assigned_student_id) === assignedStudentId) {
          throw new Error(`Student Collision: ${assignedStudentName || existing.assigned_student_name || "This student"} already has a private class on ${startParts.dayOfWeek} (${exStart} - ${exEnd}).`);
        }
        const exRoom = String(existing.room || existing.notes || "").trim().toLowerCase();
        if (roomLabel && exRoom && exRoom === roomLabel.toLowerCase()) {
          throw new Error(`Room Collision: ${roomLabel} is already booked for '${existing.course_name || "another class"}' on ${startParts.dayOfWeek} (${exStart} - ${exEnd}).`);
        }
      }
    } catch (colErr: any) {
      if (colErr?.message?.includes("Collision")) {
        throw colErr;
      }
    }

    const slotId = await generateSequentialCode(
      "schedules",
      "id",
      "TGSC",
      3,
      inMemoryScheduleStore.map((s) => s.id || "")
    );

    // Insert slot into canonical public.schedules
    const insertPayload: Record<string, any> = {
      id: slotId,
      course_id: courseId,
      course_name: courseName,
      teacher_id: isOpen ? null : effectiveTeacherId,
      teacher_name: isOpen ? "Unassigned Faculty" : teacherName,
      day_of_week: startParts.dayOfWeek,
      start_time: startParts.timeStr,
      end_time: endParts.timeStr,
      time_slot: `${startParts.timeStr} - ${endParts.timeStr}`,
      duration_hours: durationHours,
      max_capacity: maxStudents,
      session_type: effectiveSessionType,
      assigned_student_id: assignedStudentId,
      assigned_student_name: assignedStudentName,
      room: payload.room ? String(payload.room).trim() : "",
      notes: payload.notes || "",
      location: payload.location || "Main Academic Center",
      grade_range: payload.grade || "All Grades",
      start_at: startUtc.toISOString(),
      end_at: endUtc.toISOString(),
      status: "active",
      is_active: true,
      open_for_teachers: isOpen,
      program: (payload as any).program || (payload as any).program_type || "TUTORING"
    };

    let { data: newSlot, error: insertErr } = await supabaseAdmin
      .from("schedules")
      .insert(insertPayload)
      .select()
      .maybeSingle();

    // Retry loop for missing columns in Supabase schema cache
    while (insertErr && insertErr.message?.includes("column of 'schedules' in the schema cache")) {
      const match = insertErr.message.match(/Could not find the '([^']+)' column/);
      if (match && match[1] && match[1] in insertPayload) {
        delete insertPayload[match[1]];
        const retry = await supabaseAdmin.from("schedules").insert(insertPayload).select().maybeSingle();
        newSlot = retry.data;
        insertErr = retry.error;
      } else {
        break;
      }
    }

    // If teacher_id violated NOT NULL constraint when open for teachers
    if (insertErr && insertErr.message?.includes("teacher_id") && insertErr.message?.includes("not-null")) {
      insertPayload.teacher_id = "unassigned";
      insertPayload.teacher_name = "Unassigned Faculty";
      const retry = await supabaseAdmin.from("schedules").insert(insertPayload).select().maybeSingle();
      newSlot = retry.data;
      insertErr = retry.error;
    }

    // If schedules table missing in cache or offline, fallback to in-memory store
    if (insertErr && (insertErr.message?.includes("table 'public.schedules' in the schema cache") || insertErr.code === "42P01" || insertErr.message?.includes("fetch failed"))) {
      console.warn("Notice: public.schedules not found in cache, persisting slot in memory fallback.");
      newSlot = { id: slotId, ...insertPayload };
      inMemoryScheduleStore.push(newSlot);
      insertErr = null as any;
    }

    if (insertErr) {
      if (
        insertErr.code === "23P01" ||
        insertErr.message?.includes("no_teacher_slot_collision") ||
        insertErr.message?.includes("Teacher collision")
      ) {
        throw new Error(`Teacher Collision: Teacher is already scheduled for another class during this time.`);
      }
      throw new Error(`Failed to create schedule slot: ${insertErr.message}`);
    }

    const effectiveSlot = newSlot || {
      id: slotId,
      ...insertPayload
    };

    void recordDomainEvent({
      type: "slot.created",
      entity: "schedules",
      entity_id: effectiveSlot.id,
      payload: {
        course_id: effectiveSlot.course_id,
        teacher_id: effectiveSlot.teacher_id,
        duration_hours: durationHours,
        max_capacity: maxStudents,
        session_type: effectiveSessionType,
        assigned_student_id: assignedStudentId
      }
    });

    // Automatic schedule-created notifications:
    // - Always: assigned teacher (if real email) + admin (tglbiz101@gmail.com)
    // - If PRIVATE 1-on-1: + assigned student (if real email)
    // - If GROUP: + all active students holding > 0 credits for this course
    try {
      const isRealAddr = (e?: string | null) =>
        Boolean(e && e.includes("@") && !e.toLowerCase().endsWith("@login.topgrade.local") && !e.toLowerCase().endsWith(".local"));
      const esc = (v: unknown) =>
        String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

      const recipients: Array<{ role: "TEACHER" | "STUDENT" | "ADMIN"; email: string; name: string }> = [];
      const seen = new Set<string>();
      const skippedRecipients: Array<{ role: string; name?: string; reason: string }> = [];
      const addRec = (role: "TEACHER" | "STUDENT" | "ADMIN", email?: string | null, name?: string) => {
        const clean = String(email || "").trim().toLowerCase();
        if (!clean || !isRealAddr(clean)) {
          skippedRecipients.push({ role, name: name || role, reason: "No real email on file" });
          return;
        }
        if (seen.has(clean)) return;
        seen.add(clean);
        recipients.push({ role, email: clean, name: name || role });
      };

      // 1. Admin always
      addRec("ADMIN", getPrimaryAdminEmail(), "Administrator");

      // 2. Teacher (if assigned)
      let resolvedTeacherEmail = "";
      if (!isOpen && effectiveSlot.teacher_id) {
        try {
          const { data: tchRow } = await supabaseAdmin
            .from("teachers")
            .select("name, email")
            .eq("id", effectiveSlot.teacher_id)
            .maybeSingle();
          resolvedTeacherEmail = String(tchRow?.email || "");
          addRec("TEACHER", resolvedTeacherEmail, tchRow?.name || effectiveSlot.teacher_name || "Teacher");
        } catch {
          skippedRecipients.push({ role: "TEACHER", name: effectiveSlot.teacher_name || "Teacher", reason: "Teacher lookup failed" });
        }
      }

      // 3. Students based on session type
      if (effectiveSessionType === "PRIVATE") {
        if (assignedStudentId) {
          try {
            const { data: stuRow } = await supabaseAdmin
              .from("students")
              .select("name, email")
              .eq("id", assignedStudentId)
              .maybeSingle();
            addRec("STUDENT", stuRow?.email, stuRow?.name || assignedStudentName || "Student");
          } catch {
            skippedRecipients.push({ role: "STUDENT", name: assignedStudentName || "Student", reason: "Student lookup failed" });
          }
        }
      } else {
        // GROUP: notify all active students holding > 0 credits for this course
        try {
          const { data: walletRows } = await supabaseAdmin
            .from("token_wallets")
            .select("student_id, balance")
            .eq("course_id", effectiveSlot.course_id);
          const creditStudentIds = Array.from(
            new Set(
              (walletRows || [])
                .filter((w: any) => Number(w.balance || 0) > 0 && w.student_id)
                .map((w: any) => String(w.student_id))
            )
          );
          if (creditStudentIds.length > 0) {
            const { data: stuRows } = await supabaseAdmin
              .from("students")
              .select("id, name, email, status")
              .in("id", creditStudentIds);
            for (const s of (stuRows || []) as any[]) {
              const st = String(s.status || "ACTIVE").toUpperCase();
              if (st === "INACTIVE" || st === "ARCHIVED" || st === "DELETED") continue;
              addRec("STUDENT", s.email, s.name || "Student");
            }
          }
        } catch (wErr: any) {
          console.warn("[ScheduleCreatedEmail] Group wallet lookup notice:", wErr?.message);
        }
      }

      if (recipients.length > 0) {
        const typeLabel = effectiveSessionType === "PRIVATE" ? "Private 1-on-1 Class" : "Group Class";
        const subject = `📅 ${typeLabel} Scheduled: ${effectiveSlot.course_name} (${effectiveSlot.day_of_week} ${effectiveSlot.time_slot})`;
        const lines = [
          `<li><strong>Course:</strong> ${esc(effectiveSlot.course_name)}</li>`,
          `<li><strong>Type:</strong> ${effectiveSessionType === "PRIVATE" ? "1-on-1 Private Tutoring" : `Group (max ${maxStudents})`}</li>`,
          `<li><strong>Day &amp; Time:</strong> ${esc(effectiveSlot.day_of_week)} ${esc(effectiveSlot.time_slot)}</li>`,
          effectiveSlot.teacher_name ? `<li><strong>Teacher:</strong> ${esc(effectiveSlot.teacher_name)}</li>` : "",
          effectiveSessionType === "PRIVATE" && assignedStudentName ? `<li><strong>Student:</strong> ${esc(assignedStudentName)}</li>` : "",
          effectiveSlot.room ? `<li><strong>Room:</strong> ${esc(effectiveSlot.room)}</li>` : ""
        ].filter(Boolean).join("");
        const message = `<strong>${esc(typeLabel)} Scheduled</strong><br><ul style="margin:8px 0;padding-left:18px;line-height:1.6;">${lines}</ul>`;

        await dispatchMultiChannelNotification({
          eventType: "ADMISSION_APPROVED",
          subject,
          message,
          escapeMessage: false,
          recipients
        });

        await logEmail(
          "SCHEDULE_CREATED",
          effectiveSlot.id,
          instituteToday(),
          recipients.map(r => r.email),
          subject,
          "sent",
          undefined,
          `${typeLabel} — ${effectiveSlot.course_name} (${effectiveSlot.day_of_week} ${effectiveSlot.time_slot})`,
          { sessionType: effectiveSessionType, skippedRecipients }
        );
      }
    } catch (emailErr: any) {
      console.warn("[ScheduleCreatedEmail] Notice:", emailErr?.message);
    }

    const createdList = await this.listSlots({ course_id: effectiveSlot.course_id });
    const enriched = createdList.find(s => s.id === effectiveSlot.id);
    return enriched || (effectiveSlot as any);
  }

  /**
   * Update a schedule slot in canonical public.schedules
   */
  static async updateSlot(
    slotId: string,
    payload: Partial<CreateSlotPayload> & { status?: "active" | "archived" | "cancelled" }
  ): Promise<ScheduleSlotDto> {
    const { data: existing, error: existErr } = await supabaseAdmin
      .from("schedules")
      .select("*")
      .eq("id", slotId)
      .single();
    if (existErr || !existing) throw new Error("Schedule slot not found.");

    // Count active enrollments
    const { count: activeEnrollmentsCount } = await supabaseAdmin
      .from("student_enrollments")
      .select("*", { count: "exact", head: true })
      .eq("slot_id", slotId)
      .eq("status", "ACTIVE");

    const activeCount = activeEnrollmentsCount || 0;

    if (payload.max_students !== undefined && payload.max_students < activeCount) {
      throw new Error(`Cannot decrease capacity to ${payload.max_students}: slot currently has ${activeCount} active student enrollments.`);
    }

    const updates: any = { updated_at: new Date().toISOString() };
    if (payload.max_students !== undefined) updates.max_capacity = payload.max_students;
    if (payload.notes !== undefined) {
      updates.notes = payload.notes;
      updates.room = payload.notes;
    }
    if (payload.status) updates.status = payload.status;
    if (payload.grade) updates.grade_range = payload.grade;

    if (payload.duration_hours) {
      if (![1, 2, 3, 4].includes(payload.duration_hours)) {
        throw new Error("Class length must be a whole number of hours from 1 to 4.");
      }
      updates.duration_hours = payload.duration_hours;
    }

    if (payload.start_at && payload.end_at) {
      updates.start_at = payload.start_at;
      updates.end_at = payload.end_at;
      const sDate = new Date(payload.start_at);
      const eDate = new Date(payload.end_at);
      const sParts = utcToCstParts(sDate);
      const eParts = utcToCstParts(eDate);
      updates.day_of_week = sParts.dayOfWeek;
      updates.start_time = sParts.timeStr;
      updates.end_time = eParts.timeStr;
      updates.time_slot = `${sParts.timeStr} - ${eParts.timeStr}`;
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("schedules")
      .update(updates)
      .eq("id", slotId)
      .select()
      .single();

    if (updateErr) {
      throw new Error(`Failed to update schedule slot: ${updateErr.message}`);
    }

    void recordDomainEvent({
      type: "slot.updated",
      entity: "schedules",
      entity_id: slotId,
      payload: updates
    });

    const updatedList = await this.listSlots();
    const enriched = updatedList.find(s => s.id === updated.id);
    if (!enriched) throw new Error("Slot updated but failed to retrieve record.");
    return enriched;
  }

  /**
   * Cancels a schedule slot, ends enrollments, refunds ONLY unconsumed future session tokens, and notifies attendees.
   */
  static async cancelSlot(slotId: string, cancelledBy?: string, reason?: string, nowOverride?: Date) {
    const cancelTime = nowOverride || new Date();
    const { data: slot, error: sErr } = await supabaseAdmin
      .from("schedules")
      .select("*")
      .eq("id", slotId)
      .single();
    if (sErr || !slot) throw new Error("Schedule slot not found.");
    if (slot.status === "cancelled") throw new Error("Schedule slot is already cancelled.");

    await supabaseAdmin
      .from("schedules")
      .update({ status: "cancelled", is_active: false, updated_at: cancelTime.toISOString() })
      .eq("id", slotId);

    const { data: enrollments } = await supabaseAdmin
      .from("student_enrollments")
      .select("id, student_id, course_id, hours_total, students(id, name, email, parent_emails)")
      .eq("slot_id", slotId)
      .in("status", ["ACTIVE", "PAUSED_NO_HOURS"]);

    const enrList = enrollments || [];
    const count = enrList.length;

    await supabaseAdmin
      .from("student_enrollments")
      .update({ status: "ENDED", end_date: cancelTime.toISOString(), updated_at: cancelTime.toISOString() })
      .eq("slot_id", slotId)
      .in("status", ["ACTIVE", "PAUSED_NO_HOURS"]);

    await supabaseAdmin
      .from("attendance")
      .update({ status: "cancelled" })
      .eq("schedule_id", slotId)
      .eq("status", "scheduled");

    let tokensReleased = 0;
    const notifyStudents: Array<{ id: string; name: string; email?: string; parentEmails?: string[] }> = [];

    for (const enr of enrList as any[]) {
      const qty = Math.max(1, Math.round(Number(enr.hours_total || slot.duration_hours || 1)));
      try {
        const { unconsumedTokens } = await computeUnconsumedBookingTokens({
          bookingId: enr.id,
          studentId: enr.student_id,
          slot,
          fallbackQty: qty,
          cancelTime
        });
        if (unconsumedTokens > 0) {
          const refund = await applyTokens({
            studentId: enr.student_id,
            courseId: String(enr.course_id || slot.course_id),
            delta: unconsumedTokens,
            reason: "REFUND",
            ref: `cancel-booking:${enr.id}`,
            note: reason
              ? `Slot cancelled: ${reason}`
              : `Schedule slot cancelled (+${unconsumedTokens} unconsumed session token(s) refunded)`,
            by: cancelledBy || "admin"
          });
          if (refund.applied) {
            tokensReleased += unconsumedTokens;
          }
        }
      } catch (refErr: any) {
        console.warn("[cancelSlot] Token refund notice:", refErr?.message);
      }

      const stuObj = Array.isArray(enr.students) ? enr.students[0] : enr.students;
      if (stuObj) {
        notifyStudents.push({
          id: String(stuObj.id || enr.student_id || ""),
          name: stuObj.name || "Student",
          ...(stuObj.email ? { email: stuObj.email } : {}),
          parentEmails: Array.isArray(stuObj.parent_emails) ? stuObj.parent_emails : []
        });
      }
    }

    if (notifyStudents.length > 0) {
      void sendScheduleClassEvent({
        actionType: "CLASS_CANCELLED",
        courseName: slot.course_name || "Class",
        dayOfWeek: slot.day_of_week || "",
        timeSlot: slot.time_slot || `${slot.start_time || ""} - ${slot.end_time || ""}`,
        room: slot.notes || "Room 101",
        teacherName: slot.teacher_name || "Instructor",
        ...(slot.teacher_email ? { teacherEmail: slot.teacher_email } : {}),
        students: notifyStudents,
        cancellationReason: reason || "Schedule slot cancelled by administrator (unconsumed session tokens refunded)"
      }).catch(() => undefined);
    }

    void recordDomainEvent({
      type: "slot.cancelled",
      entity: "schedules",
      entity_id: slotId,
      payload: {
        course_id: slot.course_id,
        course_name: slot.course_name,
        affected_students: enrList,
        tokens_released: tokensReleased,
        reason
      }
    });

    return {
      success: true,
      bookingsCancelled: count,
      tokensReleased
    };
  }

  /**
   * Enrolls a student in a recurring slot (Option A per-session billing + PAUSED_NO_HOURS guard):
   * Requires accepted course registration, active slot + free seat, hours balance >= 1 upcoming session.
   * Charges ONLY the first upcoming weekly session at registration; subsequent weekly sessions are
   * billed ~24h before occurrence by billUpcomingSessions().
   */
  static async bookSlot(
    studentId: string,
    slotId: string,
    opts?: { skipApprovalCheck?: boolean; nowOverride?: Date }
  ) {
    const now = opts?.nowOverride || new Date();
    const { data: slot, error: sErr } = await supabaseAdmin
      .from("schedules")
      .select("*")
      .eq("id", slotId)
      .single();
    if (sErr || !slot || slot.status === "cancelled" || slot.is_active === false) {
      throw new Error("Class schedule slot not found or inactive.");
    }

    // Private 1-on-1 reservation guard: if assigned to a specific student, block other students
    const isPrivateSlot =
      String(slot.session_type || "").toUpperCase() === "PRIVATE" ||
      Number(slot.max_capacity || slot.max_students || 15) === 1;
    if (isPrivateSlot && slot.assigned_student_id && String(slot.assigned_student_id) !== String(studentId)) {
      throw new Error(
        `This private 1-on-1 session is reserved for ${slot.assigned_student_name || "another student"}.`
      );
    }

    const { data: course } = await supabaseAdmin
      .from("courses")
      .select("*")
      .eq("id", slot.course_id)
      .single();
    if (!course || course.status === "archived") {
      throw new Error("Associated course is archived or inactive.");
    }

    if (!opts?.skipApprovalCheck) {
      const accepted = await isStudentAcceptedForCourse(studentId, String(slot.course_id));
      let hasExistingCourseEnrollment = false;
      if (!accepted) {
        const { data: priorCourseEnr } = await supabaseAdmin
          .from("student_enrollments")
          .select("id")
          .eq("student_id", studentId)
          .eq("course_id", slot.course_id)
          .in("status", ["ACTIVE", "COMPLETED"])
          .limit(1);
        hasExistingCourseEnrollment = Boolean(priorCourseEnr && priorCourseEnr.length > 0);
      }
      if (!accepted && !hasExistingCourseEnrollment) {
        throw new Error(
          `Your registration for '${slot.course_name || course.name}' must be accepted by an administrator before booking a schedule slot.`
        );
      }
    }

    // Check capacity: count of ACTIVE enrollments + PAUSED within 14-day hold
    const { data: existingEnr } = await supabaseAdmin
      .from("student_enrollments")
      .select("id, student_id, status, paused_at")
      .eq("slot_id", slotId)
      .in("status", ["ACTIVE", "PAUSED_NO_HOURS"]);

    const activeCount = (existingEnr || []).filter((e: any) => {
      if (e.status === "ACTIVE") return true;
      if (e.status === "PAUSED_NO_HOURS" && e.paused_at) {
        const days = (now.getTime() - new Date(e.paused_at).getTime()) / (1000 * 3600 * 24);
        return days <= 14;
      }
      return true;
    }).length;

    const maxStudents = Number(slot.max_capacity || slot.max_students || 15);
    if (activeCount >= maxStudents) {
      throw new Error("Class is full. Maximum student capacity reached.");
    }

    // Check if student already enrolled in this slot
    const already = (existingEnr || []).find((e: any) => e.student_id === studentId && (e.status === "ACTIVE" || e.status === "PAUSED_NO_HOURS"));
    if (already) {
      throw new Error("Student is already enrolled in this class slot.");
    }

    // Check live course token balance across unified wallets + ledger for the first session
    const requiredTokens = Math.max(1, Math.round(Number(slot.duration_hours || 1.0)));
    const wallets = await getBalances(studentId);
    const courseWallet = wallets.find(w =>
      String(w.courseId) === String(slot.course_id) ||
      String(w.courseName || "").trim().toLowerCase() === String(slot.course_name || course?.name || "").trim().toLowerCase()
    );
    let balance = courseWallet ? Number(courseWallet.balance || 0) : 0;

    if (!courseWallet) {
      const { data: wallet } = await supabaseAdmin
        .from("token_wallets")
        .select("balance")
        .eq("student_id", studentId)
        .eq("course_id", slot.course_id)
        .maybeSingle();
      balance = Number(wallet?.balance || 0);
    }

    balance = Math.max(0, balance);
    if (balance <= 0 || balance < requiredTokens) {
      throw new Error(
        `Out of credits / insufficient tokens for '${slot.course_name || course?.name || "this course"}'. Required for first session: ${requiredTokens} token(s), Available: ${balance} token(s). Please buy course tokens first.`
      );
    }

    // Compute exact date of the first upcoming session occurrence
    const firstSession = getNextSessionOccurrenceUtc(slot, now);

    // Insert enrollment
    const enrollmentId = 'enr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const { data: newEnr, error: enrErr } = await supabaseAdmin
      .from("student_enrollments")
      .insert({
        id: enrollmentId,
        slot_id: slotId,
        student_id: studentId,
        course_id: slot.course_id,
        plan: "HOURS",
        hours_total: requiredTokens,
        status: "ACTIVE",
        created_at: now.toISOString()
      })
      .select()
      .single();

    if (enrErr) {
      throw new Error(`Enrollment failed: ${enrErr.message}`);
    }

    // Deduct tokens ONLY for the first upcoming session; future weekly sessions are billed ~24h before occurrence
    const sessionBillRef = `session-bill:${enrollmentId}:${firstSession.sessionDate}`;
    let deduction: { balance: number; applied: boolean };
    try {
      deduction = await applyTokens({
        studentId,
        courseId: String(slot.course_id),
        delta: -requiredTokens,
        reason: "ADJUSTMENT",
        ref: sessionBillRef,
        note: `Session reservation (${firstSession.sessionDate}): ${slot.course_name || course?.name || "Course"} (${slot.day_of_week || ""} ${slot.time_slot || ""}) — ${requiredTokens} token(s)`,
        by: "schedule-booking",
      });
    } catch (tokErr: any) {
      await supabaseAdmin.from("student_enrollments").delete().eq("id", enrollmentId);
      throw new Error(tokErr?.message || "Failed to reserve tokens for booking.");
    }

    if (!deduction.applied) {
      await supabaseAdmin.from("student_enrollments").delete().eq("id", enrollmentId);
      throw new Error("Could not reserve tokens for this class booking.");
    }

    try {
      await supabaseAdmin
        .from("token_ledger")
        .update({ ref_booking_id: enrollmentId })
        .eq("ref", sessionBillRef);
    } catch {}

    void recordDomainEvent({
      type: "enrollment.created",
      entity: "student_enrollments",
      entity_id: enrollmentId,
      payload: {
        slot_id: slotId,
        student_id: studentId,
        course_id: slot.course_id,
        duration_hours: requiredTokens,
        first_session_date: firstSession.sessionDate,
        tokens_deducted: requiredTokens,
        remaining_balance: deduction.balance
      }
    });

    return {
      success: true,
      bookingId: newEnr.id,
      sessionDate: firstSession.sessionDate,
      sessionStartAt: firstSession.startAtUtc.toISOString(),
      tokensDeducted: requiredTokens,
      balance: deduction.balance
    };
  }

  /**
   * Periodic per-session billing worker (Option A + PAUSED_NO_HOURS):
   * Runs ahead of each weekly recurring occurrence (default 24h window).
   * - Idempotent per (enrollment, sessionDate) via ref `session-bill:<bookingId>:<YYYY-MM-DD>`.
   * - If balance >= slot.duration_hours: debits tokens and keeps/resumes ACTIVE.
   * - If balance < slot.duration_hours: refuses negative balance and transitions enrollment to PAUSED_NO_HOURS.
   */
  static async billUpcomingSessions(opts?: {
    nowUtc?: Date;
    lookaheadHours?: number;
    bookingId?: string;
    slotId?: string;
  }): Promise<{
    billedCount: number;
    pausedCount: number;
    resumedCount: number;
    skippedAlreadyBilled: number;
    billed: Array<{ bookingId: string; studentId: string; sessionDate: string; tokensDeducted: number; balance: number }>;
    paused: Array<{ bookingId: string; studentId: string; sessionDate: string; requiredTokens: number; availableTokens: number }>;
  }> {
    const nowUtc = opts?.nowUtc || new Date();
    const lookaheadMs = Math.max(1, opts?.lookaheadHours ?? 24) * 3600 * 1000;

    let enrQuery = supabaseAdmin
      .from("student_enrollments")
      .select("id, slot_id, student_id, course_id, hours_total, status, paused_at, created_at")
      .in("status", ["ACTIVE", "PAUSED_NO_HOURS"]);
    if (opts?.bookingId) enrQuery = enrQuery.eq("id", opts.bookingId);
    if (opts?.slotId) enrQuery = enrQuery.eq("slot_id", opts.slotId);

    const { data: enrollments } = await enrQuery;
    const enrList = (enrollments || []).filter((e: any) => Boolean(e.slot_id));
    if (enrList.length === 0) {
      return { billedCount: 0, pausedCount: 0, resumedCount: 0, skippedAlreadyBilled: 0, billed: [], paused: [] };
    }

    const slotIds = Array.from(new Set(enrList.map((e: any) => String(e.slot_id))));
    const { data: slotsData } = await supabaseAdmin
      .from("schedules")
      .select("*")
      .in("id", slotIds);
    const slotMap = new Map<string, any>((slotsData || []).map((s: any) => [String(s.id), s]));

    const billed: Array<{ bookingId: string; studentId: string; sessionDate: string; tokensDeducted: number; balance: number }> = [];
    const paused: Array<{ bookingId: string; studentId: string; sessionDate: string; requiredTokens: number; availableTokens: number }> = [];
    let resumedCount = 0;
    let skippedAlreadyBilled = 0;

    for (const enr of enrList as any[]) {
      const slot = slotMap.get(String(enr.slot_id));
      if (!slot || slot.is_active === false || slot.status === "cancelled") continue;

      const nextOcc = getNextSessionOccurrenceUtc(slot, nowUtc);
      const msUntilStart = nextOcc.startAtUtc.getTime() - nowUtc.getTime();
      if (msUntilStart <= 0 || msUntilStart > lookaheadMs) {
        continue; // Outside billing lead window
      }

      const billRef = `session-bill:${enr.id}:${nextOcc.sessionDate}`;
      const { data: stuLedger } = await supabaseAdmin
        .from("token_ledger")
        .select("id, reason, ref")
        .eq("student_id", enr.student_id);

      const alreadyBilled = (stuLedger || []).some(
        (l: any) => String(l.ref || "") === billRef && String(l.reason || "").toUpperCase() === "ADJUSTMENT"
      );
      if (alreadyBilled) {
        skippedAlreadyBilled++;
        continue;
      }

      const requiredTokens = Math.max(1, Math.round(Number(slot.duration_hours || enr.hours_total || 1)));
      const courseId = String(enr.course_id || slot.course_id);
      const wallets = await getBalances(enr.student_id);
      const courseWallet = wallets.find(
        w =>
          String(w.courseId) === courseId ||
          String(w.courseName || "").trim().toLowerCase() === String(slot.course_name || "").trim().toLowerCase()
      );
      let availableTokens = courseWallet ? Number(courseWallet.balance || 0) : 0;
      if (!courseWallet) {
        const { data: walletRow } = await supabaseAdmin
          .from("token_wallets")
          .select("balance")
          .eq("student_id", enr.student_id)
          .eq("course_id", courseId)
          .maybeSingle();
        availableTokens = Number(walletRow?.balance || 0);
      }
      availableTokens = Math.max(0, availableTokens);

      if (availableTokens < requiredTokens) {
        if (enr.status !== "PAUSED_NO_HOURS") {
          await supabaseAdmin
            .from("student_enrollments")
            .update({
              status: "PAUSED_NO_HOURS",
              paused_at: nowUtc.toISOString(),
              updated_at: nowUtc.toISOString()
            })
            .eq("id", enr.id);

          void recordDomainEvent({
            type: "enrollment.paused",
            entity: "student_enrollments",
            entity_id: enr.id,
            payload: {
              reason: "PAUSED_NO_HOURS",
              slot_id: slot.id,
              student_id: enr.student_id,
              course_id: courseId,
              session_date: nextOcc.sessionDate,
              required_tokens: requiredTokens,
              available_tokens: availableTokens
            }
          });
        }
        paused.push({
          bookingId: enr.id,
          studentId: enr.student_id,
          sessionDate: nextOcc.sessionDate,
          requiredTokens,
          availableTokens
        });
        continue;
      }

      const ded = await applyTokens({
        studentId: enr.student_id,
        courseId,
        delta: -requiredTokens,
        reason: "ADJUSTMENT",
        ref: billRef,
        note: `Weekly class session (${nextOcc.sessionDate}): ${slot.course_name || "Course"} (${slot.day_of_week || ""} ${slot.time_slot || ""}) — ${requiredTokens} token(s)`,
        by: "session-scheduler"
      });

      if (ded.applied) {
        try {
          await supabaseAdmin
            .from("token_ledger")
            .update({ ref_booking_id: enr.id })
            .eq("ref", billRef);
        } catch {}

        if (enr.status === "PAUSED_NO_HOURS") {
          await supabaseAdmin
            .from("student_enrollments")
            .update({ status: "ACTIVE", paused_at: null, updated_at: nowUtc.toISOString() })
            .eq("id", enr.id);
          resumedCount++;
        }

        billed.push({
          bookingId: enr.id,
          studentId: enr.student_id,
          sessionDate: nextOcc.sessionDate,
          tokensDeducted: requiredTokens,
          balance: ded.balance
        });
      }
    }

    return {
      billedCount: billed.length,
      pausedCount: paused.length,
      resumedCount,
      skippedAlreadyBilled,
      billed,
      paused
    };
  }

  /**
   * Cancels a student's enrollment in a slot and refunds ONLY tokens reserved for UNCONSUMED future sessions.
   * Past/started sessions (attended or missed) remain consumed and are never refunded.
   */
  static async cancelBooking(
    bookingId: string,
    cancelledBy?: string,
    reason?: string,
    _isAdminCancel = false,
    nowOverride?: Date
  ) {
    const cancelTime = nowOverride || new Date();
    const { data: enr, error } = await supabaseAdmin
      .from("student_enrollments")
      .select("*")
      .eq("id", bookingId)
      .single();

    if (error || !enr) throw new Error("Enrollment not found.");
    if (enr.status === "CANCELLED" || enr.status === "ENDED") {
      return { success: true, tokensReleased: 0, consumedSessions: 0, unconsumedSessions: 0, policy: "Already cancelled" };
    }

    await supabaseAdmin
      .from("student_enrollments")
      .update({ status: "ENDED", end_date: cancelTime.toISOString(), updated_at: cancelTime.toISOString() })
      .eq("id", bookingId);

    const { data: slotRow } = await supabaseAdmin
      .from("schedules")
      .select("*")
      .eq("id", enr.slot_id)
      .maybeSingle();

    const fallbackQty = Math.max(1, Math.round(Number(enr.hours_total || slotRow?.duration_hours || 1)));
    let tokensReleased = 0;
    let consumedSessions = 0;
    let unconsumedSessions = 0;

    try {
      const calc = await computeUnconsumedBookingTokens({
        bookingId,
        studentId: enr.student_id,
        slot: slotRow,
        fallbackQty,
        cancelTime
      });
      consumedSessions = calc.consumedSessions;
      unconsumedSessions = calc.unconsumedSessions;

      if (calc.unconsumedTokens > 0) {
        const r = await applyTokens({
          studentId: enr.student_id,
          courseId: enr.course_id,
          delta: calc.unconsumedTokens,
          reason: "REFUND",
          ref: `cancel-booking:${bookingId}`,
          note: reason
            ? `Booking cancelled: ${reason}`
            : `Class registration cancelled (+${calc.unconsumedTokens} unconsumed session token(s) refunded; ${consumedSessions} occurred session(s) retained)`,
          by: cancelledBy || "portal",
        });
        if (r.applied) tokensReleased = calc.unconsumedTokens;
      }
    } catch {}

    // Notify student/parents of schedule unregistration / cancellation (non-blocking)
    try {
      const { data: stuRow } = await supabaseAdmin
        .from("students")
        .select("id, name, email, parent_emails")
        .eq("id", enr.student_id)
        .maybeSingle();
      if (stuRow && slotRow) {
        void sendScheduleClassEvent({
          actionType: "CLASS_CANCELLED",
          courseName: slotRow.course_name || "Class",
          dayOfWeek: slotRow.day_of_week || "",
          timeSlot: slotRow.time_slot || `${slotRow.start_time || ""} - ${slotRow.end_time || ""}`,
          room: slotRow.notes || "Room 101",
          teacherName: slotRow.teacher_name || "Instructor",
          ...(slotRow.teacher_email ? { teacherEmail: slotRow.teacher_email } : {}),
          students: [{
            id: stuRow.id,
            name: stuRow.name || "Student",
            ...(stuRow.email ? { email: stuRow.email } : {}),
            parentEmails: Array.isArray(stuRow.parent_emails) ? stuRow.parent_emails : []
          }],
          cancellationReason:
            reason ||
            `Schedule registration cancelled (${tokensReleased} unconsumed token(s) refunded; ${consumedSessions} past session(s) retained)`
        }).catch(() => undefined);
      }
    } catch {}

    void recordDomainEvent({
      type: "enrollment.ended",
      entity: "student_enrollments",
      entity_id: bookingId,
      payload: {
        slot_id: enr.slot_id,
        student_id: enr.student_id,
        course_id: enr.course_id,
        tokens_released: tokensReleased,
        consumed_sessions: consumedSessions,
        unconsumed_sessions: unconsumedSessions
      }
    });

    return {
      success: true,
      tokensReleased,
      consumedSessions,
      unconsumedSessions,
      policy: `Cancelled: refunded ${tokensReleased} unconsumed token(s); retained ${consumedSessions} occurred session(s)`
    };
  }

  /**
   * List slots for a specific date in CST for attendance marking.
   */
  static async listAttendanceSlots(dateStr?: string, teacherId?: string) {
    const nowParts = utcToCstParts(new Date());
    const targetDate = dateStr || nowParts.cstDate;
    const targetDay = new Date(`${targetDate}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });

    let query = supabaseAdmin
      .from("schedules")
      .select("*")
      .eq("is_active", true)
      .neq("status", "cancelled");

    if (teacherId && teacherId !== "ALL") {
      query = query.eq("teacher_id", teacherId);
    }

    const { data: rawSlots, error } = await query;
    if (error) throw error;

    return (rawSlots || []).filter(s => (s.day_of_week || "").trim().toLowerCase() === targetDay.toLowerCase());
  }

  /**
   * Marks attendance and deducts slot duration hours via token_ledger and token_wallets.
   */
  static async markAttendance(
    attendanceId: string,
    status: "present" | "absent" | "late" | "excused",
    markedBy?: string,
    remarks?: string
  ) {
    const { data: att, error: attErr } = await supabaseAdmin
      .from("attendance")
      .select("*, schedules(*)")
      .eq("id", attendanceId)
      .single();

    if (attErr || !att) throw new Error("Attendance record not found.");

    const prevStatus = att.status;
    const markedAtIso = new Date().toISOString();

    await supabaseAdmin
      .from("attendance")
      .update({
        status,
        marked_at: markedAtIso,
        remarks: remarks || null
      })
      .eq("id", attendanceId);

    const eventType = prevStatus ? "attendance.corrected" : "attendance.marked";
    void recordDomainEvent({
      type: eventType,
      entity: "attendance",
      entity_id: attendanceId,
      payload: {
        slot_id: att.schedule_id,
        student_id: att.student_id,
        status,
        prev_status: prevStatus,
        hours_deducted: 0
      }
    });

    const resolvedSchedule = Array.isArray(att.schedules) ? att.schedules[0] : att.schedules;
    return {
      success: true,
      status,
      tokensAffected: 0,
      attendanceId,
      studentId: String(att.student_id || ""),
      studentName: String(att.student_name || "Student"),
      courseId: String(att.course_id || resolvedSchedule?.course_id || ""),
      courseName: String(att.course_name || resolvedSchedule?.course_name || att.class_name || "Class"),
      scheduleId: att.schedule_id ? String(att.schedule_id) : undefined,
      date: String(att.date || utcToCstParts(new Date()).cstDate).slice(0, 10),
      remarks: remarks || att.remarks || "",
      markedAt: markedAtIso
    };
  }

  /**
   * Computes the weekly attendance rate in America/Chicago (CST/CDT):
   * (present + late) / (present + late + absent)
   */
  static async getWeeklyAttendanceRate() {
    const nowCst = utcToCstParts(new Date());
    const cstDate = new Date(`${nowCst.cstDate}T12:00:00Z`);
    const dayOfWeek = cstDate.getUTCDay();

    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(cstDate);
    monday.setUTCDate(cstDate.getUTCDate() + diffToMonday);
    const mondayStr = monday.toISOString().slice(0, 10);

    const sunday = new Date(monday);
    sunday.setUTCDate(monday.getUTCDate() + 6);
    const sundayStr = sunday.toISOString().slice(0, 10);

    const startUtc = cstDateTimeToUtc(mondayStr, "00:00").toISOString();
    const endUtc = cstDateTimeToUtc(sundayStr, "23:59").toISOString();

    const { data: rows, error } = await supabaseAdmin
      .from("attendance")
      .select("status")
      .gte("marked_at", startUtc)
      .lte("marked_at", endUtc)
      .in("status", ["present", "late", "absent"]);

    if (error || !rows || rows.length === 0) {
      return {
        rate: null,
        display: "No classes held yet",
        presentCount: 0,
        lateCount: 0,
        absentCount: 0,
        totalMarked: 0
      };
    }

    const present = rows.filter(r => r.status === "present").length;
    const late = rows.filter(r => r.status === "late").length;
    const absent = rows.filter(r => r.status === "absent").length;
    const denominator = present + late + absent;

    if (denominator === 0) {
      return {
        rate: null,
        display: "No classes held yet",
        presentCount: 0,
        lateCount: 0,
        absentCount: 0,
        totalMarked: 0
      };
    }

    const rate = Math.round(((present + late) / denominator) * 100);
    return {
      rate,
      display: `${rate}%`,
      presentCount: present,
      lateCount: late,
      absentCount: absent,
      totalMarked: denominator
    };
  }
}

import express from "express";
import { AttendanceService, markAttendance } from "../services/attendanceService.js";
import { listAttendance, statsFor, normalizeStatus } from "../services/attendanceRepo.js";
import { instituteNow } from "../services/instituteTime.js";
import { SessionAttendanceService, classSessionQrStore, type ClassSessionQRRecord } from "../services/sessionAttendanceService.js";
import { inMemoryStudentStore } from "../services/studentService.js";
import { supabaseAdmin } from "../supabase.js";
import { dispatchMultiChannelNotification, sendDailyAttendanceRollCallEmail, sendMonthlyAttendanceSummaryEmail, sendCompletedClassAttendanceReportEmail } from "../services/notificationService.js";
import { findStudent, findCourse, isUuid } from "../services/tokenService.js";
import { ScheduleDataService } from "../services/scheduleDataService.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { getAccessScope, allowsStudent, scopeSessions, slotBelongsToTeacher } from "../services/accessScope.js";
import { isRealEmail } from "../constants/domains.js";
import { ScheduleSlotService } from "../services/scheduleSlotService.js";

const router = express.Router();

/**
 * Shared attendance notice & history helper used across /mark, /mark-batch, and /daily-rollcall
 * so per-course percentage, student history, and Email #8 (ATTENDANCE_DAILY -> Admin Digest) stay identical.
 */
async function recordAndNotifyAttendanceMark(params: {
  attendanceId?: string;
  studentKey: string;
  studentName: string;
  courseId?: string;
  courseName: string;
  scheduleId?: string;
  date: string;
  status: string;
  remarks?: string;
  noticeRemarks?: string;
  markedBy: string;
}) {
  const stats = await statsFor(params.studentKey, {
    ...(params.courseId ? { courseId: params.courseId } : {}),
    courseName: params.courseName
  });

  ScheduleDataService.appendHistoryItem({
    student_id: params.studentKey,
    student_name: params.studentName,
    event_type: "ATTENDANCE_RECORD",
    title: `Daily Attendance: ${params.status}`,
    description: `Marked ${params.status} for '${params.courseName}' on ${params.date}. Marked by: ${params.markedBy}.${params.remarks ? ` Note: ${params.remarks}` : ""}`,
    metadata: {
      ...(params.attendanceId ? { attendance_id: params.attendanceId } : {}),
      ...(params.scheduleId ? { schedule_id: params.scheduleId } : {}),
      date: params.date,
      status: params.status,
      course_name: params.courseName,
      marked_by: params.markedBy,
      remarks: params.remarks || "",
      attendance_percentage: stats.attendancePercentage
    },
    actor: params.markedBy
  });

  const student = await findStudent(params.studentKey);
  const studentRawEmail = student?.email || "";
  const parentRawEmails = Array.from(new Set(student?.parentEmails || []));

  await sendDailyAttendanceRollCallEmail({
    studentEmail: studentRawEmail,
    parentEmails: parentRawEmails,
    parentEmail: parentRawEmails[0] || "",
    studentName: params.studentName,
    courseName: params.courseName,
    date: params.date,
    status: params.status,
    remarks: params.noticeRemarks !== undefined ? params.noticeRemarks : (params.remarks || ""),
    attendancePercentage: stats.attendancePercentage,
    markedBy: params.markedBy
  }).catch(err => console.warn("Roll-call email warning:", err));

  return { stats, student };
}

// ==============================================================
// UNIFIED TOKEN ARCHITECTURE: SCHEDULE-DRIVEN ATTENDANCE (STEP 8)
// ==============================================================

/**
 * GET /api/attendance/slots
 * Returns schedule slots for a CST date with booked students and attendance status.
 */
router.get("/slots", async (req, res): Promise<any> => {
  try {
    const { date, teacher_id } = req.query;
    const slots = await ScheduleSlotService.listAttendanceSlots(
      date as string | undefined,
      teacher_id as string | undefined
    );
    return res.json({ success: true, data: slots });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/attendance/mark
 * Marks student attendance with strict net-zero token rules.
 */
export const markAttendanceHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const { attendanceId, status, remarks } = req.body || {};
    if (!attendanceId) {
      return res.status(400).json({ success: false, message: "attendanceId is required." });
    }
    if (!["present", "absent", "late", "excused"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be 'present', 'absent', 'late', or 'excused'."
      });
    }

    const authUser = (req as AuthenticatedRequest).user;
    const markedBy = authUser?.id;
    const markedByName = (authUser?.metadata as any)?.full_name || authUser?.email || "Faculty";

    const result = await ScheduleSlotService.markAttendance(
      attendanceId,
      status,
      markedBy,
      remarks
    );

    await recordAndNotifyAttendanceMark({
      attendanceId,
      studentKey: result.studentId,
      studentName: result.studentName,
      courseId: result.courseId,
      courseName: result.courseName,
      ...(result.scheduleId ? { scheduleId: result.scheduleId } : {}),
      date: result.date,
      status: String(status).toUpperCase(),
      remarks: remarks || result.remarks || "",
      markedBy: markedByName
    });

    return res.json({
      success: true,
      message: `Marked as ${status}.`,
      data: result
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

router.post("/mark", markAttendanceHandler);

/**
 * GET /api/attendance/weekly-rate
 * Computes weekly attendance rate in America/Chicago.
 */
router.get("/weekly-rate", async (_req, res): Promise<any> => {
  try {
    const stats = await ScheduleSlotService.getWeeklyAttendanceRate();
    return res.json({ success: true, data: stats });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/attendance/cancel-session
 * Admin cancels a single date's class session.
 * Deducts 0 hours, restores reserved hours if any, and emails all enrolled students.
 */
router.post("/cancel-session", async (req, res): Promise<any> => {
  try {
    const user = (req as AuthenticatedRequest).user;
    if (user?.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only administrators can cancel class sessions." });
    }

    const { scheduleId, date, reason } = req.body || {};
    if (!scheduleId || !date) {
      return res.status(400).json({ success: false, message: "scheduleId and date are required." });
    }

    const slot = (await ScheduleDataService.listSchedules()).find(s => s.id === scheduleId);
    if (!slot) return res.status(404).json({ success: false, message: "Schedule slot not found." });

    // Mark attendance records for this session as cancelled
    try {
      await supabaseAdmin
        .from("attendance")
        .update({ status: "cancelled", remarks: reason || "Class cancelled by institute administration" })
        .eq("slot_id", scheduleId)
        .eq("date", date);
    } catch {}

    // Notify enrolled students/parents
    const enrolledStudents = slot.students || [];
    for (const st of enrolledStudents) {
      const student = await findStudent(st.student_id);
      const targetEmail = isRealEmail(student?.email) ? student!.email : (student?.parentEmails || []).find(e => isRealEmail(e));
      if (targetEmail) {
        dispatchMultiChannelNotification({
          recipients: [{ role: "STUDENT", email: targetEmail, name: st.student_name }],
          subject: `[TopGrade] Class Session Cancelled: ${slot.course_name} (${date})`,
          message: `The class session for ${slot.course_name} scheduled on ${date} (${slot.time_slot}) has been cancelled by the institute.${reason ? ` Reason: ${reason}` : ""} No hours have been deducted.`,
          eventType: "ATTENDANCE_ALERT"
        }).catch((e: any) => console.warn("Cancel session email notice:", e?.message));
      }
    }

    return res.json({
      success: true,
      message: `Session on ${date} for '${slot.course_name}' cancelled. ${enrolledStudents.length} student(s) notified.`,
      cancelledDate: date,
      studentsNotified: enrolledStudents.length
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to cancel session." });
  }
});

// ==============================================================
// NODE 6: SCHEDULE-DRIVEN DAILY ATTENDANCE SYSTEM (NO QR CODE)
// ==============================================================

/**
 * Daily roll-call for one class. A teacher can submit only their own classes and only students in that class.
 * Saved in Supabase: one row per student, per class, per day (saving again updates it). PRESENT uses one class token.
 */
router.post("/daily-rollcall", async (req, res): Promise<any> => {
  try {
    const user = (req as AuthenticatedRequest).user!;
    const { scheduleId, date, entries } = req.body || {};

    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ success: false, message: "Missing 'entries' array in daily attendance submission payload." });
    }
    if (!scheduleId) return res.status(400).json({ success: false, message: "scheduleId (the class) is required." });

    const slot = (await ScheduleDataService.listSchedules()).find(sl => sl.id === scheduleId);
    if (!slot) return res.status(404).json({ success: false, message: "This class was not found." });

    const scope = await getAccessScope(user);
    if (user.role === "TEACHER" && !slotBelongsToTeacher(slot, scope)) {
      return res.status(403).json({ success: false, message: "This class is not yours." });
    }

    const rollDate = String(date || instituteNow().dateStr).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rollDate)) return res.status(400).json({ success: false, message: "date must be YYYY-MM-DD." });

    // PART B & OVERRIDES: Teachers mark attendance ONLY for today's class (admin can correct any date with a note)
    const todayStr = instituteNow().dateStr;
    if (user.role === "TEACHER" && rollDate !== todayStr) {
      return res.status(403).json({
        success: false,
        message: "Teachers may only mark attendance for today's class. Only an administrator can correct attendance for other dates."
      });
    }

    const recordedBy = (user.metadata as any)?.full_name || user.email || "Faculty";
    const courseName = slot.course_name;
    const startMin = slot.start_minute || 0;
    const endMin = slot.end_minute || (startMin + 60);
    const classLengthHours = Math.max(1, Math.round((endMin - startMin) / 60));

    const classStudents = new Set(
      (slot.students || []).flatMap(st => [st.student_id, st.student_code].filter(Boolean).map(k => String(k).toLowerCase()))
    );

    const processedRecords: any[] = [];
    const rejected: Array<{ studentId: string; reason: string }> = [];
    let presentCount = 0;
    let absentCount = 0;
    let excusedCount = 0;

    for (const entry of entries) {
      const studentKey = String(entry.studentId || entry.student_id || "");
      const remarks = entry.remarks || "";
      try {
        if (user.role !== "ADMIN" && !classStudents.has(studentKey.toLowerCase()) && !allowsStudent(scope, studentKey)) {
          rejected.push({ studentId: studentKey, reason: "This student is not in your class." });
          continue;
        }
        const status = normalizeStatus(entry.status);

        // PART B: Teachers can mark Present or Absent only
        if (user.role === "TEACHER" && status !== "PRESENT" && status !== "ABSENT") {
          rejected.push({ studentId: studentKey, reason: "Teachers can only mark Present or Absent." });
          continue;
        }

        const saved = await markAttendance({
          studentIdOrCode: studentKey,
          status,
          courseId: slot.course_id,
          courseName,
          scheduleId,
          date: rollDate,
          hours: classLengthHours,
          remarks,
          scanMethod: "TEACHER_ROLLCALL",
          markedByUserId: user.id,
          markedByName: recordedBy,
        });
        if (status === "PRESENT" || status === "LATE") presentCount++;
        else if (status === "ABSENT") absentCount++;
        else excusedCount++;

        const isCorrection = !saved.created;
        const noticeRemarks = isCorrection ? `[Corrected] ${remarks || ""}`.trim() : remarks;
        const { stats, student } = await recordAndNotifyAttendanceMark({
          attendanceId: saved.record.id,
          studentKey: saved.record.studentId,
          studentName: saved.record.studentName,
          courseId: slot.course_id,
          courseName,
          scheduleId,
          date: rollDate,
          status,
          remarks,
          noticeRemarks,
          markedBy: recordedBy
        });
        const studentName = saved.record.studentName;

        processedRecords.push({
          studentId: saved.record.studentId,
          studentName,
          studentCode: student?.code || "",
          status,
          remarks,
          attendancePercentage: stats.attendancePercentage,
          tokens_remaining: saved.token.remaining,
          isLowQuotaWarning: saved.token.low,
          warningMessage: saved.token.warning
        });
      } catch (entryErr: any) {
        rejected.push({ studentId: studentKey, reason: entryErr?.message || "Could not save." });
      }
    }

    const allFailed = processedRecords.length === 0;
    if (!allFailed) {
      let teacherEmail = slot.teacher_email || "";
      if (!isRealEmail(teacherEmail) && user.role === "TEACHER" && isRealEmail(user.email)) {
        teacherEmail = user.email!;
      }
      if (!isRealEmail(teacherEmail) && slot.teacher_id) {
        try {
          const { data: tRow } = await supabaseAdmin.from("teachers").select("email").eq("id", slot.teacher_id).maybeSingle();
          if (tRow?.email && isRealEmail(tRow.email)) teacherEmail = tRow.email;
        } catch {}
      }

      sendCompletedClassAttendanceReportEmail({
        courseName,
        date: rollDate,
        timeSlot: slot.time_slot || `${slot.start_time || ""} - ${slot.end_time || ""}`.trim(),
        room: slot.room || "Room 101",
        teacherName: slot.teacher_name || recordedBy,
        teacherEmail: teacherEmail || null,
        scheduleId,
        entries: processedRecords.map(pr => ({
          studentName: pr.studentName,
          studentCode: pr.studentCode,
          status: pr.status,
          remarks: pr.remarks,
          tokensRemaining: pr.tokens_remaining,
        })),
      }).catch(err => console.warn("Completed class report email warning:", err));
    }

    return res.status(allFailed ? 400 : 200).json({
      success: !allFailed,
      message: allFailed
        ? "Nothing was saved. " + (rejected[0]?.reason || "")
        : `Attendance saved for ${processedRecords.length} students. Individual Present/Absent emails sent to Students & Parents, and class summary report sent to Teacher (Admin receives daily digest).${rejected.length ? ` ${rejected.length} could not be saved.` : ""}`,
      data: {
        date: rollDate, courseName, total: processedRecords.length,
        present: presentCount, absent: absentCount, excused: excusedCount,
        records: processedRecords, rejected
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: "Failed to submit daily class attendance.", error: err.message });
  }
});

/**
 * Node 8: Dispatch Monthly Attendance Summary Email
 */
router.post("/monthly-summary-email", async (req, res): Promise<any> => {
  try {
    const { studentId, studentName, parentEmail, month, courseName } = req.body;

    if (!studentId || !parentEmail) {
      return res.status(400).json({ success: false, message: "studentId and parentEmail are required." });
    }

    // Pull student attendance counts
    const { data: records } = await supabaseAdmin
      .from("attendance")
      .select("status")
      .or(`student_id.eq.${studentId},student_name.ilike.%${studentName}%`);

    const totalClasses = records?.length || 1;
    const attendedClasses = records?.filter((r: any) => r.status === "PRESENT").length || 1;
    const percentage = Math.round((attendedClasses / totalClasses) * 100);

    const sent = await sendMonthlyAttendanceSummaryEmail({
      parentEmail,
      studentName: studentName || "Student",
      month: month || new Date().toLocaleString("default", { month: "long", year: "numeric" }),
      courseName,
      totalClasses,
      attendedClasses,
      percentage
    });

    return res.status(200).json({
      success: true,
      message: `Monthly attendance report dispatched to ${parentEmail}`,
      sent
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 1. TEACHER SESSION ROSTER UNLOCK (GET /api/attendance/session/:sessionId/roster)
router.get("/session/:sessionId/roster", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const scope = await getAccessScope((req as AuthenticatedRequest).user!);
    if (!scope.unrestricted) {
      const all = await SessionAttendanceService.getLiveSessionsFromSupabase();
      const sess = all.find((s: any) => s.id === sessionId || s.classSessionId === sessionId);
      if (!sess || scopeSessions([sess], scope).length === 0) {
        res.status(403).json({ success: false, message: "Forbidden: this class is not yours." });
        return;
      }
    }
    const rosterData = await SessionAttendanceService.getSessionRoster(sessionId);
    res.status(200).json({
      success: true,
      data: rosterData,
      students: rosterData.roster,
      studentsCount: rosterData.studentsCount
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch session roster.",
      error: err.message
    });
  }
});

// 2. TEACHER BATCH ATTENDANCE SUBMIT & 4-PARTY EMAIL DISPATCH (POST /api/attendance/session/:sessionId/submit)
router.post("/session/:sessionId/submit", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { teacherId } = req.body;
    const rawEntries = req.body.entries || req.body.records || [];

    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Missing 'entries' or 'records' array in submission payload."
      });
    }

    const entries = rawEntries.map((r: any) => ({
      studentId: r.studentId || r.student_id,
      studentName: r.studentName || r.student_name,
      studentEmail: r.studentEmail || r.student_email,
      status: r.status,
      notes: r.notes || r.remarks
    }));

    const authUser = (req as AuthenticatedRequest).user!;
    const result = await SessionAttendanceService.submitTeacherSessionAttendance({
      classSessionId: sessionId,
      teacherId,
      entries,
      date: req.body.date,
      auditNote: req.body.auditNote
    }, { id: authUser.id, role: authUser.role, ...(authUser.email ? { email: authUser.email } : {}), name: (authUser.metadata as any)?.full_name || authUser.email || "Faculty" });

    res.status(200).json({
      success: true,
      message: result.message,
      data: result,
      results: result
    });
  } catch (err: any) {
    res.status(err?.status || 500).json({
      success: false,
      message: err?.status ? err.message : "Failed to submit class attendance.",
      error: err.message
    });
  }
});

// 3. QR CODE SCANNER CHECK-IN / CHECK-OUT (POST /api/attendance/scan-qr)
router.post("/scan-qr", async (req, res) => {
  try {
    const { studentQrCode, courseId, scanMethod } = req.body;

    if (!studentQrCode) {
      return res.status(400).json({
        success: false,
        message: "Missing 'studentQrCode' parameter for scanning."
      });
    }

    const authUser = (req as AuthenticatedRequest).user!;
    const result = await AttendanceService.scanQrCodeCheckInCheckOut({
      studentQrCode,
      courseId,
      scanMethod: scanMethod || "QR_CODE_SCANNER"
    }, { id: authUser.id, name: (authUser.metadata as any)?.full_name || authUser.email || "QR scanner" });

    res.status(200).json({
      success: true,
      message: result.message,
      data: result
    });
  } catch (err: any) {
    res.status(err?.status || 500).json({
      success: false,
      message: err?.status ? err.message : "Failed to process QR code attendance scan.",
      error: err.message
    });
  }
});

// 4. TEACHER BATCH ATTENDANCE MARKING (POST /api/attendance/mark-batch)
export const markBatchAttendanceHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const { courseId, date, entries } = req.body;

    if (!courseId || !Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Missing mandatory fields (courseId, entries array)."
      });
    }

    const authUser = (req as AuthenticatedRequest).user!;
    const scope = await getAccessScope(authUser);
    const notYours = entries.find((e: any) => !allowsStudent(scope, e.studentId));
    if (notYours) {
      return res.status(403).json({ success: false, message: "One of these students is not in your classes." });
    }
    const batchDate = String(date || instituteNow().dateStr).slice(0, 10);
    const markedByName = (authUser.metadata as any)?.full_name || authUser.email || "Teacher";
    const result = await AttendanceService.markBatchAttendance({
      courseId,
      date: batchDate,
      entries
    }, { id: authUser.id, name: markedByName });

    const courseObj = await findCourse(courseId);
    const resolvedCourseName = courseObj?.name || result.records[0]?.courseName || "Course";

    for (const rec of result.records) {
      await recordAndNotifyAttendanceMark({
        attendanceId: rec.id,
        studentKey: rec.studentId,
        studentName: rec.studentName,
        courseId: rec.courseId || courseId,
        courseName: rec.courseName || resolvedCourseName,
        ...(rec.scheduleId ? { scheduleId: rec.scheduleId } : {}),
        date: rec.date || batchDate,
        status: rec.status,
        ...(rec.notes ? { remarks: rec.notes } : {}),
        markedBy: markedByName
      });
    }

    if (result.records.length > 0) {
      const teacherEmail = authUser.role === "TEACHER" && authUser.email && isRealEmail(authUser.email) ? authUser.email : null;
      await sendCompletedClassAttendanceReportEmail({
        courseName: resolvedCourseName,
        date: batchDate,
        teacherName: markedByName,
        teacherEmail,
        entries: result.records.map(r => ({
          studentName: r.studentName,
          studentCode: r.studentCode,
          status: r.status,
          ...(r.notes ? { remarks: r.notes } : {})
        }))
      }).catch(err => console.warn("Batch class report email warning:", err));
    }

    res.status(200).json({
      success: true,
      message: `Batch attendance logged for ${result.records.length} students successfully.`,
      data: result
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to log batch attendance.",
      error: err.message
    });
  }
};

router.post("/mark-batch", markBatchAttendanceHandler);

// 5. STUDENT ATTENDANCE STATS & LOW ATTENDANCE ANALYTICS (GET /api/attendance/student-stats/:studentId)
router.get("/student-stats/:studentId", async (req, res) => {
  try {
    const { studentId } = req.params;
    const scope = await getAccessScope((req as AuthenticatedRequest).user!);
    if (!allowsStudent(scope, studentId)) {
      res.status(403).json({ success: false, message: "Forbidden: this student is not linked to your login." });
      return;
    }
    const threshold = req.query.threshold ? Number(req.query.threshold) : 75;

    const stats = await AttendanceService.getStudentAttendanceStats(studentId, threshold);

    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

// 6. GET STUDENT QR CODE PASS (GET /api/attendance/qr-code/:studentId)
router.get("/qr-code/:studentId", async (req, res) => {
  const { studentId } = req.params;
  const scope = await getAccessScope((req as AuthenticatedRequest).user!);
  if (!allowsStudent(scope, studentId)) {
    res.status(403).json({ success: false, message: "Forbidden: this student is not linked to your login." });
    return;
  }
  const sMatch = inMemoryStudentStore.find(s => s.id === studentId || s.studentCode === studentId);
  const match = {
    studentId: sMatch?.id || studentId,
    studentName: sMatch?.fullName || "Student",
    studentCode: sMatch?.studentCode || `TG-STU-${studentId}`,
    courseName: "Enrolled Course"
  };

  const qrCodeData = `TG-QR-${match.studentCode}`;

  res.status(200).json({
    success: true,
    studentQrPass: {
      studentId: match.studentId,
      studentName: match.studentName,
      studentCode: match.studentCode,
      courseName: match.courseName,
      qrCodeData,
      qrImageMockUrl: `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(qrCodeData)}`
    }
  });
});

// 7. GET ALL ATTENDANCE LOGS (GET /api/attendance/list)
router.get("/list", async (req, res) => {
  try {
    const { studentId, courseId, date } = req.query;
    const scope = await getAccessScope((req as AuthenticatedRequest).user!);
    const studentIds = scope.unrestricted ? undefined : Array.from(scope.studentKeys).filter(isUuid);
    let rows = await listAttendance({
      ...(studentIds ? { studentIds } : {}),
      ...(courseId ? { courseId: String(courseId) } : {}),
      ...(date ? { date: String(date) } : {}),
    });
    if (studentId) rows = rows.filter(a => a.studentId === String(studentId) || a.studentCode === String(studentId));
    res.status(200).json({ success: true, count: rows.length, data: rows });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 7b. GET ORPHAN ATTENDANCE RECORDS REPORT (GET /api/attendance/orphans)
router.get("/orphans", async (_req, res) => {
  try {
    const report = await SessionAttendanceService.getOrphanAttendanceCount();
    res.status(200).json({
      success: true,
      orphanCount: report.orphanCount,
      totalCount: report.totalCount,
      message: `Database scan found ${report.orphanCount} attendance rows that do not belong to an active schedule class.`
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. GET ALL SCHEDULED COURSE ATTENDANCE SESSIONS BY DAY & SLOT (GET /api/attendance/sessions)
router.get("/sessions", async (req, res) => {
  try {
    const { courseId, day, slot } = req.query;
    const liveSessions = await SessionAttendanceService.getLiveSessionsFromSupabase();

    let list = liveSessions.map(s => {
      const timeGate = SessionAttendanceService.checkSessionQrTimeGate(s);
      return {
        ...s,
        isUnlocked: timeGate.isUnlocked,
        statusBadgeText: timeGate.statusBadgeText,
        qrMockUrl: `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(s.qrToken)}`
      };
    });

    if (courseId) {
      list = list.filter(s => s.courseId === String(courseId));
    }
    if (day && day !== "ALL") {
      list = list.filter(s => (s as any).dayOfWeek === String(day) || s.courseName.toLowerCase().includes(String(day).toLowerCase()));
    }
    if (slot && slot !== "ALL") {
      list = list.filter(s => (s as any).slotName === String(slot) || (s as any).slotName?.toLowerCase().includes(String(slot).toLowerCase()));
    }

    // Login-based limits: teacher sees own classes; parent / student see only the classes their child attends.
    list = scopeSessions(list, await getAccessScope((req as AuthenticatedRequest).user!));

    res.status(200).json({
      success: true,
      count: list.length,
      data: list
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to retrieve attendance sessions.",
      error: err.message
    });
  }
});

// 9. SCHEDULE DYNAMIC ATTENDANCE SESSION FOR ANY COURSE (POST /api/attendance/sessions/create)
export const createAttendanceSessionHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const {
      courseId,
      courseName,
      teacherId,
      teacherName,
      dayOfWeek,
      slotName,
      room,
      programTrack,
      startTimeIso,
      endTimeIso,
      graceMinutes
    } = req.body || {};

    if (!courseName) {
      return res.status(400).json({ success: false, message: "Course Name is required." });
    }

    const sessionId = `sess-${(courseId || "crs").toLowerCase().replace(/[^a-z0-9]/g, "-")}-${Date.now().toString().slice(-4)}`;
    const nowIso = new Date().toISOString();
    const start = startTimeIso || nowIso;
    const end = endTimeIso || new Date(Date.now() + 7200000).toISOString();

    // Persist course_material.schedule update server-side before confirming session creation
    let courseMaterialUpdated = false;
    if (dayOfWeek && slotName) {
      let targetCourse: any = null;
      if (courseId) {
        const { data, error: fetchErr } = await supabaseAdmin
          .from("courses")
          .select("id, course_material")
          .eq("id", String(courseId))
          .maybeSingle();
        if (fetchErr) {
          throw new Error(`Failed to look up course metadata: ${fetchErr.message}`);
        }
        targetCourse = data;
      }
      if (!targetCourse && courseName) {
        const { data, error: nameErr } = await supabaseAdmin
          .from("courses")
          .select("id, course_material")
          .ilike("name", String(courseName).trim())
          .maybeSingle();
        if (nameErr) {
          throw new Error(`Failed to look up course by name: ${nameErr.message}`);
        }
        targetCourse = data;
      }

      if (targetCourse?.id) {
        let meta: any = {};
        try {
          if (typeof targetCourse.course_material === "string") {
            meta = JSON.parse(targetCourse.course_material);
          } else if (targetCourse.course_material && typeof targetCourse.course_material === "object") {
            meta = { ...targetCourse.course_material };
          }
        } catch {
          meta = {};
        }
        const curSchedule = Array.isArray(meta.schedule) ? meta.schedule : [];
        const newSlot = {
          id: sessionId,
          day: dayOfWeek,
          slot: slotName,
          room: room || "Computer Lab 1",
          programTrack: programTrack || "Core Foundations & Concepts",
          teacherName: teacherName || "Assigned Faculty",
          teacherId: teacherId || ""
        };
        meta.schedule = [...curSchedule, newSlot];

        const { error: updateErr } = await supabaseAdmin
          .from("courses")
          .update({ course_material: JSON.stringify(meta) })
          .eq("id", targetCourse.id);

        if (updateErr) {
          throw new Error(`Failed to update course schedule metadata: ${updateErr.message}`);
        }
        courseMaterialUpdated = true;
      }
    }

    const newSession = SessionAttendanceService.generateSessionQrToken({
      classSessionId: sessionId,
      courseId: courseId || `crs-${Date.now()}`,
      courseName: courseName,
      teacherId: teacherId || "tchr-gen-1",
      teacherName: teacherName || "Assigned Faculty",
      startTimeIso: start,
      endTimeIso: end,
      graceMinutes: parseInt(graceMinutes) || 15
    });

    (newSession as any).dayOfWeek = dayOfWeek || "Today";
    (newSession as any).slotName = slotName || "Standard Class Slot";

    return res.status(201).json({
      success: true,
      message: `Live Attendance Session for '${courseName}' scheduled for ${dayOfWeek || "Today"} (${slotName || "Active Slot"}) with QR Code!`,
      data: {
        ...newSession,
        courseMaterialUpdated,
        qrMockUrl: `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(newSession.qrToken)}`
      }
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      message: err?.message || "Failed to schedule course attendance session.",
      error: err?.message
    });
  }
};

router.post("/sessions/create", createAttendanceSessionHandler);

export default router;

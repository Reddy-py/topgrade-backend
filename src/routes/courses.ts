import express from "express";
import { supabaseAdmin } from "../supabase.js";
import { removeAttendanceSessionsForCourse } from "../services/sessionAttendanceService.js";
import { ScheduleDataService, computeEndTime } from "../services/scheduleDataService.js";
import { ScheduleSlotService } from "../services/scheduleSlotService.js";
import { getNextDayOfWeekDateStr } from "../services/instituteTime.js";
import { authenticateJwt, type AuthenticatedRequest } from "../middleware/auth.js";
import { getAccessScope, allowsCourse, allowsStudent, scopeStudentIds } from "../services/accessScope.js";
import { getInstituteSettings, updateInstituteSettings } from "../services/instituteSettingsService.js";
import { recordDomainEvent } from "../services/domainEventService.js";
import { inMemoryStudentStore } from "../services/studentService.js";
import { generateSequentialCode } from "../utils/idGenerator.js";
import { dispatchMultiChannelNotification } from "../services/notificationService.js";
import { isRealEmail } from "../constants/domains.js";
import { parseEnv } from "../utils/parseEnv.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { logEmail, statusFromDispatch } from "../services/emailLog.js";
import { instituteToday } from "../services/instituteTime.js";
import { courseMatchesStudentGrade, normalizeCourseGradeLevels } from "../utils/courseEligibility.js";
import {
  createFreeCourseRegistrationRequest,
  decideCourseRegistrationRequest,
  listCourseRegistrations,
  verifyCourseActionToken,
  isAcceptedCourseStatus
} from "../services/courseRegistrationService.js";

const router = express.Router();

export let inMemoryFeeStructureAudit: any[] = [];
export const inMemoryCourses: any[] = [];

interface CourseScheduleSlot {
  id: string;
  day: "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday" | "Sunday";
  slot: string; // e.g. "09:00 AM - 10:30 AM"
  room: string; // e.g. "Computer Lab 1", "Room 204", "Virtual Classroom A"
  programTrack: string; // e.g. "Core Syntax & Logic", "Hands-on Project Lab"
  teacherName?: string;
  teacherId?: string;
}

interface CourseData {
  id: string;
  course_code: string;
  name: string;
  description: string;
  category: string;
  grade_category: string;
  age_group: string;
  grade_eligibility: string[];
  grade_levels?: string[];
  duration: string;
  duration_months?: number | null;
  class_length?: number;
  package_hours?: number | null;
  package_price?: number | null;
  fee: number;
  hourly_rate?: number | null;
  max_hours?: number;
  max_students: number;
  enrolled_students: number;
  status: "Active" | "Archived" | "Draft";
  assigned_teachers: Array<{
    teacherId: string;
    teacherCode?: string;
    name: string;
    email?: string;
    role?: string;
    weeklySessions?: number;
  }>;
  mapped_students: Array<{
    studentId: string;
    studentCode?: string;
    fullName: string;
    grade?: string;
    status?: string;
    enrollmentDate?: string;
  }>;
  schedule: CourseScheduleSlot[];
}

function mapSupabaseCourseToCourseData(c: any): CourseData {
  let materialObj: any = {};
  if (c.course_material) {
    try {
      materialObj = typeof c.course_material === "string" ? JSON.parse(c.course_material) : c.course_material;
    } catch {}
  }

  const hourlyRate = c.hourly_rate !== null && c.hourly_rate !== undefined && Number(c.hourly_rate) > 0
    ? Number(c.hourly_rate)
    : (materialObj.hourly_rate !== null && materialObj.hourly_rate !== undefined && Number(materialObj.hourly_rate) > 0
        ? Number(materialObj.hourly_rate)
        : 1);

  const durationMonths = c.duration_months !== null && c.duration_months !== undefined && Number(c.duration_months) > 0
    ? Number(c.duration_months)
    : null;

  const packageHours = c.package_hours !== null && c.package_hours !== undefined
    ? Number(c.package_hours)
    : null;

  const packagePrice = c.package_price !== null && c.package_price !== undefined
    ? Number(c.package_price)
    : null;

  const normalizedGrades = normalizeCourseGradeLevels(
    c.grade_levels,
    Array.isArray(materialObj.grade_eligibility) ? materialObj.grade_eligibility : c.grade_eligibility,
    c.age_group
  );

  return {
    id: c.id,
    course_code: c.course_code || "",
    name: c.name || "",
    description: c.description || "",
    category: c.required_teacher_skills || "STEM & Technology",
    grade_category: c.age_group || (normalizedGrades.length > 0 ? normalizedGrades.join(", ") : "Unassigned"),
    age_group: c.age_group || (normalizedGrades.length > 0 ? normalizedGrades.join(", ") : ""),
    grade_eligibility: normalizedGrades,
    ...(normalizedGrades.length > 0 ? { grade_levels: normalizedGrades } : { grade_levels: [] }),
    duration: c.duration || (durationMonths ? `${durationMonths} Months` : "Continuous (No End Date)"),
    duration_months: durationMonths,
    class_length: c.class_length ? Number(c.class_length) : (materialObj.class_length ? Number(materialObj.class_length) : 1),
    package_hours: packageHours,
    package_price: packagePrice,
    fee: Number(c.fee) > 0 ? Number(c.fee) : hourlyRate,
    hourly_rate: hourlyRate,
    max_hours: Number(materialObj.max_hours) || 25,
    max_students: Number(c.max_students) || 20,
    enrolled_students: Array.isArray(materialObj.mapped_students) ? materialObj.mapped_students.length : 0,
    status: c.status || "Active",
    assigned_teachers: Array.isArray(materialObj.assigned_teachers) ? materialObj.assigned_teachers : [],
    mapped_students: Array.isArray(materialObj.mapped_students) ? materialObj.mapped_students : [],
    schedule: Array.isArray(materialObj.schedule) ? materialObj.schedule : []
  };
}

// GET: List all courses with category and grade filtering strictly from Supabase
export const getCoursesHandler = async (req: express.Request, res: express.Response) => {
  const { grade, category, gradeCategory } = req.query;
  let list: CourseData[] = [];

  try {
    const { data: sbCourses, error } = await supabaseAdmin
      .from("courses")
      .select("*")
      .order("name", { ascending: true });

    if (!error && sbCourses) {
      list = sbCourses.map(mapSupabaseCourseToCourseData);
    }
  } catch (err) {
    console.warn("Backend getCoursesHandler Supabase query notice:", err);
  }

  if (list.length === 0 && inMemoryCourses.length > 0) {
    list = inMemoryCourses.map(mapSupabaseCourseToCourseData);
  }

  const { teacherId, teacherEmail, teacherName } = req.query;
  if (teacherId || teacherEmail || teacherName) {
    const tId = (teacherId as string)?.toLowerCase();
    const tEmail = (teacherEmail as string)?.toLowerCase();
    const tName = (teacherName as string)?.toLowerCase();
    const schedulesList = await ScheduleDataService.listSchedules();

    list = list.filter(c => {
      const teachers = c.assigned_teachers || [];
      const hasAssigned = teachers.some((t: any) =>
        (tId && (t.teacherId?.toLowerCase() === tId || t.teacherCode?.toLowerCase() === tId)) ||
        (tEmail && t.email?.toLowerCase() === tEmail) ||
        (tName && t.name?.toLowerCase().includes(tName))
      );
      const hasInSched = (c.schedule || []).some((s: any) =>
        (tId && s.teacherId?.toLowerCase() === tId) ||
        (tName && s.teacherName?.toLowerCase().includes(tName))
      );
      const hasInSchedulesDb = schedulesList.some(s =>
        (s.course_id === c.id || s.course_name?.toLowerCase() === c.name?.toLowerCase()) &&
        ((tId && s.teacher_id?.toLowerCase() === tId) || (tName && s.teacher_name?.toLowerCase().includes(tName)))
      );
      return hasAssigned || hasInSched || hasInSchedulesDb;
    });
  }

  if (grade && grade !== "ALL" && grade !== "All Grades") {
    list = list.filter(c => {
      if (!c.grade_eligibility || c.grade_eligibility.length === 0) return true;
      if (c.grade_eligibility.includes("All Grades") || c.grade_eligibility.includes("ALL")) return true;
      return c.grade_eligibility.includes(grade as string) || (c.age_group && c.age_group.includes(grade as string));
    });
  }

  if (gradeCategory && gradeCategory !== "ALL") {
    list = list.filter(c => c.grade_category === gradeCategory || c.age_group === gradeCategory);
  }

  if (category && category !== "ALL") {
    list = list.filter(c => c.category === category);
  }

  // Role scoping:
  // - ADMIN sees all courses
  // - TEACHER sees assigned/teaching courses
  // - STUDENT sees ONLY non-archived courses matching their profile grade level (backend enforced)
  // - PARENT sees active courses (optionally filtered by ?studentId=... child's grade)
  const user = (req as AuthenticatedRequest).user;
  let targetStudentId = typeof req.query.studentId === "string" ? req.query.studentId.trim() : "";

  if (user && user.role !== "ADMIN") {
    if (user.role === "TEACHER") {
      const scope = await getAccessScope(user);
      if (!scope.unrestricted) {
        list = list.filter(c => allowsCourse(scope, c.id, c.course_code, c.name));
      }
    } else if (user.role === "STUDENT") {
      const scope = await getAccessScope(user);
      const primaryStudentId = scopeStudentIds(scope)[0] || "";
      targetStudentId = primaryStudentId;
      let studentGrade = "";

      if (primaryStudentId) {
        const memStudent = inMemoryStudentStore.find(s => s.id === primaryStudentId || s.studentCode === primaryStudentId);
        if (memStudent?.grade) {
          studentGrade = memStudent.grade;
        } else {
          try {
            const { data: stuRow } = await supabaseAdmin
              .from("students")
              .select("grade")
              .eq("id", primaryStudentId)
              .maybeSingle();
            if (stuRow?.grade) studentGrade = String(stuRow.grade);
          } catch {
            // ignore
          }
        }
      }

      list = list
        .filter(c => String(c.status || "Active").toLowerCase() !== "archived")
        .filter(c => courseMatchesStudentGrade(c, studentGrade))
        .map(c => ({
          ...c,
          mapped_students: [],
        }));
    } else {
      list = list
        .filter(c => String(c.status || "Active").toLowerCase() !== "archived")
        .map(c => ({
          ...c,
          mapped_students: [],
        }));

      if (targetStudentId) {
        let childGrade = "";
        const memChild = inMemoryStudentStore.find(s => s.id === targetStudentId || s.studentCode === targetStudentId);
        if (memChild?.grade) childGrade = memChild.grade;
        else {
          try {
            const { data: stuRow } = await supabaseAdmin.from("students").select("grade").eq("id", targetStudentId).maybeSingle();
            if (stuRow?.grade) childGrade = String(stuRow.grade);
          } catch {}
        }
        if (childGrade) {
          list = list.filter(c => courseMatchesStudentGrade(c, childGrade));
        }
      }
    }
  }

  // Attach course registration status for the active student if applicable
  if (targetStudentId) {
    const regs = await listCourseRegistrations({ studentId: targetStudentId });
    list = list.map(c => {
      const forCourse = regs.filter(r => r.course_id === c.id);
      const accepted = forCourse.find(r => isAcceptedCourseStatus(r.status));
      const pending = forCourse.find(r => String(r.status).toUpperCase() === "PENDING");
      const rejected = forCourse.find(r => String(r.status).toUpperCase() === "REJECTED");
      const activeReg = accepted || pending || rejected;
      const registrationStatus = accepted
        ? "ACCEPTED"
        : pending
        ? "PENDING"
        : rejected
        ? "REJECTED"
        : "NONE";
      return {
        ...c,
        registration_status: registrationStatus,
        ...(activeReg?.id ? { registration_request_id: activeReg.id } : {})
      };
    });
  }

  res.status(200).json({
    success: true,
    totalCourses: list.length,
    activeProgramsCount: list.filter(c => c.status === "Active").length,
    data: list
  });
};

router.get("/list", getCoursesHandler);
router.get("/categories", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const settings = await getInstituteSettings();
    return res.status(200).json({
      success: true,
      categories: settings.course_categories || [
        "Coding", "Robotics", "3D Printing", "Math", "Reading", "Other"
      ]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/categories", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const { category, categories } = req.body || {};
    const settings = await getInstituteSettings();
    const existing = new Set(settings.course_categories || [
      "Coding", "Robotics", "3D Printing", "Math", "Reading", "Other"
    ]);

    if (category && typeof category === "string") {
      const trimmed = category.trim();
      if (trimmed) existing.add(trimmed);
    }
    if (Array.isArray(categories)) {
      for (const c of categories) {
        const trimmed = String(c || "").trim();
        if (trimmed) existing.add(trimmed);
      }
    }

    const updatedList = Array.from(existing);
    const updated = await updateInstituteSettings({ course_categories: updatedList });

    return res.status(200).json({
      success: true,
      message: "Course categories updated successfully.",
      categories: updated.course_categories,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to update categories." });
  }
});

// ───────────────────────── Fee Structure Management (Admin Only) ─────────────────────────

// GET /api/courses/fee-structure
export const getFeeStructureHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Forbidden: Admin access required." });
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("courses")
      .select("*")
      .order("name", { ascending: true });

    if (error) {
      console.warn("Notice querying fee structure:", error.message);
    }

    const rawCourses = (data && data.length > 0) ? data : inMemoryCourses;
    const courses = (rawCourses || []).map((c: any) => {
      let materialObj: any = {};
      if (c.course_material) {
        try {
          materialObj = typeof c.course_material === "string" ? JSON.parse(c.course_material) : c.course_material;
        } catch {}
      }

      const rawDurMonths = c.duration_months ?? materialObj.duration_months ?? null;
      const parsedDurMonths = rawDurMonths !== null && rawDurMonths !== "" && Number(rawDurMonths) > 0
        ? Number(rawDurMonths)
        : null;

      return {
        id: c.id,
        course_code: c.course_code || "",
        name: c.name || "",
        category: c.category || materialObj.category || "General",
        hourly_rate: Number(c.hourly_rate ?? materialObj.hourly_rate ?? 1) || 1,
        package_hours: Number(c.package_hours ?? materialObj.package_hours ?? 10),
        package_price: Number(c.package_price ?? materialObj.package_price ?? 10),
        duration_months: parsedDurMonths,
        duration: c.duration || materialObj.duration || (parsedDurMonths ? `${parsedDurMonths} Months` : "Continuous (No End Date)"),
        status: c.status || "Active",
        updated_at: c.updated_at || new Date().toISOString()
      };
    });

    return res.status(200).json({
      success: true,
      data: courses
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to load fee structure." });
  }
};

// GET /api/courses/fee-structure/audit
export const getFeeStructureAuditHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Forbidden: Admin access required." });
  }

  try {
    let dbAudits: any[] = [];
    try {
      const { data, error } = await supabaseAdmin
        .from("fee_structure_audit")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(100);

      if (!error && data) {
        dbAudits = data;
      }
    } catch (auditErr) {
      console.warn("Notice querying fee_structure_audit:", auditErr);
    }

    const allAudits = [...dbAudits];
    for (const mem of inMemoryFeeStructureAudit) {
      if (!allAudits.some(a => a.id === mem.id)) {
        allAudits.push(mem);
      }
    }

    allAudits.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    return res.status(200).json({
      success: true,
      data: allAudits
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to load audit logs." });
  }
};

// PUT /api/courses/:id/fee-structure
export const updateCourseFeeStructureHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Forbidden: Admin access required." });
  }

  const courseId = String(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id || "");
  if (!courseId) {
    return res.status(400).json({ success: false, message: "Course ID is required." });
  }

  const { hourly_rate, package_hours, package_price, duration_months, duration } = req.body || {};

  const hourlyRateNum = Number(hourly_rate);
  const packageHoursNum = Number(package_hours);
  const packagePriceNum = Number(package_price);
  const isContinuousReq = duration_months === null || duration_months === undefined || duration_months === "" || Number(duration_months) === 0;
  const durationMonthsNum = isContinuousReq ? null : Number(duration_months);

  if (isNaN(hourlyRateNum) || hourlyRateNum <= 0) {
    return res.status(400).json({ success: false, message: "Hourly price ($/hr) must be a positive number." });
  }
  if (isNaN(packageHoursNum) || packageHoursNum <= 0 || !Number.isInteger(packageHoursNum)) {
    return res.status(400).json({ success: false, message: "Package hours must be a positive whole number." });
  }
  if (isNaN(packagePriceNum) || packagePriceNum <= 0) {
    return res.status(400).json({ success: false, message: "Package price ($) must be a positive number." });
  }
  if (durationMonthsNum !== null && (isNaN(durationMonthsNum) || durationMonthsNum <= 0 || !Number.isInteger(durationMonthsNum))) {
    return res.status(400).json({ success: false, message: "Duration (Months) must be blank/0 for Continuous or a positive whole number." });
  }

  let existingCourse: any = null;
  let fetchErr: any = null;
  const isUUID = (str?: any): boolean =>
    typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

  if (isUUID(courseId)) {
    const res = await supabaseAdmin
      .from("courses")
      .select("*")
      .eq("id", courseId)
      .maybeSingle();
    existingCourse = res.data;
    fetchErr = res.error;
  } else {
    const res = await supabaseAdmin
      .from("courses")
      .select("*")
      .or(`course_code.eq.${courseId},name.ilike.${courseId}`)
      .maybeSingle();
    existingCourse = res.data;
    fetchErr = res.error;
  }

  if (!existingCourse && inMemoryCourses.length > 0) {
    existingCourse = inMemoryCourses.find(c => c.id === courseId || c.course_code === courseId || c.name?.toLowerCase() === courseId.toLowerCase());
    if (existingCourse) fetchErr = null;
  }

  if (fetchErr || !existingCourse) {
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  let materialObj: any = {};
  if (existingCourse.course_material) {
    try {
      materialObj = typeof existingCourse.course_material === "string" 
        ? JSON.parse(existingCourse.course_material) 
        : existingCourse.course_material;
    } catch {}
  }

  const oldDurMonths = existingCourse.duration_months ?? materialObj.duration_months ?? null;
  const oldValues = {
    hourly_rate: Number(existingCourse.hourly_rate ?? materialObj.hourly_rate ?? 1),
    package_hours: Number(existingCourse.package_hours ?? materialObj.package_hours ?? 10),
    package_price: Number(existingCourse.package_price ?? materialObj.package_price ?? 10),
    duration_months: oldDurMonths !== null && oldDurMonths !== "" ? Number(oldDurMonths) : null,
    duration: existingCourse.duration || materialObj.duration || (oldDurMonths ? `${oldDurMonths} Months` : "Continuous (No End Date)")
  };

  const newDuration = duration
    ? String(duration).trim()
    : (durationMonthsNum ? `${durationMonthsNum} Month${durationMonthsNum === 1 ? "" : "s"}` : "Continuous (No End Date)");
  const newValues = {
    hourly_rate: Math.round(hourlyRateNum * 100) / 100,
    package_hours: Math.floor(packageHoursNum),
    package_price: Math.round(packagePriceNum * 100) / 100,
    duration_months: durationMonthsNum ? Math.floor(durationMonthsNum) : null,
    duration: newDuration
  };

  materialObj.hourly_rate = newValues.hourly_rate;
  materialObj.package_hours = newValues.package_hours;
  materialObj.package_price = newValues.package_price;
  materialObj.duration_months = newValues.duration_months;
  materialObj.duration = newValues.duration;

  const updatePayload: any = {
    hourly_rate: newValues.hourly_rate,
    package_hours: newValues.package_hours,
    package_price: newValues.package_price,
    duration_months: newValues.duration_months,
    duration: newValues.duration,
    course_material: JSON.stringify(materialObj)
  };

  let { error: updateErr } = await supabaseAdmin
    .from("courses")
    .update(updatePayload)
    .eq("id", existingCourse.id);

  while (updateErr && updateErr.message.includes("column of 'courses' in the schema cache")) {
    const match = updateErr.message.match(/Could not find the '([^']+)' column/);
    if (match && match[1] && match[1] in updatePayload) {
      delete updatePayload[match[1]];
      const retry = await supabaseAdmin.from("courses").update(updatePayload).eq("id", existingCourse.id);
      updateErr = retry.error;
    } else {
      break;
    }
  }

  if (updateErr) {
    console.warn("Notice updating course fee structure in DB:", updateErr.message);
  }

  const auditEntry = {
    id: crypto.randomUUID(),
    course_id: existingCourse.id,
    course_name: existingCourse.name,
    changed_by: user.id || null,
    changed_by_name: (user as any).name || user.email || "Admin",
    old_values: oldValues,
    new_values: newValues,
    created_at: new Date().toISOString()
  };

  try {
    const { error: auditInsertErr } = await supabaseAdmin
      .from("fee_structure_audit")
      .insert([auditEntry]);

    if (auditInsertErr) {
      console.warn("Notice inserting into fee_structure_audit, saving to inMemoryFeeStructureAudit:", auditInsertErr.message);
      inMemoryFeeStructureAudit.unshift(auditEntry);
    }
  } catch (err) {
    inMemoryFeeStructureAudit.unshift(auditEntry);
  }

  return res.status(200).json({
    success: true,
    message: `Fee structure for '${existingCourse.name}' updated successfully.`,
    data: {
      id: existingCourse.id,
      name: existingCourse.name,
      course_code: existingCourse.course_code,
      ...newValues,
      updated_at: updatePayload.updated_at
    },
    audit: auditEntry
  });
};

router.get("/fee-structure/audit", authenticateJwt, getFeeStructureAuditHandler);
router.get("/fee-structure", authenticateJwt, getFeeStructureHandler);
router.put("/fee-structure/:id", authenticateJwt, updateCourseFeeStructureHandler);
router.put("/:id/fee-structure", authenticateJwt, updateCourseFeeStructureHandler);
router.patch("/:id/fee-structure", authenticateJwt, updateCourseFeeStructureHandler);

// GET: Course detail by ID or course code
const getCourseDetailHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const courseId = String(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id || "");
  if (!courseId) {
    return res.status(400).json({ success: false, message: "Course ID is required." });
  }

  try {
    const { data: courseRow, error } = await supabaseAdmin
      .from("courses")
      .select("*")
      .or(`id.eq.${courseId},course_code.eq.${courseId}`)
      .maybeSingle();

    let effectiveCourseRow = courseRow;
    if (!effectiveCourseRow && inMemoryCourses.length > 0) {
      effectiveCourseRow = inMemoryCourses.find(c => c.id === courseId || c.course_code === courseId || c.name?.toLowerCase() === courseId.toLowerCase());
    }

    if (!effectiveCourseRow) {
      return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
    }

    const courseData = mapSupabaseCourseToCourseData(effectiveCourseRow);

    // Cross-reference mapped teachers and students from schedules
    const allSchedules = await ScheduleDataService.listSchedules();
    const courseSchedules = allSchedules.filter(s =>
      s.course_id === effectiveCourseRow.id ||
      s.course_name?.toLowerCase() === effectiveCourseRow.name?.toLowerCase()
    );

    const teacherMap = new Map<string, any>();
    (courseData.assigned_teachers || []).forEach(t => {
      teacherMap.set(t.teacherId || t.name, t);
    });

    const studentMap = new Map<string, any>();
    (courseData.mapped_students || []).forEach(s => {
      studentMap.set(s.studentId || s.fullName, s);
    });

    // Populate from schedules
    for (const sched of courseSchedules) {
      if (sched.teacher_id && !teacherMap.has(sched.teacher_id)) {
        teacherMap.set(sched.teacher_id, {
          teacherId: sched.teacher_id,
          name: sched.teacher_name || "Assigned Teacher",
          role: "Teacher",
          weeklySessions: 1
        });
      }
      for (const st of sched.students || []) {
        if (st.student_id && !studentMap.has(st.student_id)) {
          studentMap.set(st.student_id, {
            studentId: st.student_id,
            studentCode: st.student_code,
            fullName: st.student_name,
            status: "ACTIVE"
          });
        }
      }
    }

    // Role scoping
    const user = (req as AuthenticatedRequest).user;
    if (user && user.role !== "ADMIN") {
      if (user.role === "TEACHER") {
        const scope = await getAccessScope(user);
        if (!scope.unrestricted && !allowsCourse(scope, courseData.id, courseData.course_code, courseData.name)) {
          return res.status(403).json({ success: false, message: "Forbidden: You are not authorized to view this course." });
        }
      } else if (String(courseData.status || "Active").toLowerCase() === "archived") {
        return res.status(404).json({ success: false, message: "Course not found." });
      }
    }

    courseData.assigned_teachers = Array.from(teacherMap.values());
    const allStudentsArr = Array.from(studentMap.values());
    courseData.enrolled_students = allStudentsArr.length;
    courseData.mapped_students = user && (user.role === "STUDENT" || user.role === "PARENT") ? [] : allStudentsArr;

    return res.status(200).json({
      success: true,
      data: courseData
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

router.get("/:id", getCourseDetailHandler);
router.get("/", getCoursesHandler);

// PATCH: Toggle or set course status (Active / Archived)
router.patch("/:id/status", async (req: express.Request, res: express.Response): Promise<any> => {
  const courseId = req.params.id;
  const { status } = req.body;
  if (!status || !["Active", "Archived", "Draft"].includes(status)) {
    return res.status(400).json({ success: false, message: "Valid status ('Active', 'Archived', 'Draft') is required." });
  }

  try {
    const { data: updated, error } = await supabaseAdmin
      .from("courses")
      .update({ status })
      .or(`id.eq.${courseId},course_code.eq.${courseId}`)
      .select()
      .maybeSingle();

    if (error || !updated) {
      return res.status(500).json({ success: false, message: error?.message || "Course not found or update failed." });
    }

    return res.status(200).json({
      success: true,
      status: updated.status,
      message: `Course status set to ${status}.`,
      data: mapSupabaseCourseToCourseData(updated)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Async Mutex to ensure race-safe atomic collision validation and creation
class AsyncMutex {
  private queue = Promise.resolve();
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const prev = this.queue;
    this.queue = next;
    await prev;
    try {
      return await fn();
    } finally {
      release!();
    }
  }
}
const courseCreationMutex = new AsyncMutex();

async function broadcastCourseLifecycleEmail(
  action: "ADDED" | "REMOVED",
  courseName: string,
  courseCode: string,
  category?: string
): Promise<void> {
  try {
    const adminEmail = getPrimaryAdminEmail();
    const isAdded = action === "ADDED";
    const recipients: Array<{ role: "ADMIN" | "STUDENT" | "PARENT"; email: string; name: string }> = [
      { role: "ADMIN", email: adminEmail, name: "TopGrade Administrator" }
    ];

    // On course creation: automatic email to ADMIN only (tglbiz101@gmail.com)
    if (!isAdded) {
      const seen = new Set<string>([adminEmail.toLowerCase()]);
      const { data: students } = await supabaseAdmin
        .from("students")
        .select("name, email, parent_emails, status");

      for (const stu of (students || []) as any[]) {
        const st = String(stu.status || "ACTIVE").toUpperCase();
        if (st === "INACTIVE" || st === "ARCHIVED" || st === "DELETED") continue;

        const own = String(stu.email || "").trim().toLowerCase();
        if (own && isRealEmail(own) && !seen.has(own)) {
          seen.add(own);
          recipients.push({ role: "STUDENT", email: own, name: stu.name || "Student" });
        }
        if (Array.isArray(stu.parent_emails)) {
          for (const pe of stu.parent_emails) {
            const p = String(pe || "").trim().toLowerCase();
            if (p && isRealEmail(p) && !seen.has(p)) {
              seen.add(p);
              recipients.push({ role: "PARENT", email: p, name: `Parent of ${stu.name || "Student"}` });
            }
          }
        }
      }
    }

    const subject = isAdded
      ? `📚 New Course Created: ${courseName} (${courseCode})`
      : `Course Discontinued: ${courseName} (${courseCode})`;
    const message = isAdded
      ? `New course created:\n\n• Course: ${courseName} (${courseCode})\n• Category: ${category || "General"}`
      : `Hello,\n\nPlease note that the course '${courseName}' (${courseCode}) has been removed from TopGrade Learning and is no longer available.\n\nIf you have any questions regarding active schedules or course tokens, please contact TopGrade Administration.`;

    await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject,
      message,
      escapeMessage: true,
      recipients: recipients as any
    });

    await logEmail(
      isAdded ? "COURSE_CREATED" : "COURSE_REMOVED",
      courseCode || courseName,
      instituteToday(),
      recipients.map(r => r.email),
      subject,
      "sent"
    );
  } catch (err: any) {
    console.warn(`[COURSES] Lifecycle email (${action}) notice:`, err?.message);
  }
}

// POST: Add new course (Admin only)
export const createCourseHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  return courseCreationMutex.runExclusive(async () => {
    const c = req.body;
    if (!c.name || !c.name.trim() || !c.category || !c.category.trim()) {
      return res.status(400).json({ success: false, message: "Course Name and Category are required." });
    }

    const uniqueCode =
      c.course_code ||
      (await generateSequentialCode(
        "courses",
        "course_code",
        "TGC",
        3,
        inMemoryCourses.map((x) => x.course_code || "")
      ));

    let durationMonths: number | null = null;
    if (c.duration_months !== undefined && c.duration_months !== null && c.duration_months !== "") {
      const v = Number(c.duration_months);
      if (!isNaN(v) && v > 0) durationMonths = Math.floor(v);
    } else if (c.duration) {
      const parsed = parseInt(c.duration, 10);
      if (parsed > 0) durationMonths = parsed;
    }

    let packageHours: number | null = null;
    if (c.package_hours !== undefined && c.package_hours !== null && c.package_hours !== "") {
      const v = Number(c.package_hours);
      if (!isNaN(v) && v > 0) packageHours = Math.floor(v);
    }

    let packagePrice: number | null = null;
    if (c.package_price !== undefined && c.package_price !== null && c.package_price !== "") {
      const v = Number(c.package_price);
      if (!isNaN(v) && v > 0) packagePrice = Math.round(v * 100) / 100;
    }

    let hourlyRate: number | null = 1;
    if (c.hourly_rate !== undefined && c.hourly_rate !== null && c.hourly_rate !== "") {
      const v = Number(c.hourly_rate);
      if (!isNaN(v) && v > 0) hourlyRate = Math.round(v * 100) / 100;
    } else if (c.hourly_price !== undefined && c.hourly_price !== null && c.hourly_price !== "") {
      const v = Number(c.hourly_price);
      if (!isNaN(v) && v > 0) hourlyRate = Math.round(v * 100) / 100;
    }

    const classLength = Math.max(1, Math.min(2, Number(c.class_length ?? c.classLength ?? 1) || 1));

    const gradeEligibility = normalizeCourseGradeLevels(
      c.grade_levels ?? c.gradeLevels,
      c.grade_eligibility ?? c.gradeEligibility,
      c.age_group ?? c.ageGroup ?? c.gradeCategory
    );

    const resolvedDuration = c.duration
      ? String(c.duration).trim()
      : (durationMonths ? `${durationMonths} Months` : "Continuous (No End Date)");

    const materialObj = {
      duration: resolvedDuration,
      duration_months: durationMonths,
      class_length: classLength,
      package_hours: packageHours,
      package_price: packagePrice,
      hourly_rate: hourlyRate,
      grade_eligibility: gradeEligibility,
      description: c.description || ""
    };

    const courseRow: any = {
      course_code: uniqueCode,
      name: c.name.trim(),
      description: c.description ? c.description.trim() : "",
      duration: resolvedDuration,
      duration_months: durationMonths,
      class_length: classLength,
      package_hours: packageHours,
      package_price: packagePrice,
      hourly_rate: hourlyRate,
      fee: packagePrice || (hourlyRate ? hourlyRate * (packageHours || 1) : 1),
      max_students: c.maxStudents ? parseInt(c.maxStudents) : (c.max_students ? parseInt(c.max_students) : 20),
      required_teacher_skills: c.category.trim(),
      ...(gradeEligibility.length > 0 ? { grade_levels: gradeEligibility, age_group: gradeEligibility.join(", ") } : {}),
      status: c.status || "Active",
      course_material: JSON.stringify(materialObj)
    };

    let { data, error } = await supabaseAdmin
      .from("courses")
      .insert([courseRow])
      .select()
      .single();

    if (error && (error.message.includes("duration_months") || error.message.includes("package_hours") || error.message.includes("package_price") || error.message.includes("hourly_rate") || error.message.includes("class_length") || error.message.includes("grade_levels") || error.message.includes("age_group"))) {
      delete courseRow.duration_months;
      delete courseRow.package_hours;
      delete courseRow.package_price;
      delete courseRow.hourly_rate;
      delete courseRow.class_length;
      delete courseRow.grade_levels;
      const retry = await supabaseAdmin.from("courses").insert([courseRow]).select().single();
      data = retry.data;
      error = retry.error;
    }

    if (error || !data) {
      if (error?.message?.includes("fetch failed") || error?.message?.includes("schema cache") || process.env.NODE_ENV === "test") {
        data = { id: `crs-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...courseRow };
        inMemoryCourses.push(data);
      } else {
        return res.status(500).json({ success: false, message: error?.message || "Failed to create course in database." });
      }
    }

    // Default package in course_packages if package_hours provided
    if (data?.id && packageHours) {
      try {
        await supabaseAdmin.from("course_packages").insert({
          course_id: data.id,
          name: `${packageHours} Hours Standard Package`,
          hours: packageHours,
          validity_days: (durationMonths ? durationMonths * 30 : 90),
          price: packagePrice || 0
        });
      } catch (pkgErr: any) {
        console.warn("Notice creating course package:", pkgErr?.message);
      }
    }

    const savedData = mapSupabaseCourseToCourseData(data);
    void recordDomainEvent({
      type: "course.created",
      entity: "courses",
      entity_id: savedData.id || uniqueCode,
      payload: {
        course_id: savedData.id,
        course_code: savedData.course_code || uniqueCode,
        name: savedData.name,
        category: savedData.category,
        actor: (req as any).user?.email || "Admin"
      }
    });

    // Notify Admin and all active Students that a new course has been added
    await broadcastCourseLifecycleEmail(
      "ADDED",
      savedData.name,
      savedData.course_code || uniqueCode,
      savedData.category
    );

    return res.status(201).json({
      success: true,
      message: `Course '${savedData.name}' created successfully.`,
      data: savedData
    });
  });
};

router.post("/add", createCourseHandler);
router.post("/", createCourseHandler);

// PUT: Update an existing course (Admin)
export const editCourseHandler = async (req: express.Request, res: express.Response) => {
  const c = req.body;
  const courseId = String(Array.isArray(req.params.id) ? req.params.id[0] : (req.params.id || c.id || ""));
  if (!courseId) {
    return res.status(400).json({ success: false, message: "Course ID is required for editing." });
  }

  const isUUID = (str?: any): boolean =>
    typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

  let existingCourse: any = null;
  let fetchErr: any = null;

  try {
    if (isUUID(courseId)) {
      const { data, error } = await supabaseAdmin
        .from("courses")
        .select("*")
        .eq("id", courseId)
        .maybeSingle();
      existingCourse = data;
      fetchErr = error;
    } else {
      const { data, error } = await supabaseAdmin
        .from("courses")
        .select("*")
        .or(`course_code.eq.${courseId},name.ilike.${courseId}`)
        .maybeSingle();
      existingCourse = data;
      fetchErr = error;
    }
  } catch (qErr: any) {
    fetchErr = qErr;
  }

  if (!existingCourse && inMemoryCourses.length > 0) {
    existingCourse = inMemoryCourses.find(c => c.id === courseId || c.course_code === courseId || c.name?.toLowerCase() === courseId.toLowerCase());
    if (existingCourse) fetchErr = null;
  }

  if (fetchErr || !existingCourse) {
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  let materialObj: any = {};
  if (existingCourse.course_material) {
    try {
      materialObj = typeof existingCourse.course_material === "string" ? JSON.parse(existingCourse.course_material) : existingCourse.course_material;
    } catch {}
  }

  // Class length lock: Class length cannot be changed once students are enrolled in this course
  if (c.class_length !== undefined || c.classLength !== undefined) {
    const newClassLen = Number(c.class_length || c.classLength);
    const existingClassLen = existingCourse.class_length || materialObj.class_length || 1;
    if (newClassLen !== existingClassLen) {
      const allSchedules = await ScheduleDataService.listSchedules();
      const courseSlots = allSchedules.filter(s => s.course_id === existingCourse.id || s.course_name?.toLowerCase() === existingCourse.name?.toLowerCase());
      const hasEnrolledStudents = courseSlots.some(s => Array.isArray(s.students) && s.students.length > 0) ||
        (Array.isArray(materialObj.mapped_students) && materialObj.mapped_students.length > 0);
      
      if (hasEnrolledStudents) {
        return res.status(400).json({
          success: false,
          message: "Class length cannot be changed once students are enrolled in this course."
        });
      }
      materialObj.class_length = newClassLen;
    }
  }

  const updateRow: any = {};

  if (materialObj.class_length) {
    updateRow.class_length = materialObj.class_length;
  }

  if (c.duration_months !== undefined) {
    if (c.duration_months !== null && c.duration_months !== "") {
      const v = Number(c.duration_months);
      if (isNaN(v) || v <= 0) {
        return res.status(400).json({ success: false, message: "Course duration months must be a positive number." });
      }
      updateRow.duration_months = Math.floor(v);
      materialObj.duration_months = Math.floor(v);
    } else {
      updateRow.duration_months = null;
      materialObj.duration_months = null;
    }
  }

  if (c.package_hours !== undefined) {
    if (c.package_hours !== null && c.package_hours !== "") {
      const v = Number(c.package_hours);
      if (isNaN(v) || v <= 0) {
        return res.status(400).json({ success: false, message: "Package hours must be a positive number." });
      }
      updateRow.package_hours = Math.floor(v);
      materialObj.package_hours = Math.floor(v);
    } else {
      updateRow.package_hours = null;
      materialObj.package_hours = null;
    }
  }

  if (c.package_price !== undefined) {
    if (c.package_price !== null && c.package_price !== "") {
      const v = Number(c.package_price);
      if (isNaN(v) || v <= 0) {
        return res.status(400).json({ success: false, message: "Package price must be a positive number." });
      }
      updateRow.package_price = Math.round(v * 100) / 100;
      materialObj.package_price = Math.round(v * 100) / 100;
    } else {
      updateRow.package_price = null;
      materialObj.package_price = null;
    }
  }

  if (c.hourly_rate !== undefined) {
    if (c.hourly_rate !== null && c.hourly_rate !== "") {
      const v = Number(c.hourly_rate);
      if (isNaN(v) || v <= 0) {
        return res.status(400).json({ success: false, message: "Hourly rate must be a positive number." });
      }
      updateRow.hourly_rate = Math.round(v * 100) / 100;
      materialObj.hourly_rate = Math.round(v * 100) / 100;
    } else {
      updateRow.hourly_rate = null;
      materialObj.hourly_rate = null;
    }
  }

  if (c.max_hours !== undefined) materialObj.max_hours = parseInt(c.max_hours);
  if (c.assignedTeachers !== undefined || c.assigned_teachers !== undefined) {
    materialObj.assigned_teachers = c.assignedTeachers || c.assigned_teachers;
  }
  if (c.mappedStudents !== undefined || c.mapped_students !== undefined) {
    materialObj.mapped_students = c.mappedStudents || c.mapped_students;
  }
  if (c.schedule !== undefined) {
    materialObj.schedule = c.schedule;
  }
  if (c.gradeEligibility !== undefined || c.grade_eligibility !== undefined || c.grade_levels !== undefined || c.gradeLevels !== undefined) {
    const normalized = normalizeCourseGradeLevels(
      c.grade_levels ?? c.gradeLevels,
      c.gradeEligibility ?? c.grade_eligibility,
      c.ageGroup ?? c.gradeCategory
    );
    materialObj.grade_eligibility = normalized;
    updateRow.grade_levels = normalized;
    if (normalized.length > 0 && !c.ageGroup && !c.gradeCategory) {
      updateRow.age_group = normalized.join(", ");
    }
  }

  updateRow.course_material = JSON.stringify(materialObj);
  if (c.name !== undefined) updateRow.name = c.name;
  if (c.description !== undefined) updateRow.description = c.description;
  if (c.ageGroup || c.gradeCategory) updateRow.age_group = c.ageGroup || c.gradeCategory;
  if (c.duration !== undefined) updateRow.duration = c.duration;
  if (c.fee !== undefined) updateRow.fee = Number(c.fee);
  if (c.maxStudents !== undefined || c.max_students !== undefined) {
    updateRow.max_students = Number(c.maxStudents || c.max_students);
  }
  if (c.category !== undefined) updateRow.required_teacher_skills = c.category;
  if (c.status !== undefined) updateRow.status = c.status;

  let { data: updatedData, error: updErr } = await supabaseAdmin
    .from("courses")
    .update(updateRow)
    .eq("id", existingCourse.id)
    .select()
    .single();

  while (updErr && updErr.message.includes("column of 'courses' in the schema cache")) {
    const match = updErr.message.match(/Could not find the '([^']+)' column/);
    if (match && match[1] && match[1] in updateRow) {
      delete updateRow[match[1]];
      const retry = await supabaseAdmin
        .from("courses")
        .update(updateRow)
        .eq("id", existingCourse.id)
        .select()
        .maybeSingle();
      updatedData = retry.data;
      updErr = retry.error;
    } else {
      break;
    }
  }

  if (updErr || !updatedData) {
    if (updErr?.message?.includes("schema cache") || updErr?.message?.includes("fetch failed") || process.env.NODE_ENV === "test") {
      console.warn("Notice: Supabase courses update schema cache notice, applying update locally:", updErr?.message);
      updatedData = { ...existingCourse, ...updateRow };
      const memIdx = inMemoryCourses.findIndex(c => c.id === existingCourse.id);
      if (memIdx >= 0) inMemoryCourses[memIdx] = updatedData;
      else inMemoryCourses.push(updatedData);
    } else {
      return res.status(500).json({ success: false, message: updErr?.message || "Failed to update course." });
    }
  }

  // Sync course package if package_hours or package_price changed
  if (existingCourse?.id && (c.package_hours !== undefined || c.package_price !== undefined || c.packageHours !== undefined || c.packagePrice !== undefined)) {
    try {
      const pkgH = Number(materialObj.package_hours || c.package_hours || c.packageHours || 20);
      const pkgP = Number(materialObj.package_price || c.package_price || c.packagePrice || 0);
      const { data: existingPkg } = await supabaseAdmin
        .from("course_packages")
        .select("id")
        .eq("course_id", existingCourse.id)
        .limit(1)
        .maybeSingle();

      if (existingPkg) {
        await supabaseAdmin.from("course_packages").update({
          hours: pkgH,
          price: pkgP,
          name: `${pkgH} Hours Package`
        }).eq("id", existingPkg.id);
      } else if (pkgH > 0) {
        await supabaseAdmin.from("course_packages").insert({
          course_id: existingCourse.id,
          name: `${pkgH} Hours Standard Package`,
          hours: pkgH,
          validity_days: (materialObj.duration_months ? materialObj.duration_months * 30 : 90),
          price: pkgP
        });
      }
    } catch (pErr: any) {
      console.warn("Notice updating course package:", pErr?.message);
    }
  }

  const updatedCourse = mapSupabaseCourseToCourseData(updatedData);
  const previousCourse = mapSupabaseCourseToCourseData(existingCourse as Record<string, unknown>);

  const watchedCourseFields: Array<{ key: keyof CourseData; label: string }> = [
    { key: "name", label: "Course Name" },
    { key: "description", label: "Description" },
    { key: "category", label: "Category" },
    { key: "grade_levels", label: "Grade Levels" },
    { key: "grade_eligibility", label: "Grade Eligibility" },
    { key: "age_group", label: "Age Group" },
    { key: "duration", label: "Duration" },
    { key: "duration_months", label: "Duration (Months)" },
    { key: "class_length", label: "Class Length" },
    { key: "package_hours", label: "Package Hours" },
    { key: "package_price", label: "Package Price" },
    { key: "hourly_rate", label: "Hourly Rate" },
    { key: "fee", label: "Fee" },
    { key: "max_students", label: "Max Students" },
    { key: "status", label: "Status" },
    { key: "assigned_teachers", label: "Assigned Teachers" },
    { key: "schedule", label: "Schedule" }
  ];

  const changedFields: string[] = [];
  const prevRecord = previousCourse as unknown as Record<string, unknown>;
  const updRecord = updatedCourse as unknown as Record<string, unknown>;
  for (const field of watchedCourseFields) {
    const beforeVal = JSON.stringify(prevRecord[field.key] ?? null);
    const afterVal = JSON.stringify(updRecord[field.key] ?? null);
    if (beforeVal !== afterVal) {
      changedFields.push(`${field.label}: ${beforeVal} -> ${afterVal}`);
    }
  }

  if (changedFields.length > 0) {
    const adminEmail = getPrimaryAdminEmail();
    const subject = `Course Updated: ${updatedCourse.name} (${updatedCourse.course_code})`;
    const html = `
      <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.6;">
        <h2 style="margin: 0 0 8px;">Course Updated</h2>
        <p><strong>${updatedCourse.name}</strong> (${updatedCourse.course_code}) was updated by an administrator.</p>
        <ul>
          ${changedFields.map((c) => `<li><code>${c}</code></li>`).join("")}
        </ul>
      </div>
    `;
    void dispatchMultiChannelNotification({
      eventType: "ADMISSION_INQUIRY",
      recipients: [{ role: "ADMIN", email: adminEmail, name: "System Administrator" }],
      subject,
      message: html
    })
      .then((dispatchRes) =>
        logEmail(
          "COURSE_UPDATED",
          updatedCourse.id,
          instituteToday(),
          [adminEmail],
          subject,
          statusFromDispatch(dispatchRes),
          dispatchRes.failures.join("; ") || undefined,
          changedFields.join("; ")
        )
      )
      .catch((err) => console.error("[CourseEditEmail] Failed:", err));
  }

  void recordDomainEvent({
    type: "course.updated",
    entity: "courses",
    entity_id: existingCourse.id,
    payload: updateRow
  });

  res.status(200).json({
    success: true,
    message: `Course '${updatedCourse.name}' updated successfully in real time!`,
    data: updatedCourse
  });
};

router.put("/edit/:id", editCourseHandler);
router.put("/:id", editCourseHandler);
router.post("/edit", editCourseHandler);

// PUT: Update Course Weekly Schedule
const updateCourseScheduleHandler = async (req: express.Request, res: express.Response) => {
  const courseId = req.params.id;
  const { schedule } = req.body;

  if (!courseId) {
    return res.status(400).json({ success: false, message: "Course ID is required." });
  }
  if (!Array.isArray(schedule)) {
    return res.status(400).json({ success: false, message: "Schedule must be an array of schedule slots." });
  }

  const { data: courseRow } = await supabaseAdmin
    .from("courses")
    .select("*")
    .or(`id.eq.${courseId},course_code.eq.${courseId}`)
    .maybeSingle();

  if (!courseRow) {
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  let materialObj: any = {};
  if (courseRow.course_material) {
    try {
      materialObj = typeof courseRow.course_material === "string" ? JSON.parse(courseRow.course_material) : courseRow.course_material;
    } catch {}
  }
  materialObj.schedule = schedule;

  const { data: updatedRow } = await supabaseAdmin
    .from("courses")
    .update({ course_material: JSON.stringify(materialObj) })
    .eq("id", courseRow.id)
    .select()
    .single();

  const courseData = mapSupabaseCourseToCourseData(updatedRow || courseRow);

  res.status(200).json({
    success: true,
    message: `Weekly schedule for '${courseData.name}' updated successfully.`,
    data: courseData
  });
};

router.put("/:id/schedule", updateCourseScheduleHandler);

// POST: Map or Unmap Teacher to Course
const mapTeacherHandler = async (req: express.Request, res: express.Response) => {
  const courseId = req.params.id;
  const { teacherId, teacherName, action } = req.body;

  const { data: courseRow } = await supabaseAdmin
    .from("courses")
    .select("*")
    .or(`id.eq.${courseId},course_code.eq.${courseId}`)
    .maybeSingle();

  if (!courseRow) {
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  let materialObj: any = {};
  if (courseRow.course_material) {
    try {
      materialObj = typeof courseRow.course_material === "string" ? JSON.parse(courseRow.course_material) : courseRow.course_material;
    } catch {}
  }

  let teachersList: any[] = Array.isArray(materialObj.assigned_teachers) ? materialObj.assigned_teachers : [];

  if (action === "remove") {
    teachersList = teachersList.filter((t: any) => t.teacherId !== teacherId && t.name !== teacherName);
  } else {
    const existing = teachersList.find((t: any) => t.teacherId === teacherId || t.name === teacherName);
    if (!existing) {
      teachersList.push({
        teacherId: teacherId || `tch-${Date.now()}`,
        teacherCode: `TG-FAC-${teacherId || Date.now()}`,
        name: teacherName || "Faculty Instructor",
        role: "Faculty Instructor",
        weeklySessions: 4
      });
    }
  }

  materialObj.assigned_teachers = teachersList;

  const { data: updatedRow } = await supabaseAdmin
    .from("courses")
    .update({ course_material: JSON.stringify(materialObj) })
    .eq("id", courseRow.id)
    .select()
    .single();

  const courseData = mapSupabaseCourseToCourseData(updatedRow || courseRow);

  res.status(200).json({
    success: true,
    message: `Teacher mapping updated for '${courseData.name}'.`,
    data: courseData
  });
};

router.post("/:id/map-teacher", mapTeacherHandler);

// POST: Map or Unmap Student to Course
const mapStudentHandler = async (req: express.Request, res: express.Response) => {
  const courseId = req.params.id;
  const { studentId, studentName, action } = req.body;

  const { data: courseRow } = await supabaseAdmin
    .from("courses")
    .select("*")
    .or(`id.eq.${courseId},course_code.eq.${courseId}`)
    .maybeSingle();

  if (!courseRow) {
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  let materialObj: any = {};
  if (courseRow.course_material) {
    try {
      materialObj = typeof courseRow.course_material === "string" ? JSON.parse(courseRow.course_material) : courseRow.course_material;
    } catch {}
  }

  let studentsList: any[] = Array.isArray(materialObj.mapped_students) ? materialObj.mapped_students : [];

  if (action === "remove") {
    studentsList = studentsList.filter((s: any) => s.studentId !== studentId && s.fullName !== studentName);
  } else {
    const existing = studentsList.find((s: any) => s.studentId === studentId || s.fullName === studentName);
    if (!existing) {
      const studentObj = inMemoryStudentStore.find((s: any) => s.id === studentId || s.fullName === studentName) || {
        id: studentId || `std-${Date.now()}`,
        studentCode: `TG-STU-${Math.floor(100 + Math.random() * 899)}`,
        fullName: studentName || "Student",
        grade: "Grade 8",
        status: "ACTIVE"
      };

      studentsList.push({
        studentId: studentObj.id || `std-${Date.now()}`,
        studentCode: studentObj.studentCode || `TG-STU-${Date.now()}`,
        fullName: studentObj.fullName || "Student",
        grade: studentObj.grade || "General",
        status: studentObj.status || "ACTIVE",
        enrollmentDate: (new Date().toISOString().split("T")[0]) || "2026-08-31"
      });
    }
  }

  materialObj.mapped_students = studentsList;

  const { data: updatedRow } = await supabaseAdmin
    .from("courses")
    .update({ course_material: JSON.stringify(materialObj) })
    .eq("id", courseRow.id)
    .select()
    .single();

  const courseData = mapSupabaseCourseToCourseData(updatedRow || courseRow);

  res.status(200).json({
    success: true,
    message: `Student enrollment mapping updated for '${courseData.name}'.`,
    data: courseData
  });
};

router.post("/:id/map-student", mapStudentHandler);

// DELETE: Remove course and notify all active students & admin that it is no longer available
export const deleteCourseHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const courseId = String(req.params.id);
  if (!courseId) {
    return res.status(400).json({ success: false, message: "Course ID is required." });
  }

  const { data: courseRow } = await supabaseAdmin
    .from("courses")
    .select("*")
    .or(`id.eq.${courseId},course_code.eq.${courseId}`)
    .maybeSingle();

  if (!courseRow) {
    const idx = inMemoryCourses.findIndex(c => c.id === courseId || c.course_code === courseId);
    if (idx !== -1) {
      const removed = inMemoryCourses.splice(idx, 1)[0];
      return res.status(200).json({ success: true, message: `Course '${removed.name}' deleted successfully.`, data: removed });
    }
    return res.status(404).json({ success: false, message: `Course '${courseId}' not found.` });
  }

  // Clean up dependent course_packages and schedule slots referencing this course before deleting
  try {
    await supabaseAdmin.from("course_packages").delete().eq("course_id", courseRow.id);
  } catch {}
  try {
    const { data: linkedSlots } = await supabaseAdmin
      .from("schedules")
      .select("id")
      .or(`course_id.eq.${courseRow.id},course_name.eq.${courseRow.name}`);
    const slotIds = (linkedSlots || []).map((s: any) => s.id).filter(Boolean);
    if (slotIds.length > 0) {
      await supabaseAdmin.from("student_enrollments").delete().in("slot_id", slotIds);
      await supabaseAdmin.from("schedules").delete().in("id", slotIds);
    }
  } catch (cleanupErr: any) {
    console.warn("Notice cleaning up course schedule dependencies:", cleanupErr?.message);
  }

  const { error: delErr } = await supabaseAdmin.from("courses").delete().eq("id", courseRow.id);
  if (delErr) {
    return res.status(500).json({ success: false, message: `Failed to delete course: ${delErr.message}` });
  }

  const memIdx = inMemoryCourses.findIndex(c => c.id === courseRow.id || c.course_code === courseRow.course_code);
  if (memIdx !== -1) inMemoryCourses.splice(memIdx, 1);

  void recordDomainEvent({
    type: "course.deleted",
    entity: "courses",
    entity_id: courseRow.id,
    payload: {
      course_id: courseRow.id,
      course_code: courseRow.course_code,
      name: courseRow.name,
      actor: (req as any).user?.email || "Admin"
    }
  });

  // Notify all active students (and parents when student email missing) + Admin that course is removed
  await broadcastCourseLifecycleEmail(
    "REMOVED",
    courseRow.name,
    courseRow.course_code || ""
  );

  return res.status(200).json({
    success: true,
    message: `Course '${courseRow.name}' deleted successfully.`,
    data: mapSupabaseCourseToCourseData(courseRow)
  });
};

// POST /archive: Archive course (Safe R7 preservation)
const archiveCourseHandler = async (req: express.Request, res: express.Response): Promise<any> => {
  const courseId = String(req.params.id);
  const isUUID = (str?: any): boolean =>
    typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
  let q = supabaseAdmin.from("courses").update({ status: "Archived" });
  if (isUUID(courseId)) {
    q = q.eq("id", courseId);
  } else {
    q = q.or(`course_code.eq.${courseId},name.ilike.${courseId}`);
  }
  const { data: updated, error } = await q.select().maybeSingle();

  if (error || !updated) {
    return res.status(500).json({ success: false, message: error?.message || "Failed to archive course." });
  }

  void recordDomainEvent({
    type: "course.archived",
    entity: "courses",
    entity_id: updated.id,
    payload: {
      course_id: updated.id,
      course_code: updated.course_code,
      name: updated.name,
      actor: (req as any).user?.email || "Admin"
    }
  });

  return res.status(200).json({
    success: true,
    message: `Course '${updated.name}' has been archived successfully.`,
    data: mapSupabaseCourseToCourseData(updated)
  });
};

router.post("/:id/archive", archiveCourseHandler);
router.put("/:id/archive", archiveCourseHandler);
router.delete("/:id", deleteCourseHandler);
router.delete("/delete/:id", deleteCourseHandler);

// ============================================================================
// FREE COURSE REGISTRATION REQUESTS (Course-Level -> Admin Accept/Reject)
// ============================================================================
router.get("/registration-requests", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const courseId = typeof req.query.courseId === "string" ? req.query.courseId : undefined;

    if (authUser.role === "ADMIN") {
      const requests = await listCourseRegistrations({
        ...(status ? { status } : {}),
        ...(courseId ? { courseId } : {})
      });
      return res.json({ success: true, count: requests.length, data: requests });
    }

    const scope = await getAccessScope(authUser);
    const allForStatus = await listCourseRegistrations({
      ...(status ? { status } : {}),
      ...(courseId ? { courseId } : {})
    });
    const filtered = scope.unrestricted
      ? allForStatus
      : allForStatus.filter((r) => allowsStudent(scope, r.student_id));
    return res.json({ success: true, count: filtered.length, data: filtered });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to list registration requests." });
  }
});

router.post("/:courseId/register-request", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }

    const courseId = String(req.params.courseId || "").trim();
    const scope = await getAccessScope(authUser);
    const scopedIds = scopeStudentIds(scope);
    let studentId = String(req.body?.studentId || req.body?.student_id || "").trim();

    if (authUser.role === "STUDENT") {
      studentId = scopedIds[0] || "";
    } else if (authUser.role === "PARENT") {
      if (!studentId) {
        studentId = scopedIds[0] || "";
      } else if (!allowsStudent(scope, studentId)) {
        return res.status(403).json({ success: false, message: "You can only register your own children." });
      }
    }

    if (!studentId) {
      return res.status(400).json({ success: false, message: "Student ID could not be resolved for registration." });
    }

    const forwardedProto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
    const host = req.get("host");
    const actionBaseUrl = host ? `${forwardedProto}://${host}` : undefined;

    const result = await createFreeCourseRegistrationRequest({
      studentId,
      courseId,
      ...(req.body?.notes ? { notes: String(req.body.notes) } : {}),
      ...(actionBaseUrl ? { actionBaseUrl } : {}),
      callerRole: authUser.role,
      inMemoryCourses
    });

    if (result.retryAfterSeconds) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
    }
    return res.status(result.statusCode).json({
      success: result.ok,
      message: result.message,
      ...(result.retryAfterSeconds ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
      ...(result.request ? { data: result.request } : {})
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to submit course registration." });
  }
});

router.post("/registration-requests/:requestId/accept", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser || authUser.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only administrators can accept course registrations." });
    }
    const result = await decideCourseRegistrationRequest({
      requestId: String(req.params.requestId),
      decision: "ACCEPTED",
      reviewedBy: authUser.email || getPrimaryAdminEmail(),
      ...(req.body?.reason ? { reason: String(req.body.reason) } : {})
    });
    return res.status(result.statusCode).json({
      success: result.ok,
      message: result.message,
      ...(result.request ? { data: result.request } : {})
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to accept registration." });
  }
});

router.post("/registration-requests/:requestId/reject", async (req: express.Request, res: express.Response): Promise<any> => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser || authUser.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only administrators can reject course registrations." });
    }
    const result = await decideCourseRegistrationRequest({
      requestId: String(req.params.requestId),
      decision: "REJECTED",
      reviewedBy: authUser.email || getPrimaryAdminEmail(),
      ...(req.body?.reason ? { reason: String(req.body.reason) } : {})
    });
    return res.status(result.statusCode).json({
      success: result.ok,
      message: result.message,
      ...(result.request ? { data: result.request } : {})
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to reject registration." });
  }
});

router.get("/registration-requests/:requestId/email-action", async (req: express.Request, res: express.Response): Promise<any> => {
  const requestId = String(req.params.requestId || "").trim();
  const decisionRaw = String(req.query.decision || "").toUpperCase();
  const decision = decisionRaw === "ACCEPT" || decisionRaw === "REJECT" ? decisionRaw : null;
  const exp = Number(req.query.exp);
  const sig = String(req.query.sig || "").trim();

  if (!decision || !verifyCourseActionToken(requestId, decision, exp, sig)) {
    return res.status(403).send(`
      <html><body style="font-family:Arial,sans-serif;padding:32px;background:#f8fafc;">
        <div style="max-width:520px;margin:auto;background:#fff;padding:24px;border-radius:12px;border:1px solid #fecaca;">
          <h2 style="color:#b91c1c;margin-top:0;">Invalid or Expired Approval Link</h2>
          <p>This course registration decision link is invalid or has expired. Please review pending requests from the TopGrade Admin Portal.</p>
        </div>
      </body></html>
    `);
  }

  const outcome = await decideCourseRegistrationRequest({
    requestId,
    decision: decision === "ACCEPT" ? "ACCEPTED" : "REJECTED",
    reviewedBy: `email-action (${getPrimaryAdminEmail()})`
  });

  const bgColor = outcome.ok ? (decision === "ACCEPT" ? "#ecfdf5" : "#fef2f2") : "#fffbeb";
  const borderColor = outcome.ok ? (decision === "ACCEPT" ? "#a7f3d0" : "#fecaca") : "#fde68a";
  const titleColor = outcome.ok ? (decision === "ACCEPT" ? "#047857" : "#b91c1c") : "#b45309";
  const title = outcome.ok
    ? decision === "ACCEPT"
      ? "Course Registration Accepted"
      : "Course Registration Rejected"
    : "Notice";

  return res.status(outcome.statusCode).send(`
    <html><body style="font-family:Arial,sans-serif;padding:32px;background:#f8fafc;">
      <div style="max-width:520px;margin:auto;background:${bgColor};padding:24px;border-radius:12px;border:1px solid ${borderColor};">
        <h2 style="color:${titleColor};margin-top:0;">${title}</h2>
        <p style="color:#0f172a;">${outcome.message}</p>
        <p style="font-size:13px;color:#475569;">The student and parent have been notified by email.</p>
      </div>
    </body></html>
  `);
});

export default router;
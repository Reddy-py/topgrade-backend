import { dispatchMultiChannelNotification, escapeHtml } from "./notificationService.js";
import { inMemoryStudentStore, getStudentsService } from "./studentService.js";
import type { StudentDossier } from "./studentService.js";
import { supabaseAdmin } from "../supabase.js";
import { claimEmail, finishEmail, logEmail, listEmailLog, statusFromDispatch } from "./emailLog.js";
import { instituteNow, instituteTimezone, isBirthdayToday } from "./instituteTime.js";
import { studentContactEmails, studentOwnEmails, allStudentAndParentEmails } from "./studentNotices.js";
import { parseEnvNumber } from "../utils/parseEnv.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";

// The log of what was sent lives in the Supabase table email_log (see migration 20261012_email_log.sql).
// Nothing is kept on disk, so a restart, a redeploy or a second server can never repeat a birthday wish.

/**
 * Builds HTML template for Birthday greetings from Top Grade Learning
 */
function buildBirthdayHtml(studentName: string): string {
  studentName = escapeHtml(studentName);
  return `
    <div style="font-family: 'Segoe UI', Tahoma, sans-serif; background: #fdf2f8; padding: 25px; border-radius: 18px; border: 2px solid #f472b6;">
      <div style="text-align: center; margin-bottom: 20px;">
        <span style="font-size: 48px;">🎂 🎈 🎁</span>
        <h1 style="color: #be185d; margin: 10px 0 5px 0; font-size: 26px;">Happy Birthday, ${studentName}!</h1>
        <p style="color: #9d174d; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; margin: 0;">A Special Wish From Top Grade Learning</p>
      </div>
      <div style="background: #ffffff; padding: 25px; border-radius: 14px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 14px;">
        <p>Dear <strong>${studentName}</strong> and Family,</p>
        <p>On this very special day, your entire faculty and the leadership team at <strong>Top Grade Learning</strong> wish you the happiest of birthdays! 🌟</p>
        <p>May your year ahead be filled with curiosity, continuous learning, exciting milestones, and outstanding achievements in all your academic endeavors.</p>
        <div style="margin: 20px 0; padding: 16px; background: #fdf4ff; border-left: 4px solid #d946ef; border-radius: 8px; font-style: italic; color: #701a75;">
          "The future belongs to those who believe in the beauty of their dreams." — Keep shining bright and reaching for the stars!
        </div>
        <p>Enjoy your special celebration with family and friends!</p>
        <p style="margin-top: 25px; font-weight: bold; color: #004ac6;">
          Warmest Regards,<br/>
          <strong>Top Grade Learning Team</strong><br/>
          <span style="font-size: 12px; color: #64748b; font-weight: normal;">tglbiz101@gmail.com</span>
        </p>
      </div>
    </div>
  `;
}

/**
 * Builds HTML template for Exam Good Luck greetings
 */
function buildExamGoodLuckHtml(studentName: string, examDate: string, courseName?: string): string {
  studentName = escapeHtml(studentName);
  examDate = escapeHtml(examDate);
  courseName = courseName ? escapeHtml(courseName) : courseName;
  return `
    <div style="font-family: 'Segoe UI', Tahoma, sans-serif; background: #eff6ff; padding: 25px; border-radius: 18px; border: 2px solid #60a5fa;">
      <div style="text-align: center; margin-bottom: 20px;">
        <span style="font-size: 48px;">🌟 🍀 📚</span>
        <h1 style="color: #1d4ed8; margin: 10px 0 5px 0; font-size: 26px;">Best of Luck on Your Exam, ${studentName}!</h1>
        <p style="color: #1e40af; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; margin: 0;">Scheduled Exam Date: ${examDate}</p>
      </div>
      <div style="background: #ffffff; padding: 25px; border-radius: 14px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 14px;">
        <p>Dear <strong>${studentName}</strong> and Family,</p>
        <p>We want to wish you the very best of luck on your upcoming examination ${courseName ? `for <strong>${courseName}</strong>` : ""} scheduled on <strong>${examDate}</strong>!</p>
        <p>You have worked hard, mastered the material, and prepared diligently with your faculty tutors. Walk in with full confidence knowing that your preparation will carry you through.</p>
        
        <div style="margin: 20px 0; padding: 18px; background: #f0fdf4; border-left: 4px solid #22c55e; border-radius: 8px; color: #166534;">
          <strong>🎯 Quick Exam Day Success Tips:</strong>
          <ul style="margin: 8px 0 0 0; padding-left: 20px; font-size: 13px;">
            <li>Get a solid night's rest beforehand to keep your mind sharp and refreshed.</li>
            <li>Read each question thoroughly before beginning your answer.</li>
            <li>Pace yourself, stay calm, and trust in your preparation.</li>
          </ul>
        </div>

        <p>We are cheering for your success every step of the way!</p>
        <p style="margin-top: 25px; font-weight: bold; color: #004ac6;">
          Believe in Yourself & Good Luck,<br/>
          <strong>Your Faculty & Top Grade Learning Team</strong><br/>
          <span style="font-size: 12px; color: #64748b; font-weight: normal;">tglbiz101@gmail.com</span>
        </p>
      </div>
    </div>
  `;
}

function buildExamScheduledHtml(studentName: string, examDate: string, courseName: string): string {
  studentName = escapeHtml(studentName);
  examDate = escapeHtml(examDate);
  courseName = escapeHtml(courseName);
  return `
    <div style="font-family: 'Segoe UI', Tahoma, sans-serif; background: #f0fdf4; padding: 25px; border-radius: 18px; border: 2px solid #22c55e;">
      <div style="text-align: center; margin-bottom: 20px;">
        <span style="font-size: 48px;">📅 📝 🎓</span>
        <h1 style="color: #15803d; margin: 10px 0 5px 0; font-size: 26px;">Exam Date Scheduled: ${courseName}</h1>
        <p style="color: #166534; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; margin: 0;">Official Academic Notification</p>
      </div>
      <div style="background: #ffffff; padding: 25px; border-radius: 14px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 14px;">
        <p>Dear <strong>${studentName}</strong> and Family,</p>
        <p>This is an official academic notice from <strong>Top Grade Learning</strong> that your examination for <strong>${courseName}</strong> has been officially scheduled:</p>
        <div style="margin: 20px 0; padding: 18px; background: #f0fdf4; border-left: 4px solid #16a34a; border-radius: 8px; font-size: 16px; font-weight: bold; color: #14532d;">
          🗓️ Official Exam Date: ${examDate}
        </div>
        <p>Please review your course materials, attend your weekly practice slots, and reach out to your faculty instructor if you have any questions or require additional support.</p>
        <p style="margin-top: 25px; font-weight: bold; color: #004ac6;">
          Sincerely,<br/>
          <strong>Top Grade Learning Administration</strong><br/>
          <span style="font-size: 12px; color: #64748b; font-weight: normal;">tglbiz101@gmail.com</span>
        </p>
      </div>
    </div>
  `;
}

/**
 * Dispatches an automated exam schedule notice to student and parents
 */
export async function sendCourseExamNotification(student: StudentDossier, examDate: string, courseName: string): Promise<boolean> {
  const recipientEmails = [
    ...(student.studentEmails || []),
    student.email,
    ...(student.parentEmails || [])
  ].filter(Boolean) as string[];

  const uniqueRecipients = Array.from(new Set(recipientEmails.map(e => e.trim().toLowerCase())));

  const recipients: any[] = uniqueRecipients.map(e => ({
    role: "STUDENT",
    email: e,
    name: student.fullName,
    phone: student.primaryMobile || ""
  }));

  const adminEmail = getPrimaryAdminEmail();
  if (adminEmail && !uniqueRecipients.includes(adminEmail)) {
    recipients.push({
      role: "ADMIN",
      email: adminEmail,
      name: "System Administrator",
      phone: ""
    });
  }

  if (recipients.length === 0) return false;

  try {
    const result = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED" as any,
      subject: `📅 Exam Date Scheduled: ${courseName} on ${examDate} — Top Grade Learning`,
      message: buildExamScheduledHtml(student.fullName, examDate, courseName),
      recipients
    });
    if (result.failed > 0 && result.sent === 0 && result.simulated === 0) {
      console.error(`Failed to send exam notification email for ${student.fullName}:`, result.failures.join("; "));
      return false;
    }
    return true;
  } catch (err: any) {
    console.error(`Failed to send exam notification email for ${student.fullName}:`, err.message);
    return false;
  }
}

/**
 * Birthday wish. Goes to the student's email; if the student has none, to the parent email(s).
 * Sent at most once per student per day (checked in the email_log table). force = admin pressed "send now".
 * Returns true when the email went out (or was simulated because Gmail is not configured).
 */
export async function sendBirthdayGreetings(student: StudentDossier, opts: { force?: boolean } = {}): Promise<boolean> {
  const allEmails = allStudentAndParentEmails(student);
  const to = allEmails.length > 0 ? allEmails : studentContactEmails(student);
  const key = student.id || student.studentCode || "";
  if (to.length === 0 || !key) return false;

  const { dateStr } = instituteNow();
  const subject = `🎂 Happy Birthday, ${student.fullName}! Best Wishes from Top Grade Learning 🎉`;

  let claimId: string | null = null;
  if (!opts.force) {
    claimId = await claimEmail("BIRTHDAY", key, dateStr, to, subject);
    if (!claimId) return false; // already sent (or being sent) today
  }

  try {
    const own = new Set(studentOwnEmails(student));
    const result = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject,
      message: buildBirthdayHtml(student.fullName),
      recipients: to.map(e => ({
        role: (own.has(e) ? "STUDENT" : "PARENT") as "STUDENT" | "PARENT",
        email: e,
        name: own.has(e) ? student.fullName : `Parent of ${student.fullName}`,
        phone: "",
      })),
    });
    const status = statusFromDispatch(result);
    const err = result.failures.join("; ") || undefined;
    if (claimId) await finishEmail(claimId, status, err);
    else await logEmail("BIRTHDAY", key, dateStr, to, subject, status, err);
    return status !== "failed";
  } catch (err: any) {
    if (claimId) await finishEmail(claimId, "failed", err?.message);
    console.error(`Failed to dispatch birthday email for ${student.fullName}:`, err?.message);
    return false;
  }
}

/**
 * Dispatches an automated exam good luck email to student and parents. Once per student per day.
 */
export async function sendExamGoodLuckWishes(student: StudentDossier, examDate: string): Promise<boolean> {
  const { dateStr } = instituteNow();
  const key = student.id || student.studentCode || "";
  const recipientEmails = [
    ...(student.studentEmails || []),
    student.email,
    ...(student.parentEmails || [])
  ].filter(Boolean) as string[];

  const uniqueRecipients = Array.from(new Set(recipientEmails.map(e => e.trim().toLowerCase())));
  if (uniqueRecipients.length === 0 || !key) return false;

  const recipients: Array<{ role: any; email: string; name: string; phone: string }> = uniqueRecipients.map(e => ({
    role: "STUDENT" as const,
    email: e,
    name: student.fullName,
    phone: student.primaryMobile || ""
  }));

  const adminEmail = getPrimaryAdminEmail();
  if (adminEmail && !uniqueRecipients.includes(adminEmail)) {
    recipients.push({ role: "ADMIN", email: adminEmail, name: "System Administrator", phone: "" });
  }

  const subject = `🌟 Best of Luck on Your Exam, ${student.fullName}! — Top Grade Learning 🍀`;
  const claimId = await claimEmail("EXAM_GOOD_LUCK", key, dateStr, uniqueRecipients, subject);
  if (!claimId) return false;

  try {
    const result = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject,
      message: buildExamGoodLuckHtml(student.fullName, examDate, student.program),
      recipients
    });
    const status = statusFromDispatch(result);
    await finishEmail(claimId, status, result.failures.join("; ") || undefined);
    return status !== "failed";
  } catch (err: any) {
    await finishEmail(claimId, "failed", err?.message);
    console.error(`Failed to dispatch exam good luck email for ${student.fullName}:`, err?.message);
    return false;
  }
}

function parseDobMonthAndDay(dobStr?: string): { month: number; day: number } | null {
  if (!dobStr || typeof dobStr !== "string") return null;
  const clean = dobStr.trim();
  if (!clean) return null;

  // 1. Try YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch && isoMatch[2] && isoMatch[3]) {
    const month = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { month, day };
    }
  }

  // 2. Try MM/DD/YYYY or MM-DD-YYYY
  const usMatch = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (usMatch && usMatch[1] && usMatch[2]) {
    const month = parseInt(usMatch[1], 10);
    const day = parseInt(usMatch[2], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { month, day };
    }
  }

  // 3. Fallback: JS Date parsing
  const parsed = new Date(clean);
  if (!isNaN(parsed.getTime())) {
    return { month: parsed.getUTCMonth() + 1, day: parsed.getUTCDate() };
  }

  return null;
}

/**
 * Builds HTML template for Teacher Birthday greetings
 */
function buildTeacherBirthdayHtml(teacherName: string): string {
  teacherName = escapeHtml(teacherName);
  return `
    <div style="font-family: 'Segoe UI', Tahoma, sans-serif; background: #f0fdf4; padding: 25px; border-radius: 18px; border: 2px solid #4ade80;">
      <div style="text-align: center; margin-bottom: 20px;">
        <span style="font-size: 48px;">🎉 🎂 💐</span>
        <h1 style="color: #15803d; margin: 10px 0 5px 0; font-size: 26px;">Happy Birthday, ${teacherName}!</h1>
        <p style="color: #166534; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; margin: 0;">Warmest Wishes from the Top Grade Learning Family</p>
      </div>
      <div style="background: #ffffff; padding: 25px; border-radius: 14px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 14px;">
        <p>Dear <strong>${teacherName}</strong>,</p>
        <p>Today, all of us at <strong>Top Grade Learning</strong> celebrate you! 🌟 Thank you for your tireless dedication, passion for education, and the extraordinary inspiration you bring to your students each and every day.</p>
        <p>May this new year of your life bring you abundant happiness, health, fulfillment, and great success in all your personal and professional endeavors.</p>
        <div style="margin: 20px 0; padding: 16px; background: #f0fdf4; border-left: 4px solid #22c55e; border-radius: 8px; font-style: italic; color: #14532d;">
          "A great teacher inspires hope, ignites the imagination, and instills a love of learning." — We are honored to have you on our team!
        </div>
        <p>Enjoy your special day to the fullest!</p>
        <p style="margin-top: 25px; font-weight: bold; color: #004ac6;">
          With Deep Gratitude & Warm Regards,<br/>
          <strong>Top Grade Learning Leadership Team</strong><br/>
          <span style="font-size: 12px; color: #64748b; font-weight: normal;">tglbiz101@gmail.com</span>
        </p>
      </div>
    </div>
  `;
}

/**
 * Dispatches an automated birthday email to a teacher. Once per teacher per day.
 */
async function sendTeacherBirthdayGreetings(teacher: { id: string; name: string; email: string; phone?: string }): Promise<boolean> {
  if (!teacher.email || !teacher.id) return false;
  const { dateStr } = instituteNow();
  const subject = `🎂 Happy Birthday, ${teacher.name}! Warmest Wishes from Top Grade Learning 🎉`;
  const claimId = await claimEmail("TEACHER_BIRTHDAY", teacher.id, dateStr, [teacher.email], subject);
  if (!claimId) return false;

  try {
    const result = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject,
      message: buildTeacherBirthdayHtml(teacher.name),
      recipients: [{ role: "TEACHER", email: teacher.email, name: teacher.name, phone: teacher.phone || "" }]
    });
    const status = statusFromDispatch(result);
    await finishEmail(claimId, status, result.failures.join("; ") || undefined);
    return status !== "failed";
  } catch (err: any) {
    await finishEmail(claimId, "failed", err?.message);
    console.error(`Failed to dispatch teacher birthday email for ${teacher.name}:`, err?.message);
    return false;
  }
}

/** Recent automatic emails (birthdays, exam wishes, student added / updated), newest first. */
export async function getBirthdayLogs() {
  const result = await listEmailLog({ limit: 500 });
  return (result?.logs || []).map((r: any) => ({
    studentId: r.subject_key,
    type: r.kind,
    dateSent: r.send_date,
    year: Number(String(r.send_date).slice(0, 4)),
    recipientEmails: r.recipients,
    status: r.status,
    error: r.error,
    subject: r.subject,
    createdAt: r.created_at,
  }));
}

/**
 * Builds HTML template for Admin daily digest when no birthdays are found on the scan day
 */
function buildNoBirthdaysTodayHtml(dateStr: string, activeStudentCount: number, teacherCount: number): string {
  dateStr = escapeHtml(dateStr);
  return `
    <div style="font-family: 'Segoe UI', Tahoma, sans-serif; background: #f8fafc; padding: 25px; border-radius: 18px; border: 2px solid #cbd5e1;">
      <div style="text-align: center; margin-bottom: 20px;">
        <span style="font-size: 44px;">🎂 📋 ℹ️</span>
        <h1 style="color: #1e293b; margin: 10px 0 5px 0; font-size: 24px;">Daily Birthday Scan: No Birthdays Today</h1>
        <p style="color: #64748b; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; margin: 0;">Institute Date: ${dateStr} (${instituteTimezone()})</p>
      </div>
      <div style="background: #ffffff; padding: 25px; border-radius: 14px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 14px;">
        <p>Dear Administrator,</p>
        <p>The daily student and faculty birthday scan has completed for today, <strong>${dateStr}</strong> (${instituteTimezone()}).</p>
        <div style="margin: 20px 0; padding: 18px; background: #f1f5f9; border-left: 4px solid #64748b; border-radius: 8px;">
          <strong>📊 Scan Summary:</strong>
          <ul style="margin: 8px 0 0 0; padding-left: 20px; font-size: 13px;">
            <li><strong>Active Students Scanned:</strong> ${activeStudentCount}</li>
            <li><strong>Teachers Scanned:</strong> ${teacherCount}</li>
            <li><strong>Birthdays Today:</strong> 0</li>
          </ul>
        </div>
        <p>No active students or faculty members have a birthday registered on file for today (${dateStr}). All daily academic schedule slots and regular operations remain active as scheduled.</p>
        <p style="margin-top: 25px; font-weight: bold; color: #004ac6;">
          Warm Regards,<br/>
          <strong>Top Grade Learning Automated Engine</strong><br/>
          <span style="font-size: 12px; color: #64748b; font-weight: normal;">tglbiz101@gmail.com</span>
        </p>
      </div>
    </div>
  `;
}

/**
 * Scans ALL active students and teachers and sends automatic daily birthday emails in the institute's time zone:
 *  - birthday wishes (to the student's email, or parent's if student has none)
 *  - ALWAYS sends a daily birthday scan summary email to Admin (tglbiz101@gmail.com) once per day
 *    listing every student/teacher celebrating today, or "No Birthdays Today" if none.
 * Exam wishes have been removed completely per client requirement.
 */
export async function runAutomatedEmailScan(
  opts: { ignoreSendHour?: boolean; forceAdminDigest?: boolean } = {}
): Promise<{ birthdaysSent: number; examWishesSent: number; details: string[] }> {
  const now = instituteNow();
  const sendHour = parseEnvNumber("BIRTHDAY_SEND_HOUR", 7);
  const details: string[] = [];
  let birthdaysSent = 0;
  const examWishesSent = 0;
  const birthdayMatches: Array<{ role: string; name: string; code: string; dob: string }> = [];

  if (!opts.ignoreSendHour && now.hour < sendHour) {
    details.push(`Waiting until ${sendHour}:00 (${instituteTimezone()}) to send today's birthday scan.`);
    return { birthdaysSent, examWishesSent, details };
  }

  // Always read the latest students from Supabase.
  await getStudentsService({
    refresh: true, page: 1, limit: 100000, status: "ALL", grade: "ALL",
    currentUser: { id: "system", email: "", role: "ADMIN" },
  });

  const activeStudents = inMemoryStudentStore.filter(s => (s.status || "").toUpperCase() === "ACTIVE");
  for (const student of activeStudents) {
    // A. Birthday (scan ALL active student DOBs)
    const dob = parseDobMonthAndDay(student.dob);
    if (dob && isBirthdayToday(dob, now)) {
      birthdayMatches.push({
        role: "STUDENT",
        name: student.fullName,
        code: student.studentCode || "",
        dob: student.dob || ""
      });
      try {
        if (await sendBirthdayGreetings(student)) {
          birthdaysSent++;
          details.push(`🎂 Birthday email sent for ${student.fullName} (${student.studentCode}) to ${allStudentAndParentEmails(student).join(", ")}`);
        }
      } catch (e: any) {
        details.push(`⚠️ Birthday for ${student.fullName} could not be processed: ${e?.message}`);
      }
    }
  }

  // Teachers' birthdays
  let teacherCount = 0;
  try {
    const { data: teachersData } = await supabaseAdmin.from("teachers").select("*");
    teacherCount = (teachersData || []).length;
    for (const t of (teachersData || []) as any[]) {
      const teacherDob = t.dob || t.date_of_birth || t.birth_date;
      const parsed = parseDobMonthAndDay(teacherDob);
      if (parsed && t.email && isBirthdayToday(parsed, now)) {
        birthdayMatches.push({
          role: "TEACHER",
          name: t.name || "Faculty Member",
          code: t.teacher_id_code || "",
          dob: String(teacherDob || "")
        });
        if (await sendTeacherBirthdayGreetings({ id: t.id, name: t.name || "Faculty Member", email: t.email, phone: t.phone || "" })) {
          birthdaysSent++;
          details.push(`🎉 Birthday email sent to teacher ${t.name} (${t.email})`);
        }
      }
    }
  } catch (tErr: any) {
    console.warn("Notice scanning teacher birthdays:", tErr?.message);
  }

  // C. Daily Automatic Admin Birthday Scan Summary (ALWAYS sent once per day to tglbiz101@gmail.com)
  const adminEmail = getPrimaryAdminEmail();
  const adminSubject = birthdayMatches.length > 0
    ? `🎂 Daily Birthday Scan: ${birthdayMatches.length} Birthday${birthdayMatches.length === 1 ? "" : "s"} Today (${now.dateStr}) — Top Grade Learning`
    : `🎂 Daily Birthday Scan: No Birthdays Today (${now.dateStr}) — Top Grade Learning`;

  let shouldSend = !!opts.forceAdminDigest || !!opts.ignoreSendHour;
  let claimId: string | null = null;
  if (!shouldSend) {
    claimId = await claimEmail("NO_BIRTHDAY_ALERT", "admin", now.dateStr, [adminEmail], adminSubject);
    if (claimId) shouldSend = true;
  }

  if (shouldSend) {
    const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const summaryHtml = birthdayMatches.length > 0
      ? `<div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a;">
          <h3 style="margin:0 0 8px;color:#004ac6;">Daily Birthday Scan (${esc(now.dateStr)})</h3>
          <p style="margin:0 0 10px;">Scanned <strong>${activeStudents.length}</strong> active student DOBs and <strong>${teacherCount}</strong> teacher profiles.</p>
          <p style="margin:0 0 6px;"><strong>Birthdays Today (${birthdayMatches.length}):</strong></p>
          <ul style="margin:0 0 10px;padding-left:18px;">
            ${birthdayMatches.map(b => `<li><strong>${esc(b.name)}</strong> (${esc(b.role)}${b.code ? ` · ${esc(b.code)}` : ""}) — DOB: ${esc(b.dob)}</li>`).join("")}
          </ul>
          <p style="margin:0;font-size:12px;color:#64748b;">Birthday emails dispatched: ${birthdaysSent}</p>
        </div>`
      : buildNoBirthdaysTodayHtml(now.dateStr, activeStudents.length, teacherCount);

    try {
      const result = await dispatchMultiChannelNotification({
        eventType: "ADMISSION_APPROVED",
        subject: adminSubject,
        message: summaryHtml,
        escapeMessage: false,
        recipients: [{ role: "ADMIN", email: adminEmail, name: "System Administrator", phone: "" }]
      });
      const status = statusFromDispatch(result);
      if (claimId) await finishEmail(claimId, status, result.failures.join("; ") || undefined);
      else await logEmail("NO_BIRTHDAY_ALERT", "admin", now.dateStr, [adminEmail], adminSubject, status, result.failures.join("; ") || undefined);
      details.push(`Daily birthday scan summary (${birthdayMatches.length} match(es)) sent to admin ${adminEmail}.`);
    } catch (adminErr: any) {
      if (claimId) await finishEmail(claimId, "failed", adminErr?.message);
      console.warn("Notice sending daily birthday scan email to admin:", adminErr?.message);
    }
  }

  return { birthdaysSent, examWishesSent, details };
}

// The scan runs every 30 minutes. It is safe to repeat: email_log allows one wish per person per day
// and one daily admin birthday scan summary per day, across restarts.
let scanInterval: NodeJS.Timeout | null = null;
export function initializeAutomatedEmailScheduler() {
  if (scanInterval) clearInterval(scanInterval);

  console.log(`⏰ Automated daily birthday scan started (every 30 minutes, institute time zone ${instituteTimezone()}, from ${parseEnvNumber("BIRTHDAY_SEND_HOUR", 7)}:00)...`);
  setTimeout(() => {
    runAutomatedEmailScan().catch(err => console.warn("Initial automated email scan notice:", err?.message));
  }, 15_000);

  scanInterval = setInterval(() => {
    runAutomatedEmailScan().catch(err => console.warn("Automated email scan notice:", err?.message));
  }, 30 * 60 * 1000);
}

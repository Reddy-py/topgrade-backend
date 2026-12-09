/**
 * Item 4: Staging Deploy + Real Email Smoke Test Runner
 *
 * Usage (STAGING ONLY):
 *   STAGING_SUPABASE_URL=https://<staging-ref>.supabase.co \
 *   STAGING_SUPABASE_SERVICE_ROLE_KEY=<staging-service-role-key> \
 *   STAGING_DATABASE_URL=postgres://... \
 *   SIMULATE_EMAILS=false \
 *   npx tsx src/scripts/stagingSmokeTest.ts
 *
 * Strictly refuses to run if target matches production ref 'zznzmzwiewsnmykcbcni'.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");

dotenv.config({ path: path.join(BACKEND_ROOT, ".env"), override: false });

const PROD_PROJECT_REF = "zznzmzwiewsnmykcbcni";

async function main() {
  const stagingUrl = (process.env.STAGING_SUPABASE_URL || "").trim();
  const stagingKey = (process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const stagingDbUrl = (process.env.STAGING_DATABASE_URL || "").trim();

  if (!stagingUrl || !stagingKey) {
    throw new Error(
      "ABORT: STAGING_SUPABASE_URL and STAGING_SUPABASE_SERVICE_ROLE_KEY must be set explicitly. Refusing to default to .env Supabase project."
    );
  }
  if (stagingUrl.includes(PROD_PROJECT_REF) || stagingDbUrl.includes(PROD_PROJECT_REF)) {
    throw new Error(
      `ABORT: Production project ref '${PROD_PROJECT_REF}' detected! Item 4 smoke test may ONLY run against a staging Supabase copy.`
    );
  }

  // Override process env BEFORE importing app/services so supabaseAdmin & mailer target staging with live emails
  process.env.SUPABASE_URL = stagingUrl;
  process.env.SUPABASE_SERVICE_ROLE_KEY = stagingKey;
  process.env.SIMULATE_EMAILS = "false";

  if (stagingDbUrl) {
    const migPath = path.join(REPO_ROOT, "supabase/migrations/20261208_course_grade_levels_and_registrations.sql");
    const sql = fs.readFileSync(migPath, "utf8");
    const pool = new pg.Pool({ connectionString: stagingDbUrl, ssl: { rejectUnauthorized: false } });
    try {
      await pool.query("BEGIN;");
      await pool.query(sql);
      await pool.query("COMMIT;");
      console.log("✅ Applied 20261208_course_grade_levels_and_registrations.sql to STAGING with 0 errors.");
    } catch (err) {
      await pool.query("ROLLBACK;").catch(() => {});
      throw err;
    } finally {
      await pool.end();
    }
  } else {
    console.log("ℹ️ STAGING_DATABASE_URL not set; skipping DDL step (assuming migration already applied in Staging SQL Editor).");
  }

  const { supabaseAdmin } = await import("../supabase.js");
  const { createFreeCourseRegistrationRequest, signCourseActionToken } = await import("../services/courseRegistrationService.js");
  const { applyTokens, getBalances } = await import("../services/tokenService.js");
  const { ScheduleSlotService } = await import("../services/scheduleSlotService.js");
  const { markAttendance } = await import("../services/attendanceService.js");
  const { TimedEmailScheduler } = await import("../services/timedEmailScheduler.js");
  const { getPrimaryAdminEmail } = await import("../config/adminConfig.js");
  const { default: app } = await import("../index.js");

  const runId = Date.now();
  const smokeEmail = process.env.SMOKE_TEST_EMAIL || getPrimaryAdminEmail();
  const studentId = crypto.randomUUID();
  const courseId = crypto.randomUUID();
  const slotId = `TGSC-SMOKE-${runId}`;

  console.log(`\n▶ Starting Real Smoke Test (runId=${runId}, inbox=${smokeEmail}, SIMULATE_EMAILS=${process.env.SIMULATE_EMAILS})`);

  const server = app.listen(0);
  const addr: any = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Seed staging fixtures
    await supabaseAdmin.from("courses").insert({
      id: courseId,
      course_code: `TGCS${String(runId).slice(-4)}`,
      name: `Staging Smoke Robotics ${runId}`,
      grade_levels: ["Grade 6"],
      class_length: 1,
      hourly_rate: 1,
      duration: "Continuous (No End Date)",
      status: "Active",
    });

    await supabaseAdmin.from("students").insert({
      id: studentId,
      student_id_code: `TGSTS${String(runId).slice(-4)}`,
      name: `Smoke Student ${runId}`,
      email: smokeEmail,
      parent_emails: [smokeEmail],
      grade: "Grade 6",
      status: "ACTIVE",
    });

    const startFuture = new Date(Date.now() + 72 * 3600 * 1000);
    await supabaseAdmin.from("schedules").insert({
      id: slotId,
      course_id: courseId,
      course_name: `Staging Smoke Robotics ${runId}`,
      day_of_week: startFuture.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Chicago" }),
      start_time: "10:00 AM",
      end_time: "11:00 AM",
      time_slot: "10:00 AM - 11:00 AM",
      duration_hours: 1,
      max_capacity: 5,
      status: "active",
      is_active: true,
      start_at: startFuture.toISOString(),
      end_at: new Date(startFuture.getTime() + 3600 * 1000).toISOString(),
    });

    await applyTokens({
      studentId,
      courseId,
      delta: 5,
      reason: "PURCHASE",
      ref: `smoke-seed-${runId}`,
      note: "Staging smoke seed (+5 tokens)",
      by: "smoke-test",
    });

    // 1. Register student -> Admin email #4 with signed Accept link
    const reqRes = await createFreeCourseRegistrationRequest({
      studentId,
      courseId,
      callerRole: "STUDENT",
      actionBaseUrl: baseUrl,
    });
    if (!reqRes.ok || !reqRes.request) throw new Error(`Registration request failed: ${reqRes.message}`);
    console.log("1. Course registration created:", reqRes.request.id);

    // 2. Click REAL email Accept link endpoint
    const exp = Date.now() + 3600 * 1000;
    const sig = signCourseActionToken(reqRes.request.id, "ACCEPT", exp);
    const acceptResp = await fetch(
      `${baseUrl}/api/courses/registration-requests/${reqRes.request.id}/email-action?decision=ACCEPT&exp=${exp}&sig=${sig}`
    );
    console.log("2. Email Accept link HTTP status:", acceptResp.status);
    if (!acceptResp.ok) throw new Error("Email Accept link returned non-2xx");

    // 3. Book schedule slot (charges Session 1: 5 -> 4)
    const booking = await ScheduleSlotService.bookSlot(studentId, slotId);
    console.log("3. Schedule booked:", booking);

    // 4. Generate & bill Session 2 (~24h before next week) -> 4 -> 3
    const nextOccStart = new Date(booking.sessionStartAt);
    const preS2Utc = new Date(nextOccStart.getTime() + 7 * 24 * 3600 * 1000 - 12 * 3600 * 1000);
    const s2Bill = await ScheduleSlotService.billUpcomingSessions({
      nowUtc: preS2Utc,
      bookingId: booking.bookingId,
    });
    console.log("4. Session 2 billed ahead of class:", s2Bill);

    // 5. Mark attendance Present on S1 (0 token deduction)
    const att = await markAttendance({
      studentIdOrCode: studentId,
      status: "PRESENT",
      courseId,
      courseName: `Staging Smoke Robotics ${runId}`,
      scheduleId: slotId,
      date: booking.sessionDate,
      hours: 1,
      scanMethod: "TEACHER_ROLLCALL",
    });
    console.log("5. Attendance PRESENT marked, balance:", att.token.remaining);

    // 6. Cancel booking after S1 occurred & before S2 occurs -> refunds ONLY S2 (+1: 3 -> 4)
    const cancelRes = await ScheduleSlotService.cancelBooking(
      booking.bookingId,
      "smoke-test",
      "Smoke test cancel after S1, before S2",
      false,
      preS2Utc
    );
    console.log("6. Booking cancelled:", cancelRes);

    // 7. Run Admin Daily Digest rollup
    const digestOk = await TimedEmailScheduler.processAdminDailyDigest(booking.sessionDate, 8, true);
    console.log("7. Admin Daily Digest dispatched:", digestOk);

    const finalBal = await getBalances(studentId);
    console.log("Final wallet balances:", JSON.stringify(finalBal));

    const { data: logs } = await supabaseAdmin
      .from("email_log")
      .select("kind, recipients, status, error, created_at")
      .order("created_at", { ascending: false })
      .limit(10);
    console.log("Recent email_log entries:", JSON.stringify(logs, null, 2));
  } finally {
    server.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Staging smoke test failed:", err?.message || err);
    process.exit(1);
  });

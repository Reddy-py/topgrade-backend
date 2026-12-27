import { supabaseAdmin } from "../supabase.js";
import { ReceiptPdfService, type ReceiptDataInput } from "./receiptPdfService.js";
import { quoteEnrollment, type EnrollmentPlan } from "./pricing.js";
import { generateReferenceCode } from "./bankReconciliationService.js";
import { getCachedInstituteSettings, instituteAddress } from "./instituteSettingsService.js";
import { inMemoryStudentStore } from "./studentService.js";
import { dispatchMultiChannelNotification } from "./notificationService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { claimEmail, finishEmail, statusFromDispatch } from "./emailLog.js";
import { instituteToday } from "./instituteTime.js";

/**
 * Automatic reminder when a student's credit balance for a course is <= LOW_TOKEN_LIMIT (2).
 * Always sends to BOTH the student (if real email on file) AND admin (tglbiz101@gmail.com),
 * deduplicated once per (student, course, day).
 */
async function notifyLowCreditsIfNeeded(studentId: string, courseId: string, balance: number): Promise<void> {
  if (balance > LOW_TOKEN_LIMIT) return;
  try {
    const today = instituteToday();
    const adminEmail = getPrimaryAdminEmail();
    const [stu, crs] = await Promise.all([findStudent(studentId), findCourse(courseId)]);
    const studentName = stu?.name || "Student";
    const courseName = crs?.name || "Course";

    const isReal = (e?: string | null) =>
      Boolean(e && e.includes("@") && !e.toLowerCase().endsWith("@login.topgrade.local") && !e.toLowerCase().endsWith(".local"));

    const recipients: Array<{ role: "STUDENT" | "ADMIN"; email: string; name: string }> = [];
    if (stu?.email && isReal(stu.email)) {
      recipients.push({ role: "STUDENT", email: stu.email.toLowerCase(), name: studentName });
    }
    if (isReal(adminEmail) && !recipients.some(r => r.email === adminEmail.toLowerCase())) {
      recipients.push({ role: "ADMIN", email: adminEmail, name: "Administrator" });
    }
    if (recipients.length === 0) return;

    const subject = `⚠️ Low Credits Reminder: ${studentName} — ${balance} credit(s) left (${courseName})`;
    const claimId = await claimEmail(
      "LOW_HOURS_ALERT",
      `${studentId}:${courseId}`,
      today,
      recipients.map(r => r.email),
      subject
    );
    if (!claimId) return; // Already reminded today for this student + course

    const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const message =
      `<strong>Low Credit Reminder</strong><br><ul style="margin:8px 0;padding-left:18px;line-height:1.6;">` +
      `<li><strong>Student:</strong> ${esc(studentName)}${stu?.code ? ` (${esc(stu.code)})` : ""}</li>` +
      `<li><strong>Course:</strong> ${esc(courseName)}</li>` +
      `<li><strong>Remaining Credits:</strong> <strong>${balance}</strong></li>` +
      `</ul>Please add credits on the Fees page to avoid class interruptions.`;

    const res = await dispatchMultiChannelNotification({
      eventType: "PAYMENT_COMPLETED",
      subject,
      message,
      escapeMessage: false,
      recipients
    });
    await finishEmail(claimId, statusFromDispatch(res), res.failures.join("; ") || undefined);
  } catch (err: any) {
    console.warn("[LowCreditReminder] Notice:", err?.message);
  }
}

/**
 * Class tokens. One class = one token, kept per student per course.
 * Everything lives in Supabase (token_wallets, token_ledger, token_orders). The price of a token is the course's
 * price, read on the SERVER via quoteEnrollment. The browser never decides a price.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): boolean => typeof v === "string" && UUID.test(v);
export const tokenCurrency = (): string => (process.env.TOKEN_CURRENCY || "usd").toLowerCase();
export const MAX_TOKENS_PER_ORDER = Number(process.env.MAX_TOKENS_PER_ORDER || 100);
export const LOW_TOKEN_LIMIT = 2;

type LedgerReason = "PURCHASE" | "MANUAL_CREDIT" | "CLASS_ATTENDED" | "ADJUSTMENT" | "REFUND";

export interface CourseInfo {
  id: string;
  name: string;
  price: number;
  hourly_rate?: number | undefined;
  package_price?: number | undefined;
  package_hours?: number | undefined;
  duration_months?: number | undefined;
}
export interface StudentInfo { id: string; name: string; code: string; email: string; parentEmails: string[]; }

export async function findCourse(idOrName: string): Promise<CourseInfo | null> {
  const key = String(idOrName ?? "").trim();
  if (!key) return null;
  let rows: any[] = [];
  try {
    const res = await supabaseAdmin.from("courses").select("*");
    if (!res.error && res.data) {
      rows = res.data as any[];
    } else {
      const fallback = await supabaseAdmin.from("courses").select("id, name");
      if (fallback.data) rows = fallback.data as any[];
    }
  } catch {}
  const hit = rows.find(c => String(c.id) === key) || rows.find(c => String(c.name || "").trim().toLowerCase() === key.toLowerCase());
  if (!hit) return null;
  let materialObj: any = {};
  if (hit.course_material) {
    try {
      materialObj = typeof hit.course_material === "string" ? JSON.parse(hit.course_material) : hit.course_material;
    } catch {}
  }
  const hRate = hit.hourly_rate !== null && hit.hourly_rate !== undefined && Number(hit.hourly_rate) > 0
    ? Number(hit.hourly_rate)
    : (materialObj.hourly_rate !== null && materialObj.hourly_rate !== undefined && Number(materialObj.hourly_rate) > 0 ? Number(materialObj.hourly_rate) : 1);
  const pkgPrice = hit.package_price !== null && hit.package_price !== undefined
    ? Number(hit.package_price)
    : (materialObj.package_price !== null && materialObj.package_price !== undefined ? Number(materialObj.package_price) : 10);
  const pkgHours = hit.package_hours !== null && hit.package_hours !== undefined
    ? Number(hit.package_hours)
    : (materialObj.package_hours !== null && materialObj.package_hours !== undefined ? Number(materialObj.package_hours) : 10);
  const rawDurMonths = hit.duration_months !== null && hit.duration_months !== undefined
    ? Number(hit.duration_months)
    : (materialObj.duration_months !== null && materialObj.duration_months !== undefined ? Number(materialObj.duration_months) : undefined);
  const durMonths = rawDurMonths && rawDurMonths > 0 ? rawDurMonths : undefined;

  return {
    id: String(hit.id),
    name: String(hit.name || ""),
    price: hRate,
    hourly_rate: hRate,
    package_price: pkgPrice,
    package_hours: pkgHours,
    duration_months: durMonths,
  };
}

export async function findStudent(idOrCode: string): Promise<StudentInfo | null> {
  const key = String(idOrCode ?? "").trim();
  if (!key) return null;
  try {
    const q = supabaseAdmin.from("students").select("id, name, student_id_code, email, parent_emails");
    const { data } = await (isUuid(key) ? q.eq("id", key) : q.or(`id.eq.${key},student_id_code.eq.${key}`)).maybeSingle();
    if (data) {
      return {
        id: data.id as string,
        name: (data.name as string) || "",
        code: (data.student_id_code as string) || "",
        email: (data.email as string) || "",
        parentEmails: Array.isArray(data.parent_emails) ? (data.parent_emails as string[]) : [],
      };
    }
  } catch {}

  const mem = inMemoryStudentStore.find(s => s.id === key || s.studentCode === key);
  if (mem) {
    return {
      id: String(mem.id || ""),
      name: String(mem.fullName || ""),
      code: String(mem.studentCode || ""),
      email: String(mem.email || ""),
      parentEmails: Array.isArray(mem.parentEmails) ? (mem.parentEmails as string[]) : []
    };
  }
  return null;
}

/** The one place tokens change. Repeat-safe: the same (reason, ref) is applied only once. */
export async function applyTokens(p: {
  studentId: string; courseId: string; delta: number; reason: LedgerReason;
  ref?: string | null; note?: string | null; by?: string | null;
}): Promise<{ applied: boolean; balance: number }> {
  try {
    const { data, error } = await supabaseAdmin.rpc("token_apply", {
      p_student: p.studentId, p_course: p.courseId, p_delta: p.delta, p_reason: p.reason,
      p_ref: p.ref ?? null, p_note: p.note ?? null, p_by: p.by ?? null,
    });
    if (!error && data) {
      const row = Array.isArray(data) ? data[0] : data;
      const out = { applied: !!row?.out_applied, balance: Number(row?.out_balance ?? 0) };
      if (out.applied && p.delta < 0 && out.balance <= LOW_TOKEN_LIMIT) {
        await notifyLowCreditsIfNeeded(p.studentId, p.courseId, out.balance);
      }
      return out;
    }
    if (error) {
      console.warn("token_apply RPC notice (applying resilient fallback):", error.message);
    }
  } catch (err: any) {
    console.warn("token_apply RPC exception (applying resilient fallback):", err?.message);
  }

  // Resilient Fallback: works seamlessly even if token_wallets table or token_apply RPC is missing
  // Enforce repeat-safety on (reason, ref) even in fallback/mock mode
  if (p.ref) {
    try {
      const { data: existingRef } = await supabaseAdmin
        .from("token_ledger")
        .select("id")
        .eq("reason", p.reason)
        .eq("ref", p.ref)
        .maybeSingle();
      if (existingRef) {
        const { data: wCur } = await supabaseAdmin
          .from("token_wallets")
          .select("balance")
          .eq("student_id", p.studentId)
          .eq("course_id", p.courseId)
          .maybeSingle();
        return { applied: false, balance: Math.max(0, Number(wCur?.balance ?? 0)) };
      }
    } catch {
      // Ignore if ref/reason columns are unavailable on legacy table
    }
  }

  let newBalance = 0;

  // 1. Try to record into token_ledger (supporting both unified and legacy schemas)
  try {
    let typeVal = "grant";
    if (p.reason === "CLASS_ATTENDED" || p.delta < 0) typeVal = "consume";
    else if (p.reason === "REFUND") typeVal = "refund";
    else if (p.reason === "ADJUSTMENT") typeVal = "adjustment";

    const ledgerUnified: any = {
      student_id: p.studentId,
      course_id: p.courseId,
      hours: p.delta,
      type: typeVal,
      delta: p.delta,
      reason: p.reason,
      ref: p.ref || null,
      note: p.note || `${p.reason}: ${p.delta > 0 ? "+" : ""}${p.delta} hour(s)`,
      created_by: p.by || "system"
    };
    let { error: uniErr } = await supabaseAdmin.from("token_ledger").insert(ledgerUnified);
    if (uniErr && (uniErr.message.includes("column") || uniErr.message.includes("schema cache") || uniErr.message.includes("violates check constraint"))) {
      // Retry with subset depending on which columns exist
      const minimalUnified: any = {
        student_id: p.studentId,
        course_id: p.courseId,
        hours: p.delta,
        type: typeVal,
        note: p.note || `${p.reason}: ${p.delta > 0 ? "+" : ""}${p.delta} hour(s)`,
        created_by: p.by || "system"
      };
      const r2 = await supabaseAdmin.from("token_ledger").insert(minimalUnified);
      if (r2.error && (r2.error.message.includes("column") || r2.error.message.includes("schema cache") || r2.error.message.includes("violates check constraint"))) {
        const ledgerLegacy: any = {
          student_id: p.studentId,
          course_id: p.courseId,
          delta: p.delta,
          reason: p.reason,
          ref: p.ref || null,
          note: p.note || null,
          created_by: p.by || null
        };
        await supabaseAdmin.from("token_ledger").insert(ledgerLegacy);
      }
    }
  } catch (ledErr: any) {
    console.warn("Notice inserting into token_ledger fallback:", ledErr?.message);
  }

  // 2. Try to update token_wallets if table exists
  try {
    const { data: w } = await supabaseAdmin
      .from("token_wallets")
      .select("balance, total_purchased, total_used")
      .eq("student_id", p.studentId)
      .eq("course_id", p.courseId)
      .maybeSingle();

    const cur = Math.max(0, w ? Number(w.balance) || 0 : 0);
    const prevPurchased = w ? Number(w.total_purchased) || 0 : 0;
    const prevUsed = w ? Number(w.total_used) || 0 : 0;
    newBalance = Math.max(0, cur + p.delta);
    await supabaseAdmin.from("token_wallets").upsert({
      student_id: p.studentId,
      course_id: p.courseId,
      balance: newBalance,
      total_purchased: prevPurchased + (p.delta > 0 ? p.delta : 0),
      total_used: prevUsed + (p.delta < 0 ? Math.abs(p.delta) : 0),
      updated_at: new Date().toISOString()
    });
  } catch {}

  // 3. Update students table purchased_hours
  try {
    const { data: stu } = await supabaseAdmin.from("students").select("id, purchased_hours").eq("id", p.studentId).maybeSingle();
    if (stu) {
      const curHours = Number(stu.purchased_hours) || 0;
      const nextHours = Math.max(0, curHours + p.delta);
      if (!newBalance) newBalance = nextHours;
      await supabaseAdmin.from("students").update({ purchased_hours: nextHours }).eq("id", p.studentId);
    }
  } catch {}

  // 4. Update in-memory student cache
  const mem = inMemoryStudentStore.find(s => s.id === p.studentId || s.studentCode === p.studentId);
  if (mem) {
    mem.purchasedHours = Math.max(0, (mem.purchasedHours || 0) + p.delta);
    mem.hoursLeft = Math.max(0, (mem.hoursLeft || 0) + p.delta);
    if (!newBalance) newBalance = mem.purchasedHours;
  }

  const finalBalance = newBalance || Math.max(0, p.delta);
  if (p.delta < 0 && finalBalance <= LOW_TOKEN_LIMIT) {
    await notifyLowCreditsIfNeeded(p.studentId, p.courseId, finalBalance);
  }
  return { applied: true, balance: finalBalance };
}

// ------------------------------------------------------------------ balances
interface WalletView {
  studentId: string; courseId: string; courseName: string; pricePerToken: number;
  balance: number; totalPurchased: number; totalUsed: number; low: boolean; owed: boolean;
}

async function viewWallets(rows: any[]): Promise<WalletView[]> {
  const { data: courses } = await supabaseAdmin.from("courses").select("id, name, hourly_rate");
  const byId = new Map<string, CourseInfo>();
  for (const c of (courses || []) as any[]) {
    byId.set(String(c.id), { id: String(c.id), name: String(c.name || ""), price: c.hourly_rate !== null && c.hourly_rate !== undefined ? Number(c.hourly_rate) : 0 });
  }
  return rows.map(w => {
    const c = byId.get(String(w.course_id));
    const balance = Math.max(0, Number(w.balance) || 0);
    return {
      studentId: w.student_id, courseId: w.course_id, courseName: c?.name || "Course",
      pricePerToken: c?.price || 0, balance, totalPurchased: Number(w.total_purchased) || 0,
      totalUsed: Number(w.total_used) || 0, low: balance <= LOW_TOKEN_LIMIT, owed: false,
    };
  });
}

async function loadMergedCourseBalancesForStudentIds(ids: string[]): Promise<{
  wallets: WalletView[];
  byStudent: Map<string, Map<string, { balance: number; totalPurchased: number; totalUsed: number }>>;
}> {
  const byStudent = new Map<string, Map<string, { balance: number; totalPurchased: number; totalUsed: number }>>();
  const ensureEntry = (sid: string, cid: string) => {
    if (!byStudent.has(sid)) byStudent.set(sid, new Map());
    const sm = byStudent.get(sid)!;
    if (!sm.has(cid)) sm.set(cid, { balance: 0, totalPurchased: 0, totalUsed: 0 });
    return sm.get(cid)!;
  };

  // 1. Read token_wallets (tracks balance, total_purchased, total_used)
  const walletPairs = new Set<string>();
  try {
    const { data: wRows } = await supabaseAdmin
      .from("token_wallets")
      .select("student_id, course_id, balance, total_purchased, total_used")
      .in("student_id", ids);
    for (const w of (wRows || []) as any[]) {
      const sid = String(w.student_id);
      const cid = String(w.course_id);
      walletPairs.add(`${sid}:${cid}`);
      const entry = ensureEntry(sid, cid);
      entry.balance = Number(w.balance) || 0;
      entry.totalPurchased = Number(w.total_purchased) || 0;
      entry.totalUsed = Number(w.total_used) || 0;
    }
  } catch {}

  // 2. Read student_course_balance view (falls back to summing token_ledger directly if view fails)
  const ledgerPairs = new Map<string, number>();
  let viewOk = false;
  try {
    const { data: viewRows, error: viewErr } = await supabaseAdmin
      .from("student_course_balance")
      .select("student_id, course_id, available_tokens")
      .in("student_id", ids);
    if (!viewErr && Array.isArray(viewRows)) {
      viewOk = true;
      for (const b of viewRows as any[]) {
        ledgerPairs.set(`${b.student_id}:${b.course_id}`, Number(b.available_tokens) || 0);
      }
    }
  } catch {}

  if (!viewOk) {
    try {
      const { data: ledRows } = await supabaseAdmin
        .from("token_ledger")
        .select("student_id, course_id, hours, delta, expires_at")
        .in("student_id", ids);
      const nowMs = Date.now();
      for (const row of (ledRows || []) as any[]) {
        if (row.expires_at && new Date(row.expires_at).getTime() <= nowMs) continue;
        const val = Number(row.hours ?? row.delta ?? 0);
        const k = `${row.student_id}:${row.course_id}`;
        ledgerPairs.set(k, (ledgerPairs.get(k) || 0) + val);
      }
    } catch {}
  }

  for (const [pairKey, ledgerBal] of ledgerPairs.entries()) {
    const [sid, cid] = pairKey.split(":");
    if (!sid || !cid) continue;
    const hasWallet = walletPairs.has(pairKey);
    const entry = ensureEntry(sid, cid);
    if (!hasWallet || (entry.balance === 0 && entry.totalPurchased === 0 && entry.totalUsed === 0 && ledgerBal !== 0)) {
      entry.balance = ledgerBal;
      if (entry.totalPurchased === 0 && ledgerBal > 0) entry.totalPurchased = ledgerBal;
    }
  }

  const { data: courses } = await supabaseAdmin.from("courses").select("id, name, hourly_rate");
  const byCourseId = new Map<string, CourseInfo>();
  for (const c of (courses || []) as any[]) {
    const rate = Number(c.hourly_rate);
    byCourseId.set(String(c.id), {
      id: String(c.id),
      name: String(c.name || ""),
      price: !isNaN(rate) && rate > 0 ? rate : 1,
    });
  }

  const wallets: WalletView[] = [];
  for (const [sid, courseMap] of byStudent.entries()) {
    for (const [cid, totals] of courseMap.entries()) {
      const c = byCourseId.get(cid);
      const balance = Math.max(0, Number(totals.balance) || 0);
      wallets.push({
        studentId: sid,
        courseId: cid,
        courseName: c?.name || "Course",
        pricePerToken: c?.price || 1,
        balance,
        totalPurchased: totals.totalPurchased,
        totalUsed: totals.totalUsed,
        low: balance <= LOW_TOKEN_LIMIT,
        owed: false,
      });
    }
  }
  return { wallets, byStudent };
}

export async function getBalances(studentIdOrCode: string): Promise<WalletView[]> {
  const student = await findStudent(studentIdOrCode);
  if (!student) return [];
  const { wallets } = await loadMergedCourseBalancesForStudentIds([student.id]);
  return wallets;
}

export async function getBalancesForStudents(studentUuids: string[]): Promise<Array<WalletView & { studentName: string; studentCode: string }>> {
  const ids = studentUuids.filter(isUuid);
  if (ids.length === 0) return [];
  const [{ wallets }, { data: students }] = await Promise.all([
    loadMergedCourseBalancesForStudentIds(ids),
    supabaseAdmin.from("students").select("id, name, student_id_code").in("id", ids),
  ]);
  const nameOf = new Map<string, any>((students || []).map((s: any) => [s.id, s]));

  return wallets.map(w => ({
    ...w,
    studentName: nameOf.get(w.studentId)?.name || "",
    studentCode: nameOf.get(w.studentId)?.student_id_code || "",
  }));
}

export async function getLedger(studentIdOrCode: string, limit = 100) {
  const student = await findStudent(studentIdOrCode);
  if (!student) return [];
  const { data } = await supabaseAdmin
    .from("token_ledger")
    .select("id, course_id, hours, type, ref_booking_id, expires_at, note, created_at")
    .eq("student_id", student.id)
    .order("created_at", { ascending: false })
    .limit(limit);
  return data || [];
}

// ------------------------------------------------------------------ orders
export interface OrderRow {
  id: string;
  order_number: string;
  reference_code: string | null;
  student_id: string;
  course_id: string;
  course_name: string | null;
  quantity: number;
  unit_price: number;
  amount_total: number;
  currency: string;
  provider: string;
  provider_ref: string | null;
  status: "PENDING_PAYMENT" | "PAID" | "PARTIAL" | "EXPIRED" | "CANCELLED" | "FAILED" | string;
  payer_email: string | null;
  note: string | null;
  expires_at: string | null;
  bank_transaction_id: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  amount_received: number | null;
  mismatch_note: string | null;
  plan: "HOURS" | "PACKAGE" | string;
  dispute_status?: "NONE" | "DISPUTED" | "RESOLVED" | "LOST" | null | undefined;
  disputed_at?: string | null | undefined;
  refunded_amount?: number | null | undefined;
  refund_reason?: string | null | undefined;
  refunded_at?: string | null | undefined;
  card_brand?: string | null | undefined;
  card_last4?: string | null | undefined;
  stripe_payment_intent_id?: string | null | undefined;
  stripe_session_id?: string | null | undefined;
  created_at: string;
  paid_at: string | null;
}

const newOrderNumber = (): string => `ORD-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

/** Creates an order. The price is always calculated here from the course via quoteEnrollment, never taken from the request. */
export async function createOrder(p: {
  studentIdOrCode: string;
  courseIdOrName: string;
  quantity?: number | undefined;
  plan?: "HOURS" | "PACKAGE" | undefined;
  provider?: OrderRow["provider"] | undefined;
  providerRef?: string | null | undefined;
  status?: OrderRow["status"] | undefined;
  payerEmail?: string | null | undefined;
  note?: string | null | undefined;
  by?: string | null | undefined;
}): Promise<{ order: OrderRow; student: StudentInfo; course: CourseInfo }> {
  const student = await findStudent(p.studentIdOrCode);
  if (!student) throw new Error("Student not found.");
  const course = await findCourse(p.courseIdOrName);
  if (!course) throw new Error("Course not found.");

  const plan: EnrollmentPlan = p.plan === "PACKAGE" ? "PACKAGE" : "HOURS";
  const hoursRequested = p.quantity !== undefined ? Number(p.quantity) : undefined;

  // Use pure function quoteEnrollment to strictly verify pricing on server
  const quote = quoteEnrollment(course, plan, hoursRequested);
  if (!quote.is_valid) {
    throw new Error(quote.error || "Unable to calculate course fee quote.");
  }

  const hours = quote.hours_total;
  const amountTotal = quote.quoted_amount;
  const unitPrice = hours > 0 ? Math.round((amountTotal / hours) * 100) / 100 : (course.hourly_rate || 0);

  const settings = getCachedInstituteSettings();
  const expiryDays = settings.pending_order_expiry_days || 7;
  const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
  const provider = (p.provider || "ZELLE").toUpperCase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const referenceCode = generateReferenceCode();
    const insertRow: any = {
      order_number: newOrderNumber(),
      reference_code: referenceCode,
      student_id: student.id,
      course_id: course.id,
      course_name: course.name,
      quantity: hours,
      unit_price: unitPrice,
      amount_total: amountTotal,
      currency: tokenCurrency(),
      provider,
      provider_ref: p.providerRef ?? referenceCode,
      status: p.status ?? "PENDING_PAYMENT",
      payer_email: p.payerEmail ?? null,
      note: p.note ?? null,
      expires_at: expiresAt,
      plan,
      created_by: p.by ?? null,
    };

    let { data, error } = await supabaseAdmin.from("token_orders").insert(insertRow).select("*").single();
    while (error && error.message.includes("column of 'token_orders' in the schema cache")) {
      const match = error.message.match(/Could not find the '([^']+)' column/);
      if (match && match[1] && match[1] in insertRow) {
        delete insertRow[match[1]];
        const fallbackRes = await supabaseAdmin.from("token_orders").insert(insertRow).select("*").single();
        data = fallbackRes.data;
        error = fallbackRes.error;
      } else {
        break;
      }
    }

    if (error && error.message.includes("token_orders_status_check") && insertRow.status === "PENDING_PAYMENT") {
      insertRow.status = "PENDING";
      const fallbackRes = await supabaseAdmin.from("token_orders").insert(insertRow).select("*").single();
      data = fallbackRes.data;
      error = fallbackRes.error;
    }

    if (!error && data) return { order: data as OrderRow, student, course };
    if (error?.code !== "23505") throw new Error(`Could not create order: ${error?.message}`);
  }
  throw new Error("Could not create a unique order reference. Please try again.");
}

export async function findOrder(idOrNumberOrRef: string): Promise<OrderRow | null> {
  const key = String(idOrNumberOrRef ?? "").trim();
  if (!key) return null;
  const col = isUuid(key)
    ? "id"
    : key.startsWith("ORD-")
    ? "order_number"
    : key.startsWith("TG-")
    ? "reference_code"
    : "provider_ref";

  const { data } = await supabaseAdmin.from("token_orders").select("*").eq(col, key).maybeSingle();
  if (data) return data as OrderRow;

  // Secondary fallback across all lookup columns
  const { data: fallback } = await supabaseAdmin
    .from("token_orders")
    .select("*")
    .or(`reference_code.eq.${key},order_number.eq.${key},provider_ref.eq.${key}`)
    .maybeSingle();

  return (fallback as OrderRow) || null;
}

/** Marks the order paid and credits the tokens, exactly once, however many times this is called. */
export async function fulfillOrder(order: OrderRow, by?: string | null): Promise<{ credited: boolean; balance: number }> {
  const r = await applyTokens({
    studentId: order.student_id,
    courseId: order.course_id,
    delta: order.quantity,
    reason: "PURCHASE",
    ref: order.order_number,
    note: `${order.provider} payment verified: ${order.reference_code || order.order_number}`,
    by: by ?? null,
  });
  await supabaseAdmin.from("token_orders").update({
    status: "PAID",
    paid_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    confirmed_by: by ?? null,
  }).eq("id", order.id).neq("status", "PAID");

  if (r.applied) {
    await sendOrderReceipt(order).catch(err => console.warn("Receipt email notice:", err?.message));
  }
  return { credited: r.applied, balance: r.balance };
}

export function buildReceiptData(order: OrderRow, student: StudentInfo): ReceiptDataInput {
  const s = getCachedInstituteSettings();
  const address = instituteAddress();
  return {
    receiptNumber: order.order_number.replace("ORD-", "REC-"),
    orderNumber: `${order.order_number} (Ref: ${order.reference_code || "N/A"})`,
    studentName: student.name,
    studentCode: student.code,
    parentName: "Parent / Guardian",
    studentEmail: student.email,
    parentEmail: student.parentEmails[0] || order.payer_email || "",
    parentEmails: student.parentEmails,
    courseName: order.course_name || "Course",
    pricingModel: order.plan === "PACKAGE" ? "FIXED_COURSE_PACKAGE" : "HOURLY_CREDIT_PACKAGE",
    purchasedHours: order.quantity,
    grossAmount: Number(order.amount_total),
    taxAmount: 0,
    totalPayable: Number(order.amount_received ?? order.amount_total),
    paymentMethod:
      order.provider === "ZELLE"
        ? "Zelle (Admin Verified)"
        : (order.provider === "STRIPE" || order.provider === "STRIPE_CARD")
        ? (order.card_brand && order.card_last4
            ? `Card - Historical (${order.card_brand.toUpperCase()} •••• ${order.card_last4})`
            : "Card (Historical)")
        : order.provider,
    paymentDate: order.paid_at || order.created_at,
  } as ReceiptDataInput;
}

async function sendOrderReceipt(order: OrderRow): Promise<void> {
  const student = await findStudent(order.student_id);
  if (!student) return;
  await ReceiptPdfService.dispatchReceiptEmail(buildReceiptData(order, student));
}


import crypto from "node:crypto";
import { supabaseAdmin } from "../supabase.js";
import { dispatchMultiChannelNotification } from "./notificationService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { invalidateProfileCache } from "../middleware/auth.js";

export type ResetRequestStatus = "PENDING" | "APPROVED" | "REJECTED" | "COMPLETED";

export interface PasswordResetRequestRecord {
  id: string;
  user_id: string;
  role: "TEACHER" | "PARENT" | "STUDENT";
  user_code?: string | null;
  full_name: string;
  email: string;
  reason?: string | null;
  status: ResetRequestStatus;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  rejection_reason?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

const inMemoryResetRequests: PasswordResetRequestRecord[] = [];
const ACTION_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Test-only helper to inspect or clear the in-memory fallback store. */
export function _clearInMemoryPasswordResetRequestsForTest(): void {
  if (process.env.NODE_ENV === "test") {
    inMemoryResetRequests.length = 0;
  }
}

function getHmacSecret(): string {
  const secret =
    process.env.JWT_SECRET ||
    process.env.INTERNAL_TICK_SECRET ||
    process.env.BANK_WEBHOOK_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "";
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Missing server secret for signing password reset approval links.");
    }
    return "topgrade-dev-password-reset-hmac";
  }
  return secret;
}

export function signPasswordResetActionToken(
  requestId: string,
  decision: "ACCEPT" | "REJECT",
  expiresAtMs: number
): string {
  const payload = `pwreset:${requestId}:${decision}:${expiresAtMs}`;
  return crypto.createHmac("sha256", getHmacSecret()).update(payload).digest("hex");
}

export function verifyPasswordResetActionToken(
  requestId: string,
  decision: "ACCEPT" | "REJECT",
  expiresAtMs: number,
  signature: string
): boolean {
  if (!signature || !Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
    return false;
  }
  const expected = signPasswordResetActionToken(requestId, decision, expiresAtMs);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isPlaceholderEmail(email: string | null | undefined): boolean {
  const e = String(email || "").trim().toLowerCase();
  return !e || !e.includes("@") || e.endsWith("@login.topgrade.local") || e.endsWith(".local");
}

async function resolveUserCode(userId: string, role: string, email: string): Promise<string | null> {
  try {
    const cleanEmail = email.trim().toLowerCase();
    if (role === "TEACHER") {
      const { data } = await supabaseAdmin
        .from("teachers")
        .select("teacher_id_code")
        .or(`email.ilike.${cleanEmail},id.eq.${userId}`)
        .maybeSingle();
      return data?.teacher_id_code || null;
    }
    if (role === "STUDENT") {
      const { data } = await supabaseAdmin
        .from("students")
        .select("student_id_code")
        .or(`email.ilike.${cleanEmail},id.eq.${userId}`)
        .maybeSingle();
      return data?.student_id_code || null;
    }
    if (role === "PARENT") {
      const { data } = await supabaseAdmin
        .from("parents")
        .select("parent_id_code")
        .or(`email.ilike.${cleanEmail},id.eq.${userId}`)
        .maybeSingle();
      return data?.parent_id_code || null;
    }
  } catch {
    // Non-fatal; proceed without user code
  }
  return null;
}

async function findRequestById(requestId: string): Promise<PasswordResetRequestRecord | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("password_reset_requests")
      .select("*")
      .eq("id", requestId)
      .maybeSingle();
    if (!error && data) {
      return data as PasswordResetRequestRecord;
    }
  } catch {
    // fall through to in-memory
  }
  return inMemoryResetRequests.find((r) => r.id === requestId) || null;
}

export async function getLatestPasswordResetRequestForUser(
  userId: string
): Promise<PasswordResetRequestRecord | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("password_reset_requests")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!error && data) {
      return data as PasswordResetRequestRecord;
    }
  } catch {
    // fall through to in-memory
  }

  const mem = inMemoryResetRequests
    .filter((r) => r.user_id === userId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return mem[0] || null;
}

export async function listPasswordResetRequests(statusFilter?: string): Promise<PasswordResetRequestRecord[]> {
  const normalizedFilter = statusFilter ? statusFilter.toUpperCase() : "";
  try {
    let query = supabaseAdmin
      .from("password_reset_requests")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);
    if (normalizedFilter && normalizedFilter !== "ALL") {
      query = query.eq("status", normalizedFilter);
    }
    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      return data as PasswordResetRequestRecord[];
    }
  } catch {
    // fall through to in-memory
  }

  return inMemoryResetRequests
    .filter((r) => !normalizedFilter || normalizedFilter === "ALL" || r.status === normalizedFilter)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function createPasswordResetRequest(params: {
  userId: string;
  role: string;
  email: string;
  fullName?: string | undefined;
  userCode?: string | undefined;
  reason?: string | undefined;
  actionBaseUrl?: string | undefined;
}): Promise<{
  ok: boolean;
  statusCode: number;
  message: string;
  request?: PasswordResetRequestRecord;
}> {
  const roleUpper = String(params.role || "").toUpperCase();
  if (roleUpper === "ADMIN") {
    return {
      ok: false,
      statusCode: 403,
      message: "Administrator accounts cannot use the approval-based password reset request flow."
    };
  }
  if (roleUpper !== "TEACHER" && roleUpper !== "PARENT" && roleUpper !== "STUDENT") {
    return {
      ok: false,
      statusCode: 403,
      message: "Only Teacher, Parent, and Student accounts can request a password reset."
    };
  }

  const latest = await getLatestPasswordResetRequestForUser(params.userId);
  if (latest && latest.status === "PENDING") {
    return {
      ok: false,
      statusCode: 409,
      message: "You already have a pending password reset request awaiting admin approval.",
      request: latest
    };
  }

  const cleanEmail = String(params.email || "").trim().toLowerCase();
  const cleanName = String(params.fullName || "").trim() || cleanEmail || roleUpper;
  const resolvedCode =
    params.userCode?.trim() || (await resolveUserCode(params.userId, roleUpper, cleanEmail));
  const nowIso = new Date().toISOString();
  const row: PasswordResetRequestRecord = {
    id: `pwr-${crypto.randomUUID()}`,
    user_id: params.userId,
    role: roleUpper,
    user_code: resolvedCode || null,
    full_name: cleanName,
    email: cleanEmail,
    reason: params.reason ? String(params.reason).trim().slice(0, 500) : null,
    status: "PENDING",
    reviewed_by: null,
    reviewed_at: null,
    rejection_reason: null,
    completed_at: null,
    created_at: nowIso,
    updated_at: nowIso
  };

  let persisted = false;
  try {
    const { data, error } = await supabaseAdmin
      .from("password_reset_requests")
      .insert(row)
      .select()
      .single();
    if (!error && data) {
      Object.assign(row, data);
      persisted = true;
    } else if (error) {
      if ((error as any).code === "23505") {
        return {
          ok: false,
          statusCode: 409,
          message: "You already have a pending password reset request awaiting admin approval."
        };
      }
      console.warn("[PasswordReset] Supabase insert warning (using memory fallback):", error.message);
    }
  } catch (err: any) {
    console.warn("[PasswordReset] Supabase insert fallback:", err?.message);
  }

  if (!persisted) {
    inMemoryResetRequests.push(row);
  }

  const expiresAt = Date.now() + ACTION_LINK_TTL_MS;
  const acceptSig = signPasswordResetActionToken(row.id, "ACCEPT", expiresAt);
  const rejectSig = signPasswordResetActionToken(row.id, "REJECT", expiresAt);
  const baseUrl = (
    params.actionBaseUrl ||
    process.env.BACKEND_PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    "https://topgrade-backend.onrender.com"
  ).replace(/\/$/, "");

  const acceptUrl = `${baseUrl}/api/password-resets/requests/${encodeURIComponent(row.id)}/email-action?decision=ACCEPT&exp=${expiresAt}&sig=${acceptSig}`;
  const rejectUrl = `${baseUrl}/api/password-resets/requests/${encodeURIComponent(row.id)}/email-action?decision=REJECT&exp=${expiresAt}&sig=${rejectSig}`;

  const adminEmail = getPrimaryAdminEmail();
  const safeName = escapeHtml(row.full_name);
  const safeCode = escapeHtml(row.user_code || "N/A");
  const safeEmail = escapeHtml(row.email);
  const safeReason = escapeHtml(row.reason || "No reason provided.");

  const htmlMessage = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;line-height:1.5;">
      <h2 style="margin:0 0 12px;color:#004ac6;">Password Reset Request (${escapeHtml(row.role)})</h2>
      <p>A user has requested permission to create a new password for their TopGrade account:</p>
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:16px 0;">
        <tr><td style="padding:8px 12px;font-weight:bold;width:130px;">Name</td><td style="padding:8px 12px;">${safeName}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:bold;">Role</td><td style="padding:8px 12px;">${escapeHtml(row.role)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:bold;">ID Code</td><td style="padding:8px 12px;"><code>${safeCode}</code></td></tr>
        <tr><td style="padding:8px 12px;font-weight:bold;">Email</td><td style="padding:8px 12px;">${safeEmail}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:bold;">Reason</td><td style="padding:8px 12px;">${safeReason}</td></tr>
      </table>
      <p>If you approve, the user will immediately be prompted to <strong>create their own password</strong> inside the portal (their password is never sent by email).</p>
      <div style="margin:22px 0;">
        <a href="${acceptUrl}" style="display:inline-block;padding:11px 22px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold;margin-right:10px;">Accept Request</a>
        <a href="${rejectUrl}" style="display:inline-block;padding:11px 22px;background:#dc2626;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold;">Reject Request</a>
      </div>
      <p style="font-size:12px;color:#64748b;">These approval links expire in 7 days. You can also review this request in Admin Settings &rarr; Security &amp; Roles.</p>
    </div>
  `;

  try {
    await dispatchMultiChannelNotification({
      eventType: "PASSWORD_RESET_REQUEST",
      subject: `🔐 Password Reset Request: ${row.full_name} (${row.role}${row.user_code ? ` · ${row.user_code}` : ""})`,
      message: htmlMessage,
      recipients: [
        { role: "ADMIN", email: adminEmail, name: "System Administrator" }
      ]
    });
  } catch (err) {
    console.warn("[PasswordReset] Notice sending admin approval email:", err);
  }

  return {
    ok: true,
    statusCode: 201,
    message: `Password reset request sent to Administrator (${adminEmail}). Once approved, you will be prompted to create your own password.`,
    request: row
  };
}

export async function decidePasswordResetRequest(params: {
  requestId: string;
  decision: "APPROVED" | "REJECTED";
  reviewedBy: string;
  rejectionReason?: string | undefined;
}): Promise<{
  ok: boolean;
  statusCode: number;
  message: string;
  request?: PasswordResetRequestRecord;
}> {
  const existing = await findRequestById(params.requestId);
  if (!existing) {
    return { ok: false, statusCode: 404, message: "Password reset request not found." };
  }

  if (String(existing.role).toUpperCase() === "ADMIN") {
    return { ok: false, statusCode: 403, message: "Admin passwords cannot be modified via this flow." };
  }

  if (existing.status !== "PENDING") {
    return {
      ok: false,
      statusCode: 409,
      message: `Password reset request has already been ${existing.status.toLowerCase()}.`,
      request: existing
    };
  }

  // Defense in depth: verify target profile is NOT an admin before setting must_change_password
  try {
    const { data: targetProfile } = await supabaseAdmin
      .from("profiles")
      .select("id, role")
      .eq("id", existing.user_id)
      .maybeSingle();
    if (targetProfile && String(targetProfile.role || "").toUpperCase() === "ADMIN") {
      return { ok: false, statusCode: 403, message: "Cannot unlock password reset for an Administrator account." };
    }
  } catch {
    // proceed carefully if lookup unavailable in offline mock
  }

  const nowIso = new Date().toISOString();
  const updatePayload: Partial<PasswordResetRequestRecord> = {
    status: params.decision,
    reviewed_by: params.reviewedBy,
    reviewed_at: nowIso,
    rejection_reason:
      params.decision === "REJECTED" && params.rejectionReason
        ? String(params.rejectionReason).trim().slice(0, 500)
        : null,
    updated_at: nowIso
  };

  let updatedInDb = false;
  try {
    const { error } = await supabaseAdmin
      .from("password_reset_requests")
      .update(updatePayload)
      .eq("id", existing.id)
      .eq("status", "PENDING");
    if (!error) {
      updatedInDb = true;
    } else {
      console.warn("[PasswordReset] Supabase update warning:", error.message);
    }
  } catch (err: any) {
    console.warn("[PasswordReset] Supabase update fallback:", err?.message);
  }

  const updatedRecord: PasswordResetRequestRecord = { ...existing, ...updatePayload };
  if (!updatedInDb) {
    const idx = inMemoryResetRequests.findIndex((r) => r.id === existing.id);
    if (idx !== -1) inMemoryResetRequests[idx] = updatedRecord;
  }

  // On approval: unlock the forced "Create Your Own Password" screen without ever touching the user's password
  if (params.decision === "APPROVED") {
    try {
      await supabaseAdmin
        .from("profiles")
        .update({ must_change_password: true, updated_at: nowIso })
        .eq("id", existing.user_id);
      invalidateProfileCache(existing.user_id);
    } catch (err: any) {
      console.warn("[PasswordReset] Failed to set must_change_password:", err?.message);
    }
  }

  // Notify the user via Brevo if they have a real email on file
  if (!isPlaceholderEmail(existing.email)) {
    const frontendUrl = (process.env.FRONTEND_URL || "https://topgrade-vert.vercel.app").replace(/\/$/, "");
    const safeName = escapeHtml(existing.full_name);
    const subject =
      params.decision === "APPROVED"
        ? "✅ Password Reset Approved — Create Your New Password"
        : "Password Reset Request Update — Not Approved";
    const message =
      params.decision === "APPROVED"
        ? `Dear ${safeName},<br><br>Your password reset request has been <strong>approved</strong> by the TopGrade Administrator.<br><br>Please sign in (or refresh your dashboard) at <a href="${frontendUrl}/login">${frontendUrl}/login</a> and you will be prompted to <strong>create your own password</strong>.<br><br>TopGrade Security`
        : `Dear ${safeName},<br><br>Your password reset request was <strong>not approved</strong> by the TopGrade Administrator.${updatePayload.rejection_reason ? `<br><br>Reason: ${escapeHtml(updatePayload.rejection_reason)}` : ""}<br><br>If you still need assistance, please contact the institute administrator.<br><br>TopGrade Security`;

    try {
      await dispatchMultiChannelNotification({
        eventType: "PASSWORD_RESET_REQUEST",
        subject,
        message,
        recipients: [{ role: existing.role, email: existing.email, name: existing.full_name }]
      });
    } catch (err) {
      console.warn("[PasswordReset] Notice sending user decision email:", err);
    }
  }

  return {
    ok: true,
    statusCode: 200,
    message:
      params.decision === "APPROVED"
        ? `Approved! ${existing.full_name} will now be prompted to create their own password.`
        : `Password reset request for ${existing.full_name} has been rejected.`,
    request: updatedRecord
  };
}

/** Called after a user finishes setting their own new password. */
export async function markPasswordResetCompletedForUser(userId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  try {
    await supabaseAdmin
      .from("password_reset_requests")
      .update({ status: "COMPLETED", completed_at: nowIso, updated_at: nowIso })
      .eq("user_id", userId)
      .eq("status", "APPROVED");
  } catch {
    // non-fatal
  }

  for (const r of inMemoryResetRequests) {
    if (r.user_id === userId && r.status === "APPROVED") {
      r.status = "COMPLETED";
      r.completed_at = nowIso;
      r.updated_at = nowIso;
    }
  }
}

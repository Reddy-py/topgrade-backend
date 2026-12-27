import express, { type Response } from "express";
import { supabaseAdmin } from "../supabase.js";
import { authenticateJwt, requireRoles, type AuthenticatedRequest } from "../middleware/auth.js";
import { generateSequentialCode } from "../utils/idGenerator.js";
import { recordDomainEvent } from "../services/domainEventService.js";
import { getAccessScope, slotBelongsToTeacher } from "../services/accessScope.js";
import { ScheduleDataService } from "../services/scheduleDataService.js";
import {
  ensureLogin,
  fallbackLoginEmailForCode,
  getDefaultInitialPassword,
  isValidEmail,
  normEmail
} from "../services/studentAccounts.js";
import { dispatchMultiChannelNotification } from "../services/notificationService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { logEmail } from "../services/emailLog.js";
import { instituteToday } from "../services/instituteTime.js";

const router = express.Router();

async function ensureParentAuthAccount(params: {
  parentIdCode: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  resetPassword?: boolean;
}) {
  const defaultPw = getDefaultInitialPassword();
  const rawEmail = normEmail(params.email);
  const loginEmail = rawEmail && isValidEmail(rawEmail)
    ? rawEmail
    : fallbackLoginEmailForCode(params.parentIdCode);

  const res = await ensureLogin({
    email: loginEmail,
    fullName: params.name || `Parent ${params.parentIdCode}`,
    role: "PARENT",
    phone: params.phone || undefined,
    initialPassword: defaultPw,
    mustChangePassword: true,
    metadata: { parent_id_code: params.parentIdCode }
  });

  if (params.resetPassword && res.userId && !res.created) {
    await supabaseAdmin.auth.admin.updateUserById(res.userId, {
      password: defaultPw,
      user_metadata: {
        full_name: params.name,
        role: "PARENT",
        parent_id_code: params.parentIdCode
      }
    }).catch(() => undefined);
  }

  return { userId: res.userId, loginEmail, created: res.created };
}

/**
 * GET /api/parents
 * List parents with strict role & schedule ownership filtering:
 * - ADMIN: all parents
 * - TEACHER: only parents of students in their own assigned schedules
 * - PARENT / STUDENT: 403 Forbidden
 */
export const getParentsHandler = async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ success: false, message: "Unauthorized: sign in to continue." });
    }
    if (user.role !== "ADMIN" && user.role !== "TEACHER") {
      return res.status(403).json({
        success: false,
        message: "Forbidden: parents and students cannot access the parents directory.",
      });
    }

    let allowedScheduleStudentKeys: Set<string> | null = null;
    if (user.role === "TEACHER") {
      const scope = await getAccessScope(user);
      const slots = (await ScheduleDataService.listSchedules()) as any[];
      const keySet = new Set<string>();
      for (const slot of slots) {
        if (!slotBelongsToTeacher(slot, scope)) continue;
        for (const st of slot.students || []) {
          for (const k of [st.student_id, st.student_code, st.id, st.studentCode]) {
            const normalized = String(k ?? "").trim().toLowerCase();
            if (normalized) keySet.add(normalized);
          }
        }
      }
      allowedScheduleStudentKeys = keySet;
    }

    const [{ data: parentRows, error: pErr }, { data: studentRows }] = await Promise.all([
      supabaseAdmin.from("parents").select("*").order("parent_id_code", { ascending: true }),
      supabaseAdmin.from("students").select("id, name, student_id_code, email, parent_emails, father_name, mother_name, guardian, father_phone, phone, status")
    ]);

    if (pErr && !pErr.message.includes("does not exist")) {
      return res.status(500).json({ success: false, message: pErr.message });
    }

    const parents = (parentRows || []) as any[];
    const students = (studentRows || []) as any[];

    const enriched = parents
      .map((p) => {
        const pEmail = normEmail(p.email);
        const pName = String(p.name || "").trim().toLowerCase();
        const linkedStudents = students.filter((s) => {
          const sParentEmails = Array.isArray(s.parent_emails) ? s.parent_emails.map(normEmail) : [];
          let matchesParent = false;
          if (pEmail && !pEmail.endsWith("@login.topgrade.local") && sParentEmails.includes(pEmail)) {
            matchesParent = true;
          } else if (
            pName &&
            (String(s.father_name || "").trim().toLowerCase() === pName ||
              String(s.mother_name || "").trim().toLowerCase() === pName ||
              String(s.guardian || "").trim().toLowerCase() === pName)
          ) {
            matchesParent = true;
          }
          if (!matchesParent) return false;

          if (allowedScheduleStudentKeys !== null) {
            const sId = String(s.id ?? "").trim().toLowerCase();
            const sCode = String(s.student_id_code ?? "").trim().toLowerCase();
            return (sId && allowedScheduleStudentKeys.has(sId)) || (sCode && allowedScheduleStudentKeys.has(sCode));
          }
          return true;
        });

        const isSyntheticEmail = !pEmail || pEmail.endsWith("@login.topgrade.local");
        const code = p.parent_id_code || `TGP-${String(p.id).slice(0, 4).toUpperCase()}`;

        return {
          id: p.id,
          parent_id_code: code,
          profile_id: p.profile_id || null,
          name: p.name || "Parent / Guardian",
          email: isSyntheticEmail ? "" : p.email,
          login_username: isSyntheticEmail ? code : p.email,
          phone: p.phone || "",
          created_at: p.created_at,
          linked_students: linkedStudents.map((s) => ({
            id: s.id,
            name: s.name,
            student_code: s.student_id_code,
            status: s.status
          }))
        };
      })
      .filter((p) => allowedScheduleStudentKeys === null || p.linked_students.length > 0);

    return res.json({ success: true, count: enriched.length, data: enriched });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to load parents." });
  }
};

router.get("/", authenticateJwt, requireRoles("ADMIN", "TEACHER"), getParentsHandler);

/**
 * POST /api/parents
 * Admin creates a new Parent record with sequential TGP001 ID and default login
 */
router.post("/", requireRoles("ADMIN"), async (req: AuthenticatedRequest, res): Promise<any> => {
  try {
    const { name, email, phone } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: "Parent name is required." });
    }

    const parentIdCode = await generateSequentialCode("parents", "parent_id_code", "TGP", 3);
    const cleanEmail = normEmail(email);
    const storedEmail = cleanEmail && isValidEmail(cleanEmail)
      ? cleanEmail
      : fallbackLoginEmailForCode(parentIdCode);

    let profileId: string | null = null;
    try {
      const authRes = await ensureParentAuthAccount({
        parentIdCode,
        name: String(name).trim(),
        email: cleanEmail,
        phone: phone ? String(phone).trim() : null
      });
      profileId = authRes.userId;
    } catch (authErr: any) {
      return res.status(400).json({ success: false, message: authErr?.message || "Could not create parent login." });
    }

    const { data: inserted, error } = await supabaseAdmin
      .from("parents")
      .insert({
        parent_id_code: parentIdCode,
        profile_id: profileId,
        name: String(name).trim(),
        email: storedEmail,
        phone: phone ? String(phone).trim() : null
      })
      .select()
      .single();

    if (error) {
      return res.status(500).json({ success: false, message: error.message });
    }

    void recordDomainEvent({
      type: "parent.updated",
      entity: "parent",
      entity_id: inserted.id,
      payload: {
        parent_id_code: parentIdCode,
        parent_name: inserted.name,
        parent_email: cleanEmail || parentIdCode,
        summary: `Parent ${inserted.name} (${parentIdCode}) created`,
        actor: req.user?.email || "Admin"
      }
    });

    return res.status(201).json({
      success: true,
      message: `Parent '${inserted.name}' (${parentIdCode}) created successfully.`,
      data: inserted
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to create parent." });
  }
});

/**
 * PUT /api/parents/:id
 * Admin updates Parent record & syncs login/history
 */
router.put("/:id", requireRoles("ADMIN"), async (req: AuthenticatedRequest, res): Promise<any> => {
  try {
    const id = String(req.params.id);
    const { name, email, phone } = req.body || {};

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("parents")
      .select("*")
      .or(`id.eq.${id},parent_id_code.eq.${id}`)
      .maybeSingle();

    if (fetchErr || !existing) {
      return res.status(404).json({ success: false, message: "Parent record not found." });
    }

    const parentIdCode = existing.parent_id_code || await generateSequentialCode("parents", "parent_id_code", "TGP", 3);
    const nextName = name !== undefined ? String(name).trim() : existing.name;
    const rawEmail = email !== undefined ? normEmail(email) : normEmail(existing.email);
    const nextEmail = rawEmail && isValidEmail(rawEmail) ? rawEmail : fallbackLoginEmailForCode(parentIdCode);
    const nextPhone = phone !== undefined ? (String(phone).trim() || null) : existing.phone;

    const { data: updated, error: updErr } = await supabaseAdmin
      .from("parents")
      .update({
        parent_id_code: parentIdCode,
        name: nextName,
        email: nextEmail,
        phone: nextPhone
      })
      .eq("id", existing.id)
      .select()
      .single();

    if (updErr) {
      return res.status(500).json({ success: false, message: updErr.message });
    }

    try {
      await ensureParentAuthAccount({
        parentIdCode,
        name: nextName,
        email: nextEmail,
        phone: nextPhone
      });
    } catch {}

    void recordDomainEvent({
      type: "parent.updated",
      entity: "parent",
      entity_id: existing.id,
      payload: {
        parent_id_code: parentIdCode,
        parent_name: nextName,
        parent_email: nextEmail.endsWith("@login.topgrade.local") ? parentIdCode : nextEmail,
        parent_phone: nextPhone || "",
        summary: `Parent ${nextName} (${parentIdCode}) updated`,
        actor: req.user?.email || "Admin"
      }
    });

    // Send short, diff-only email to Parent (if real email on file) + Admin
    try {
      const diffs: Array<{ label: string; before: string; after: string }> = [];
      const prevName = String(existing.name || "").trim();
      if (prevName !== nextName) diffs.push({ label: "Name", before: prevName || "(empty)", after: nextName || "(empty)" });
      const prevEmail = String(existing.email || "").trim().toLowerCase();
      const prevEmailDisplay = prevEmail.endsWith("@login.topgrade.local") ? "" : prevEmail;
      const nextEmailDisplay = nextEmail.endsWith("@login.topgrade.local") ? "" : nextEmail;
      if (prevEmailDisplay !== nextEmailDisplay) {
        diffs.push({ label: "Email", before: prevEmailDisplay || "(empty)", after: nextEmailDisplay || "(empty)" });
      }
      const prevPhone = String(existing.phone || "").trim();
      const newPhone = String(nextPhone || "").trim();
      if (prevPhone !== newPhone) {
        diffs.push({ label: "Phone", before: prevPhone || "(empty)", after: newPhone || "(empty)" });
      }

      if (diffs.length > 0) {
        const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        const changedLabels = diffs.map(d => d.label).join(", ");
        const listHtml = `<ul style="margin:8px 0;padding-left:18px;line-height:1.6;">${diffs.map(d => `<li><strong>${esc(d.label)}:</strong> ${esc(d.before)} &rarr; <strong>${esc(d.after)}</strong></li>`).join("")}</ul>`;
        const message = `<strong>Parent updated:</strong> ${esc(nextName)} (${esc(parentIdCode)})<br>${listHtml}`;
        const subject = `Parent Updated: ${nextName} (${changedLabels})`;
        const recipients: Array<{ role: "PARENT" | "ADMIN"; email: string; name: string; phone: string }> = [];
        const skippedRecipients: Array<{ role: string; name?: string; email?: string; reason: string }> = [];
        const isReal = (e?: string | null) => Boolean(e && e.includes("@") && !e.endsWith("@login.topgrade.local") && !e.endsWith(".local"));

        if (isReal(nextEmailDisplay)) {
          recipients.push({ role: "PARENT", email: nextEmailDisplay, name: nextName, phone: newPhone });
        } else {
          skippedRecipients.push({ role: "PARENT", name: nextName, reason: "No real parent email on file" });
        }
        if (prevEmailDisplay && prevEmailDisplay !== nextEmailDisplay && isReal(prevEmailDisplay)) {
          recipients.push({ role: "PARENT", email: prevEmailDisplay, name: prevName || nextName, phone: prevPhone });
        }
        const adminEmail = getPrimaryAdminEmail();
        if (isReal(adminEmail) && !recipients.some(r => r.email.toLowerCase() === adminEmail.toLowerCase())) {
          recipients.push({ role: "ADMIN", email: adminEmail, name: "Administrator", phone: "" });
        }

        if (recipients.length > 0) {
          const dispatchRes = await dispatchMultiChannelNotification({
            eventType: "ADMISSION_APPROVED",
            subject,
            message,
            escapeMessage: false,
            recipients
          });
          if (dispatchRes?.skippedRecipients) {
            skippedRecipients.push(...dispatchRes.skippedRecipients);
          }
          await logEmail(
            "PARENT_UPDATED",
            existing.id,
            instituteToday(),
            recipients.map(r => r.email),
            subject,
            "sent",
            undefined,
            diffs.map(d => `${d.label}: ${d.before} -> ${d.after}`).join("; "),
            { changedFields: diffs.map(d => d.label), skippedRecipients }
          );
        }
      }
    } catch (emailErr: any) {
      console.warn("[ParentUpdate] Email notice:", emailErr?.message);
    }

    return res.json({ success: true, message: `Parent (${parentIdCode}) updated successfully.`, data: updated });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to update parent." });
  }
});

/**
 * POST /api/parents/sync-logins
 * Admin bulk-standardizes all Teachers, Students, and Parents logins to email (or ID fallback) + DEFAULT_INITIAL_PASSWORD.
 */
router.post("/sync-logins", requireRoles("ADMIN"), async (_req: AuthenticatedRequest, res): Promise<any> => {
  try {
    const defaultPw = getDefaultInitialPassword();
    const summary = { teachers: 0, students: 0, parents: 0, errors: [] as string[] };

    // 1. Teachers: email + DEFAULT_INITIAL_PASSWORD
    const { data: teachers } = await supabaseAdmin.from("teachers").select("id, name, email, phone, teacher_id_code, user_id");
    for (const t of (teachers || []) as any[]) {
      const em = normEmail(t.email);
      if (!em || !isValidEmail(em)) continue;
      try {
        const login = await ensureLogin({
          email: em,
          fullName: t.name || "Teacher",
          role: "TEACHER",
          phone: t.phone || undefined,
          initialPassword: defaultPw,
          metadata: { teacher_id_code: t.teacher_id_code }
        });
        await supabaseAdmin.auth.admin.updateUserById(login.userId, { password: defaultPw }).catch(() => undefined);
        if (!t.user_id) {
          await supabaseAdmin.from("teachers").update({ user_id: login.userId }).eq("id", t.id);
        }
        summary.teachers++;
      } catch (e: any) {
        summary.errors.push(`Teacher ${t.teacher_id_code || t.name}: ${e?.message}`);
      }
    }

    // 2. Students: email (or TGSTxxx fallback) + DEFAULT_INITIAL_PASSWORD
    const { data: students } = await supabaseAdmin.from("students").select("id, name, email, phone, student_id_code");
    for (const s of (students || []) as any[]) {
      const code = s.student_id_code || `TGST-${String(s.id).slice(0, 4)}`;
      const rawEm = normEmail(s.email);
      const loginEm = rawEm && isValidEmail(rawEm) ? rawEm : fallbackLoginEmailForCode(code);
      try {
        const login = await ensureLogin({
          email: loginEm,
          fullName: s.name || "Student",
          role: "STUDENT",
          phone: s.phone || undefined,
          initialPassword: defaultPw,
          metadata: { student_id: s.id, student_code: code }
        });
        await supabaseAdmin.auth.admin.updateUserById(login.userId, { password: defaultPw }).catch(() => undefined);
        summary.students++;
      } catch (e: any) {
        summary.errors.push(`Student ${code}: ${e?.message}`);
      }
    }

    // 3. Parents: email (or TGPxxx fallback) + DEFAULT_INITIAL_PASSWORD
    const { data: parents } = await supabaseAdmin.from("parents").select("id, name, email, phone, parent_id_code, profile_id");
    for (const p of (parents || []) as any[]) {
      const code = p.parent_id_code || `TGP-${String(p.id).slice(0, 4)}`;
      const rawEm = normEmail(p.email);
      const loginEm = rawEm && isValidEmail(rawEm) ? rawEm : fallbackLoginEmailForCode(code);
      try {
        const login = await ensureLogin({
          email: loginEm,
          fullName: p.name || `Parent ${code}`,
          role: "PARENT",
          phone: p.phone || undefined,
          initialPassword: defaultPw,
          metadata: { parent_id_code: code }
        });
        await supabaseAdmin.auth.admin.updateUserById(login.userId, { password: defaultPw }).catch(() => undefined);
        if (!p.profile_id) {
          await supabaseAdmin.from("parents").update({ profile_id: login.userId }).eq("id", p.id);
        }
        summary.parents++;
      } catch (e: any) {
        summary.errors.push(`Parent ${code}: ${e?.message}`);
      }
    }

    return res.json({
      success: true,
      message: `Synchronized logins with default password (${summary.teachers} teachers, ${summary.students} students, ${summary.parents} parents).`,
      summary
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to sync logins." });
  }
});

export default router;

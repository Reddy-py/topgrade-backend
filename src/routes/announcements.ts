import { Router } from "express";
import type { Request, Response } from "express";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { broadcastAnnouncement, type BroadcastAnnouncementInput } from "../services/eventEmailService.js";
import { supabaseAdmin } from "../supabase.js";
import { isRealEmail } from "../constants/domains.js";
import { recordDomainEvent } from "../services/domainEventService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { logEmail } from "../services/emailLog.js";
import { instituteToday } from "../services/instituteTime.js";

const router = Router();

/**
 * Helper to resolve recipients and group by role
 */
async function resolveAudienceRecipients(
  audience: string,
  customEmail?: string,
  targetFilter?: string,
  customEmails?: string[]
): Promise<{
  deliverable: Array<{ email: string; name: string; role: string }>;
  skipped: Array<{ role: string; name?: string; email?: string; reason: string }>;
}> {
  const result: Array<{ email: string; name: string; role: string }> = [];
  const skipped: Array<{ role: string; name?: string; email?: string; reason: string }> = [];
  const seenEmails = new Set<string>();

  const add = (email: string | null | undefined, name: string, role: string) => {
    const norm = String(email || "").trim().toLowerCase();
    if (!norm) {
      skipped.push({ role, name, reason: "No email on file" });
      return;
    }
    if (!isRealEmail(norm)) {
      skipped.push({ role, name, email: norm, reason: "Placeholder or non-deliverable email" });
      return;
    }
    if (!seenEmails.has(norm)) {
      seenEmails.add(norm);
      result.push({ email: norm, name: name || norm, role });
    }
  };

  const aud = String(audience || "").toUpperCase();

  // 1. Custom Single Email or Hand-Picked Multi-Select List
  if (aud === "CUSTOM_EMAIL" || aud === "SINGLE_EMAIL" || aud === "CUSTOM" || aud === "CUSTOM_LIST") {
    const rawList: string[] = [];
    if (Array.isArray(customEmails)) {
      rawList.push(...customEmails.map(e => String(e || "").trim()));
    }
    const rawStr = (customEmail || targetFilter || "").trim();
    if (rawStr) {
      rawList.push(...rawStr.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean));
    }
    for (const candidate of rawList) {
      add(candidate, "Selected Recipient", "CUSTOM");
    }
    return { deliverable: result, skipped };
  }

  // 2. Teachers
  if (aud === "ALL_TEACHERS" || aud === "TEACHERS" || aud === "EVERYONE" || aud === "ALL") {
    const { data: teachers } = await supabaseAdmin
      .from("teachers")
      .select("email, name, status")
      .in("status", ["Active", "ACTIVE", "active"]);

    for (const t of teachers || []) {
      add(t.email, t.name || "Faculty Member", "TEACHER");
    }
  }

  // 3. Students and Parents
  if (
    aud === "ALL_STUDENTS" || aud === "STUDENTS" ||
    aud === "ALL_PARENTS" || aud === "PARENTS" ||
    aud === "EVERYONE" || aud === "ALL" ||
    aud === "COURSE" || aud === "PROGRAM"
  ) {
    let q = supabaseAdmin
      .from("students")
      .select("id, name, email, parent_emails, status, program")
      .in("status", ["ACTIVE", "Active", "active", "enrolled", "Enrolled"]);

    if (aud === "PROGRAM" && targetFilter) {
      q = q.ilike("program", `%${targetFilter}%`);
    }

    const { data: students } = await q;

    for (const s of students || []) {
      if (aud === "ALL_STUDENTS" || aud === "STUDENTS" || aud === "EVERYONE" || aud === "ALL") {
        add(s.email, s.name || "Student", "STUDENT");
      }
      if (aud === "ALL_PARENTS" || aud === "PARENTS" || aud === "EVERYONE" || aud === "ALL" || aud === "PROGRAM") {
        const pEmails = Array.isArray(s.parent_emails) ? s.parent_emails : [];
        if (pEmails.length === 0) {
          skipped.push({ role: "PARENT", name: `Parent of ${s.name || "Student"}`, reason: "No parent email on file" });
        } else {
          for (const pe of pEmails) {
            add(pe, `Parent of ${s.name || "Student"}`, "PARENT");
          }
        }
      }
    }
  }

  // 4. Standardized Single Admin Email
  if (aud === "ADMINS" || aud === "EVERYONE" || aud === "ALL") {
    add(getPrimaryAdminEmail(), "System Administrator", "ADMIN");
  }

  return { deliverable: result, skipped };
}

/**
 * GET /api/emails/announcements/directory
 * Returns deliverable email contacts grouped cleanly so admin can hand-pick a custom list.
 */
router.get("/directory", async (req: Request, res: Response): Promise<any> => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (authReq.user?.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only administrators can browse the announcement directory." });
    }

    const [{ data: teachers }, { data: students }] = await Promise.all([
      supabaseAdmin.from("teachers").select("id, name, email, status"),
      supabaseAdmin.from("students").select("id, name, email, parent_emails, grade, status")
    ]);

    const entries: Array<{ id: string; role: "STUDENT" | "PARENT" | "TEACHER"; name: string; email: string; detail?: string }> = [];
    const seen = new Set<string>();

    for (const t of (teachers || []) as any[]) {
      const clean = String(t.email || "").trim().toLowerCase();
      if (isRealEmail(clean) && !seen.has(clean)) {
        seen.add(clean);
        entries.push({ id: `tch-${t.id}`, role: "TEACHER", name: t.name || "Teacher", email: clean });
      }
    }
    for (const s of (students || []) as any[]) {
      const sEmail = String(s.email || "").trim().toLowerCase();
      if (isRealEmail(sEmail) && !seen.has(sEmail)) {
        seen.add(sEmail);
        entries.push({ id: `stu-${s.id}`, role: "STUDENT", name: s.name || "Student", email: sEmail, ...(s.grade ? { detail: s.grade } : {}) });
      }
      for (const pe of (s.parent_emails || []) as string[]) {
        const pClean = String(pe || "").trim().toLowerCase();
        if (isRealEmail(pClean) && !seen.has(pClean)) {
          seen.add(pClean);
          entries.push({ id: `par-${s.id}-${pClean}`, role: "PARENT", name: `Parent of ${s.name || "Student"}`, email: pClean });
        }
      }
    }

    return res.json({ success: true, count: entries.length, directory: entries });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to load directory." });
  }
});

/**
 * POST /api/emails/announcements/preview
 * Resolves recipients count and list grouped by role without sending anything.
 */
router.post("/preview", async (req: Request, res: Response): Promise<any> => {
  try {
    const { audience, customEmail, targetFilter, customEmails } = req.body || {};
    const { deliverable: recipients, skipped } = await resolveAudienceRecipients(audience, customEmail, targetFilter, customEmails);

    // Group counts by role
    const groupedCounts: Record<string, number> = {};
    for (const r of recipients) {
      groupedCounts[r.role] = (groupedCounts[r.role] || 0) + 1;
    }

    return res.json({
      success: true,
      totalCount: recipients.length,
      skippedCount: skipped.length,
      groupedCounts,
      recipients: recipients.slice(0, 100) // preview first 100
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to preview recipients." });
  }
});

/**
 * POST /api/emails/announcements
 * Broadcasts an announcement message to the specified audience.
 * Stores announcement and individual delivery rows in Supabase.
 */
router.post("/", async (req: Request, res: Response): Promise<any> => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (authReq.user?.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only administrators can broadcast announcements." });
    }

    const { title, body, audience, targetFilter, customEmail, customEmails, isTest } = req.body || {};

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: "Announcement title is required." });
    }
    if (!body || !body.trim()) {
      return res.status(400).json({ success: false, message: "Announcement message body is required." });
    }

    const effectiveTargetFilter = (customEmail || targetFilter ? String(customEmail || targetFilter).trim() : undefined);
    const resolvedAudience = String(audience || "CUSTOM_EMAIL").toUpperCase();
    const hasCustomArray = Array.isArray(customEmails) && customEmails.length > 0;

    if ((resolvedAudience === "CUSTOM_EMAIL" || resolvedAudience === "SINGLE_EMAIL" || resolvedAudience === "CUSTOM") && !hasCustomArray && (!effectiveTargetFilter || !effectiveTargetFilter.includes("@"))) {
      return res.status(400).json({
        success: false,
        message: "At least one valid recipient email address is required for custom announcements."
      });
    }

    const { deliverable: recipients, skipped } = await resolveAudienceRecipients(resolvedAudience, effectiveTargetFilter, effectiveTargetFilter, customEmails);

    if (recipients.length === 0) {
      if (skipped.length > 0) {
        await logEmail("ANNOUNCEMENT", title.slice(0, 50), instituteToday(), [], title.trim(), "sent", undefined, body.trim(), { skippedRecipients: skipped });
      }
      return res.status(400).json({
        success: false,
        message: "No valid deliverable recipients found for the selected audience."
      });
    }

    // Insert into public.announcements
    let announcementId: string | null = null;
    try {
      const audType = ["ALL", "PARENTS", "TEACHERS", "STUDENTS", "ADMINS"].includes(resolvedAudience)
        ? resolvedAudience
        : "CUSTOM";

      const { data: annData } = await supabaseAdmin
        .from("announcements")
        .insert({
          title: (isTest ? "[TEST] " : "") + title.trim(),
          body: body.trim(),
          audience_type: audType,
          created_by: authReq.user?.email || "Admin"
        })
        .select("id")
        .single();

      if (annData) {
        announcementId = annData.id;
        void recordDomainEvent({
          type: "announcement.created",
          entity: "announcements",
          entity_id: announcementId || "announcement",
          payload: {
            title: title.trim(),
            audience_type: audType,
            recipient_count: recipients.length
          }
        });
      }
    } catch (annErr) {
      console.warn("Notice: Failed to insert public.announcements record:", annErr);
    }

    const result = await broadcastAnnouncement({
      title: (isTest ? "[TEST] " : "") + title.trim(),
      body: body.trim(),
      audience: (resolvedAudience as any),
      customEmail: effectiveTargetFilter,
      targetFilter: effectiveTargetFilter,
      senderAdminEmail: authReq.user?.email,
      recipients: recipients.map(r => ({ email: r.email, name: r.name }))
    });

    if (result.blockedCanSpam) {
      return res.status(422).json({
        success: false,
        blockedCanSpam: true,
        message: result.reason || "CAN-SPAM check failed. Physical postal address is required before sending announcements."
      });
    }

    // Record deliveries in public.announcement_deliveries
    if (announcementId) {
      try {
        const deliveryRows = recipients.map(r => ({
          announcement_id: announcementId,
          recipient_email: r.email,
          recipient_name: r.name,
          recipient_role: r.role,
          status: result.success ? "sent" : "failed",
          sent_at: new Date().toISOString()
        }));

        await supabaseAdmin.from("announcement_deliveries").insert(deliveryRows);
      } catch (delErr) {
        console.warn("Notice: Failed to insert announcement_deliveries:", delErr);
      }
    }

    return res.json({
      success: true,
      message: `Announcement broadcast complete. Dispatched to ${result.sentCount} recipient(s). ${result.skippedUnsubscribed} skipped (unsubscribed)${skipped.length ? `, ${skipped.length} skipped (no real email)` : ""}.`,
      stats: {
        totalRecipients: result.totalRecipients,
        sentCount: result.sentCount,
        skippedUnsubscribed: result.skippedUnsubscribed,
        skippedMissingEmail: skipped.length
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to broadcast announcement." });
  }
});

router.get("/diagnose", async (_req: Request, res: Response) => {
  try {
    const [{ data: students }, { data: teachers }, { data: parents }, { data: recentLogs }] = await Promise.all([
      supabaseAdmin.from("students").select("id, student_id_code, name, email, parent_emails, status"),
      supabaseAdmin.from("teachers").select("id, teacher_id_code, name, email, status"),
      supabaseAdmin.from("parents").select("id, parent_id_code, name, email"),
      supabaseAdmin.from("email_log").select("created_at, event_type, recipients, subject, status, error").order("created_at", { ascending: false }).limit(15)
    ]);

    const sRows = (students || []) as any[];
    const tRows = (teachers || []) as any[];
    const pRows = (parents || []) as any[];

    return res.json({
      success: true,
      smtpConfigured: {
        provider: "brevo",
        simulateEmails: process.env.SIMULATE_EMAILS === "true",
        brevoSenderEmail: process.env.BREVO_SENDER_EMAIL || "",
        brevoSenderName: process.env.BREVO_SENDER_NAME || "TOPGRADE",
        hasBrevoApiKey: Boolean((process.env.BREVO_API_KEY || "").trim()),
        safeTestRecipientConfigured: Boolean((process.env.EMAIL_SAFE_TEST_RECIPIENT || "").trim()),
        adminEmail: process.env.ADMIN_EMAIL || ""
      },
      databaseEmailStats: {
        totalStudents: sRows.length,
        studentsWithRealEmail: sRows.filter(s => isRealEmail(String(s.email || ""))).length,
        studentsWithRealParentEmail: sRows.filter(s => Array.isArray(s.parent_emails) && s.parent_emails.some((pe: string) => isRealEmail(pe))).length,
        totalTeachers: tRows.length,
        teachersWithRealEmail: tRows.filter(t => isRealEmail(String(t.email || ""))).length,
        totalParents: pRows.length,
        parentsWithRealEmail: pRows.filter(p => isRealEmail(String(p.email || ""))).length
      },
      recentEmailLogs: recentLogs || []
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Diagnostics failed" });
  }
});

export default router;

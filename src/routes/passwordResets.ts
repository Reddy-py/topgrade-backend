import express from "express";
import { authenticateJwt, type AuthenticatedRequest } from "../middleware/auth.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import {
  createPasswordResetRequest,
  decidePasswordResetRequest,
  escapeHtml,
  getLatestPasswordResetRequestForUser,
  listPasswordResetRequests,
  markPasswordResetCompletedForUser,
  verifyPasswordResetActionToken
} from "../services/passwordResetRequestService.js";

const router = express.Router();

// Signed one-click email approval endpoint (HMAC-verified, public by link possession)
router.get("/requests/:requestId/email-action", async (req: express.Request, res: express.Response): Promise<any> => {
  const requestId = String(req.params.requestId || "").trim();
  const decisionRaw = String(req.query.decision || "").toUpperCase();
  const decision = decisionRaw === "ACCEPT" || decisionRaw === "REJECT" ? decisionRaw : null;
  const exp = Number(req.query.exp);
  const sig = String(req.query.sig || "").trim();

  if (!decision || !verifyPasswordResetActionToken(requestId, decision, exp, sig)) {
    return res.status(403).send(`
      <html><body style="font-family:Arial,sans-serif;padding:32px;background:#f8fafc;">
        <div style="max-width:520px;margin:auto;background:#fff;padding:24px;border-radius:12px;border:1px solid #fecaca;">
          <h2 style="color:#b91c1c;margin-top:0;">Invalid or Expired Approval Link</h2>
          <p>This password reset decision link is invalid or has expired. Please review pending requests from Admin Settings &rarr; Security &amp; Roles.</p>
        </div>
      </body></html>
    `);
  }

  const outcome = await decidePasswordResetRequest({
    requestId,
    decision: decision === "ACCEPT" ? "APPROVED" : "REJECTED",
    reviewedBy: `email-action (${getPrimaryAdminEmail()})`
  });

  const bgColor = outcome.ok ? (decision === "ACCEPT" ? "#ecfdf5" : "#fef2f2") : "#fffbeb";
  const borderColor = outcome.ok ? (decision === "ACCEPT" ? "#a7f3d0" : "#fecaca") : "#fde68a";
  const titleColor = outcome.ok ? (decision === "ACCEPT" ? "#047857" : "#b91c1c") : "#b45309";
  const title = outcome.ok
    ? decision === "ACCEPT"
      ? "Password Reset Approved"
      : "Password Reset Rejected"
    : "Notice";

  return res.status(outcome.statusCode).send(`
    <html><body style="font-family:Arial,sans-serif;padding:32px;background:#f8fafc;">
      <div style="max-width:520px;margin:auto;background:${bgColor};padding:24px;border-radius:12px;border:1px solid ${borderColor};">
        <h2 style="color:${titleColor};margin-top:0;">${title}</h2>
        <p style="color:#0f172a;">${escapeHtml(outcome.message)}</p>
        <p style="font-size:13px;color:#475569;">${
          outcome.ok && decision === "ACCEPT"
            ? "The user has been notified and will be prompted to create their own password when they sign in or refresh."
            : "No password was changed."
        }</p>
      </div>
    </body></html>
  `);
});

// Authenticated user routes (TEACHER / PARENT / STUDENT)
router.post("/request", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  const user = req.user;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }

  const protocol = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
  const host = req.get("host");
  const actionBaseUrl =
    process.env.BACKEND_PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (host ? `${protocol}://${host}` : undefined);

  const result = await createPasswordResetRequest({
    userId: user.id,
    role: user.role,
    email: user.email || "",
    fullName: (req.body?.fullName as string | undefined) || user.metadata?.full_name || user.email || undefined,
    userCode: typeof req.body?.userCode === "string" ? req.body.userCode : undefined,
    reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
    actionBaseUrl
  });

  return res.status(result.statusCode).json({
    success: result.ok,
    message: result.message,
    ...(result.request ? { data: result.request } : {})
  });
});

router.get("/mine", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  const user = req.user;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }
  const latest = await getLatestPasswordResetRequestForUser(user.id);
  return res.status(200).json({ success: true, data: latest });
});

router.post("/mark-completed", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  const user = req.user;
  if (!user) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }
  await markPasswordResetCompletedForUser(user.id);
  return res.status(200).json({ success: true });
});

// Admin-only routes
router.get("/requests", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  if (!req.user || req.user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Admin access required." });
  }
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const rows = await listPasswordResetRequests(status);
  return res.status(200).json({ success: true, count: rows.length, data: rows });
});

router.post("/requests/:requestId/approve", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  if (!req.user || req.user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Admin access required." });
  }
  const result = await decidePasswordResetRequest({
    requestId: String(req.params.requestId || "").trim(),
    decision: "APPROVED",
    reviewedBy: req.user.email || req.user.id
  });
  return res.status(result.statusCode).json({
    success: result.ok,
    message: result.message,
    ...(result.request ? { data: result.request } : {})
  });
});

router.post("/requests/:requestId/reject", authenticateJwt, async (req: AuthenticatedRequest, res: express.Response): Promise<any> => {
  if (!req.user || req.user.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Admin access required." });
  }
  const result = await decidePasswordResetRequest({
    requestId: String(req.params.requestId || "").trim(),
    decision: "REJECTED",
    reviewedBy: req.user.email || req.user.id,
    rejectionReason: typeof req.body?.reason === "string" ? req.body.reason : undefined
  });
  return res.status(result.statusCode).json({
    success: result.ok,
    message: result.message,
    ...(result.request ? { data: result.request } : {})
  });
});

export default router;

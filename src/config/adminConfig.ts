import { parseEnv } from "../utils/parseEnv.js";

/**
 * Single standardized admin & SMTP sender email address for TopGrade CRM.
 * Reads strictly from ADMIN_EMAIL (unifying SMTP sender & admin alert target).
 * Login-only legacy alias admin@topgrade.edu must NEVER receive email.
 */
export const DEFAULT_ADMIN_EMAIL = "tglbiz101@gmail.com";

export function getPrimaryAdminEmail(): string {
  const configured =
    parseEnv("ADMIN_EMAIL") ||
    parseEnv("GMAIL_SENDER_EMAIL") ||
    parseEnv("GMAIL_USER") ||
    DEFAULT_ADMIN_EMAIL;
  const normalized = configured.trim().toLowerCase();
  if (!normalized || normalized === "admin@topgrade.edu" || normalized.endsWith("@topgrade.edu") || normalized === "admin@topgradelearning.com") {
    return DEFAULT_ADMIN_EMAIL;
  }
  return normalized;
}

export function getSmtpSenderEmail(): string {
  // Keep SMTP sender unified with ADMIN_EMAIL unless GMAIL_USER explicitly matches a valid Gmail account
  const gmailUser = parseEnv("GMAIL_USER");
  if (gmailUser && gmailUser.includes("@") && !gmailUser.endsWith("@topgrade.edu")) {
    return gmailUser.trim().toLowerCase();
  }
  return getPrimaryAdminEmail();
}

export function isNonDeliverableAdminAlias(email?: string | null): boolean {
  const clean = String(email || "").trim().toLowerCase();
  return !clean || clean === "admin@topgrade.edu" || clean.endsWith("@topgrade.edu");
}

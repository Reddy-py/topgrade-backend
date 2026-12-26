import { parseEnv } from "../utils/parseEnv.js";
import { isPlaceholderEmail, isRealEmail } from "../constants/domains.js";
import { isNonDeliverableAdminAlias } from "../config/adminConfig.js";

export const BREVO_SMTP_EMAIL_ENDPOINT = "https://api.brevo.com/v3/smtp/email";
const BREVO_REQUEST_TIMEOUT_MS = 15_000;

export interface BrevoConfig {
  apiKey: string;
  senderEmail: string;
  senderName: string;
}

export interface BrevoEmailAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
}

export interface BrevoSendRequest {
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  replyToEmail?: string;
  headers?: Record<string, string>;
  attachments?: BrevoEmailAttachment[];
}

export interface BrevoSendResult {
  ok: boolean;
  statusCode?: number;
  messageId?: string;
  error?: string;
  errorCategory?:
    | "MISSING_CONFIG"
    | "INVALID_SENDER"
    | "INVALID_RECIPIENT"
    | "INVALID_API_KEY"
    | "UNVERIFIED_SENDER"
    | "RATE_LIMIT"
    | "SERVICE_ERROR"
    | "TIMEOUT"
    | "NETWORK_ERROR"
    | "API_ERROR";
}

function redactSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.split(secret).join("[REDACTED]");
}

export function getBrevoConfig(): BrevoConfig {
  const apiKey = parseEnv("BREVO_API_KEY") || "";
  const senderEmail = (parseEnv("BREVO_SENDER_EMAIL") || "").trim().toLowerCase();
  const senderName = (parseEnv("BREVO_SENDER_NAME") || "TOPGRADE").trim() || "TOPGRADE";
  return { apiKey, senderEmail, senderName };
}

export function validateBrevoConfig(config: BrevoConfig = getBrevoConfig()): {
  valid: boolean;
  error?: string;
  errorCategory?: "MISSING_CONFIG" | "INVALID_SENDER";
} {
  if (!config.apiKey) {
    return {
      valid: false,
      errorCategory: "MISSING_CONFIG",
      error: "Missing required BREVO_API_KEY environment variable."
    };
  }
  if (!config.senderEmail) {
    return {
      valid: false,
      errorCategory: "MISSING_CONFIG",
      error: "Missing required BREVO_SENDER_EMAIL environment variable."
    };
  }
  if (
    !isRealEmail(config.senderEmail) ||
    isPlaceholderEmail(config.senderEmail) ||
    isNonDeliverableAdminAlias(config.senderEmail)
  ) {
    return {
      valid: false,
      errorCategory: "INVALID_SENDER",
      error: `Invalid or non-deliverable BREVO_SENDER_EMAIL: '${config.senderEmail}'.`
    };
  }
  return { valid: true };
}

function classifyBrevoError(
  status: number,
  rawMessage: string
): { category: NonNullable<BrevoSendResult["errorCategory"]>; message: string } {
  const lower = rawMessage.toLowerCase();
  if (status === 401 || status === 403) {
    return {
      category: "INVALID_API_KEY",
      message: `Brevo authentication failed (HTTP ${status}): verify BREVO_API_KEY and authorized IP settings.`
    };
  }
  if (status === 429) {
    return {
      category: "RATE_LIMIT",
      message: `Brevo API rate limit exceeded (HTTP 429): ${rawMessage || "please retry later."}`
    };
  }
  if (
    lower.includes("sender") &&
    (lower.includes("valid") || lower.includes("verif") || lower.includes("not found") || lower.includes("unauthorized"))
  ) {
    return {
      category: "UNVERIFIED_SENDER",
      message: `Brevo sender rejected (HTTP ${status}): ensure BREVO_SENDER_EMAIL is verified in Brevo (${rawMessage}).`
    };
  }
  if (
    lower.includes("recipient") ||
    lower.includes("invalid email") ||
    lower.includes("to[0]") ||
    lower.includes("email is not valid")
  ) {
    return {
      category: "INVALID_RECIPIENT",
      message: `Brevo rejected recipient address (HTTP ${status}): ${rawMessage}`
    };
  }
  if (status >= 500) {
    return {
      category: "SERVICE_ERROR",
      message: `Brevo API service error (HTTP ${status}): ${rawMessage || "upstream failure"}`
    };
  }
  return {
    category: "API_ERROR",
    message: `Brevo API error (HTTP ${status}): ${rawMessage || "request rejected"}`
  };
}

/**
 * Sends a single transactional email via Brevo REST API (POST /v3/smtp/email).
 * Uses native fetch with no automatic retries to prevent duplicate deliveries.
 * Never logs or exposes BREVO_API_KEY.
 */
export async function sendBrevoEmail(
  req: BrevoSendRequest,
  options: { config?: BrevoConfig; fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<BrevoSendResult> {
  const config = options.config ?? getBrevoConfig();
  const configCheck = validateBrevoConfig(config);
  if (!configCheck.valid) {
    return {
      ok: false,
      errorCategory: configCheck.errorCategory ?? "MISSING_CONFIG",
      error: configCheck.error ?? "Brevo configuration is incomplete."
    };
  }

  const cleanTo = String(req.toEmail || "").trim();
  if (!cleanTo || !isRealEmail(cleanTo) || isPlaceholderEmail(cleanTo) || isNonDeliverableAdminAlias(cleanTo)) {
    return {
      ok: false,
      errorCategory: "INVALID_RECIPIENT",
      error: `Invalid or non-deliverable recipient email: '${cleanTo || "(empty)"}'.`
    };
  }

  const payload: Record<string, any> = {
    sender: {
      name: config.senderName || "TOPGRADE",
      email: config.senderEmail
    },
    to: [
      {
        email: cleanTo,
        ...(req.toName && req.toName.trim() ? { name: req.toName.trim() } : {})
      }
    ],
    subject: req.subject,
    htmlContent: req.htmlContent
  };

  if (req.textContent && req.textContent.trim()) {
    payload.textContent = req.textContent;
  }

  const cleanReplyTo = String(req.replyToEmail || "").trim();
  if (cleanReplyTo && isRealEmail(cleanReplyTo) && !isPlaceholderEmail(cleanReplyTo) && !isNonDeliverableAdminAlias(cleanReplyTo)) {
    payload.replyTo = { email: cleanReplyTo };
  }

  if (req.headers && Object.keys(req.headers).length > 0) {
    payload.headers = req.headers;
  }

  if (req.attachments && req.attachments.length > 0) {
    payload.attachment = req.attachments.map(att => ({
      name: att.filename,
      content: Buffer.isBuffer(att.content)
        ? att.content.toString("base64")
        : Buffer.from(att.content, "utf-8").toString("base64")
    }));
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      errorCategory: "NETWORK_ERROR",
      error: "Native fetch API is unavailable in this Node.js runtime."
    };
  }

  const timeoutMs = options.timeoutMs ?? BREVO_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(BREVO_SMTP_EMAIL_ENDPOINT, {
      method: "POST",
      headers: {
        "api-key": config.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const rawText = await response.text().catch(() => "");
    let parsed: any = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const apiErrMsg = redactSecret(
        String(parsed?.message || parsed?.error || rawText || response.statusText || "").slice(0, 400),
        config.apiKey
      );
      const classified = classifyBrevoError(response.status, apiErrMsg);
      return {
        ok: false,
        statusCode: response.status,
        errorCategory: classified.category,
        error: classified.message
      };
    }

    const messageId =
      typeof parsed?.messageId === "string" && parsed.messageId.trim()
        ? parsed.messageId.trim()
        : Array.isArray(parsed?.messageIds) && typeof parsed.messageIds[0] === "string"
          ? String(parsed.messageIds[0]).trim()
          : undefined;

    return {
      ok: true,
      statusCode: response.status,
      ...(messageId ? { messageId } : {})
    };
  } catch (err: any) {
    if (err?.name === "AbortError" || err?.name === "TimeoutError") {
      return {
        ok: false,
        errorCategory: "TIMEOUT",
        error: `Brevo API request timed out after ${Math.round(timeoutMs / 1000)} seconds.`
      };
    }
    const safeMsg = redactSecret(String(err?.message || "Unknown network error"), config.apiKey);
    return {
      ok: false,
      errorCategory: "NETWORK_ERROR",
      error: `Brevo API network error: ${safeMsg}`
    };
  } finally {
    clearTimeout(timer);
  }
}

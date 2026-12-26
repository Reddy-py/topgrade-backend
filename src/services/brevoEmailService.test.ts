import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

import {
  BREVO_SMTP_EMAIL_ENDPOINT,
  sendBrevoEmail,
  validateBrevoConfig
} from "./brevoEmailService.js";
import {
  dispatchMultiChannelNotification,
  sendDailyAttendanceRollCallEmail,
  setTestBrevoFetch,
  setTestMailTransport
} from "./notificationService.js";

function mockJsonResponse(status: number, body: any): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("Brevo Transactional Email API Integration", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "SIMULATE_EMAILS",
    "SIMULATE_MAILER",
    "BREVO_API_KEY",
    "BREVO_SENDER_EMAIL",
    "BREVO_SENDER_NAME",
    "EMAIL_SAFE_TEST_RECIPIENT",
    "NODE_ENV"
  ];

  beforeEach(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.NODE_ENV = "test";
    process.env.SIMULATE_EMAILS = "false";
    delete process.env.SIMULATE_MAILER;
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
    process.env.BREVO_API_KEY = "xkeysib-synthetic-secret-test-key-value";
    process.env.BREVO_SENDER_EMAIL = "verified.sender@gmail.com";
    process.env.BREVO_SENDER_NAME = "TOPGRADE";
    setTestMailTransport(null);
    setTestBrevoFetch(null);
  });

  afterEach(() => {
    setTestMailTransport(null);
    setTestBrevoFetch(null);
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test("1. validateBrevoConfig catches missing key, missing sender, and invalid/alias sender", () => {
    assert.equal(validateBrevoConfig({ apiKey: "", senderEmail: "ok@gmail.com", senderName: "TOPGRADE" }).valid, false);
    assert.equal(validateBrevoConfig({ apiKey: "key", senderEmail: "", senderName: "TOPGRADE" }).valid, false);
    assert.equal(validateBrevoConfig({ apiKey: "key", senderEmail: "admin@topgrade.edu", senderName: "TOPGRADE" }).valid, false);
    assert.equal(validateBrevoConfig({ apiKey: "key", senderEmail: "bad@placeholder.invalid", senderName: "TOPGRADE" }).valid, false);
    assert.equal(validateBrevoConfig({ apiKey: "key", senderEmail: "verified@gmail.com", senderName: "TOPGRADE" }).valid, true);
  });

  test("2. Sends valid payload to Brevo POST /v3/smtp/email with headers, replyTo, attachment and captures messageId", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init || {} });
      return mockJsonResponse(201, { messageId: "<brevo-msg-001@smtp-relay.mailin.fr>" });
    };

    const res = await sendBrevoEmail(
      {
        toEmail: "parent@gmail.com",
        toName: "Parent User",
        subject: "Attendance Update",
        htmlContent: "<p>Present today</p>",
        textContent: "Present today",
        replyToEmail: "tglbiz101@gmail.com",
        attachments: [{ filename: "receipt.txt", content: "Paid $10", contentType: "text/plain" }]
      },
      { fetchImpl: fetchMock }
    );

    assert.equal(res.ok, true);
    assert.equal(res.messageId, "<brevo-msg-001@smtp-relay.mailin.fr>");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, BREVO_SMTP_EMAIL_ENDPOINT);
    assert.equal(calls[0]!.init.method, "POST");

    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers["api-key"], "xkeysib-synthetic-secret-test-key-value");
    assert.equal(headers["Content-Type"], "application/json");
    assert.equal(headers["Accept"], "application/json");

    const body = JSON.parse(String(calls[0]!.init.body));
    assert.deepEqual(body.sender, { name: "TOPGRADE", email: "verified.sender@gmail.com" });
    assert.deepEqual(body.to, [{ email: "parent@gmail.com", name: "Parent User" }]);
    assert.equal(body.subject, "Attendance Update");
    assert.equal(body.htmlContent, "<p>Present today</p>");
    assert.equal(body.textContent, "Present today");
    assert.deepEqual(body.replyTo, { email: "tglbiz101@gmail.com" });
    assert.equal(body.attachment[0].name, "receipt.txt");
    assert.equal(Buffer.from(body.attachment[0].content, "base64").toString("utf-8"), "Paid $10");
  });

  test("3. Error handling: 401 redacts API key, 400 unverified sender, 429 rate limit, 503 service error, network error (single attempt, no retry)", async () => {
    const cases = [
      { status: 401, body: { code: "unauthorized", message: "Key not found xkeysib-synthetic-secret-test-key-value" }, category: "INVALID_API_KEY" },
      { status: 400, body: { code: "invalid_parameter", message: "Sender email is not validated" }, category: "UNVERIFIED_SENDER" },
      { status: 400, body: { code: "invalid_parameter", message: "email is not valid for recipient" }, category: "INVALID_RECIPIENT" },
      { status: 429, body: { code: "too_many_requests", message: "Rate limit reached" }, category: "RATE_LIMIT" },
      { status: 503, body: { message: "Service unavailable" }, category: "SERVICE_ERROR" }
    ];

    for (const c of cases) {
      let fetchCalls = 0;
      const res = await sendBrevoEmail(
        { toEmail: "student@gmail.com", subject: "Test", htmlContent: "<p>Hi</p>" },
        {
          fetchImpl: async () => {
            fetchCalls++;
            return mockJsonResponse(c.status, c.body);
          }
        }
      );

      assert.equal(fetchCalls, 1, `Must not retry on HTTP ${c.status} to avoid duplicate sends`);
      assert.equal(res.ok, false);
      assert.equal(res.errorCategory, c.category);
      assert.ok(!String(res.error).includes("xkeysib-synthetic-secret-test-key-value"), "API key must never leak in error messages");
    }

    let netCalls = 0;
    const netRes = await sendBrevoEmail(
      { toEmail: "student@gmail.com", subject: "Test", htmlContent: "<p>Hi</p>" },
      {
        fetchImpl: async () => {
          netCalls++;
          throw new Error("Network unreachable with xkeysib-synthetic-secret-test-key-value");
        }
      }
    );
    assert.equal(netCalls, 1);
    assert.equal(netRes.ok, false);
    assert.equal(netRes.errorCategory, "NETWORK_ERROR");
    assert.ok(!String(netRes.error).includes("xkeysib-synthetic-secret-test-key-value"));
  });

  test("4. SIMULATE_EMAILS=true skips Brevo API entirely (0 fetch calls)", async () => {
    process.env.SIMULATE_EMAILS = "true";
    let fetchCalls = 0;
    setTestBrevoFetch(async () => {
      fetchCalls++;
      return mockJsonResponse(201, { messageId: "<should-not-send>" });
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Sim Test",
      message: "Hello",
      recipients: [{ role: "PARENT", email: "parent@gmail.com", name: "Parent" }]
    });

    assert.equal(fetchCalls, 0);
    assert.equal(res.success, true);
    assert.equal(res.simulated, 1);
    assert.equal(res.sent, 0);
    assert.equal(res.failed, 0);
  });

  test("5. Missing BREVO_API_KEY in live mode fails loudly (never silently simulates)", async () => {
    process.env.BREVO_API_KEY = "";
    let fetchCalls = 0;
    setTestBrevoFetch(async () => {
      fetchCalls++;
      return mockJsonResponse(201, { messageId: "<should-not-send>" });
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Live Missing Key",
      message: "Hello",
      recipients: [{ role: "PARENT", email: "parent@gmail.com", name: "Parent" }]
    });

    assert.equal(fetchCalls, 0);
    assert.equal(res.success, false);
    assert.equal(res.simulated, 0);
    assert.equal(res.sent, 0);
    assert.equal(res.failed, 1);
    assert.match(res.failures[0] || "", /BREVO_API_KEY/);
  });

  test("6. Existing attendance roll-call workflow & EMAIL_SAFE_TEST_RECIPIENT route cleanly through Brevo API", async () => {
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "qa.brevo.inbox@gmail.com";
    const payloads: any[] = [];
    setTestBrevoFetch(async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body || "{}")));
      return mockJsonResponse(201, { messageId: `<att-${payloads.length}@brevo.test>` });
    });

    const ok = await sendDailyAttendanceRollCallEmail({
      studentEmail: "real.student@gmail.com",
      parentEmails: ["real.parent@gmail.com"],
      studentName: "Alex Rivera",
      courseName: "Robotics 101",
      date: "2026-12-24",
      status: "PRESENT",
      attendancePercentage: 95,
      markedBy: "Teacher Demo"
    });

    assert.equal(ok, true);
    assert.ok(payloads.length >= 1, "Expected attendance notification to call Brevo");
    for (const p of payloads) {
      assert.equal(p.sender.name, "TOPGRADE");
      assert.equal(p.sender.email, "verified.sender@gmail.com");
      assert.equal(p.to[0].email, "qa.brevo.inbox@gmail.com");
      assert.equal(p.replyTo.email, "qa.brevo.inbox@gmail.com");
      assert.match(p.subject, /^\[SAFE TEST -> Intended:/);
    }
  });
});

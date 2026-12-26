import test from "node:test";
import assert from "node:assert/strict";
import { dispatchMultiChannelNotification, setTestBrevoFetch } from "./notificationService.js";

function mockBrevoOk(messageId: string): Response {
  return new Response(JSON.stringify({ messageId }), {
    status: 201,
    headers: { "content-type": "application/json" }
  });
}

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const ENV_KEYS = [
  "NODE_ENV",
  "SIMULATE_EMAILS",
  "BREVO_API_KEY",
  "BREVO_SENDER_EMAIL",
  "BREVO_SENDER_NAME",
  "EMAIL_SAFE_TEST_RECIPIENT"
];

test.describe("Recipient Normalization & Per-Batch Deduplication", () => {
  let savedEnv: Record<string, string | undefined>;

  test.beforeEach(() => {
    savedEnv = snapshotEnv(ENV_KEYS);
    process.env.NODE_ENV = "test";
    process.env.SIMULATE_EMAILS = "false";
    process.env.BREVO_API_KEY = "xkeysib-test-only-dummy-key";
    process.env.BREVO_SENDER_EMAIL = "sender@gmail.com";
    process.env.BREVO_SENDER_NAME = "TOPGRADE";
    // Empty string disables safe-test override without allowing dotenv.config() to re-inject .env
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
  });

  test.afterEach(() => {
    setTestBrevoFetch(null);
    restoreEnv(savedEnv);
  });

  test("1. Normalizes casing/whitespace and deduplicates identical recipients in the same batch", async () => {
    const sentPayloads: any[] = [];
    setTestBrevoFetch(async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init?.body || "{}")));
      return mockBrevoOk(`<dedupe-${sentPayloads.length}@brevo.test>`);
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Course Approved",
      message: "Your course registration was approved.",
      recipients: [
        { role: "PARENT", email: "  MinnyBhatty@Gmail.com  ", name: "Minny Bhatty" },
        { role: "PARENT", email: "minnybhatty@gmail.com", name: "Minny Bhatty" },
        { role: "PARENT", email: "MINNYBHATTY@GMAIL.COM", name: "Minny Bhatty" },
        { role: "ADMIN", email: "tglbiz101@gmail.com", name: "Admin" }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.sent, 2);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[0].to[0].email, "minnybhatty@gmail.com");
    assert.equal(sentPayloads[1].to[0].email, "tglbiz101@gmail.com");
    const dupSkips = (res.skippedRecipients || []).filter((s) => /duplicate recipient/i.test(s.reason));
    assert.equal(dupSkips.length, 2);
  });

  test("2. Deduplicates cross-role overlap within the same notification batch (e.g. STUDENT + PARENT same email)", async () => {
    const sentPayloads: any[] = [];
    setTestBrevoFetch(async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init?.body || "{}")));
      return mockBrevoOk(`<cross-${sentPayloads.length}@brevo.test>`);
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Schedule Confirmed",
      message: "Class scheduled.",
      recipients: [
        { role: "STUDENT", email: "riaupadhyaya3@gmail.com", name: "Pari Upadhyaya" },
        { role: "PARENT", email: " RiaUpadhyaya3@Gmail.com ", name: "Jignesh Upadhyaya" },
        { role: "PARENT", email: "suprproperties@gmail.com", name: "Jignesh Upadhyaya" }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.sent, 2);
    assert.deepEqual(
      sentPayloads.map((p) => p.to[0].email),
      ["riaupadhyaya3@gmail.com", "suprproperties@gmail.com"]
    );
  });

  test("3. Preserves separate student-specific notifications sent to the same shared parent email", async () => {
    const sentPayloads: any[] = [];
    setTestBrevoFetch(async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init?.body || "{}")));
      return mockBrevoOk(`<sibling-${sentPayloads.length}@brevo.test>`);
    });

    const res1 = await dispatchMultiChannelNotification({
      eventType: "ATTENDANCE_ALERT",
      subject: "Attendance Notice: Lydia Chaiban — PRESENT",
      message: "Lydia was marked PRESENT.",
      recipients: [{ role: "PARENT", email: "n_pilotte@yahoo.com", name: "Natalie Chaiban" }]
    });

    const res2 = await dispatchMultiChannelNotification({
      eventType: "ATTENDANCE_ALERT",
      subject: "Attendance Notice: Elias Chaiban — ABSENT",
      message: "Elias was marked ABSENT.",
      recipients: [{ role: "PARENT", email: "n_pilotte@yahoo.com", name: "Natalie Chaiban" }]
    });

    assert.equal(res1.success, true);
    assert.equal(res2.success, true);
    assert.equal(sentPayloads.length, 2);
    assert.match(sentPayloads[0].subject, /Lydia Chaiban/);
    assert.match(sentPayloads[1].subject, /Elias Chaiban/);
  });

  test("4. Deduplicates by intended normalized address when EMAIL_SAFE_TEST_RECIPIENT is active (and preserves fail-closed)", async () => {
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "qa.override@gmail.com";
    const sentPayloads: any[] = [];
    setTestBrevoFetch(async (_url, init) => {
      sentPayloads.push(JSON.parse(String(init?.body || "{}")));
      return mockBrevoOk(`<safe-${sentPayloads.length}@brevo.test>`);
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Test Override Batch",
      message: "Hello",
      recipients: [
        { role: "STUDENT", email: "student1@gmail.com", name: "Student One" },
        { role: "PARENT", email: "parent1@gmail.com", name: "Parent One" },
        { role: "PARENT", email: " PARENT1@GMAIL.COM ", name: "Parent One Dup" }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.sent, 2);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[0].to[0].email, "qa.override@gmail.com");
    assert.equal(sentPayloads[1].to[0].email, "qa.override@gmail.com");
    assert.match(sentPayloads[0].subject, /student1@gmail\.com/);
    assert.match(sentPayloads[1].subject, /parent1@gmail\.com/);

    // Invalid safe-test override still fails closed with zero sends
    sentPayloads.length = 0;
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "not-an-email";
    const blocked = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Should Block",
      message: "Nope",
      recipients: [{ role: "PARENT", email: "parent1@gmail.com", name: "Parent One" }]
    });
    assert.equal(blocked.success, false);
    assert.equal(sentPayloads.length, 0);
  });

  test("5. Deduplicates identical recipients in SIMULATE_EMAILS=true mode with zero fetch calls", async () => {
    process.env.SIMULATE_EMAILS = "true";
    let fetchCalls = 0;
    setTestBrevoFetch(async () => {
      fetchCalls++;
      return mockBrevoOk("<never>");
    });

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Sim Batch",
      message: "Hello",
      recipients: [
        { role: "PARENT", email: "User@Gmail.com", name: "User" },
        { role: "PARENT", email: "user@gmail.com ", name: "User Dup" }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.simulated, 1);
    assert.equal(res.sent, 0);
    assert.equal(fetchCalls, 0);
    assert.equal((res.skippedRecipients || []).length, 1);
  });
});

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

import {
  dispatchMultiChannelNotification,
  resolveSafeTestRecipientOverride,
  setTestMailTransport
} from "./notificationService.js";
import {
  claimEmail,
  finishEmail,
  logEmail,
  clearEmailLogInMemoryStateForTests
} from "./emailLog.js";
import { supabaseAdmin } from "../supabase.js";

describe("Email-Only Lockdown: Safe Single-Recipient Override & Restart Deduplication", () => {
  let origFrom: any;
  let origOverride: string | undefined;
  let origSimulate: string | undefined;
  const emailLogRows: any[] = [];
  const sentMailCalls: any[] = [];

  before(() => {
    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origOverride = process.env.EMAIL_SAFE_TEST_RECIPIENT;
    origSimulate = process.env.SIMULATE_EMAILS;

    (supabaseAdmin as any).from = (table: string) => {
      const state: any = {
        op: "select",
        payload: null,
        filters: [] as Array<(r: any) => boolean>,
        singleMode: false,
        maybeMode: false,
        limitN: undefined as number | undefined
      };

      const execute = () => {
        if (table !== "email_log") {
          return state.singleMode || state.maybeMode ? { data: null, error: null } : { data: [], error: null };
        }
        if (state.op === "select") {
          let rows = emailLogRows.filter(r => state.filters.every((fn: any) => fn(r)));
          if (typeof state.limitN === "number") rows = rows.slice(0, state.limitN);
          return state.singleMode || state.maybeMode ? { data: rows[0] || null, error: null } : { data: rows, error: null };
        }
        if (state.op === "insert") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const inserted = items.map((item: any) => {
            const row = {
              id: item.id || crypto.randomUUID(),
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...item
            };
            emailLogRows.push(row);
            return row;
          });
          return state.singleMode || state.maybeMode ? { data: inserted[0], error: null } : { data: inserted, error: null };
        }
        if (state.op === "update") {
          const matched = emailLogRows.filter(r => state.filters.every((fn: any) => fn(r)));
          for (const m of matched) Object.assign(m, state.payload);
          return state.singleMode || state.maybeMode ? { data: matched[0] || null, error: null } : { data: matched, error: null };
        }
        return { data: null, error: null };
      };

      const builder: any = {
        select() { return builder; },
        insert(p: any) { state.op = "insert"; state.payload = p; return builder; },
        update(p: any) { state.op = "update"; state.payload = p; return builder; },
        eq(col: string, val: any) { state.filters.push((r: any) => r[col] === val); return builder; },
        order() { return builder; },
        limit(n: number) { state.limitN = n; return builder; },
        single() { state.singleMode = true; return Promise.resolve(execute()); },
        maybeSingle() { state.maybeMode = true; return Promise.resolve(execute()); },
        then(resolve: any, reject: any) { return Promise.resolve(execute()).then(resolve, reject); }
      };
      return builder;
    };
  });

  beforeEach(() => {
    emailLogRows.length = 0;
    sentMailCalls.length = 0;
    clearEmailLogInMemoryStateForTests();
    delete process.env.EMAIL_SAFE_TEST_RECIPIENT;
    process.env.SIMULATE_EMAILS = "false";
    setTestMailTransport({
      sendMail: async (opts: any) => {
        sentMailCalls.push(opts);
        return { messageId: "mock-msg-id" };
      }
    });
  });

  after(() => {
    setTestMailTransport(null);
    (supabaseAdmin as any).from = origFrom;
    if (origOverride === undefined) delete process.env.EMAIL_SAFE_TEST_RECIPIENT;
    else process.env.EMAIL_SAFE_TEST_RECIPIENT = origOverride;
    if (origSimulate === undefined) delete process.env.SIMULATE_EMAILS;
    else process.env.SIMULATE_EMAILS = origSimulate;
  });

  test("1. Fail-closed: invalid EMAIL_SAFE_TEST_RECIPIENT sends NOTHING", async () => {
    for (const badValue of ["not-an-email", "   ", "test@placeholder.invalid", "admin@topgrade.edu"]) {
      sentMailCalls.length = 0;
      process.env.EMAIL_SAFE_TEST_RECIPIENT = badValue;

      const resolved = resolveSafeTestRecipientOverride();
      assert.equal(resolved.active, true);
      assert.equal(resolved.valid, false);

      const res = await dispatchMultiChannelNotification({
        eventType: "ADMISSION_APPROVED",
        subject: "Student Update",
        message: "Hello family",
        recipients: [
          { role: "PARENT", email: "real.parent@gmail.com", name: "Parent" },
          { role: "STUDENT", email: "real.student@gmail.com", name: "Student" }
        ]
      });

      assert.equal(res.success, false, `Expected fail-closed for "${badValue}"`);
      assert.equal(res.sent, 0);
      assert.equal(res.simulated, 0);
      assert.equal(sentMailCalls.length, 0, `Expected 0 sendMail calls for "${badValue}"`);
    }
  });

  test("2. Valid EMAIL_SAFE_TEST_RECIPIENT redirects ALL real recipients solely to the test inbox (no CC/BCC)", async () => {
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "qa.sandbox.inbox@gmail.com";

    const res = await dispatchMultiChannelNotification({
      eventType: "ADMISSION_APPROVED",
      subject: "Class Schedule Created",
      message: "Your class is scheduled.",
      recipients: [
        { role: "PARENT", email: "real.parent@gmail.com", name: "Parent", phone: "+15550001111" },
        { role: "STUDENT", email: "real.student@gmail.com", name: "Student", phone: "+15550002222" },
        { role: "TEACHER", email: "real.teacher@gmail.com", name: "Teacher" },
        { role: "ADMIN", email: "tglbiz101@gmail.com", name: "Admin" }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.sent, 4);
    assert.equal(sentMailCalls.length, 4);

    for (const call of sentMailCalls) {
      assert.equal(call.to, "qa.sandbox.inbox@gmail.com");
      assert.equal(call.replyTo, "qa.sandbox.inbox@gmail.com");
      assert.equal(call.cc, undefined);
      assert.equal(call.bcc, undefined);
      assert.match(call.subject, /^\[SAFE TEST -> Intended:/);
    }
    assert.ok(!sentMailCalls.some(c => c.to !== "qa.sandbox.inbox@gmail.com"));
  });

  test("3. Test sends under EMAIL_SAFE_TEST_RECIPIENT do NOT mark real reminders/greetings as already sent", async () => {
    const today = "2026-12-22";

    // Step A: Run a safe test send for BIRTHDAY & CLASS_REMINDER_24H
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "qa.sandbox.inbox@gmail.com";
    const testBirthdayClaim = await claimEmail("BIRTHDAY", "stu-123", today, ["real.student@gmail.com"], "Happy Birthday");
    assert.ok(testBirthdayClaim, "Test override birthday claim should succeed");
    await finishEmail(testBirthdayClaim!, "sent");

    const testReminderClaim = await claimEmail("CLASS_REMINDER_24H", "slot-1:stu-123", today, ["real.parent@gmail.com"], "Class Tomorrow");
    assert.ok(testReminderClaim, "Test override class reminder claim should succeed");
    await finishEmail(testReminderClaim!, "sent");

    await logEmail("STUDENT_UPDATED", "stu-123", today, ["real.parent@gmail.com"], "Updated", "sent");

    // Step B: Disable safe test override and simulate server restart (clear RAM claims)
    delete process.env.EMAIL_SAFE_TEST_RECIPIENT;
    clearEmailLogInMemoryStateForTests();

    // Real claims for the same student/slot/date must STILL be allowed!
    const realBirthdayClaim = await claimEmail("BIRTHDAY", "stu-123", today, ["real.student@gmail.com"], "Happy Birthday");
    assert.ok(realBirthdayClaim, "Real BIRTHDAY must NOT be blocked by earlier safe-test send");

    const realReminderClaim = await claimEmail("CLASS_REMINDER_24H", "slot-1:stu-123", today, ["real.parent@gmail.com"], "Class Tomorrow");
    assert.ok(realReminderClaim, "Real CLASS_REMINDER_24H must NOT be blocked by earlier safe-test send");
  });

  test("4. Duplicate sends prevented after restart for ALL scheduled email types (DB check)", async () => {
    const today = "2026-12-22";
    const scheduledTypes = [
      { kind: "CLASS_REMINDER_24H", key: "slot-9:stu-1" },
      { kind: "TEACHER_DAILY_AGENDA", key: "tch-1" },
      { kind: "ADMIN_DAILY_DIGEST", key: "system-admin-digest" },
      { kind: "NO_BIRTHDAY_ALERT", key: "admin" },
      { kind: "MONTHLY_PROGRESS", key: "stu-1:2026-11" },
      { kind: "BIRTHDAY", key: "stu-1" },
      { kind: "TEACHER_BIRTHDAY", key: "tch-1" },
      { kind: "EXAM_GOOD_LUCK", key: "stu-1:2026-12-23" }
    ];

    for (const item of scheduledTypes) {
      const id = await claimEmail(item.kind, item.key, today, ["user@gmail.com"], `Subject ${item.kind}`);
      assert.ok(id, `Initial claim for ${item.kind} should succeed`);
      await finishEmail(id!, "sent");
    }

    // Simulate process restart: wipe all in-memory claims
    clearEmailLogInMemoryStateForTests();

    // Re-running after restart must return null for every scheduled type
    for (const item of scheduledTypes) {
      const duplicateClaim = await claimEmail(item.kind, item.key, today, ["user@gmail.com"], `Subject ${item.kind}`);
      assert.equal(duplicateClaim, null, `Duplicate claim after restart must be blocked for ${item.kind}`);
    }
  });
});

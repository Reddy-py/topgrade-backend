import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { supabaseAdmin } from "../supabase.js";
import {
  _clearInMemoryPasswordResetRequestsForTest,
  createPasswordResetRequest,
  decidePasswordResetRequest,
  markPasswordResetCompletedForUser,
  signPasswordResetActionToken,
  verifyPasswordResetActionToken
} from "../services/passwordResetRequestService.js";
import passwordResetsRouter from "./passwordResets.js";

describe("Admin-Approved Password Reset Workflow", () => {
  const originalFrom = supabaseAdmin.from.bind(supabaseAdmin);
  const profiles = new Map<string, { id: string; role: string; email: string; must_change_password: boolean }>();

  beforeEach(() => {
    process.env.SIMULATE_EMAILS = "true";
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
    process.env.ADMIN_EMAIL = "tglbiz101@gmail.com";
    _clearInMemoryPasswordResetRequestsForTest();

    profiles.clear();
    profiles.set("u-tch-1", { id: "u-tch-1", role: "TEACHER", email: "teacher1@example.org", must_change_password: false });
    profiles.set("u-par-1", { id: "u-par-1", role: "PARENT", email: "parent1@example.org", must_change_password: false });
    profiles.set("u-stu-1", { id: "u-stu-1", role: "STUDENT", email: "student1@example.org", must_change_password: false });
    profiles.set("u-adm-1", { id: "u-adm-1", role: "ADMIN", email: "admin@topgrade.edu", must_change_password: false });

    (supabaseAdmin as any).from = (table: string) => {
      if (table === "password_reset_requests") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: { message: "relation missing (mock)" } }),
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: null, error: { message: "relation missing (mock)" } })
                })
              })
            }),
            order: () => ({
              limit: async () => ({ data: null, error: { message: "relation missing (mock)" } })
            })
          }),
          insert: () => ({
            select: () => ({
              single: async () => ({ data: null, error: { message: "relation missing (mock)" } })
            })
          }),
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: { message: "relation missing (mock)" } })
            })
          })
        };
      }
      if (table === "profiles") {
        return {
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => ({ data: profiles.get(val) || null, error: null })
            })
          }),
          update: (patch: any) => ({
            eq: async (_col: string, val: string) => {
              const existing = profiles.get(val);
              if (existing && typeof patch.must_change_password === "boolean") {
                existing.must_change_password = patch.must_change_password;
              }
              return { error: null };
            }
          })
        };
      }
      return {
        select: () => ({
          or: () => ({
            maybeSingle: async () => ({ data: null, error: null })
          })
        })
      };
    };
  });

  it("1. blocks ADMIN role from creating or approving a reset request", async () => {
    const res = await createPasswordResetRequest({
      userId: "u-adm-1",
      role: "ADMIN",
      email: "admin@topgrade.edu",
      fullName: "Admin User"
    });
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(profiles.get("u-adm-1")?.must_change_password, false);
  });

  it("2. allows TEACHER, PARENT, STUDENT to request reset and prevents duplicate PENDING requests", async () => {
    const t1 = await createPasswordResetRequest({
      userId: "u-tch-1",
      role: "TEACHER",
      email: "teacher1@example.org",
      fullName: "Ms. Clara",
      userCode: "TGT001",
      reason: "Testing reset flow"
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.statusCode, 201);
    assert.equal(t1.request?.status, "PENDING");

    const dup = await createPasswordResetRequest({
      userId: "u-tch-1",
      role: "TEACHER",
      email: "teacher1@example.org",
      fullName: "Ms. Clara"
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.statusCode, 409);

    const p1 = await createPasswordResetRequest({
      userId: "u-par-1",
      role: "PARENT",
      email: "parent1@example.org",
      fullName: "Mr. Patel",
      userCode: "TGP001"
    });
    assert.equal(p1.ok, true);

    const s1 = await createPasswordResetRequest({
      userId: "u-stu-1",
      role: "STUDENT",
      email: "student1@example.org",
      fullName: "Maya",
      userCode: "TGST001"
    });
    assert.equal(s1.ok, true);
  });

  it("3. approving sets must_change_password=true and markCompleted transitions request to COMPLETED", async () => {
    const created = await createPasswordResetRequest({
      userId: "u-stu-1",
      role: "STUDENT",
      email: "student1@example.org",
      fullName: "Maya",
      userCode: "TGST001"
    });
    assert.ok(created.request);
    assert.equal(profiles.get("u-stu-1")?.must_change_password, false);

    const approved = await decidePasswordResetRequest({
      requestId: created.request.id,
      decision: "APPROVED",
      reviewedBy: "tglbiz101@gmail.com"
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.request?.status, "APPROVED");
    assert.equal(profiles.get("u-stu-1")?.must_change_password, true);

    // Double decision blocked
    const second = await decidePasswordResetRequest({
      requestId: created.request.id,
      decision: "REJECTED",
      reviewedBy: "tglbiz101@gmail.com"
    });
    assert.equal(second.ok, false);
    assert.equal(second.statusCode, 409);

    await markPasswordResetCompletedForUser("u-stu-1");
    // User can submit a new request after completing the prior one
    const again = await createPasswordResetRequest({
      userId: "u-stu-1",
      role: "STUDENT",
      email: "student1@example.org",
      fullName: "Maya"
    });
    assert.equal(again.ok, true);
  });

  it("4. rejecting leaves must_change_password untouched", async () => {
    const created = await createPasswordResetRequest({
      userId: "u-par-1",
      role: "PARENT",
      email: "parent1@example.org",
      fullName: "Mr. Patel"
    });
    assert.ok(created.request);

    const rejected = await decidePasswordResetRequest({
      requestId: created.request.id,
      decision: "REJECTED",
      reviewedBy: "tglbiz101@gmail.com",
      rejectionReason: "Not verified"
    });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.request?.status, "REJECTED");
    assert.equal(profiles.get("u-par-1")?.must_change_password, false);
  });

  it("5. HMAC email-action link approves valid tokens and rejects invalid/expired tokens", async () => {
    const created = await createPasswordResetRequest({
      userId: "u-tch-1",
      role: "TEACHER",
      email: "teacher1@example.org",
      fullName: "Ms. Clara"
    });
    assert.ok(created.request);

    const futureExp = Date.now() + 60_000;
    const pastExp = Date.now() - 1_000;
    const validSig = signPasswordResetActionToken(created.request.id, "ACCEPT", futureExp);
    assert.equal(verifyPasswordResetActionToken(created.request.id, "ACCEPT", futureExp, validSig), true);
    assert.equal(verifyPasswordResetActionToken(created.request.id, "REJECT", futureExp, validSig), false);
    assert.equal(verifyPasswordResetActionToken(created.request.id, "ACCEPT", pastExp, validSig), false);
    assert.equal(verifyPasswordResetActionToken(created.request.id, "ACCEPT", futureExp, "0".repeat(validSig.length)), false);

    const app = express();
    app.use("/api/password-resets", passwordResetsRouter);
    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const base = `http://127.0.0.1:${addr.port}`;

      const badRes = await fetch(`${base}/api/password-resets/requests/${created.request.id}/email-action?decision=ACCEPT&exp=${futureExp}&sig=bad`);
      assert.equal(badRes.status, 403);
      assert.equal(profiles.get("u-tch-1")?.must_change_password, false);

      const okRes = await fetch(`${base}/api/password-resets/requests/${created.request.id}/email-action?decision=ACCEPT&exp=${futureExp}&sig=${validSig}`);
      assert.equal(okRes.status, 200);
      assert.equal(profiles.get("u-tch-1")?.must_change_password, true);
    } finally {
      server.close();
      (supabaseAdmin as any).from = originalFrom;
    }
  });
});

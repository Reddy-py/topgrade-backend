import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";

process.env.NODE_ENV = "test";
process.env.SIMULATE_EMAILS = "true";
process.env.PAYMENTS_ENABLED = "true";
process.env.ENABLE_BANK_CSV_IMPORT = "false";
process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";
process.env.ADMIN_EMAIL = "tglbiz101@gmail.com";

import { supabaseAdmin } from "../supabase.js";
import paymentsRouter from "./payments.js";
import tokensRouter from "./tokens.js";
import { getAvailablePaymentMethods, getPaymentSystemStatus } from "../services/paymentProvider.js";
import { ReceiptPdfService } from "../services/receiptPdfService.js";
import { BankReconciliationService } from "../services/bankReconciliationService.js";

function buildMockDb() {
  const tables: {
    students: any[];
    courses: any[];
    token_orders: any[];
    token_wallets: any[];
    token_ledger: any[];
    bank_transactions: any[];
    student_course_balance: any[];
    email_log: any[];
    email_templates: any[];
    [key: string]: any[];
  } = {
    students: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Maya Student",
        student_id_code: "TGST001",
        email: "maya@example.org",
        parent_emails: ["parent@example.org", "PARENT@EXAMPLE.ORG "],
        purchased_hours: 0,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Other Child",
        student_id_code: "TGST002",
        email: "other@example.org",
        parent_emails: ["other.parent@example.org"],
        purchased_hours: 0,
      },
    ],
    courses: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        name: "Math Tutoring",
        hourly_rate: 10,
        package_price: 90,
        package_hours: 10,
        duration_months: 6,
      },
    ],
    token_orders: [],
    token_wallets: [],
    token_ledger: [],
    bank_transactions: [],
    student_course_balance: [],
    email_log: [],
    email_templates: [],
  };

  let seq = 1;
  const makeBuilder = (table: string) => {
    const state: any = { filters: [], neqs: [], op: "select", payload: null };
    const exec = () => {
      const rows = (tables[table] ||= []);
      const match = (r: any) =>
        state.filters.every((f: any) => r[f.col] === f.val) &&
        state.neqs.every((f: any) => r[f.col] !== f.val);

      if (state.op === "select") {
        return { data: rows.filter(match).map((r) => ({ ...r })), error: null };
      }
      if (state.op === "insert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted = items.map((it: any) => {
          const rec = { id: it.id || `row-${seq++}-${cryptoId()}`, created_at: new Date().toISOString(), ...it };
          rows.push(rec);
          return { ...rec };
        });
        return { data: state.single ? inserted[0] : inserted, error: null };
      }
      if (state.op === "upsert") {
        const rec = { ...state.payload };
        const idx = rows.findIndex((r) => r.student_id === rec.student_id && r.course_id === rec.course_id);
        if (idx >= 0) rows[idx] = { ...rows[idx], ...rec };
        else rows.push(rec);
        return { data: rec, error: null };
      }
      if (state.op === "update") {
        const updated: any[] = [];
        for (const r of rows) {
          if (match(r)) {
            Object.assign(r, state.payload);
            updated.push({ ...r });
          }
        }
        return { data: state.single ? updated[0] : updated, error: null };
      }
      return { data: [], error: null };
    };

    const builder: any = {
      select() { return builder; },
      insert(p: any) { state.op = "insert"; state.payload = p; return builder; },
      upsert(p: any) { state.op = "upsert"; state.payload = p; return builder; },
      update(p: any) { state.op = "update"; state.payload = p; return builder; },
      eq(col: string, val: any) { state.filters.push({ col, val }); return builder; },
      neq(col: string, val: any) { state.neqs.push({ col, val }); return builder; },
      in(col: string, vals: any[]) {
        state.filters.push({ col, val: vals[0] }); // minimal offline support
        return builder;
      },
      order() { return builder; },
      limit() { return builder; },
      or() { return builder; },
      single() {
        state.single = true;
        const r = exec();
        const item = Array.isArray(r.data) ? r.data[0] : r.data;
        return Promise.resolve({ data: item || null, error: item ? null : { message: "Not found" } });
      },
      maybeSingle() {
        state.single = true;
        const r = exec();
        const item = Array.isArray(r.data) ? r.data[0] : r.data;
        return Promise.resolve({ data: item || null, error: null });
      },
      then(resolve: any, reject: any) {
        return Promise.resolve(exec()).then(resolve, reject);
      },
    };
    return builder;
  };

  return { tables, from: (t: string) => makeBuilder(t) };
}

let seqHex = 1000;
const cryptoId = () => `00000000-0000-4000-8000-00000000${String(seqHex++).padStart(4, "0")}`;

async function startTestApp(userRef: { current: any }) {
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use((req: any, _res, next) => {
    req.user = userRef.current;
    next();
  });
  app.use("/api/payments", paymentsRouter);
  app.use("/api/tokens", tokensRouter);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

describe("Payment Module Restructuring: Stripe Removed, Instant Checkout Blocked, Zelle Manual Verification", () => {
  let db: ReturnType<typeof buildMockDb>;
  let origFrom: any;
  let origRpc: any;
  let origEnv: Record<string, string | undefined>;
  const userRef: { current: any } = { current: { id: "admin-1", email: "tglbiz101@gmail.com", role: "ADMIN" } };
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    origEnv = {
      SIMULATE_EMAILS: process.env.SIMULATE_EMAILS,
      PAYMENTS_ENABLED: process.env.PAYMENTS_ENABLED,
      ENABLE_BANK_CSV_IMPORT: process.env.ENABLE_BANK_CSV_IMPORT,
      BANK_WEBHOOK_SECRET: process.env.BANK_WEBHOOK_SECRET,
      BANK_WEBHOOK_SIGNATURE_HEADER: process.env.BANK_WEBHOOK_SIGNATURE_HEADER,
      EMAIL_SAFE_TEST_RECIPIENT: process.env.EMAIL_SAFE_TEST_RECIPIENT,
    };
    process.env.SIMULATE_EMAILS = "true";
    process.env.PAYMENTS_ENABLED = "true";
    process.env.ENABLE_BANK_CSV_IMPORT = "false";
    process.env.EMAIL_SAFE_TEST_RECIPIENT = "";
    delete process.env.BANK_WEBHOOK_SIGNATURE_HEADER;

    db = buildMockDb();
    origFrom = (supabaseAdmin as any).from;
    origRpc = (supabaseAdmin as any).rpc;
    (supabaseAdmin as any).from = db.from;
    (supabaseAdmin as any).rpc = async () => ({ data: null, error: { message: "use TS fallback" } });

    userRef.current = { id: "admin-1", email: "tglbiz101@gmail.com", role: "ADMIN" };
    const started = await startTestApp(userRef);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    (supabaseAdmin as any).from = origFrom;
    (supabaseAdmin as any).rpc = origRpc;
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("1. Stripe routes are completely removed (410 Gone) and provider status has no Stripe", async () => {
    for (const path of [
      "/api/payments/checkout-session",
      "/api/payments/verify-session",
      "/api/payments/stripe-webhook",
      "/api/payments/stripe-refund",
      "/api/payments/resolve-dispute",
    ]) {
      const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(res.status, 410, `Expected 410 on removed route ${path}`);
    }

    const methods = getAvailablePaymentMethods();
    assert.deepEqual(methods.map((m) => m.code), ["ZELLE"]);
    const status = getPaymentSystemStatus();
    assert.equal(status.card_enabled, false);
    assert.equal(status.card_provider, "CHASE_PAYMENTECH");
    assert.equal(status.card_status, "COMING_SOON");
    assert.equal(status.instant_token_checkout_enabled, false);
    assert.equal("stripe_configured" in status, false);
  });

  it("2. Instant unpaid token checkout (POST /api/tokens/purchase) is hard-disabled for all roles", async () => {
    for (const role of ["STUDENT", "PARENT", "ADMIN"]) {
      userRef.current = { id: `${role}-1`, email: `${role.toLowerCase()}@example.org`, role };
      const res = await fetch(`${baseUrl}/api/tokens/purchase`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          student_id: "11111111-1111-4111-8111-111111111111",
          course_id: "33333333-3333-4333-8333-333333333333",
          quantity: 50,
        }),
      });
      assert.equal(res.status, 410);
    }
    assert.equal(db.tables.token_orders.length, 0);
    assert.equal(db.tables.token_wallets.length, 0);
    assert.equal(db.tables.token_ledger.length, 0);
  });

  it("3. Zelle order stays PENDING with server-calculated price (ignores client price) and credits 0 tokens", async () => {
    userRef.current = { id: "admin-1", email: "tglbiz101@gmail.com", role: "ADMIN" };
    const res = await fetch(`${baseUrl}/api/payments/zelle-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: "11111111-1111-4111-8111-111111111111",
        course_id: "33333333-3333-4333-8333-333333333333",
        plan: "HOURS",
        quantity: 10,
        amount_total: 0.01, // malicious browser price must be ignored
      }),
    });
    assert.equal(res.status, 201);
    const body: any = await res.json();
    assert.equal(body.order.status, "PENDING_PAYMENT");
    assert.equal(Number(body.order.amount_total), 100); // 10 hrs * $10/hr server rate
    assert.match(body.order.reference_code, /^TG-[A-Z0-9]{6}$/);
    assert.equal(db.tables.token_wallets.length, 0);
    assert.equal(db.tables.token_ledger.length, 0);
  });

  it("4. Non-admin cannot confirm, reject, grant tokens, or adjust balances", async () => {
    const createRes = await fetch(`${baseUrl}/api/payments/zelle-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: "11111111-1111-4111-8111-111111111111",
        course_id: "33333333-3333-4333-8333-333333333333",
        quantity: 5,
      }),
    });
    const orderId = ((await createRes.json()) as any).order.id;

    for (const role of ["STUDENT", "PARENT", "TEACHER"]) {
      userRef.current = { id: `${role}-u`, email: `${role.toLowerCase()}@example.org`, role };

      const cRes = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, amountReceived: 50, mismatchNote: "attempt" }),
      });
      assert.equal(cRes.status, 403);

      const rRes = await fetch(`${baseUrl}/api/payments/orders/${orderId}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "attempt" }),
      });
      assert.equal(rRes.status, 403);

      const gRes = await fetch(`${baseUrl}/api/tokens/grant`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ student_id: "11111111-1111-4111-8111-111111111111", course_id: "33333333-3333-4333-8333-333333333333", quantity: 10, note: "hack" }),
      });
      assert.equal(gRes.status, 403);

      const aRes = await fetch(`${baseUrl}/api/payments/adjust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ student_id: "11111111-1111-4111-8111-111111111111", course_id: "33333333-3333-4333-8333-333333333333", delta: 10, note: "hack" }),
      });
      assert.equal(aRes.status, 403);
    }

    assert.equal(db.tables.token_wallets.length, 0);
  });

  it("5. Admin confirmation requires mandatory note, blocks duplicate confirmation, and enforces explicit partial approval", async () => {
    const createRes = await fetch(`${baseUrl}/api/payments/zelle-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: "11111111-1111-4111-8111-111111111111",
        course_id: "33333333-3333-4333-8333-333333333333",
        quantity: 10,
      }),
    });
    const order = ((await createRes.json()) as any).order;

    // Missing verification note -> 400
    const noNote = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: order.id, amountReceived: 100 }),
    });
    assert.equal(noNote.status, 400);

    // Underpaid WITHOUT explicit partial approval -> 400
    const implicitPartial = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: order.id, amountReceived: 60, mismatchNote: "short deposit" }),
    });
    assert.equal(implicitPartial.status, 400);
    assert.equal(db.tables.token_wallets.length, 0);

    // Full confirmation -> 200, credits +10 once
    const ok = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orderId: order.id,
        bankTransactionId: "ZELLE-TX-991",
        payerName: "Jane Parent",
        paymentDate: "2026-12-26T12:00",
        amountReceived: 100,
        mismatchNote: "Verified deposit in Chase bank portal",
      }),
    });
    assert.equal(ok.status, 200);
    assert.equal(db.tables.token_wallets[0]?.balance, 10);

    // Duplicate confirmation -> rejected, still 10
    const dup = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orderId: order.id,
        amountReceived: 100,
        mismatchNote: "Duplicate click",
      }),
    });
    assert.equal(dup.status, 400);
    assert.equal(db.tables.token_wallets[0]?.balance, 10);
  });

  it("6. Explicit partial payment approval marks PARTIAL and credits only admin-approved hours", async () => {
    const createRes = await fetch(`${baseUrl}/api/payments/zelle-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: "22222222-2222-4222-8222-222222222222",
        course_id: "33333333-3333-4333-8333-333333333333",
        quantity: 10,
      }),
    });
    const order = ((await createRes.json()) as any).order;

    const res = await fetch(`${baseUrl}/api/payments/reconciliation/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orderId: order.id,
        amountReceived: 50,
        isPartial: true,
        creditHours: 5,
        mismatchNote: "Parent sent half ($50); approved 5 hrs",
      }),
    });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.status, "PARTIAL");
    assert.equal(body.hoursCredited, 5);
    assert.equal(db.tables.token_wallets[0]?.balance, 5);
  });

  it("7. Rejected Zelle order marks CANCELLED and never credits tokens", async () => {
    const createRes = await fetch(`${baseUrl}/api/payments/zelle-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: "11111111-1111-4111-8111-111111111111",
        course_id: "33333333-3333-4333-8333-333333333333",
        quantity: 4,
      }),
    });
    const order = ((await createRes.json()) as any).order;

    const res = await fetch(`${baseUrl}/api/payments/orders/${order.id}/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "No matching deposit found after 7 days" }),
    });
    assert.equal(res.status, 200);
    assert.equal(db.tables.token_orders[0]?.status, "CANCELLED");
    assert.equal(db.tables.token_wallets.length, 0);
  });

  it("8. Admin manual grant, balance adjustment, CSV disabled (503), webhook fail-closed (503), and receipt HTML escaped", async () => {
    // Missing note rejected
    const noNoteGrant = await fetch(`${baseUrl}/api/tokens/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ student_id: "11111111-1111-4111-8111-111111111111", course_id: "33333333-3333-4333-8333-333333333333", quantity: 3 }),
    });
    assert.equal(noNoteGrant.status, 400);

    // Valid grant (+5) then adjustment (-2) -> 3
    const grantRes = await fetch(`${baseUrl}/api/tokens/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ student_id: "11111111-1111-4111-8111-111111111111", course_id: "33333333-3333-4333-8333-333333333333", quantity: 5, note: "Verified cash deposit" }),
    });
    assert.equal(grantRes.status, 201);

    const adjRes = await fetch(`${baseUrl}/api/payments/adjust`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ student_id: "11111111-1111-4111-8111-111111111111", course_id: "33333333-3333-4333-8333-333333333333", delta: -2, note: "Schedule correction" }),
    });
    assert.equal(adjRes.status, 200);
    assert.equal(((await adjRes.json()) as any).balance, 3);

    // Bank CSV import disabled by default (503)
    const csvRes = await fetch(`${baseUrl}/api/payments/reconciliation/import-csv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csvText: "Date,Amount,Sender,Memo\n2026-12-26,50,Jane,TG-123456" }),
    });
    assert.equal(csvRes.status, 503);

    // Bank webhook fail-closed (503 without header env)
    process.env.BANK_WEBHOOK_SECRET = "test-secret";
    const whRes = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 100 }),
    });
    assert.equal(whRes.status, 503);

    // Receipt HTML escapes XSS
    const html = ReceiptPdfService.generateReceiptHtml({
      receiptNumber: "REC-1",
      orderNumber: "ORD-1",
      studentName: "<script>alert(1)</script>",
      studentCode: "TGST001",
      studentEmail: "a@b.com",
      courseName: "<b>Math</b>",
      pricingModel: "HOURLY_CREDIT_PACKAGE",
      grossAmount: 10,
      taxAmount: 0,
      totalPayable: 10,
      paymentMethod: "Zelle",
      paymentDate: "2026-12-26T00:00:00Z",
    });
    assert.equal(html.includes("<script>alert(1)</script>"), false);
    assert.equal(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    assert.ok(BankReconciliationService.computeRowHash("2026-12-26", 10, "A", "B"));
  });
});

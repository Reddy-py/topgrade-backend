import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

import paymentsRouter, { verifyBankWebhookSignature } from "./payments.js";
import { supabaseAdmin } from "../supabase.js";

describe("Phase 2 Task 1: Bank Webhook Security (Fail-Closed Raw-Body HMAC-SHA256)", () => {
  const TEST_SECRET = "bank_whsec_unit_test_secret_32chars_ok!";
  const TEST_HEADER = "x-test-provider-signature";
  let server: Server;
  let baseUrl = "";
  let origFrom: any;
  let origSecret: string | undefined;
  let origHeader: string | undefined;
  const dbMutations: Array<{ table: string; op: string; payload: any }> = [];

  before(async () => {
    origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    origSecret = process.env.BANK_WEBHOOK_SECRET;
    origHeader = process.env.BANK_WEBHOOK_SIGNATURE_HEADER;

    (supabaseAdmin as any).from = (table: string) => {
      const builder: any = {
        select() { return builder; },
        eq() { return builder; },
        gt() { return builder; },
        insert(payload: any) {
          dbMutations.push({ table, op: "insert", payload });
          return builder;
        },
        update(payload: any) {
          dbMutations.push({ table, op: "update", payload });
          return builder;
        },
        maybeSingle() {
          return Promise.resolve({ data: { id: "mock-btx-1" }, error: null });
        },
        then(resolve: any, reject: any) {
          return Promise.resolve({ data: [{ id: "mock-btx-1" }], error: null }).then(resolve, reject);
        }
      };
      return builder;
    };

    const app = express();
    app.use(
      express.json({
        limit: "10mb",
        verify: (req: any, _res, buf) => {
          req.rawBody = buf;
        }
      })
    );
    app.use("/api/payments", paymentsRouter);

    await new Promise<void>(resolve => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  beforeEach(() => {
    dbMutations.length = 0;
    process.env.BANK_WEBHOOK_SECRET = TEST_SECRET;
    process.env.BANK_WEBHOOK_SIGNATURE_HEADER = TEST_HEADER;
  });

  after(async () => {
    (supabaseAdmin as any).from = origFrom;
    if (origSecret === undefined) delete process.env.BANK_WEBHOOK_SECRET;
    else process.env.BANK_WEBHOOK_SECRET = origSecret;
    if (origHeader === undefined) delete process.env.BANK_WEBHOOK_SIGNATURE_HEADER;
    else process.env.BANK_WEBHOOK_SIGNATURE_HEADER = origHeader;
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it("verifyBankWebhookSignature validates exact raw-body hex digest and rejects tampering", () => {
    const raw = Buffer.from('{ "amount": 100, "memo": "TG-ABC234" }', "utf-8");
    const sig = crypto.createHmac("sha256", TEST_SECRET).update(raw).digest("hex");

    assert.equal(verifyBankWebhookSignature({ rawBody: raw, signatureHeaderValue: sig, secret: TEST_SECRET }), true);
    // Re-serialized JSON with different spacing must fail
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString("utf-8"))), "utf-8");
    assert.equal(verifyBankWebhookSignature({ rawBody: reserialized, signatureHeaderValue: sig, secret: TEST_SECRET }), false);
    // Wrong length or non-hex must fail safely without throwing
    assert.equal(verifyBankWebhookSignature({ rawBody: raw, signatureHeaderValue: "not-hex", secret: TEST_SECRET }), false);
    assert.equal(verifyBankWebhookSignature({ rawBody: raw, signatureHeaderValue: "aa".repeat(31), secret: TEST_SECRET }), false);
  });

  it("returns 503 and does not mutate DB when BANK_WEBHOOK_SECRET is missing", async () => {
    delete process.env.BANK_WEBHOOK_SECRET;
    const raw = JSON.stringify({ amount: 250, sender: "Alice", memo: "TG-ABC234" });
    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TEST_HEADER]: "0".repeat(64) },
      body: raw
    });
    assert.equal(resp.status, 503);
    assert.equal(dbMutations.length, 0);
  });

  it("returns 503 (fail-closed) when provider header contract env var is unset", async () => {
    delete process.env.BANK_WEBHOOK_SIGNATURE_HEADER;
    const raw = JSON.stringify({ amount: 250, sender: "Alice", memo: "TG-ABC234" });
    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw
    });
    assert.equal(resp.status, 503);
    assert.equal(dbMutations.length, 0);
  });

  it("returns 401 and does not mutate DB when signature header is missing", async () => {
    const raw = JSON.stringify({ amount: 250, sender: "Alice", memo: "TG-ABC234" });
    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw
    });
    assert.equal(resp.status, 401);
    assert.equal(dbMutations.length, 0);
  });

  it("returns 401 and does not mutate DB when signature is invalid", async () => {
    const raw = JSON.stringify({ amount: 250, sender: "Alice", memo: "TG-ABC234" });
    const badSig = crypto.createHmac("sha256", "wrong_secret").update(raw).digest("hex");
    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TEST_HEADER]: badSig },
      body: raw
    });
    assert.equal(resp.status, 401);
    assert.equal(dbMutations.length, 0);
  });

  it("returns 401 and does not mutate DB when raw request body is modified after signing", async () => {
    const signedBody = JSON.stringify({ amount: 100, sender: "Alice", memo: "TG-ABC234" });
    const sig = crypto.createHmac("sha256", TEST_SECRET).update(Buffer.from(signedBody, "utf-8")).digest("hex");
    const tamperedBody = JSON.stringify({ amount: 9999, sender: "Alice", memo: "TG-ABC234" });

    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TEST_HEADER]: sig },
      body: tamperedBody
    });
    assert.equal(resp.status, 401);
    assert.equal(dbMutations.length, 0);
  });

  it("accepts valid raw-body HMAC-SHA256 signature (preserving non-canonical whitespace) and inserts bank transaction", async () => {
    const rawBody = '{  "amount": 250,   "sender": "Alice", "memo": "TG-ABC234"  }';
    const sig = crypto.createHmac("sha256", TEST_SECRET).update(Buffer.from(rawBody, "utf-8")).digest("hex");

    const resp = await fetch(`${baseUrl}/api/payments/bank-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TEST_HEADER]: sig },
      body: rawBody
    });
    const json: any = await resp.json();
    assert.equal(resp.status, 200);
    assert.equal(json.received, true);
    assert.equal(json.inserted, 1);
    assert.equal(dbMutations.filter(m => m.table === "bank_transactions" && m.op === "insert").length, 1);
  });
});
